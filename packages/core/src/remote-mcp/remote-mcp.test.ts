import { createHash } from "node:crypto";
import { Hono } from "hono";
import { resetFeatureGates, setFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { beforeEach, afterEach, it, expect, rs } from "@rstest/core";
import { runWithSessionActor } from "../access/session-actor.js";
import { requireEntry } from "../access/require-entry.js";
import { remoteMcpRoutes } from "../api/routes/remote-mcp.js";
import { privateOwnerOf } from "../webchat/privacy.js";
import { RemoteMcp, connectionInput } from "./index.js";

const origin = "https://rome.example";
const url = "https://tools.example/mcp";
const guardian = {
  kind: "guardian",
  via: "cookie",
  userId: "one",
  accountId: "cloud-one",
  email: "Owner@example.org",
  cloudLogin: true,
} as const;
beforeEach(() => {
  setFeatureGates({
    checkGate: async (gate, id, email) =>
      gate === "rome_remote_mcp" && id === guardian.accountId && email === "owner@example.org",
  });
});
afterEach(resetFeatureGates);

const context = {
  channelThreadKey: "webchat:main",
  agentName: "core:main",
  isSubagent: false,
  getUserThread: () => ({
    channel: "webchat",
    threadId: "main",
    threadType: "private" as const,
    channelUserId: "one",
  }),
  getTurnActor: () => guardian,
  getTurnId: () => "turn",
  live: () => true,
};

function fixture(
  seat: { accountId: string; email: string } = guardian,
  refresh?: "invalid" | "success",
  timeout?: number,
) {
  const calls: string[] = [];
  let challenge = "";
  let expired = false;
  let insufficient = false;
  let accessToken = "secret";
  let reorder = false;
  let delayedCall: Promise<void> | undefined;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let notifications = false;
  let refuseStream = false;
  let sessionGone = false;
  let publicCatalog = false;
  let supportsIssuer = true;
  let readOnly = true;
  let tokenWait: Promise<void> | undefined;
  let issuer = "https://login.example";
  const mcp = new RemoteMcp(
    async () => seat,
    async (key) =>
      privateOwnerOf({
        id: key,
        agentName: key === context.channelThreadKey ? "core:concierge" : "core:main",
        ownerKey: "guardian",
      }) === "guardian",
    async (target, init) => {
      const { pathname } = new URL(target);
      if (pathname === "/custom-metadata")
        return Response.json({ resource: url, authorization_servers: [issuer] });
      if (pathname.startsWith("/.well-known/"))
        return Response.json({
          issuer: "https://login.example",
          authorization_response_iss_parameter_supported: supportsIssuer,
          authorization_endpoint: "https://login.example/authorize",
          token_endpoint: issuer + "/token",
          registration_endpoint: "https://login.example/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/register")
        return Response.json({ client_id: "rome", ...JSON.parse(String(init?.body)) });
      if (pathname === "/token") {
        calls.push(new URL(target).origin);
        await tokenWait;
        const form = new URLSearchParams(String(init?.body));
        if (form.get("grant_type") === "refresh_token") {
          if (refresh === "invalid")
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          expired = false;
          accessToken = "rotated";
        }
        challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        return Response.json({
          access_token: accessToken,
          token_type: "Bearer",
          refresh_token: refresh ? "refresh" : undefined,
        });
      }
      if (init?.method === "GET" && refuseStream) {
        calls.push("refused");
        return new Response(null, { status: 401 });
      }
      if (init?.method === "GET" && notifications) {
        calls.push("stream");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              stream = c;
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      if (sessionGone) return new Response(null, { status: 404 });
      const needsAuth = !publicCatalog || JSON.parse(String(init.body)).method === "tools/call";
      if (
        needsAuth &&
        (expired || new Headers(init.headers).get("authorization") !== "Bearer " + accessToken)
      )
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://tools.example/custom-metadata", scope="notes:read"',
          },
        });
      const { method, id, params } = JSON.parse(String(init.body));
      calls.push(method);
      if (method === "tools/call" && insufficient)
        return new Response(null, {
          status: 403,
          headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="notes:write"' },
        });
      if (method === "tools/call") await delayedCall;
      if (id === undefined) return new Response(null, { status: 202 });
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            }
          : method === "tools/list"
            ? {
                tools: [
                  {
                    name: "echo",
                    annotations: readOnly ? { readOnlyHint: true } : undefined,
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              }
            : { content: [{ type: "text", text: params.arguments.text }] };
      if (reorder && result.tools) {
        result.tools.push({ ...result.tools[0]!, name: "second" });
        if (calls.filter((c) => c === "tools/list").length % 2 === 0) result.tools.reverse();
      }
      return Response.json({ jsonrpc: "2.0", id, result });
    },
    timeout,
  );
  const app = new Hono();
  app.use(
    "*",
    requireEntry({ hasSignInEmails: () => false, isCloudEmailAllowed: () => false }, () => false),
  );
  app.route("/api/remote-mcp", remoteMcpRoutes(mcp));
  const send = (path = "", init?: RequestInit) =>
    runWithSessionActor(guardian, () => app.request(origin + "/api/remote-mcp" + path, init));
  const add = (auth: object, chatAllowed = true) =>
    send("", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "docs", url, auth, chatAllowed }),
    });
  return {
    app,
    send,
    add,
    mcp,
    calls,
    reorderTools: () => {
      reorder = true;
    },
    loseSession: (gone = true) => {
      sessionGone = gone;
    },
    publicTools: () => {
      publicCatalog = true;
    },
    noIssuer: () => {
      supportsIssuer = false;
    },
    unmarked: () => {
      readOnly = false;
    },
    requireScope: () => {
      insufficient = true;
    },
    expire: () => {
      expired = true;
    },
    pauseCall: (wait: Promise<void>) => {
      delayedCall = wait;
    },
    notifications: () => {
      notifications = true;
    },
    denyStream: () => {
      refuseStream = true;
    },
    endStream: () => stream?.close(),
    changed: () => {
      if (!stream) throw new Error("No stream");
      stream.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
        ),
      );
    },
    pauseToken: (wait: Promise<void>) => {
      tokenWait = wait;
    },
    changeIssuer: () => {
      issuer = "https://changed.example";
    },
    challenge: () => challenge,
  };
}

