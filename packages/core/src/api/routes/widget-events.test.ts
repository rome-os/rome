import { getRequestListener } from "@hono/node-server";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import type { Devices } from "../../devices/devices.js";
import { createDevices } from "../../devices/index.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import type { SetupStartOutcome } from "../../connections/setup/start.js";
import { refusal, type SetupStartRequest, widgetEventRoutes } from "./widget-events.js";
import { deviceConnectCardUi } from "../../device-abilities/connect-card.js";
import { commitCreditCardUi, type CommitCreditCardPort } from "../../commit-credit/card.js";

// Rome's web server replaces the global `Response`, and does so here too.
beforeAll(() => void getRequestListener(() => new Response()));

const button = (id: string, name: string, context?: unknown) => ({
  id,
  component: "Button",
  child: `${id}-label`,
  action: { event: { name, ...(context ? { context } : {}) } },
});

const mealWidget = (toolUseId: string, appId: string, event: string) => ({
  type: "widget",
  toolUseId,
  appId,
  text: "Today",
  ui: {
    components: [{ id: "root", component: "Column", children: ["press"] }, button("press", event)],
  },
});

const question = {
  type: "pending_interaction",
  toolUseId: "q1",
  appId: "core",
  render: {
    kind: "inline",
    componentId: "question-card",
    builtin: true,
    ui: {
      components: [
        { id: "root", component: "Column", children: ["send", "dismiss"] },
        button("send", "rome:answer", { answers: { path: "/answers" } }),
        button("dismiss", "rome:dismiss"),
      ],
    },
  },
};

interface Row {
  inputState?: string;
  chatId: string;
  content: unknown[];
}

