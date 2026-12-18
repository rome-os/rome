import { createHash } from "node:crypto";
import { Hono } from "hono";
import { resetFeatureGates, setFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { beforeEach, afterEach, it, expect } from "@rstest/core";
import { runWithSessionActor } from "../access/session-actor.js";
import { requireEntry } from "../access/require-entry.js";
import { remoteMcpRoutes } from "../api/routes/remote-mcp.js";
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
  getTurnActor: () => guardian,
};

function fixture(seat: { accountId: string; email: string } = guardian) {
  const calls: string[] = [];
  let challenge = "";
  const mcp = new RemoteMcp(
    async () => seat,
    async (key) => key === context.channelThreadKey,
    async (target, init) => {
      const { pathname } = new URL(target);
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: url, authorization_servers: ["https://login.example"] });
      if (pathname.startsWith("/.well-known/"))
        return Response.json({
          issuer: "https://login.example",
          authorization_endpoint: "https://login.example/authorize",
          token_endpoint: "https://login.example/token",
          registration_endpoint: "https://login.example/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/register")
        return Response.json({ client_id: "rome", ...JSON.parse(String(init?.body)) });
      if (pathname === "/token") {
        const form = new URLSearchParams(String(init?.body));
        challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        return Response.json({ access_token: "secret", token_type: "Bearer" });
      }
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      if (new Headers(init.headers).get("authorization") !== "Bearer secret")
        return new Response(null, { status: 401 });
      const { method, id, params } = JSON.parse(String(init.body));
      calls.push(method);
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
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              }
            : { content: [{ type: "text", text: params.arguments.text }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  );
  const app = new Hono();
  app.use(
    "*",
    requireEntry({ hasSignInEmails: () => false, isCloudEmailAllowed: () => false }, () => false),
  );
  app.route("/api/remote-mcp", remoteMcpRoutes(mcp));
  const send = (path = "", init?: RequestInit) =>
    runWithSessionActor(guardian, () => app.request(origin + "/api/remote-mcp" + path, init));
  const add = (auth: object) =>
    send("", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "docs", url, auth }),
    });
  return { app, send, add, mcp, calls, challenge: () => challenge };
}

it("keeps credentials on the server and revokes even a live tool on removal", async () => {
  const { send, add, mcp, calls } = fixture();
  expect((await add({ kind: "bearer", token: "invalid" })).status).toBe(422);
  expect((await add({ kind: "bearer", token: "secret" })).status).toBe(200);
  const listed = await (await send()).text();
  expect(listed).not.toContain("secret");
  expect(listed).toContain("echo");
  expect(await mcp.tools({ ...context, isSubagent: true })).toHaveLength(0);
  const tool = (await mcp.tools(context))[0]!;
  expect((await tool.handler({ text: "hello" })).content[0]?.text).toContain("hello");
  expect(
    (await (await mcp.tools({ ...context, getTurnActor: () => undefined }))[0]!.handler({}))
      .isError,
  ).toBe(true);
  expect((await send("/docs", { method: "DELETE", headers: { origin } })).status).toBe(204);
  expect((await tool.handler({})).isError).toBe(true);
  expect(calls.filter((m) => m === "tools/call")).toHaveLength(1);
});

it("registers an OAuth client and binds the one-time callback to state and PKCE", async () => {
  const { send, add, challenge, mcp } = fixture();
  const reply = await add({ kind: "oauth" });
  expect(reply.status).toBe(200);
  const authorize = mcp.list()[0]!.authorize!;
  const params = new URL(authorize).searchParams;
  expect(params.get("redirect_uri")).toBe(origin + "/api/remote-mcp/callback");
  expect((await send("/callback?state=bad&code=x")).status).toBe(400);
  const path = "/callback?state=" + params.get("state") + "&code=x";
  expect((await send(path)).status).toBe(200);
  expect(challenge()).toBe(params.get("code_challenge"));
  expect((await send(path)).status).toBe(400);
  expect(await mcp.tools(context)).toHaveLength(1);
  await mcp.remove("docs");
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

it("refreshes the dashboard agents and calls only listed tools from Settings", async () => {
  const { send, add, mcp, calls } = fixture();
  const before = mcp.revisionFor("core:concierge");
  await add({ kind: "bearer", token: "secret" });
  const after = mcp.revisionFor("core:concierge");
  expect(after).toBeGreaterThan(before);
  expect(mcp.revisionFor("app:visitor")).toBe(0);
  const call = async (tool: string) =>
    (
      await send("/docs/call", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ tool, args: { text: "test message" } }),
      })
    ).json();
  expect(await call("echo")).toMatchObject({ content: [{ text: "test message" }] });
  expect(await call("other")).toMatchObject({ isError: true });
  await mcp.remove("docs");
  expect(mcp.revisionFor("core:concierge")).toBeGreaterThan(after);
  expect(await call("echo")).toMatchObject({ isError: true });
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