it("keeps credentials on the server and revokes even a live tool on removal", async () => {
  const { send, add, mcp, calls } = fixture();
  const [list, read, tool] = await mcp.tools(context);
  expect((await add({ kind: "bearer", token: "invalid" })).status).toBe(422);
  expect((await add({ kind: "bearer", token: "secret" })).status).toBe(200);
  const listed = await (await send()).text();
  expect(listed).not.toContain("secret");
  expect(listed).toContain("echo");
  expect(await mcp.tools({ ...context, isSubagent: true })).toHaveLength(0);
  const listedTools = JSON.parse((await list!.handler({})).content[0]!.text);
  const args = {
    connectionId: listedTools.tools[0].connectionId,
    tool: "echo",
    args: { text: "hello" },
  };
  expect((await read!.handler(args)).content[0]?.text).toContain("inputSchema");
  expect((await tool!.handler(args)).content[0]?.text).toContain("hello");
  expect(
    (await (await mcp.tools({ ...context, getTurnActor: () => undefined }))[0]!.handler({}))
      .isError,
  ).toBe(true);
  expect(
    (await send("/" + mcp.list()[0]!.id, { method: "DELETE", headers: { origin } })).status,
  ).toBe(204);
  expect((await tool!.handler(args)).isError).toBe(true);
  expect(calls.filter((m) => m === "tools/call")).toHaveLength(1);
});

it("registers an OAuth client and binds the one-time callback to state and PKCE", async () => {
  const { send, add, challenge, mcp, changeIssuer, calls } = fixture();
  const reply = await add({ kind: "oauth" });
  expect(reply.status).toBe(200);
  const authorize = mcp.list()[0]!.authorize!;
  const params = new URL(authorize).searchParams;
  expect(params.get("scope")).toBe("notes:read");
  expect(params.get("redirect_uri")).toBe(origin + "/api/remote-mcp/callback");
  expect((await send("/callback?state=bad&code=x")).status).toBe(400);
  const path = "/callback?state=" + params.get("state") + "&code=x&iss=https://login.example";
  changeIssuer();
  expect((await send(path)).status).toBe(200);
  expect(calls).toContain("https://login.example");
  expect(calls).not.toContain("https://changed.example");
  expect(challenge()).toBe(params.get("code_challenge"));
  expect((await send(path)).status).toBe(400);
  expect(await mcp.tools(context)).toHaveLength(3);
  await mcp.remove(mcp.list()[0]!.id);
});