/** The route with its messages, its chats, and a caller. */
function setup(
  rows: Record<string, Row>,
  caller: string | null = "guardian",
  appReply: unknown = { ok: true },
  connections: unknown[] = [],
  devices?: Pick<Devices, "tools" | "list">,
  storedDevice: string | null = null,
  setupState: SetupStartOutcome = {
    status: "started",
    started: {
      cid: "cid-1",
      reattached: false,
      state: { status: "awaiting-redirect", url: "https://cloud.example/authorize?state=s1" },
    },
  },
  commitCredit?: CommitCreditCardPort,
) {
  const setups: SetupStartRequest[] = [];
  const forwarded: {
    url: string;
    body: unknown;
    cookie: string | null;
    device?: string | null;
  }[] = [];
  const app = widgetEventRoutes({
    webchatRepo: {
      askingDeviceOf: async () => storedDevice,
      widgetMessage: async (id) =>
        rows[id] ? { chatId: rows[id].chatId, content: JSON.stringify(rows[id].content) } : null,
      getMessages: (async (chatId: string) =>
        Object.entries(rows)
          .filter(([, row]) => row.chatId === chatId)
          .map(([id, row]) => ({
            id,
            inputState: row.inputState,
            role: row.content.some(
              (part) => (part as { type?: string }).type === "interaction_result",
            )
              ? "user"
              : "assistant",
            content: JSON.stringify(row.content),
          }))) as never,
      getSession: (async (id: string) =>
        id === "private"
          ? { id, agentName: "core:concierge", ownerKey: "guardian", triggerKind: null }
          : { id, agentName: null, ownerKey: null, triggerKind: null }) as never,
    },
    ...(commitCredit ? { commitCredit } : {}),
    ...(devices ? { devices } : {}),
    callerOwner: async () => caller,
    callerEmail: async () => (caller?.startsWith("visitor:") ? "member@example.test" : undefined),
    startSetup: async (request) => {
      setups.push(request);
      return setupState;
    },
    forward: async (request) => {
      if (request.method === "GET" && new URL(request.url).pathname === "/api/connections") {
        return Response.json({ connections });
      }
      forwarded.push({
        url: new URL(request.url).pathname,
        body: await request.json(),
        cookie: request.headers.get("cookie"),
        ...(request.headers.has("x-rome-device")
          ? { device: request.headers.get("x-rome-device") }
          : {}),
      });
      return Response.json(
        new URL(request.url).pathname.startsWith("/api/apps/") ? appReply : { ok: true },
      );
    },
  });
  const fire = (widgetId: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/chat/widgets/${widgetId}/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "rome_session=x",
        // As a browser on this instance's own page sends it.
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { fire, forwarded, setups };
}

describe("an event on a widget", () => {
  it("calls the widget's app with the event's context, as the caller", async () => {
    const { fire, forwarded } = setup({
      m1: { chatId: "c1", content: [mealWidget("w1", "@alice/meals", "water")] },
    });
    const res = await fire("m1", { name: "water", context: { cups: 1 } });
    expect(res.status).toBe(200);
    expect(forwarded).toEqual([
      { url: "/api/apps/%40alice%2Fmeals/water", body: { cups: 1 }, cookie: "rome_session=x" },
    ]);
  });

  it("answers the agent waiting on the widget as a turn in its chat", async () => {
    const { fire, forwarded } = setup({ m2: { chatId: "c1", content: [question] } });
    await fire("m2", {
      name: "rome:answer",
      context: { answers: [{ values: ["Warm"], text: "" }] },
      turn: { reasoningEffort: "high" },
    });
    expect(forwarded).toEqual([
      {
        url: "/api/chat/sessions/c1/turns",
        body: {
          reasoningEffort: "high",
          parts: [
            {
              type: "interaction_result",
              toolUseId: "q1",
              messageId: "m2",
              output: { answers: [{ values: ["Warm"], text: "" }] },
            },
          ],
        },
        cookie: "rome_session=x",
      },
    ]);
  });

  it.each([
    "cancelled",
    "queued",
    "submitted",
    "accepted",
    "consumed",
  ])("handles a widget retry after a %s answer", async (inputState) => {
    const card = structuredClone(question);
    card.render.ui.components = [
      { id: "root", component: "Column", children: ["send"] },
      button("send", "send", { answers: { path: "/answers" } }),
    ];
    const { fire, forwarded } = setup({
      m3: { chatId: "c1", content: [card] },
      m4: {
        chatId: "c1",
        inputState,
        content: [{ type: "interaction_result", toolUseId: "q1", messageId: "m3", output: {} }],
      },
    });
    const res = await fire("m3", {
      name: "send",
      context: { answers: [{ values: ["Warm"], text: "" }] },
    });
    expect(res.status).toBe(inputState === "cancelled" ? 200 : 400);
    expect(forwarded).toHaveLength(inputState === "cancelled" ? 1 : 0);
  });

  it("handles the question card's own send and dismiss in core", async () => {
    const card = structuredClone(question);
    card.render.ui.components = [
      { id: "root", component: "Column", children: ["send", "dismiss"] },
      button("send", "send", { answers: { path: "/answers" } }),
      button("dismiss", "dismiss"),
    ];
    const { fire, forwarded } = setup({ m3: { chatId: "c1", content: [card] } });
    await fire("m3", { name: "send", context: { answers: [{ values: ["Warm"], text: "" }] } });
    await fire("m3", { name: "dismiss" });
    expect(forwarded.map((f) => f.body)).toEqual([
      {
        parts: [
          {
            type: "interaction_result",
            toolUseId: "q1",
            messageId: "m3",
            output: { answers: [{ values: ["Warm"], text: "" }] },
          },
        ],
      },
      {
        parts: [
          {
            type: "interaction_result",
            toolUseId: "q1",
            messageId: "m3",
            output: { dismissed: true },
          },
        ],
      },
    ]);
  });

  it("sends an app widget's event named send to the app, not to the agent", async () => {
    const { fire, forwarded } = setup({
      m1: { chatId: "c1", content: [mealWidget("w1", "notes", "send")] },
    });
    await fire("m1", { name: "send", context: { to: "team" } });
    expect(forwarded.map((f) => f.url)).toEqual(["/api/apps/notes/send"]);
  });

  it("answers the agent waiting on an app's widget with the app's reply, labelled as the app's", async () => {
    const connect = {
      type: "pending_interaction",
      toolUseId: "tu-connect",
      appId: "connector",
      render: {
        kind: "inline",
        ui: {
          components: [{ id: "root", component: "Column", children: [] }, button("check", "check")],
        },
      },
    };
    const { fire, forwarded } = setup({ m4: { chatId: "c1", content: [connect] } }, "guardian", {
      answer: { toolkit: "gmail", status: "connected" },
    });
    const res = await fire("m4", { name: "check", context: { toolkit: "gmail" } });
    expect(await res.json()).toMatchObject({ answered: true });
    expect(forwarded.map((f) => [f.url, f.body])).toEqual([
      ["/api/apps/connector/check", { toolkit: "gmail" }],
      [
        "/api/chat/sessions/c1/turns",
        {
          parts: [
            {
              type: "interaction_result",
              toolUseId: "tu-connect",
              messageId: "m4",
              output: { from: "connector", value: { toolkit: "gmail", status: "connected" } },
            },
          ],
        },
      ],
    ]);
  });

  it("leaves the agent waiting when the app's reply does not answer", async () => {
    const connect = {
      type: "pending_interaction",
      toolUseId: "tu-connect",
      appId: "connector",
      render: {
        kind: "inline",
        ui: {
          components: [
            { id: "root", component: "Column", children: [] },
            button("connect", "connect"),
          ],
        },
      },
    };
    const { fire, forwarded } = setup({ m5: { chatId: "c1", content: [connect] } }, "guardian", {
      open: "https://auth.example.com/authorize",
    });
    const res = await fire("m5", { name: "connect" });
    expect(await res.json()).toEqual({ open: "https://auth.example.com/authorize" });
    expect(forwarded.map((f) => f.url)).toEqual(["/api/apps/connector/connect"]);
  });

  it("writes what the client reads itself, never a field of the app's own", async () => {
    const connect = {
      type: "pending_interaction",
      toolUseId: "tu-connect",
      appId: "connector",
      render: {
        kind: "inline",
        ui: {
          components: [
            { id: "root", component: "Column", children: [] },
            button("connect", "connect"),
          ],
        },
      },
    };
    const said = async (reply: unknown) => {
      const { fire, forwarded } = setup(
        { m6: { chatId: "c1", content: [connect] } },
        "guardian",
        reply,
      );
      const res = await fire("m6", { name: "connect" });
      return { body: await res.json(), forwarded: forwarded.map((f) => f.url) };
    };
    // The app says it answered, but gave no answer: the agent still waits.
    expect(await said({ answered: true, extra: 1 })).toEqual({
      body: {},
      forwarded: ["/api/apps/connector/connect"],
    });
    // A link opens only when it is https or a page of this instance.
    expect((await said({ open: "http://evil.example/x" })).body).toEqual({});
    expect((await said({ open: "javascript:alert(1)" })).body).toEqual({});
    expect((await said({ open: "/settings/connections" })).body).toEqual({
      open: "http://localhost/settings/connections",
    });
  });

  it("reads an app's answer that declines as a dismissal, and passes on why an app refused", async () => {
    const connect = {
      type: "pending_interaction",
      toolUseId: "tu-connect",
      appId: "connector",
      render: {
        kind: "inline",
        ui: {
          components: [
            { id: "root", component: "Column", children: [] },
            button("dismiss", "connect-card/dismiss"),
            button("connect", "connect-card/connect"),
          ],
        },
      },
    };
    const declined = setup({ m7: { chatId: "c1", content: [connect] } }, "guardian", {
      answer: { toolkit: "notion", dismissed: true },
    });
    await declined.fire("m7", { name: "connect-card/dismiss" });
    expect(declined.forwarded[1]?.body).toMatchObject({
      parts: [
        {
          output: {
            dismissed: true,
            from: "connector",
            value: { toolkit: "notion", dismissed: true },
          },
        },
      ],
    });

    const app = widgetEventRoutes({
      webchatRepo: {
        askingDeviceOf: async () => null,
        widgetMessage: async () => ({ chatId: "c1", content: JSON.stringify([connect]) }),
        getMessages: (async () => [
          { id: "m7", role: "assistant", content: JSON.stringify([connect]) },
        ]) as never,
        getSession: (async (id: string) => ({ id, ownerKey: null })) as never,
      },
      callerOwner: async () => "guardian",
      forward: async () =>
        Response.json(
          { error: "no_api_key", message: "Log in to Composio first" },
          { status: 409 },
        ),
    });
    const res = await app.request("/chat/widgets/m7/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "connect-card/connect" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Log in to Composio first" });
  });

  it("refuses an event on a card that was already answered, without calling its app", async () => {
    const connect = {
      type: "pending_interaction",
      toolUseId: "tu-connect",
      appId: "connector",
      render: {
        kind: "inline",
        ui: {
          components: [
            { id: "root", component: "Column", children: [] },
            button("connect", "connect"),
          ],
        },
      },
    };
    const { fire, forwarded } = setup({
      m9: { chatId: "c1", content: [connect] },
      r9: {
        chatId: "c1",
        content: [
          { type: "interaction_result", toolUseId: "tu-connect", messageId: "m9", output: {} },
        ],
      },
    });
    const res = await fire("m9", { name: "connect" });
    expect(res.status).toBe(400);
    expect(forwarded).toEqual([]);
  });

  it("dismisses with the output every dismissal has", async () => {
    const { fire, forwarded } = setup({ m2: { chatId: "c1", content: [question] } });
    await fire("m2", { name: "rome:dismiss", context: { ignored: true } });
    expect(forwarded[0]?.body).toEqual({
      parts: [
        {
          type: "interaction_result",
          toolUseId: "q1",
          messageId: "m2",
          output: { dismissed: true },
        },
      ],
    });
  });

  it("refuses an event the widget does not declare", async () => {
    const { fire, forwarded } = setup({
      m1: { chatId: "c1", content: [mealWidget("w1", "meals", "water")] },
    });
    expect((await fire("m1", { name: "settings" })).status).toBe(400);
    expect((await fire("m1", { name: "rome:answer" })).status).toBe(400);
    expect(forwarded).toEqual([]);
  });

  it("answers the agent only on a widget it waits on", async () => {
    const widget = mealWidget("w1", "meals", "water");
    widget.ui.components.push(button("send", "rome:answer"));
    const { fire, forwarded } = setup({ m1: { chatId: "c1", content: [widget] } });
    expect((await fire("m1", { name: "rome:answer" })).status).toBe(400);
    expect(forwarded).toEqual([]);
  });

  it("reaches only the widget pressed, whatever tool-use ids the provider reuses", async () => {
    const { fire, forwarded } = setup({
      older: { chatId: "c1", content: [mealWidget("item_0", "todos", "delete")] },
      newer: { chatId: "c1", content: [mealWidget("item_0", "notes", "delete")] },
    });
    await fire("older", { name: "delete" });
    expect(forwarded.map((f) => f.url)).toEqual(["/api/apps/todos/delete"]);
  });

  it("is any member's to fire, in a Concierge chat someone else owns", async () => {
    const { fire, forwarded } = setup(
      { m1: { chatId: "private", content: [mealWidget("w1", "meals", "water")] } },
      "visitor:someone",
    );
    expect((await fire("m1", { name: "water" })).status).toBe(200);
    expect(forwarded.map((f) => f.url)).toEqual(["/api/apps/meals/water"]);
  });

  it("is not found when the message holds no widget, or more than one part", async () => {
    const { fire } = setup({
      text: { chatId: "c1", content: [{ type: "text", content: "hi" }] },
      two: {
        chatId: "c1",
        content: [mealWidget("w1", "meals", "water"), { type: "text", content: "hi" }],
      },
    });
    expect((await fire("text", { name: "water" })).status).toBe(404);
    expect((await fire("two", { name: "water" })).status).toBe(404);
    expect((await fire("missing", { name: "water" })).status).toBe(404);
  });
});

