import { describe, expect, it } from "@rstest/core";
import { actionExecutionContext } from "../../apps/actions/context.js";
import { COMPOSIO_ACTION, registerComposioAction, registerComposioActionProxy } from "./actions.js";
import { type ComposioGateway, ComposioGatewayError, RomeCloudUnlinkedError } from "./gateway.js";
import { COMPOSIO_SERVICES, ComposioConnections, composioServiceOf } from "./index.js";
import type { Action } from "../../apps/actions/types.js";

interface Row {
  account: string;
  toolkit: string;
  status: string;
}

/** The gateway in memory, recording what Rome asked of it. */
function fakeGateway(rows: Row[] = []) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const gateway: ComposioGateway = {
    call: async <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      if (method === "GET" && path === "/v1/connections") return { accounts: rows } as T;
      if (method === "POST" && path === "/v1/connections")
        return { redirectUrl: "https://connect.composio.dev/link/abc", account: "ca_new" } as T;
      if (method === "DELETE" && path.startsWith("/v1/connections/")) {
        const account = decodeURIComponent(path.slice("/v1/connections/".length));
        const at = rows.findIndex((row) => row.account === account);
        if (at < 0) throw new ComposioGatewayError(404, "not_found");
        rows.splice(at, 1);
        return { removed: 0 } as T;
      }
      if (method === "GET" && path === "/v1/triggers")
        return {
          triggers: [
            { trigger: "ti_1", slug: "LINEAR_ISSUE_CREATED", account: "ca_1", config: {} },
          ],
        } as T;
      return { ok: true, path } as T;
    },
  };
  return { gateway, calls, rows, composio: new ComposioConnections(gateway) };
}

const linear = composioServiceOf("composio:linear")!;

describe("ComposioConnections", () => {
  it("offers the Connector's toolkits that Rome does not connect itself", () => {
    expect(linear).toMatchObject({ toolkit: "linear", offered: true });
    expect(COMPOSIO_SERVICES.find((s) => s.toolkit === "gmail")?.offered).toBe(false);
  });

  it("lists the instance's accounts without Composio's ids", async () => {
    const { composio } = fakeGateway([
      { account: "ca_1", toolkit: "linear", status: "ACTIVE" },
      { account: "ca_2", toolkit: "unknown_toolkit", status: "ACTIVE" },
      { account: "ca_3", toolkit: "hubspot", status: "EXPIRED" },
      // Authorizations that made no account yet are not listed.
      { account: "ca_4", toolkit: "notion", status: "INITIATED" },
      { account: "ca_5", toolkit: "stripe", status: "FAILED" },
    ]);
    expect(await composio.accounts()).toEqual({
      ready: true,
      accounts: [
        { toolkit: "linear", status: "ACTIVE" },
        { toolkit: "hubspot", status: "EXPIRED" },
      ],
    });
  });

  it("says why it cannot list while Rome Cloud is not linked or the gateway is unset", async () => {
    for (const thrown of [
      new RomeCloudUnlinkedError(),
      new ComposioGatewayError(503, "gateway_unconfigured"),
    ]) {
      const composio = new ComposioConnections({
        call: async () => {
          throw thrown;
        },
      });
      expect(await composio.accounts()).toMatchObject({ ready: false });
    }
  });

  it("starts a connection, replacing a broken account, and reuses a working one", async () => {
    const broken = fakeGateway([{ account: "ca_old", toolkit: "linear", status: "EXPIRED" }]);
    expect(await broken.composio.start(linear)).toEqual({
      kind: "redirect",
      url: "https://connect.composio.dev/link/abc",
    });
    expect(broken.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v1/connections",
      "DELETE /v1/connections/ca_old",
      "POST /v1/connections",
    ]);
    expect(broken.calls[2]?.body).toEqual({ toolkit: "linear" });

    const working = fakeGateway([{ account: "ca_1", toolkit: "linear", status: "ACTIVE" }]);
    expect(await working.composio.start(linear)).toEqual({ kind: "existing" });
  });

  it("disconnects every account of a service, one already gone counting as removed", async () => {
    const { composio, rows } = fakeGateway([
      { account: "ca_1", toolkit: "linear", status: "ACTIVE" },
      { account: "ca_2", toolkit: "notion", status: "ACTIVE" },
    ]);
    expect(await composio.disconnect(linear)).toEqual({ deleted: 1 });
    expect(rows.map((row) => row.account)).toEqual(["ca_2"]);
  });

  it("acts as a service's one working account, and refuses none or two", async () => {
    const { composio } = fakeGateway([
      { account: "ca_1", toolkit: "linear", status: "ACTIVE" },
      { account: "ca_2", toolkit: "notion", status: "ACTIVE" },
      { account: "ca_3", toolkit: "notion", status: "ACTIVE" },
      { account: "ca_4", toolkit: "hubspot", status: "EXPIRED" },
    ]);
    expect(await composio.account("linear")).toBe("ca_1");
    await expect(composio.account("notion")).rejects.toMatchObject({ ambiguous: true });
    await expect(composio.account("hubspot")).rejects.toMatchObject({ ambiguous: false });
  });
});