it("rejects anonymous, cross-origin, loopback and insecure requests", async () => {
  const { app, send } = fixture();
  expect((await app.request(origin + "/api/remote-mcp")).status).toBe(401);
  expect(
    (await send("", { method: "POST", headers: { origin: "https://other.example" } })).status,
  ).toBe(403);
  for (const endpoint of [
    "http://tools.example",
    "https://127.0.0.1",
    "https://[::1]",
    "https://user:pwd@tools.example",
  ]) {
    expect(
      connectionInput.safeParse({ name: "docs", url: endpoint, auth: { kind: "none" } }).success,
    ).toBe(false);
  }
});

it("calls only listed tools from Settings", async () => {
  const { send, add, mcp, calls } = fixture();

  await add({ kind: "bearer", token: "secret" });
  expect(await mcp.tools({ ...context, agentName: "app:visitor" })).toHaveLength(0);
  const id = mcp.list()[0]!.id;
  const call = async (tool: string) =>
    (
      await send("/" + id + "/call", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ tool, args: { text: "test message" } }),
      })
    ).json();
  expect(await call("echo")).toMatchObject({ content: [{ text: "test message" }] });
  expect(await call("other")).toMatchObject({ isError: true });
  await mcp.remove(mcp.list()[0]!.id);

  expect(await call("echo")).toMatchObject({ error: "Connection expired" });
  expect(calls.filter((method) => method === "tools/call")).toHaveLength(1);
});

it("revokes all endpoints and retained tools when targeting is lost", async () => {
  const { send, add, mcp, calls } = fixture();
  expect(await (await send("/access")).json()).toEqual({ enabled: true });
  await add({ kind: "bearer", token: "secret" });
  const tool = (await mcp.tools(context))[0]!;
  expect(await mcp.tools({ ...context, channelThreadKey: "other" })).toHaveLength(0);
  resetFeatureGates();
  setGateOverride("rome_remote_mcp", true);
  expect(await (await send("/access")).json()).toEqual({ enabled: false });
  for (const [path, method] of [
    ["", "GET"],
    ["", "POST"],
    ["/callback", "GET"],
    ["/docs/call", "POST"],
    ["/docs", "DELETE"],
  ] as const) {
    expect((await send(path, { method, headers: { origin } })).status).toBe(403);
  }
  expect(await mcp.tools(context)).toHaveLength(0);
  expect((await tool.handler({})).isError).toBe(true);
  expect(calls).not.toContain("tools/call");
});

it("rejects local sessions, loopback, other accounts and a different bound email", async () => {
  const { mcp } = fixture();
  expect(await mcp.canUse({ ...guardian, cloudLogin: undefined })).toBe(false);
  expect(await mcp.canUse({ ...guardian, via: "loopback" })).toBe(false);
  expect(await mcp.canUse({ ...guardian, accountId: "other" })).toBe(false);
  const other = { ...guardian, email: "other@example.org" };
  expect(await fixture(other).mcp.canUse(other)).toBe(false);
  setFeatureGates({
    checkGate: async () => {
      throw new Error("offline");
    },
  });
  expect(await mcp.canUse(guardian)).toBe(false);
});

it("rejects stale Settings forms after replacing a server", async () => {
  const { send, add, mcp, calls } = fixture();
  const auth = { kind: "bearer", token: "secret" };
  await add(auth);
  const old = "/" + mcp.list()[0]!.id;
  await send(old, { method: "DELETE", headers: { origin } });
  await add(auth);
  expect(
    (
      await send(old + "/call", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ tool: "echo", args: {} }),
      })
    ).status,
  ).toBe(409);
  expect((await send(old, { method: "DELETE", headers: { origin } })).status).toBe(409);
  expect(mcp.list()).toHaveLength(1);
  expect(calls).not.toContain("tools/call");
  await mcp.remove(mcp.list()[0]!.id);
});

