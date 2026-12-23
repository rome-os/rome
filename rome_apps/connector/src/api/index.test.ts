import type { RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import { fakeCoreComposio } from "../testing/core-composio.js";

const mocks = rs.hoisted(() => ({
  settings: { get: rs.fn(), set: rs.fn(), delete: rs.fn() },
}));

rs.mock("./settings-store.js", () => ({
  SettingsStore: class {
    constructor() {
      return mocks.settings;
    }
  },
}));

import { createApiHandler } from "./index.js";

type Answers = Parameters<typeof fakeCoreComposio>[0];

/** This app's context, reaching Composio through a fake `core:composio`. */
function context(answers: Answers = {}): RomeAppContext & { runAction: ReturnType<typeof rs.fn> } {
  return {
    app: { version: "1.0.0" },
    db: {},
    runAction: rs.fn(fakeCoreComposio(answers)),
    repositories: {
      settings: { get: async () => ({ depositUrl: "https://relay.example/h/mailbox" }) },
    },
    log: { warn: rs.fn(), error: rs.fn(), info: rs.fn() },
  } as unknown as RomeAppContext & { runAction: ReturnType<typeof rs.fn> };
}

function request(path: string, method = "GET", body?: object): RomeAppApiRequest {
  return {
    path: path.split("/"),
    method,
    headers: { host: "rome.test" },
    body: body ? new TextEncoder().encode(JSON.stringify(body)) : undefined,
  } as unknown as RomeAppApiRequest;
}

const accounts =
  (...list: { toolkit: string; status: string }[]) =>
  () => ({
    ready: true,
    accounts: list,
  });

beforeEach(() => {
  rs.resetAllMocks();
});

describe("connector API status", () => {
  it("answers from local state alone", async () => {
    const ctx = context();
    const response = await createApiHandler(ctx).handle(request("status"));
    await expect(response.json()).resolves.toEqual({
      appId: "connector",
      version: "1.0.0",
      relayConfigured: true,
    });
    expect(ctx.runAction).not.toHaveBeenCalled();
  });
});

describe("connector API catalog", () => {
  it("lists the whole catalog and marks the toolkits Rome connects itself", async () => {
    const response = await createApiHandler(context()).handle(request("catalog"));
    const { items } = (await response.json()) as {
      items: {
        slug: string;
        name: string;
        scope: string;
        glyph: string;
        romeManaged: boolean;
        retired?: boolean;
      }[];
    };

    expect(items.find((item) => item.slug === "gmail")).toEqual({
      slug: "gmail",
      name: "Gmail",
      scope: "Reads and sends your email.",
      glyph: "gmail",
      romeManaged: true,
      retired: true,
    });
    expect(
      items
        .filter((item) => item.romeManaged)
        .map((item) => item.slug)
        .sort(),
    ).toEqual(["github", "gmail", "notion", "outlook", "shopify", "slack"]);
    expect(items.filter((item) => !item.romeManaged)).toHaveLength(17);
  });

  it.each([
    "github",
    "slack",
    "shopify",
  ])("refuses to disconnect %s, which Rome manages", async (slug) => {
    const response = await createApiHandler(context()).handle(
      request(`connectors/${slug}`, "DELETE"),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "rome_managed_toolkit" });
  });

  it.each([
    "outlook",
    "gmail",
    "notion",
  ])("disconnects a leftover Composio %s account, which no Rome connection bridges", async (slug) => {
    const response = await createApiHandler(context({ disconnect: () => ({ deleted: 1 }) })).handle(
      request(`connectors/${slug}`, "DELETE"),
    );

    const body = (await response.json().catch(() => ({}))) as { error?: string };
    expect(body.error).not.toBe("rome_managed_toolkit");
  });
});

