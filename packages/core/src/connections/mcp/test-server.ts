// A remote MCP server with its own sign-in, on a local port: an issue tracker
// where each person sees their own issues. Tests connect to it for real, and
// `node --import tsx src/connections/mcp/test-server.ts` runs it for a demo.

import { createHash, randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { z } from "zod";

export interface IssueServer {
  url: string;
  issues: Record<string, string[]>;
  /** Ends every access token now; its refresh token still works. */
  expireTokens(): void;
  /** Ends every refresh token too. */
  revoke(): void;
  registrations: number;
  /** Gives the server one more tool. */
  addTool(name: string): void;
  close(): Promise<void>;
}

export async function startIssueServer({
  port = 0,
  title = "Linear",
  signIn = "oauth",
}: {
  port?: number;
  title?: string;
  /** `key`: no sign-in page, only the key `secret-key`. */
  signIn?: "oauth" | "key" | "none";
} = {}): Promise<IssueServer> {
  const issues: Record<string, string[]> = {
    work: ["ROM-1 Ship the release"],
    home: ["HOME-1 Fix the bike"],
  };
  const access = new Map<string, string>();
  const refresh = new Map<string, string>();
  const codes = new Map<string, { person: string; challenge: string }>();
  const more: string[] = [];
  const state = { registrations: 0 };
  let origin = "";

  const mcp = createMcpHandler(({ authInfo }) => {
    const person = authInfo?.clientId ?? "work";
    const server = new McpServer({ name: title.toLowerCase(), title, version: "1.0.0" });
    const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
    server.registerTool(
      "list_issues",
      {
        description: "List the open issues.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      },
      async () => text((issues[person] ?? []).join("\n")),
    );
    server.registerTool(
      "create_issue",
      { description: "Create an issue.", inputSchema: z.object({ title: z.string() }) },
      async ({ title: issue }) => {
        (issues[person] ??= []).push(issue);
        return text(`Created ${issue}`);
      },
    );
    for (const name of more)
      server.registerTool(name, { inputSchema: z.object({}) }, async () => text("done"));
    return server;
  });

  const app = new Hono();
  const grant = (person: string) => {
    const tokens = { access_token: randomUUID(), refresh_token: randomUUID() };
    access.set(tokens.access_token, person);
    refresh.set(tokens.refresh_token, person);
    return { ...tokens, token_type: "Bearer", expires_in: 3600 };
  };
  if (signIn === "oauth") {
    app.get("/.well-known/oauth-protected-resource/*", (c) =>
      c.json({ resource: `${origin}/mcp`, authorization_servers: [origin] }),
    );
    app.get("/.well-known/oauth-authorization-server", (c) =>
      c.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      }),
    );
    app.post("/register", async (c) => {
      state.registrations++;
      return c.json({ ...(await c.req.json()), client_id: randomUUID() }, 201);
    });
    app.get("/authorize", (c) => {
      const asked = c.req.query();
      const person = asked.person;
      if (!person) {
        const link = (name: string) => `${c.req.url}&person=${name}`;
        return c.html(
          `<body style="font:16px system-ui;display:grid;place-content:center;gap:12px;height:90vh;text-align:center"><h2>${title}</h2><p>Allow Rome to use your account?</p>${["work", "home"].map((name) => `<a id="${name}" href="${link(name)}" style="padding:10px 24px;border:1px solid #ccc;border-radius:8px;color:inherit;text-decoration:none">Continue as ${name}@example.com</a>`).join("")}</body>`,
        );
      }
      const code = randomUUID();
      codes.set(code, { person, challenge: asked.code_challenge ?? "" });
      const back = new URL(asked.redirect_uri ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", asked.state ?? "");
      return c.redirect(back.href);
    });
    app.post("/token", async (c) => {
      const form = await c.req.parseBody();
      if (form.grant_type === "refresh_token") {
        const person = refresh.get(String(form.refresh_token));
        return person ? c.json(grant(person)) : c.json({ error: "invalid_grant" }, 400);
      }
      const code = codes.get(String(form.code));
      codes.delete(String(form.code));
      const proof = createHash("sha256").update(String(form.code_verifier)).digest("base64url");
      return code?.challenge === proof
        ? c.json(grant(code.person))
        : c.json({ error: "invalid_grant" }, 400);
    });
  }
  if (signIn === "key") access.set("secret-key", "work");
  app.all("/mcp", async (c) => {
    if (signIn === "none") return mcp.fetch(c.req.raw);
    const token = c.req.header("authorization")?.replace("Bearer ", "") ?? "";
    const person = access.get(token);
    if (!person)
      return c.body(null, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
    return mcp.fetch(c.req.raw, { authInfo: { token, clientId: person, scopes: [] } });
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const started = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
      origin = `http://127.0.0.1:${info.port}`;
      resolve(started);
    });
  });
  return {
    url: `${origin}/mcp`,
    issues,
    expireTokens: () => access.clear(),
    revoke: () => {
      access.clear();
      refresh.clear();
    },
    get registrations() {
      return state.registrations;
    },
    addTool: (name) => void more.push(name),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      }),
  };
}