it("checks the live turn and its actor again immediately before dispatch", async () => {
  const { add, mcp, calls } = fixture();
  await add({ kind: "bearer", token: "secret" });
  let actor: typeof guardian | undefined = guardian;
  let turn = "one";
  let live = true;
  const tools = await mcp.tools({
    ...context,
    live: () => live,
    getTurnId: () => turn,
    getTurnActor: () => actor,
  });
  const call = () => tools[2]!.handler({ connectionId: mcp.list()[0]!.id, tool: "echo", args: {} });
  const first = call();
  actor = undefined;
  expect((await first).isError).toBe(true);
  actor = guardian;
  const second = call();
  turn = "two";
  expect((await second).isError).toBe(true);
  const third = call();
  live = false;
  expect((await third).isError).toBe(true);
  expect(calls).not.toContain("tools/call");
  await mcp.remove(mcp.list()[0]!.id);
});

it("cancels a connection removed during OAuth exchange", async () => {
  const { add, mcp, calls, pauseToken } = fixture();
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  let release!: () => void;
  pauseToken(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const finished = mcp.finish(
    new URL(server.authorize!).searchParams.get("state")!,
    "code",
    "https://login.example",
  );
  await rs.waitFor(() => expect(calls).toContain("https://login.example"));
  await mcp.remove(server.id);
  release();
  expect(await finished).toBe(false);
  expect(calls).not.toContain("initialize");
  expect(calls).not.toContain("tools/list");
});

it("withdraws expired OAuth tools until the user reconnects", async () => {
  const { add, mcp, expire } = fixture();
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  expect(
    await mcp.finish(
      new URL(server.authorize!).searchParams.get("state")!,
      "code",
      "https://login.example",
    ),
  ).toBe(true);
  expire();
  expect(
    (await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true })).isError,
  ).toBe(true);
  expect(mcp.list()[0]?.status).toBe("failed");
  const [list] = await mcp.tools(context);
  expect((await list!.handler({})).content[0]?.text).not.toContain("echo");
  expect(await mcp.reconnect(server.id)).toBe(true);
  const replacement = mcp.list()[0]!;
  expect(replacement.status).toBe("authorizing");
  expect(replacement.id).not.toBe(server.id);
  expect(replacement.authorize).not.toBe(server.authorize);
  await mcp.remove(replacement.id);
});

for (const scenario of ["denied", "timeout", "invalid", "success"] as const) {
  it("binds OAuth retries to the invocation: " + scenario, async () => {
    const { add, mcp, expire, calls, pauseToken } = fixture(
      guardian,
      scenario === "invalid" ? "invalid" : "success",
      scenario === "timeout" ? 250 : 30000,
    );
    await add({ kind: "oauth" });
    const server = mcp.list()[0]!;
    expect(
      await mcp.finish(
        new URL(server.authorize!).searchParams.get("state")!,
        "code",
        "https://login.example",
      ),
    ).toBe(true);
    expire();
    let release!: () => void;
    pauseToken(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const pending = mcp.call(
      server.id,
      "echo",
      { text: "secret" },
      { actor: guardian, live: () => true },
    );
    await rs.waitFor(() =>
      expect(calls.filter((c) => c === "https://login.example")).toHaveLength(2),
    );
    if (scenario === "denied") resetFeatureGates();
    if (scenario === "timeout") expect((await pending).isError).toBe(true);
    release();
    expect((await pending).isError).toBe(scenario !== "success");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.filter((c) => c === "tools/call")).toHaveLength(scenario === "success" ? 1 : 0);
    expect(mcp.list()[0]?.status).toBe(scenario === "invalid" ? "failed" : "ready");
    if (scenario === "success") expect(calls).not.toContain("notifications/cancelled");
    await mcp.remove(server.id);
  });
}

it("checks the issuer and requires an issuer-specific callback when unavailable", async () => {
  for (const legacy of [false, true]) {
    const { mcp, add, send, calls, noIssuer } = fixture();
    if (legacy) noIssuer();
    await add({ kind: "oauth" });
    const server = mcp.list()[0]!;
    const params = new URL(server.authorize!).searchParams;
    const path = new URL(params.get("redirect_uri")!).pathname.slice("/api/remote-mcp".length);
    const query = "?code=x&state=" + params.get("state");
    expect((await send(path + query + "&iss=https://other.example")).status).toBe(400);
    expect((await send("/callback" + query)).status).toBe(400);
    expect(calls).not.toContain("https://login.example");
    expect((await send(path + query + (legacy ? "" : "&iss=https://login.example"))).status).toBe(
      200,
    );
    await mcp.remove(server.id);
  }
});

