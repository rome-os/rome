import { describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../../apps/actions/types.js";
import type { ConnectionState } from "../types.js";
import { OUTLOOK_WATCH_ACTION, type OutlookWatch, registerOutlookWatchAction } from "./watch.js";

const GATEWAY = "https://microsoft.gateway.test";
const MAILBOX = "https://relay.test/h/mailbox.signature";
const SECRET = "s".repeat(64);
const MAILBOX_ID = "6f0e4a2b-8c1d-4e5f-9a0b-1c2d3e4f5a6b";
const WATCHED = {
  ok: true,
  mailboxId: MAILBOX_ID,
  emailAddress: "mei@contoso.com",
  subscriptionId: "sub-1",
  clientState: `v1.${MAILBOX_ID}.mac`,
  notificationUrl: "https://microsoft.gateway.test/microsoft/notify?key=k1",
  expirationDateTime: "2026-12-18T21:00:00.000Z",
};
const KEPT: OutlookWatch = {
  mailboxId: MAILBOX_ID,
  emailAddress: "mei@contoso.com",
  depositUrl: MAILBOX,
  depositSecret: SECRET,
  subscriptionId: "sub-1",
  clientState: `v1.${MAILBOX_ID}.mac`,
  notificationUrl: "https://microsoft.gateway.test/microsoft/notify?key=k1",
};

function setup(
  options: {
    state?: ConnectionState | null;
    connections?: number;
    scopes?: readonly string[];
    answer?: unknown;
    kept?: OutlookWatch[];
    bearer?: string | null;
  } = {},
) {
  let action: Action | undefined;
  let kept: OutlookWatch[] = options.kept ?? [];
  const invoke = rs.fn(async (call: { operation: string; input: Record<string, unknown> }) => {
    if (options.answer instanceof Error) throw options.answer;
    if (options.answer !== undefined) return options.answer;
    const {
      subscriptionId: _s,
      clientState: _c,
      notificationUrl: _n,
      expirationDateTime: _e,
      ...checked
    } = WATCHED;
    return call.input.dryRun ? checked : WATCHED;
  });
  const fetchImpl = rs.fn(async (_url: URL, _init?: RequestInit) =>
    Response.json({ removed: true }),
  );
  const state = options.state === undefined ? "working" : options.state;
  const connection = { id: "microsoft-1", state: () => state, act: { invoke } };
  const { renew } = registerOutlookWatchAction(
    { register: (registered) => void (action = registered) },
    {
      find: (kind) =>
        (kind === "microsoft" ? Array(options.connections ?? 1).fill(connection) : []) as never,
      grantOf: async () =>
        ({
          profile: { scopes: options.scopes ?? ["User.Read", "Mail.Read", "Mail.Send"] },
        }) as never,
    },
    {
      gatewayUrl: GATEWAY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      bearer: async () => (options.bearer === undefined ? "instance-jwt" : options.bearer),
      watches: {
        get: async () => kept,
        set: async (watches) => {
          kept = watches;
        },
      },
    },
  );
  const run = (args: Record<string, unknown>) =>
    action!.execute(args, {} as never) as Promise<{
      status: string;
      error?: string;
      data?: Record<string, unknown>;
    }>;
  return {
    run,
    invoke,
    fetchImpl,
    renew,
    kept: () => kept,
    name: action!.config.name,
    config: action!.config,
  };
}

describe(OUTLOOK_WATCH_ACTION, () => {
  it("keeps the deposit secret out of the action history", () => {
    expect(setup().config).toMatchObject({ secretArgs: ["depositSecret"] });
  });

  it("watches the mailbox through the connection's Actor, and keeps the watch and its subscription to renew", async () => {
    const { run, invoke, kept, name } = setup();
    expect(name).toBe("core:outlook_watch");
    const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    const { ok: _ok, ...data } = WATCHED;
    expect(result).toEqual({ status: "ok", data: { ...data, connectionId: "microsoft-1" } });
    expect(invoke).toHaveBeenCalledWith({
      operation: "watch",
      input: {
        gatewayUrl: GATEWAY,
        instanceToken: "instance-jwt",
        depositUrl: MAILBOX,
        depositSecret: SECRET,
      },
    });
    expect(kept()).toEqual([KEPT]);
  });

  it("renews the kept subscription on the next watch", async () => {
    const { run, invoke } = setup({ kept: [KEPT] });
    await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect(invoke.mock.calls[0][0].input).toMatchObject({
      subscriptionId: "sub-1",
      clientState: `v1.${MAILBOX_ID}.mac`,
      notificationUrl: "https://microsoft.gateway.test/microsoft/notify?key=k1",
    });
  });

  it("accepts Graph scopes with the resource prefix", async () => {
    const { run } = setup({ scopes: ["https://graph.microsoft.com/Mail.Read"] });
    expect((await run({ depositUrl: MAILBOX, depositSecret: SECRET })).status).toBe("ok");
  });

  it("only checks on a dry run, and says whether the mailbox is already watched", async () => {
    const { run, invoke, kept } = setup();
    const first = await run({ dryRun: true });
    expect(first.data).toMatchObject({ mailboxId: MAILBOX_ID, watching: false });
    expect(invoke.mock.calls[0][0].input).toEqual({
      gatewayUrl: GATEWAY,
      instanceToken: "instance-jwt",
      dryRun: true,
    });
    expect(kept()).toEqual([]);
    await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect((await run({ dryRun: true })).data).toMatchObject({ watching: true });
  });

  it("says what is missing before it asks anyone", async () => {
    for (const [options, error] of [
      [{ state: null }, /^outlook_not_connected:/],
      [{ connections: 0 }, /^outlook_not_connected:/],
      [{ state: "broken" as ConnectionState }, /^outlook_connection_broken:/],
      [{ connections: 2 }, /^outlook_connection_broken:/],
      [
        { scopes: ["User.Read", "Mail.Send"] },
        /^outlook_not_connected: Outlook is connected without read permission/,
      ],
      [{ bearer: null }, /^outlook_watch_unavailable: This Rome is not linked/],
    ] as const) {
      const { run, invoke } = setup(options);
      const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
      expect(result.status).toBe("error");
      expect(result.error).toMatch(error);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it("turns the gateway's and Graph's refusals into words an agent can act on", async () => {
    for (const [body, status, error] of [
      [{ error: "bad_user_token" }, 401, /^outlook_connection_broken:/],
      [{ error: "gateway_unconfigured" }, 503, /has not set up Outlook notifications yet/],
      [{ error: "invalid_token" }, 401, /did not accept this Rome/],
      [{ error: "graph_subscription_refused" }, 403, /Microsoft Graph refused to notify/],
      [null, 502, /answered 502/],
    ] as const) {
      const { run, kept } = setup({ answer: { ok: false, status, body } });
      const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
      expect(result.error).toMatch(error);
      expect(kept()).toEqual([]);
    }
    const thrown = setup({ answer: new Error("network") });
    expect((await thrown.run({ dryRun: true })).error).toMatch(/^outlook_watch_unavailable:/);
  });

  it("refuses a watch without the mailbox to deposit in", async () => {
    const { run } = setup();
    expect((await run({ depositUrl: MAILBOX })).status).toBe("error");
  });

  it("stops at the gateway only, leaving the shared subscription to lapse", async () => {
    const { run, invoke, fetchImpl, kept: after } = setup({ kept: [KEPT] });
    expect(await run({ stop: true })).toEqual({
      status: "ok",
      data: { stopped: ["mei@contoso.com"] },
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${GATEWAY}/v1/watch`);
    expect(init?.method).toBe("DELETE");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer instance-jwt");
    expect(JSON.parse(String(init?.body))).toEqual({ mailboxId: MAILBOX_ID });
    expect(invoke).not.toHaveBeenCalled();
    expect(after()).toEqual([]);
  });

  it("stops the former mailbox when the connection now reads another", async () => {
    const {
      run,
      fetchImpl,
      kept: after,
    } = setup({
      kept: [{ ...KEPT, mailboxId: "0003bffd", emailAddress: "old@outlook.com" }],
    });
    await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      mailboxId: "0003bffd",
    });
    expect(after().map((w) => w.mailboxId)).toEqual([MAILBOX_ID]);
  });

  it("renews the kept watch on request, as when Graph asks for it", async () => {
    const { run, invoke } = setup({ kept: [KEPT] });
    expect((await run({ renew: true })).status).toBe("ok");
    expect(invoke.mock.calls[0][0].input).toMatchObject({
      depositUrl: MAILBOX,
      depositSecret: SECRET,
      subscriptionId: "sub-1",
    });
    const none = setup();
    expect((await none.run({ renew: true })).error).toMatch(/watches no Outlook mailbox/);
  });

  describe("renew", () => {
    it("sends the kept watch again", async () => {
      const { renew, invoke, kept: after } = setup({ kept: [KEPT] });
      await renew();
      expect(invoke.mock.calls[0][0].input).toMatchObject({
        depositUrl: MAILBOX,
        depositSecret: SECRET,
      });
      expect(after()).toEqual([KEPT]);
    });

    it("does nothing without a kept watch", async () => {
      const { renew, invoke, fetchImpl } = setup();
      await renew();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("stops at the gateway and forgets the watch once Outlook is disconnected", async () => {
      const { renew, fetchImpl, kept: after } = setup({ kept: [KEPT], connections: 0 });
      await renew();
      expect(new URL(String(fetchImpl.mock.calls[0][0])).pathname).toBe("/v1/watch");
      expect(after()).toEqual([]);
    });

    it("keeps the watch of a broken connection for when it is reconnected", async () => {
      const {
        renew,
        invoke,
        fetchImpl,
        kept: after,
      } = setup({
        kept: [KEPT],
        state: "broken",
      });
      await renew();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(after()).toEqual([KEPT]);
    });

    it("keeps the watch when a renewal fails, to try again next time", async () => {
      const { renew, kept: after } = setup({
        kept: [KEPT],
        answer: { ok: false, status: 503, body: { error: "graph_unavailable" } },
      });
      await renew();
      expect(after()).toEqual([KEPT]);
    });
  });
});