describe("core:composio", () => {
  function action(rows: Row[] = [{ account: "ca_1", toolkit: "linear", status: "ACTIVE" }]) {
    const fake = fakeGateway(rows);
    let registered: Action | undefined;
    registerComposioAction(
      {
        register: (a) => {
          registered = a;
        },
      },
      fake.composio,
    );
    expect(registered?.config.name).toBe(COMPOSIO_ACTION);
    return { run: (args: Record<string, unknown>) => registered!.execute(args), ...fake };
  }

  it("runs a tool as the service's account, never taking an account id from the app", async () => {
    const { run, calls } = action();
    expect(
      await run({ op: "execute", toolkit: "linear", slug: "LINEAR_LIST_ISSUES", arguments: {} }),
    ).toMatchObject({ status: "ok" });
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/v1/tools/LINEAR_LIST_ISSUES/execute",
      body: { account: "ca_1", arguments: {} },
    });
    expect(
      await run({ op: "execute", toolkit: "linear", slug: "X", account: "ca_9" }),
    ).toMatchObject({ status: "error" });
  });

  it("is kept out of agents' catalog", () => {
    let registered: Action | undefined;
    registerComposioAction(
      {
        register: (a) => {
          registered = a;
        },
      },
      fakeGateway().composio,
    );
    expect(registered?.config.visibility).toBe("explicit");
  });

  it("keeps the deposit secret out of the action history, in main and in a worker", () => {
    const registered: Action[] = [];
    const register = (a: Action) => void registered.push(a);
    registerComposioAction({ register }, fakeGateway().composio);
    registerComposioActionProxy({ register }, async () => ({ status: "ok" }));
    for (const a of registered) expect(a.config).toMatchObject({ secretArgs: ["depositSecret"] });
  });

  it("connects a service the Connector offers though Settings does not, such as Notion", async () => {
    const { run, calls } = action([]);
    expect(await run({ op: "connect", toolkit: "notion" })).toMatchObject({
      status: "ok",
      data: { kind: "redirect" },
    });
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { toolkit: "notion" } });
    expect(await run({ op: "connect", toolkit: "not_a_toolkit" })).toMatchObject({
      status: "error",
    });
  });

  it("names a trigger's service only for the service's one working account", async () => {
    for (const rows of [
      [{ account: "ca_1", toolkit: "linear", status: "EXPIRED" }],
      [
        { account: "ca_1", toolkit: "linear", status: "ACTIVE" },
        { account: "ca_2", toolkit: "linear", status: "ACTIVE" },
      ],
    ]) {
      const { run } = action(rows);
      expect(await run({ op: "triggers" })).toMatchObject({
        data: { triggers: [{ trigger: "ti_1", toolkit: null }] },
      });
    }
  });

  it("gives the mailbox on its own", async () => {
    const { run, calls } = action();
    await run({
      op: "mailbox",
      depositUrl: "https://ingest.romeos.io/h/abc.sig/apps/connector/composio",
      depositSecret: "s".repeat(64),
    });
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/v1/connect",
        body: {
          depositUrl: "https://ingest.romeos.io/h/abc.sig/apps/connector/composio",
          depositSecret: "s".repeat(64),
        },
      },
    ]);
  });

  it("names a trigger's service instead of its account", async () => {
    const { run } = action();
    expect(await run({ op: "triggers" })).toEqual({
      status: "ok",
      data: {
        triggers: [
          { trigger: "ti_1", slug: "LINEAR_ISSUE_CREATED", config: {}, toolkit: "linear" },
        ],
      },
    });
  });

  // Rules such as refusing Composio's Notion tools while Rome's own Notion is
  // connected live in the Connector, so no other caller may reach Composio here.
  it("serves the Connector app only", async () => {
    const { run, calls } = action();
    const as = (callerAppId: string | undefined) =>
      actionExecutionContext.run(
        { executionId: "e", rootExecutionId: "e", initiator: "agent", callerAppId },
        () => run({ op: "accounts" }),
      );
    expect(await as(undefined)).toMatchObject({
      status: "error",
      error: expect.stringContaining("Connector app only"),
    });
    expect(await as("other-app")).toMatchObject({ status: "error" });
    expect(calls).toEqual([]);
    expect(await as("connector")).toMatchObject({ status: "ok" });
    // Main handling a worker's call runs in no action; the worker checked it.
    expect(await run({ op: "accounts" })).toMatchObject({ status: "ok" });
  });

  it("hands a worker's call to main only when the Connector app makes it", async () => {
    const forwarded: Record<string, unknown>[] = [];
    let proxy: Action | undefined;
    registerComposioActionProxy(
      {
        register: (a) => {
          proxy = a;
        },
      },
      async (args) => {
        forwarded.push(args);
        return { status: "ok", data: {} };
      },
    );
    const as = (callerAppId: string | undefined) =>
      actionExecutionContext.run(
        { executionId: "e", rootExecutionId: "e", initiator: "agent", callerAppId },
        () => proxy!.execute({ op: "accounts" }),
      );
    expect(await as(undefined)).toMatchObject({ status: "error" });
    expect(await proxy!.execute({ op: "accounts" })).toMatchObject({ status: "error" });
    expect(forwarded).toEqual([]);
    expect(await as("connector")).toMatchObject({ status: "ok" });
    expect(forwarded).toEqual([{ op: "accounts" }]);
  });

  it("gives the mailbox before it arms a trigger", async () => {
    const { run, calls } = action();
    await run({
      op: "subscribe",
      toolkit: "linear",
      slug: "LINEAR_ISSUE_CREATED",
      depositUrl: "https://ingest.romeos.io/h/abc.sig/apps/connector/composio",
      depositSecret: "s".repeat(64),
    });
    expect(calls.slice(-2).map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/connect",
      "POST /v1/triggers",
    ]);
    expect(calls.at(-1)?.body).toEqual({
      slug: "LINEAR_ISSUE_CREATED",
      account: "ca_1",
      config: {},
    });
  });

  it("answers with an error code the Connector can act on", async () => {
    const { run } = action([]);
    const result = await run({ op: "execute", toolkit: "linear", slug: "X" });
    expect(result).toMatchObject({ status: "error" });
    expect((result as { error: string }).error).toMatch(/^composio_not_connected: /);
  });
});