it("surfaces a challenge on the first tool call without replaying it", async () => {
  const { mcp, add, calls, publicTools, send, denyStream } = fixture();
  denyStream();
  publicTools();
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  expect(server.status).toBe("ready");
  await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true });
  const pending = mcp.list()[0]!;
  expect(pending.status).toBe("authorizing");
  expect(
    await mcp.finish(
      new URL(pending.authorize!).searchParams.get("state")!,
      "code",
      "https://login.example",
    ),
  ).toBe(true);
  expect(calls).not.toContain("tools/call");
  expect(
    (
      await send("/" + server.id + "/call", {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({ tool: "echo", args: {} }),
      })
    ).status,
  ).toBe(409);
  await mcp.remove(pending.id);
});

it("withdraws stale bearer sessions and permits reconnect", async () => {
  const { mcp, add, loseSession } = fixture();
  await add({ kind: "bearer", token: "secret" });
  const server = mcp.list()[0]!;
  loseSession();
  await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true });
  expect(mcp.list()[0]?.status).toBe("failed");
  await expect(mcp.reconnect(server.id)).rejects.toThrow();
  expect(mcp.list()[0]?.status).toBe("failed");
  loseSession(false);
  expect(await mcp.reconnect(mcp.list()[0]!.id)).toBe(true);
  expect(mcp.list()[0]?.status).toBe("ready");
  await mcp.remove(mcp.list()[0]!.id);
});

it("requires a manual Settings call for unmarked tools even if chat guesses the ID", async () => {
  const { mcp, add, unmarked, calls } = fixture();
  unmarked();
  await add({ kind: "bearer", token: "secret" });
  const connectionId = mcp.list()[0]!.id;
  const [list, read, call] = await mcp.tools(context);
  expect((await list!.handler({})).content[0]?.text).not.toContain("echo");
  const args = { connectionId, tool: "echo", args: {} };
  expect((await read!.handler(args)).isError).toBe(true);
  expect((await call!.handler(args)).isError).toBe(true);
  expect(calls).not.toContain("tools/call");
  await mcp.remove(connectionId);
});

it("discards a result after the initiating turn is stopped", async () => {
  const { mcp, add, pauseCall, calls } = fixture();
  await add({ kind: "bearer", token: "secret" });
  let live = true;
  let release!: () => void;
  pauseCall(
    new Promise<void>((r) => {
      release = r;
    }),
  );
  const id = mcp.list()[0]!.id;
  const pending = mcp.call(
    id,
    "echo",
    { text: "private-result" },
    { actor: guardian, live: () => live },
  );
  await rs.waitFor(() => expect(calls).toContain("tools/call"));
  live = false;
  release();
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private-result");
  await mcp.remove(id);
});

it("withdraws the read-only catalog when the server signals a change", async () => {
  const { mcp, add, notifications, changed, calls } = fixture();
  notifications();
  await add({ kind: "bearer", token: "secret" });
  const id = mcp.list()[0]!.id;
  const tools = await mcp.tools(context);
  changed();
  await rs.waitFor(() => expect(calls.filter((c) => c === "tools/list")).toHaveLength(2));
  expect(mcp.list()[0]?.status).toBe("ready");
  expect((await tools[2]!.handler({ connectionId: id, tool: "echo", args: {} })).isError).toBe(
    true,
  );
  expect(calls).not.toContain("tools/call");
  await mcp.remove(mcp.list()[0]!.id);
});

it("serializes parallel calls across one rotating refresh token", async () => {
  const { mcp, add, expire, calls, pauseToken } = fixture(guardian, "success");
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  await mcp.finish(
    new URL(server.authorize!).searchParams.get("state")!,
    "code",
    "https://login.example",
  );
  expire();
  let release!: () => void;
  pauseToken(
    new Promise<void>((r) => {
      release = r;
    }),
  );
  const run = () =>
    mcp.call(server.id, "echo", { text: "hello" }, { actor: guardian, live: () => true });
  const pending = Promise.all([run(), run()]);
  await rs.waitFor(() =>
    expect(calls.filter((c) => c === "https://login.example")).toHaveLength(2),
  );
  release();
  expect((await pending).map((r) => r.isError)).toEqual([false, false]);
  expect(calls.filter((c) => c === "https://login.example")).toHaveLength(2);
  expect(calls).not.toContain("notifications/cancelled");
  await mcp.remove(server.id);
});