describe("an event on a widget, over the dashboard's own storage", () => {
  it("finds a widget stored in a dashboard chat by the id clients know it by", async () => {
    const { createTestDb } = await import("../../test/helpers.js");
    const { TurnLinks } = await import("../../sessions/turn-links.js");
    const { ChatsWebChatRepository } = await import("../../webchat/chats-webchat-repository.js");
    const testDb = createTestDb();
    try {
      const repo = new ChatsWebChatRepository(testDb.db, { links: new TurnLinks(testDb.db) });
      await repo.createSession("chat-1", "Meals");
      const stored = await repo.addBackendMessage("chat-1", "turn-1", [
        mealWidget("item_0", "meals", "water") as never,
      ]);
      // A dashboard chat's lines live in Chats' tables, not the session's own.
      const { romeAgentMessages } = await import("../../db/schema.js");
      expect(testDb.db.select().from(romeAgentMessages).all()).toEqual([]);
      expect((await repo.getMessages("chat-1")).map((m) => m.id)).toContain(stored.id);
      const forwarded: string[] = [];
      const app = widgetEventRoutes({
        webchatRepo: repo,
        callerOwner: async () => "guardian",
        forward: async (request) => {
          forwarded.push(new URL(request.url).pathname);
          return Response.json({ ok: true });
        },
      });
      const res = await app.request(`/chat/widgets/${stored.id}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "water", context: {} }),
      });
      expect(res.status).toBe(200);
      expect(forwarded).toEqual(["/api/apps/meals/water"]);
      await expect(
        repo.addBackendMessage("chat-1", "turn-1", [
          mealWidget("item_1", "meals", "water") as never,
          { type: "text", content: "and words" } as never,
        ]),
      ).rejects.toThrow();
    } finally {
      testDb.close();
    }
  });

  it("finds no widget by a key two dashboard chats share, so no chat is checked for another's widget", async () => {
    const { createTestDb } = await import("../../test/helpers.js");
    const { TurnLinks } = await import("../../sessions/turn-links.js");
    const { ChatsWebChatRepository } = await import("../../webchat/chats-webchat-repository.js");
    const testDb = createTestDb();
    try {
      const repo = new ChatsWebChatRepository(testDb.db, { links: new TurnLinks(testDb.db) });
      await repo.createSession("chat-1", "Mine");
      await repo.createSession("chat-2", "Theirs");
      const widget = JSON.stringify([mealWidget("item_0", "meals", "water")]);
      await repo.addMessage("dup", "chat-1", "assistant", widget);
      await repo.addMessage("dup", "chat-2", "assistant", widget);
      expect(await repo.widgetMessage("dup")).toBeNull();
    } finally {
      testDb.close();
    }
  });
});

describe("an event on the connect card core owns", () => {
  const connectCard = {
    type: "pending_interaction",
    toolUseId: "k1",
    appId: "core",
    render: {
      kind: "inline",
      componentId: "connect-card",
      ui: {
        components: [
          { id: "root", component: "Column", children: ["connect", "check", "dismiss"] },
          button("connect", "connect", { kind: "github" }),
          button("check", "check", { kind: "github" }),
          button("dismiss", "dismiss", { kind: "github" }),
        ],
      },
    },
  };
  const github = (state: string | null, connect: unknown, id: string | null = null) => [
    { id, connectionKind: "github", grants: { user: "unauthorized" }, state, connect },
  ];
  const link = {
    url: "/api/oauth/github/start",
    available: true,
    unavailableReason: null,
  };
  const redirect = (url: string): SetupStartOutcome => ({
    status: "started",
    started: { cid: "cid-1", reattached: false, state: { status: "awaiting-redirect", url } },
  });

  it("starts the setup the Connections page's Connect starts, and opens its authorization page", async () => {
    const { fire, forwarded, setups } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
    );
    const res = await fire("m", { name: "connect", context: { kind: "github" } });
    expect(await res.json()).toEqual({ open: "https://cloud.example/authorize?state=s1" });
    // The setup names the chat the card is in, which Rome tells once it connects.
    expect(setups).toEqual([{ idOrKind: "github", grant: "user", force: false, fromChat: "c1" }]);
    expect(forwarded).toEqual([]);
  });

  it("carries the page's own origin into the setup, for the OAuth return", async () => {
    const { fire, setups } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
    );
    const body = { name: "connect", context: { kind: "github" } };
    await fire(
      "m",
      { ...body, returnOrigin: "http://127.0.0.1:4141" },
      { origin: "http://127.0.0.1:4141" },
    );
    // An origin other than the one the browser sent is not kept.
    await fire(
      "m",
      { ...body, returnOrigin: "https://elsewhere.example" },
      { origin: "http://127.0.0.1:4141" },
    );
    expect(setups).toEqual([
      {
        idOrKind: "github",
        grant: "user",
        force: false,
        returnOrigin: "http://127.0.0.1:4141",
        fromChat: "c1",
      },
      { idOrKind: "github", grant: "user", force: false, fromChat: "c1" },
    ]);
  });

  it("starts no setup for a Connect from another site, as the setup route refuses one", async () => {
    const { fire, setups } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
    );
    const res = await fire(
      "m",
      { name: "connect", context: { kind: "github" } },
      { "sec-fetch-site": "same-site" },
    );
    expect(res.status).toBe(403);
    expect(setups).toEqual([]);
  });

  it("starts afresh into a broken connection, as the page's Reconnect does", async () => {
    const { fire, setups } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github("broken", link, "conn-1"),
    );
    await fire("m", { name: "connect", context: { kind: "github" } });
    expect(setups).toEqual([{ idOrKind: "conn-1", grant: "user", force: true, fromChat: "c1" }]);
  });

  it("opens Shopify's install page, as the page does, and starts no setup", async () => {
    const install = {
      url: "https://apps.shopify.com/rome",
      available: true,
      unavailableReason: null,
    };
    const { fire, setups } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      [
        {
          id: null,
          connectionKind: "shopify",
          grants: { store: "unauthorized" },
          state: null,
          connect: install,
        },
      ],
    );
    const res = await fire("m", { name: "connect", context: { kind: "shopify" } });
    expect(await res.json()).toEqual({ open: "https://apps.shopify.com/rome" });
    expect(setups).toEqual([]);
  });

  it("refuses Connect with the setup's reason when it does not start", async () => {
    const { fire } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
      undefined,
      null,
      { status: "refused", code: 404, error: "No setup for this grant." },
    );
    const res = await fire("m", { name: "connect", context: { kind: "github" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "No setup for this grant." });
  });

  it("turns a link to a dashboard page into a link on the caller's origin", async () => {
    const { fire } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
      undefined,
      null,
      redirect("/settings/connections"),
    );
    const res = await fire("m", { name: "connect", context: { kind: "github" } });
    expect(await res.json()).toEqual({ open: "http://localhost/settings/connections" });
  });

  it("joins a dashboard page to the address the guardian reached Rome at, behind a proxy", async () => {
    const { fire } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, link),
      undefined,
      null,
      redirect("/settings/connections"),
    );
    const res = await fire(
      "m",
      { name: "connect", context: { kind: "github" } },
      { "x-forwarded-host": "rome.example.com", "x-forwarded-proto": "https" },
    );
    expect(await res.json()).toEqual({ open: "https://rome.example.com/settings/connections" });
  });

  it("refuses Connect with the reason when the kind can't be connected here", async () => {
    const { fire } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github(null, { url: null, available: false, unavailableReason: "Rome Cloud is not set up." }),
    );
    const res = await fire("m", { name: "connect", context: { kind: "github" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Rome Cloud is not set up." });
  });

  it("answers the agent on Check only once the connection is working", async () => {
    const notYet = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github("broken", link),
    );
    expect(
      await (await notYet.fire("m", { name: "check", context: { kind: "github" } })).json(),
    ).toEqual({ error: "github isn't connected yet. Finish authorizing, then try again." });
    expect(notYet.forwarded).toEqual([]);

    const working = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      github("working", link),
    );
    const res = await working.fire("m", { name: "check", context: { kind: "github" } });
    expect(await res.json()).toMatchObject({ answered: true });
    expect(working.forwarded[0]?.body).toMatchObject({
      parts: [{ toolUseId: "k1", output: { kind: "github", status: "connected" } }],
    });
  });

  it("connects again the account that needs it, though another of the kind works", async () => {
    const [broken] = github("broken", link)!;
    const [working] = github("working", link)!;
    const { fire, setups, forwarded } = setup(
      { m: { chatId: "c1", content: [connectCard] } },
      "guardian",
      undefined,
      [working!, { ...broken!, id: "second" }],
    );
    const check = await fire("m", { name: "check", context: { kind: "github" } });
    expect(await check.json()).toEqual({
      error:
        "One github account still needs reconnecting. Sign in to that account, then try again.",
    });
    expect(forwarded).toEqual([]);
    await fire("m", { name: "connect", context: { kind: "github" } });
    expect(setups).toMatchObject([{ idOrKind: "second", force: true }]);
  });

  it("answers that the guardian declined on Dismiss", async () => {
    const { fire, forwarded } = setup({ m: { chatId: "c1", content: [connectCard] } });
    await fire("m", { name: "dismiss", context: { kind: "github" } });
    expect(forwarded[0]?.body).toMatchObject({
      parts: [{ output: { kind: "github", dismissed: true } }],
    });
  });
});

describe("an event on the connect card for a device kind", () => {
  const context = { kind: "apple_health", device: true };
  const deviceCard = {
    type: "pending_interaction",
    toolUseId: "k2",
    appId: "core",
    render: {
      kind: "inline",
      componentId: "connect-card",
      props: { kind: "apple_health", label: "Apple Health", device: true },
      // The card core draws, which has no button for check: the device's app
      // sends it once its flow ends.
      ui: deviceConnectCardUi("apple_health", { title: "Apple Health" }),
    },
  };
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  /** Phones that reported Apple Health, on or off, by id. */
  const phones = (health: Record<string, "on" | "off">) => {
    const devices = createDevices({ db: testDb.db, turnOffSyncedData: () => {} });
    for (const [device, state] of Object.entries(health)) {
      const tool = { name: "health.stats", description: "", readOnly: true, inputSchema: {} };
      const ability = { id: "apple_health", title: "Apple Health", on: state === "on" };
      Effect.runSync(devices.receiveReport({ device, abilities: [{ ...ability, tools: [tool] }] }));
    }
    return devices;
  };
  const card = (health: "on" | "off") =>
    setup(
      { m: { chatId: "c1", content: [deviceCard] } },
      "guardian",
      undefined,
      [],
      phones({ "dev-1": health }),
    );

  it("opens the device's page on Connect, on the caller's origin", async () => {
    const { fire, forwarded } = card("off");
    const res = await fire("m", { name: "connect", context });
    expect(await res.json()).toEqual({ open: "http://localhost/connections/device/apple_health" });
    expect(forwarded).toEqual([]);
  });

  it("answers at once on Connect when a device's connection already works", async () => {
    const { fire, forwarded } = card("on");
    await fire("m", { name: "connect", context });
    expect(forwarded[0]?.body).toMatchObject({
      parts: [{ toolUseId: "k2", output: { kind: "apple_health", status: "connected" } }],
    });
  });

  it("answers the agent on Check only once the device reports it working", async () => {
    const notYet = card("off");
    const refused = await notYet.fire("m", { name: "check", context });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "Apple Health isn't connected yet. Connect it on your device, then try again.",
    });
    expect(notYet.forwarded).toEqual([]);

    const working = card("on");
    expect(await (await working.fire("m", { name: "check", context })).json()).toMatchObject({
      answered: true,
    });
    expect(working.forwarded[0]?.body).toMatchObject({
      parts: [{ output: { kind: "apple_health", status: "connected" } }],
    });
  });

  it("says on Check to allow it in the device's settings when the system refuses it", async () => {
    const devices = phones({ "dev-1": "off" });
    const { fire } = setup(
      { m: { chatId: "c1", content: [deviceCard] } },
      "guardian",
      undefined,
      [],
      {
        ...devices,
        list: () =>
          Effect.map(devices.list(), (all) =>
            all.map((device) => ({
              ...device,
              abilities: device.abilities.map((each) => ({ ...each, offBecause: "not_allowed" })),
            })),
          ),
      },
    );
    expect(await (await fire("m", { name: "check", context })).json()).toEqual({
      error:
        "Apple Health isn't connected yet. Allow it in the device's own settings, then try again.",
    });
  });

  it("reads only the asking device's connection for a card raised for it", async () => {
    const forAsking = {
      ...deviceCard,
      render: {
        ...deviceCard.render,
        props: { ...deviceCard.render.props, deviceId: "dev-asking" },
      },
    };
    // The guardian's own install has Health off; another install reports it working.
    const off = setup(
      { m: { chatId: "c1", content: [forAsking] } },
      "guardian",
      undefined,
      [],
      phones({ "dev-asking": "off", "dev-other": "on" }),
    );
    expect(await (await off.fire("m", { name: "connect", context })).json()).toEqual({
      open: "http://localhost/connections/device/apple_health",
    });
    expect((await off.fire("m", { name: "check", context })).status).toBe(409);
    expect(off.forwarded).toEqual([]);

    const on = setup(
      { m: { chatId: "c1", content: [forAsking] } },
      "guardian",
      undefined,
      [],
      phones({ "dev-asking": "on", "dev-other": "off" }),
    );
    await on.fire("m", { name: "check", context });
    expect(on.forwarded[0]?.body).toMatchObject({
      parts: [{ output: { kind: "apple_health", status: "connected" } }],
    });
  });

  it("starts the turn an answer makes on the device: the caller's, else the card's, else the chat's", async () => {
    const forAsking = {
      ...deviceCard,
      render: { ...deviceCard.render, props: { ...deviceCard.render.props, deviceId: "dev-card" } },
    };
    const devices = phones({ "dev-card": "on" });
    const answerFrom = async (
      content: unknown,
      headers: Record<string, string>,
      storedDevice: string | null,
    ) => {
      const { fire, forwarded } = setup(
        { m: { chatId: "c1", content: [content] } },
        "guardian",
        undefined,
        [],
        devices,
        storedDevice,
      );
      await fire("m", { name: "check", context }, headers);
      return forwarded[0]?.device;
    };
    // Pressed on the phone, which names itself.
    expect(await answerFrom(forAsking, { "x-rome-device": "dev-phone" }, "dev-chat")).toBe(
      "dev-phone",
    );
    // Pressed where no device is named: the device the card was raised for.
    expect(await answerFrom(forAsking, {}, "dev-chat")).toBe("dev-card");
    // A card raised for no device: the device the chat was last handed work from.
    expect(await answerFrom(deviceCard, {}, "dev-chat")).toBe("dev-chat");
    expect(await answerFrom(deviceCard, {}, null)).toBeUndefined();
  });

  it("counts any device that has the ability on, for a card raised for none", async () => {
    const { fire, forwarded } = setup(
      { m: { chatId: "c1", content: [deviceCard] } },
      "guardian",
      undefined,
      [],
      phones({ "dev-1": "off", "dev-2": "on" }),
    );
    await fire("m", { name: "check", context });
    expect(forwarded[0]?.body).toMatchObject({
      parts: [{ output: { kind: "apple_health", status: "connected" } }],
    });
  });

  it("takes check with no button for it only on core's own card", async () => {
    const appCard = { ...deviceCard, appId: "connector" };
    const { fire } = setup(
      { m: { chatId: "c1", content: [appCard] } },
      "guardian",
      undefined,
      [],
      phones({ "dev-1": "on" }),
    );
    expect((await fire("m", { name: "check", context })).status).toBe(400);
  });

  it("reads the card as a device's from what core stored, whatever context the client sends", async () => {
    const working = card("on");
    await working.fire("m", { name: "check", context: { kind: "apple_health" } });
    expect(working.forwarded[0]?.body).toMatchObject({
      parts: [{ output: { kind: "apple_health", status: "connected" } }],
    });
    const off = card("off");
    const res = await off.fire("m", { name: "connect", context: {} });
    expect(await res.json()).toEqual({ open: "http://localhost/connections/device/apple_health" });
  });
});

describe("an event on the share-location card core owns", () => {
  const locationCard = {
    type: "pending_interaction",
    toolUseId: "l1",
    appId: "core",
    render: {
      kind: "inline",
      componentId: "location-card",
      builtin: true,
      ui: {
        components: [
          { id: "root", component: "Column", children: ["decline", "share"] },
          button("decline", "decline"),
          button("share", "share-location"),
        ],
      },
    },
  };
  const position = {
    latitude: 31.23,
    longitude: 121.47,
    accuracy: 18.4,
    timestamp: 1_800_000_000_000,
  };

  it("answers the agent with the position the client read on Share", async () => {
    const theirs = setup({ m: { chatId: "private", content: [locationCard] } }, "visitor:v");
    expect((await theirs.fire("m", { name: "share-location", context: position })).status).toBe(
      404,
    );
    expect(theirs.forwarded).toEqual([]);

    const { fire, forwarded } = setup({ m: { chatId: "c1", content: [locationCard] } });
    const res = await fire("m", { name: "share-location", context: position });
    expect(await res.json()).toMatchObject({ answered: true });
    expect(forwarded[0]?.body).toMatchObject({
      parts: [
        {
          toolUseId: "l1",
          messageId: "m",
          output: {
            status: "shared",
            latitude: 31.23,
            longitude: 121.47,
            accuracyMeters: 18,
            fixedAt: new Date(1_800_000_000_000).toISOString(),
          },
        },
      ],
    });
  });

  it("refuses a Share that carries no position, and leaves the card waiting", async () => {
    const { fire, forwarded } = setup({ m: { chatId: "c1", content: [locationCard] } });
    const res = await fire("m", {
      name: "share-location",
      context: { latitude: 91, longitude: 0 },
    });
    expect(res.status).toBe(400);
    expect(forwarded).toEqual([]);
  });

  it("answers that the guardian declined on Not now", async () => {
    const { fire, forwarded } = setup({ m: { chatId: "c1", content: [locationCard] } });
    await fire("m", { name: "decline" });
    expect(forwarded[0]?.body).toMatchObject({
      parts: [{ output: { status: "declined", dismissed: true } }],
    });
  });

  it("takes no answer once the card was answered or skipped by a message", async () => {
    const { fire, forwarded } = setup({
      m: { chatId: "c1", content: [locationCard] },
      n: {
        chatId: "c1",
        content: [{ type: "interaction_result", toolUseId: "l1", output: { dismissed: true } }],
      },
    });
    const res = await fire("m", { name: "share-location", context: position });
    expect(res.status).toBe(400);
    expect(forwarded).toEqual([]);
  });

  it("records only a press, as the location of whoever pressed", async () => {
    // A card from when it could share by itself still carries its token.
    const old = {
      ...locationCard,
      render: { ...locationCard.render, props: { reason: "r", autoShareToken: "t" } },
    };
    const output = (s: ReturnType<typeof setup>) =>
      (s.forwarded[0]?.body as { parts: { output: Record<string, unknown> }[] }).parts[0]?.output;
    // A client that answers by itself starts nothing, the guardian's included.
    const guardian = setup({ m: { chatId: "c1", content: [old] } });
    const res = await guardian.fire("m", {
      name: "share-location",
      context: { ...position, auto: true },
    });
    expect(res.status).toBe(409);
    expect(guardian.forwarded).toEqual([]);
    // A press then still answers it.
    await guardian.fire("m", { name: "share-location", context: position });
    expect(output(guardian)).toMatchObject({ status: "shared" });
    expect(output(guardian)).not.toHaveProperty("auto");
    expect(output(guardian)).not.toHaveProperty("sharedBy");
    // A member's press is their own location.
    const member = setup({ m: { chatId: "c1", content: [locationCard] } }, "visitor:v");
    await member.fire("m", { name: "share-location", context: position });
    expect(output(member)).toMatchObject({ status: "shared", sharedBy: "member@example.test" });
  });

  it("lets the first of two clients answer, and refuses the other", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turns: unknown[] = [];
    const app = widgetEventRoutes({
      webchatRepo: {
        askingDeviceOf: async () => null,
        widgetMessage: async () => ({ chatId: "c1", content: JSON.stringify([locationCard]) }),
        getMessages: (async () => [
          { id: "m", role: "assistant", content: JSON.stringify([locationCard]) },
        ]) as never,
        getSession: (async (id: string) => ({ id, ownerKey: null })) as never,
      },
      callerOwner: async () => "guardian",
      forward: async (request) => {
        turns.push(await request.json());
        await held;
        return Response.json({ ok: true });
      },
    });
    const fire = (body: unknown) =>
      app.request("/chat/widgets/m/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const first = fire({ name: "share-location", context: position });
    // The second press lands while the first answer is on its way to the chat.
    while (turns.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = await fire({ name: "decline" });
    release();
    expect((await first).status).toBe(200);
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ error: "This card was already answered" });
    expect(turns).toHaveLength(1);
  });
});

describe("a visitor's event on a card of their visitor chat", () => {
  const rows: Record<string, Row> = {
    q: { chatId: "app-visitor-1", content: [question] },
    elsewhere: { chatId: "app-visitor-2", content: [question] },
    meal: { chatId: "app-visitor-1", content: [mealWidget("m1", "meals", "/pick")] },
  };
  const forwarded: { url: string; body: unknown }[] = [];
  const app = widgetEventRoutes({
    webchatRepo: {
      askingDeviceOf: async () => null,
      widgetMessage: async (id) =>
        rows[id] ? { chatId: rows[id].chatId, content: JSON.stringify(rows[id].content) } : null,
      getMessages: (async (chatId: string) =>
        Object.entries(rows)
          .filter(([, row]) => row.chatId === chatId)
          .map(([id, row]) => ({
            id,
            inputState: row.inputState,
            role: "assistant",
            content: JSON.stringify(row.content),
          }))) as never,
      getSession: (async (id: string) => ({ id, agentName: null, ownerKey: null })) as never,
    },
    admitVisitor: async (appId) =>
      appId === "notes"
        ? { chatId: "app-visitor-1" }
        : refusal({ error: "Forbidden" }, { status: 403 }),
    forward: async (request) => {
      forwarded.push({ url: new URL(request.url).pathname, body: await request.json() });
      return Response.json({ ok: true });
    },
  });
  const fire = (appId: string, widgetId: string, body: unknown) =>
    app.request(`/visitor-chat/${appId}/widgets/${widgetId}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body),
    });

  it("answers the agent's question card through the visitor chat's own door", async () => {
    const res = await fire("notes", "q", { name: "rome:answer", context: { answers: [] } });
    expect(res.status).toBe(200);
    expect(forwarded).toEqual([
      {
        url: "/api/visitor-chat/notes/turns",
        body: {
          parts: [
            {
              type: "interaction_result",
              toolUseId: "q1",
              messageId: "q",
              output: { answers: [] },
            },
          ],
        },
      },
    ]);
  });

  it("refuses a card of another chat, an app's card, and a visitor not admitted", async () => {
    forwarded.length = 0;
    expect((await fire("notes", "elsewhere", { name: "rome:answer" })).status).toBe(404);
    expect((await fire("notes", "meal", { name: "/pick" })).status).toBe(400);
    expect((await fire("other", "q", { name: "rome:answer" })).status).toBe(403);
    expect(forwarded).toEqual([]);
  });
});

describe("an event on a suggestion card an older Rome posted", () => {
  const card = {
    type: "widget",
    toolUseId: "connection-suggestion:o1",
    appId: "core",
    text: "Apple Health connected",
    ui: {
      components: [
        { id: "root", component: "Column", children: ["accept", "skip"] },
        button("accept", "suggestion-accept"),
        button("skip", "suggestion-skip"),
      ],
    },
  };
  const app = (language: string | null) =>
    widgetEventRoutes({
      webchatRepo: {
        askingDeviceOf: async () => null,
        widgetMessage: async () => ({ chatId: "main", content: JSON.stringify([card]) }),
        getMessages: (async () => []) as never,
        getSession: (async () => null) as never,
      },
      forward: () => new Response(null, { status: 500 }),
      callerOwner: async () => "guardian",
      language: async () => language,
    });

  it.each([
    ["suggestion-accept", null, "This card is no longer in use. Ask me in the chat instead."],
    ["suggestion-skip", "zh-CN", "这张卡片已停用，直接在聊天里跟我说就行。"],
  ])("answers %s that the card is no longer in use", async (name, language, error) => {
    const res = await app(language).request("/chat/widgets/m-card/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error });
  });
});

describe("an event on the card that asks before a member's commit", () => {
  const card = {
    type: "pending_interaction",
    toolUseId: "k1",
    appId: "core",
    render: {
      kind: "inline",
      componentId: "commit-credit-card",
      props: { personId: "mei" },
      ui: commitCreditCardUi(),
    },
  };
  function port(linked = false, presser: string | null = "mei") {
    const started: string[] = [];
    const declined: string[] = [];
    const credit: CommitCreditCardPort = {
      presser: async () => presser,
      start: async (personId, widgetId) => {
        started.push(`${personId}:${widgetId}`);
        return linked ? { linked: true } : { url: "https://cloud.example/github?state=s" };
      },
      linked: async () => linked,
      settings: (personId, widgetId) => {
        started.push(`settings ${personId}:${widgetId}`);
        return "https://lab.romeos.cc/settings/team";
      },
      decline: async (personId) => {
        declined.push(personId);
      },
    };
    return { credit, started, declined };
  }
  const withCard = (credit: CommitCreditCardPort) =>
    setup(
      { m: { chatId: "c1", content: [card] } },
      "visitor:mei",
      undefined,
      [],
      undefined,
      null,
      undefined,
      credit,
    );

  it("opens the page Settings → Team opens on Link GitHub, for the card pressed", async () => {
    const { credit, started } = port();
    const { fire, forwarded } = withCard(credit);
    const pressed = { name: "connect", returnOrigin: "http://localhost" };
    expect(await (await fire("m", pressed)).json()).toEqual({
      open: "https://cloud.example/github?state=s",
    });
    expect(started).toEqual(["mei:m"]);
    expect(forwarded).toEqual([]);
    const crossSite = await fire("m", pressed, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
  });

  it("sends a press from an app whose links open in the system browser to Settings → Team", async () => {
    const { credit, started } = port();
    const { fire } = withCard(credit);
    // The phone apps and the Mac app name no page origin.
    const res = await fire("m", { name: "connect" });
    expect(await res.json()).toEqual({ open: "https://lab.romeos.cc/settings/team" });
    expect(started).toEqual(["settings mei:m"]);
  });

  it("answers Link GitHub at once for a member already linked, as after a restart", async () => {
    const { credit, started } = port(true);
    const { fire, forwarded } = withCard(credit);
    await fire("m", { name: "connect" });
    expect(started).toEqual([]);
    expect(forwarded[0]?.body).toMatchObject({ parts: [{ output: { github: "linked" } }] });
  });

  it("answers the agent once the member's account is linked, and on Not this time", async () => {
    const notYet = withCard(port().credit);
    expect((await notYet.fire("m", { name: "check" })).status).toBe(409);
    expect(notYet.forwarded).toEqual([]);

    const linked = withCard(port(true).credit);
    await linked.fire("m", { name: "check" });
    expect(linked.forwarded[0]?.body).toMatchObject({
      parts: [{ toolUseId: "k1", output: { github: "linked" } }],
    });

    const skipped = withCard(port().credit);
    await skipped.fire("m", { name: "dismiss" });
    expect(skipped.forwarded[0]?.body).toMatchObject({
      parts: [{ output: { github: "not_this_time" } }],
    });
  });

  it("records Never and answers the agent", async () => {
    const { credit, declined } = port();
    const { fire, forwarded } = withCard(credit);
    expect((await fire("m", { name: "never" }, { "sec-fetch-site": "cross-site" })).status).toBe(
      403,
    );
    expect(declined).toEqual([]);
    await fire("m", { name: "never" });
    expect(declined).toEqual(["mei"]);
    expect(forwarded[0]?.body).toMatchObject({ parts: [{ output: { github: "never" } }] });
  });

  it("refuses Not this time and Never once the member's account is linked, since commits carry their name", async () => {
    for (const name of ["dismiss", "never"]) {
      const { credit, declined } = port(true);
      const { fire, forwarded } = withCard(credit);
      expect((await fire("m", { name })).status).toBe(409);
      expect(forwarded).toEqual([]);
      expect(declined).toEqual([]);
    }
  });

  it("takes no answer from anyone but the member the card asks", async () => {
    const { credit, started } = port(true, "bob");
    const { fire, forwarded } = withCard(credit);
    for (const name of ["connect", "check", "dismiss", "never"]) {
      expect((await fire("m", { name })).status).toBe(403);
    }
    expect(started).toEqual([]);
    expect(forwarded).toEqual([]);
  });
});