describe("connector API connections", () => {
  it("lists each service's account under the service's name, never Composio's id", async () => {
    const api = createApiHandler(
      context({ accounts: accounts({ toolkit: "linear", status: "ACTIVE" }) }),
    );
    const response = await api.handle(request("connectors"));
    await expect(response.json()).resolves.toEqual({
      items: [{ id: "linear", toolkitSlug: "linear", status: "ACTIVE" }],
    });
  });

  it("answers 503 while Rome cannot reach Composio", async () => {
    const api = createApiHandler(
      context({
        accounts: () => ({ ready: false, reason: "This Rome is not linked to Rome Cloud." }),
      }),
    );
    const response = await api.handle(request("connectors"));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "composio_unavailable" });
  });

  it("starts a connection with the page the guardian authorizes on", async () => {
    const connect = rs.fn(() => ({ kind: "redirect", url: "https://connect.composio.dev/link/x" }));
    const api = createApiHandler(context({ connect }));
    const response = await api.handle(request("connectors", "POST", { provider: "linear" }));
    await expect(response.json()).resolves.toEqual({
      provider: "linear",
      authorizationUrl: "https://connect.composio.dev/link/x",
    });
    expect(connect).toHaveBeenCalledWith({ op: "connect", toolkit: "linear" });
  });

  it("says a service is connected already instead of starting again", async () => {
    const api = createApiHandler(context({ connect: () => ({ kind: "existing" }) }));
    const response = await api.handle(request("connectors", "POST", { provider: "linear" }));
    await expect(response.json()).resolves.toEqual({ provider: "linear", alreadyConnected: true });
  });

  it("refuses a toolkit outside the catalog before asking Composio", async () => {
    const ctx = context();
    const response = await createApiHandler(ctx).handle(
      request("connectors", "POST", { provider: "twitter" }),
    );
    expect(response.status).toBe(400);
    expect(ctx.runAction).not.toHaveBeenCalled();
  });

  it("disconnects a service", async () => {
    const disconnect = rs.fn(() => ({ deleted: 1 }));
    const api = createApiHandler(context({ disconnect }));
    const response = await api.handle(request("connectors/linear", "DELETE"));
    await expect(response.json()).resolves.toEqual({ ok: true, deleted: 1 });
    expect(disconnect).toHaveBeenCalledWith({ op: "disconnect", toolkit: "linear" });
  });
});

describe("connector API feeds", () => {
  it("lists the armed triggers by service, leaving out one whose service is unknown", async () => {
    const api = createApiHandler(
      context({
        triggers: () => ({
          triggers: [
            {
              trigger: "ti_1",
              slug: "LINEAR_ISSUE_CREATED_TRIGGER",
              toolkit: "linear",
              config: { team_id: "t" },
              updatedAt: "2026-12-21T00:00:00Z",
            },
            { trigger: "ti_2", slug: "GONE", toolkit: null, config: null, updatedAt: "x" },
          ],
        }),
      }),
    );
    const response = await api.handle(request("feeds"));
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          triggerInstanceId: "ti_1",
          provider: "linear",
          eventType: "linear_issue_created_trigger",
          topic: "provider:event:linear.linear_issue_created_trigger",
          config: { team_id: "t" },
          updatedAt: "2026-12-21T00:00:00Z",
        },
      ],
    });
  });

  it("treats deleting a trigger that is gone already as done", async () => {
    const api = createApiHandler(
      context({
        unsubscribe: () => {
          throw new Error("composio_not_found: No such trigger.");
        },
      }),
    );
    const response = await api.handle(request("feeds/ti_1", "DELETE"));
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});

describe("connector API connect card", () => {
  const press = async (event: string, answers: Answers = {}, toolkit = "linear") =>
    createApiHandler(context(answers)).handle(
      request(`connect-card/${event}`, "POST", { toolkit }),
    );

  it("opens Composio's authorization page on Connect, without answering the agent", async () => {
    const response = await press("connect", {
      connect: () => ({ kind: "redirect", url: "https://connect.composio.dev/link/x" }),
    });
    await expect(response.json()).resolves.toEqual({ open: "https://connect.composio.dev/link/x" });
  });

  it("answers the agent on Connect when the toolkit is connected already", async () => {
    const response = await press("connect", { connect: () => ({ kind: "existing" }) });
    await expect(response.json()).resolves.toEqual({
      answer: { toolkit: "linear", status: "connected" },
    });
  });

  it("answers the agent on Check only once the toolkit is connected", async () => {
    const pending = await press("check", {
      accounts: accounts({ toolkit: "linear", status: "INITIATED" }),
    });
    await expect(pending.json()).resolves.toEqual({ ok: true });
    const done = await press("check", {
      accounts: accounts({ toolkit: "linear", status: "ACTIVE" }),
    });
    await expect(done.json()).resolves.toEqual({
      answer: { toolkit: "linear", status: "connected" },
    });
  });

  it("answers that the guardian declined on Dismiss", async () => {
    await expect((await press("dismiss")).json()).resolves.toEqual({
      answer: { toolkit: "linear", dismissed: true },
    });
  });

  it("refuses a Rome-managed toolkit, so the card cannot start a second connection", async () => {
    const connect = rs.fn();
    const response = await press("connect", { connect }, "github");
    expect(response.status).toBe(409);
    expect(connect).not.toHaveBeenCalled();
  });

  it("says on the card whether the toolkit is connected yet", async () => {
    const response = await createApiHandler(context({ accounts: accounts() })).handle(
      request("connect-card/linear"),
    );
    await expect(response.json()).resolves.toEqual({
      note: expect.stringContaining("isn't connected yet"),
    });
  });
});