it("stops the notification stream before reconnecting with revoked credentials", async () => {
  const { add, mcp, notifications, calls, endStream } = fixture();
  notifications();
  await add({ kind: "bearer", token: "secret" });
  expect(calls.filter((c) => c === "stream")).toHaveLength(1);
  resetFeatureGates();
  endStream();
  await rs.waitFor(() => expect(mcp.list()[0]?.status).toBe("failed"), { timeout: 3500 });
  expect(calls.filter((c) => c === "stream")).toHaveLength(1);
  await mcp.remove(mcp.list()[0]!.id);
});

it("never transfers an existing connection to a replacement guardian", async () => {
  const seat = { accountId: guardian.accountId as string, email: guardian.email as string };
  const { add, mcp } = fixture(seat);
  await add({ kind: "bearer", token: "secret" });
  seat.accountId = "replacement";
  setFeatureGates({ checkGate: async () => true });
  expect(await mcp.canUse({ ...guardian, ...seat })).toBe(true);
  expect(mcp.list()).toEqual([]);
});

it("revalidates the read-only hint even without a notification", async () => {
  const { mcp, add, unmarked, calls } = fixture();
  await add({ kind: "bearer", token: "secret" });
  const id = mcp.list()[0]!.id;
  const tools = await mcp.tools(context);
  unmarked();
  const result = await tools[2]!.handler({ connectionId: id, tool: "echo", args: {} });
  expect(result.isError).toBe(true);
  expect(calls).not.toContain("tools/call");
  expect(mcp.list()[0]?.id).not.toBe(id);
  await mcp.remove(mcp.list()[0]!.id);
});

it("reuses a valid grant after the remote HTTP session expires", async () => {
  const { mcp, add, loseSession, calls } = fixture();
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  await mcp.finish(
    new URL(server.authorize!).searchParams.get("state")!,
    "code",
    "https://login.example",
  );
  loseSession();
  await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true });
  loseSession(false);
  expect(await mcp.reconnect(server.id)).toBe(true);
  expect(mcp.list()[0]?.status).toBe("ready");
  expect(calls.filter((c) => c === "https://login.example")).toHaveLength(1);
  await mcp.remove(mcp.list()[0]!.id);
});

it("stops an unauthorized notification GET before the SDK can start a refresh loop", async () => {
  const { mcp, add, denyStream, calls } = fixture(guardian, "success");
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  denyStream();
  await mcp.finish(
    new URL(server.authorize!).searchParams.get("state")!,
    "code",
    "https://login.example",
  );
  await rs.waitFor(() => expect(mcp.list()[0]?.status).toBe("ready"));
  expect(calls.filter((c) => c === "refused")).toHaveLength(1);
  expect(calls.filter((c) => c === "https://login.example")).toHaveLength(1);
  await mcp.remove(server.id);
});

it("excludes shared guardian-owned chats from MCP", async () => {
  const { mcp } = fixture();
  expect(await mcp.tools({ ...context, channelThreadKey: "webchat:shared" })).toEqual([]);
  expect(await mcp.tools(context)).toHaveLength(3);
});

it("keeps a stable connection across tool reordering and uses the refreshed token", async () => {
  const { mcp, add, expire, calls, reorderTools } = fixture(guardian, "success");
  reorderTools();
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  await mcp.finish(
    new URL(server.authorize!).searchParams.get("state")!,
    "code",
    "https://login.example",
  );
  expire();
  const tools = await mcp.tools(context);
  const result = await tools[2]!.handler({
    connectionId: server.id,
    tool: "echo",
    args: { text: "hello" },
  });
  expect(result.isError).toBe(false);
  expect(calls.filter((c) => c === "https://login.example")).toHaveLength(2);
  await mcp.remove(server.id);
});

it("offers fresh consent on the first reconnect when a saved grant is rejected", async () => {
  for (const refresh of [undefined, "invalid"] as const) {
    const { mcp, add, expire, loseSession } = fixture(guardian, refresh);
    await add({ kind: "oauth" });
    const server = mcp.list()[0]!;
    await mcp.finish(
      new URL(server.authorize!).searchParams.get("state")!,
      "code",
      "https://login.example",
    );
    loseSession();
    await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true });
    loseSession(false);
    expire();
    expect(await mcp.reconnect(server.id)).toBe(true);
    expect(mcp.list()[0]!.status).toBe("authorizing");
    await mcp.remove(mcp.list()[0]!.id);
  }
});

it("rejects a stale manual form even without a notification", async () => {
  const { add, mcp, calls, unmarked } = fixture();
  await add({ kind: "bearer", token: "secret" });
  const id = mcp.list()[0]!.id;
  unmarked();
  expect((await mcp.call(id, "echo", {}, { actor: guardian, live: () => true })).isError).toBe(
    true,
  );
  expect(calls).not.toContain("tools/call");
  expect(mcp.has(id)).toBe(false);
});

it("reports a completed manual call across a catalog notification", async () => {
  const { add, mcp, calls, notifications, changed, pauseCall, unmarked } = fixture();
  notifications();
  unmarked();
  await add({ kind: "bearer", token: "secret" });
  const id = mcp.list()[0]!.id;
  let release!: () => void;
  pauseCall(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const result = mcp.call(id, "echo", { text: "done" }, { actor: guardian, live: () => true });
  await rs.waitFor(() => expect(calls).toContain("tools/call"));
  changed();
  await rs.waitFor(() => expect(mcp.has(id)).toBe(false));
  release();
  expect((await result).content[0]?.text).toBe("done");
  await mcp.remove(mcp.list()[0]!.id);
});

it("requests consent for a wider scope without refreshing or replaying", async () => {
  const { add, mcp, calls, requireScope } = fixture(guardian, "success");
  await add({ kind: "oauth" });
  const server = mcp.list()[0]!;
  expect(
    await mcp.finish(
      new URL(server.authorize!).searchParams.get("state")!,
      "code",
      "https://login.example",
    ),
  ).toBe(true);
  requireScope();
  await mcp.call(server.id, "echo", {}, { actor: guardian, live: () => true });
  const next = mcp.list()[0]!;
  expect(next.status).toBe("authorizing");
  expect(new URL(next.authorize!).searchParams.get("scope")).toContain("notes:write");
  expect(calls.filter((c) => c === "tools/call")).toHaveLength(1);
  expect(calls.filter((c) => c === "https://login.example")).toHaveLength(1);
});

it("requires issuer identification before consent for a pre-registered client", async () => {
  const { add, noIssuer, mcp } = fixture();
  noIssuer();
  const response = await add({ kind: "oauth", clientId: "registered" });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: "issuer_required" });
  expect(mcp.list()).toEqual([]);
});

it("returns the browser to a clean outcome page", async () => {
  for (const ok of [true, false]) {
    const { add, send, mcp } = fixture();
    await add({ kind: "oauth", clientId: "registered" });
    const state = new URL(mcp.list()[0]!.authorize!).searchParams.get("state");
    const response = await send(
      "/callback?iss=https://login.example&state=" + state + (ok ? "&code=x" : ""),
      { headers: { accept: "text/html" } },
    );
    expect(response.status).toBe(303);
    const path = ok ? "/authorized" : "/denied";
    expect(response.headers.get("location")).toBe("/api/remote-mcp" + path);
    expect(await (await send(path)).text()).toContain(
      ok ? "Authorization complete" : "Authorization failed",
    );
  }
});

it("rejects a worker or a different delivery chat on a warm session", async () => {
  const { mcp, add, calls } = fixture();
  await add({ kind: "bearer", token: "secret" });
  let thread: ReturnType<typeof context.getUserThread> | undefined = context.getUserThread();
  const tools = await mcp.tools({ ...context, getUserThread: () => thread });
  const args = { connectionId: mcp.list()[0]!.id, tool: "echo", args: {} };
  thread = undefined;
  expect((await tools[0]!.handler({})).isError).toBe(true);
  thread = { ...context.getUserThread(), threadId: "shared" };
  expect((await tools[2]!.handler(args)).isError).toBe(true);
  expect(calls).not.toContain("tools/call");
});

it("requires guardian consent even for a read-only tool", async () => {
  const { mcp, add, calls } = fixture();
  await add({ kind: "bearer", token: "secret" }, false);
  const tools = await mcp.tools(context);
  const args = { connectionId: mcp.list()[0]!.id, tool: "echo", args: {} };
  expect((await tools[0]!.handler({})).content[0]?.text).not.toContain("echo");
  for (const tool of tools.slice(1)) expect((await tool.handler(args)).isError).toBe(true);
  expect(calls).not.toContain("tools/call");
});
