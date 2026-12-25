// A remote MCP server for tests, with an authorization server of its own on the
// same origin. It speaks real HTTP, so the MCP SDK runs as it does in Rome.

import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

interface StandInTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

/** One request to an MCP address. */
export interface StandInRequest {
  path: string;
  token?: string;
  /** Its JSON-RPC id, absent for a notification. */
  id?: number | string;
  method: string;
  params: { name?: string; arguments?: Record<string, unknown> };
  /** Aborts when the client gives up. */
  gone: AbortSignal;
}

export interface StandInOptions {
  /** How the server lets a caller in. `page` is OAuth with registration, and
   *  `optional` offers it but works without. */
  signIn?: "none" | "page" | "key" | "optional";
}

const PATH = "/mcp";
const ok = (body: unknown, headers?: Record<string, string>): Answer => ({
  status: 200,
  headers,
  body,
});
const refusal = (error: string): Answer => ({ status: 400, body: { error } });

export async function standInMcpServer({ signIn = "none" }: StandInOptions = {}) {
  const requests: StandInRequest[] = [];
  const sessions = new Set<string>();
  const clients = new Set<string>();
  const codes = new Map<string, { challenge: string; client: string; scope: string }>();
  const refreshTokens = new Set<string>();
  const accessTokens = new Set<string>(signIn === "key" ? ["the-key"] : []);
  let origin = "";

  const standIn = {
    /** One server's address. Any path below it is another server on the host. */
    address: "",
    host: "",
    key: "the-key",
    name: "stand-in",
    tools: [
      { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "write", inputSchema: { type: "object" } },
    ] as StandInTool[],
    /** Every MCP request that came in, refused ones included. */
    requests,
    /** The `tools/call` requests of {@link requests}. */
    calls: () => requests.filter(({ method }) => method === "tools/call"),
    /** What a tool answers: MCP's `CallToolResult`. */
    run: (request: StandInRequest): unknown => ({
      content: [{ type: "text", text: `${request.params.name} ran` }],
    }),
    /** Answers a request in the server's place, or leaves it to the server. */
    instead: (_request: StandInRequest): Answer | undefined | Promise<Answer | undefined> =>
      undefined,
    /** Answers a path of the sign-in in its place, such as `/token`. */
    insteadOfSignIn: (_path: string): Answer | undefined => undefined,
    /** False, and the authorization server takes no registrations. */
    registers: true,
    /** True, and an `optional` server refuses a call without a sign-in. */
    callsNeedSignIn: false,
    /** How long an access token holds. */
    expiresIn: 3600,
    /** Whether a sign-in gives a refresh token. */
    refreshes: true,
    /** True, and a sign-in gives one only when the page is asked for `offline_access`,
     *  which only the authorization server lists. */
    refreshNeedsScope: false,
    /** Refuses every access token given so far. */
    refuseTokens: () => accessTokens.clear(),
    /** Takes the person's consent back. */
    revoke() {
      accessTokens.clear();
      refreshTokens.clear();
    },
    forgetSessions: () => sessions.clear(),
    /** How many clients listen for what the server says unasked. */
    listeners: 0,
    /** The person consents on the sign-in page, and this is what it sends back. */
    consent(page: string): { state: string; code: string; iss: string } {
      const asked = new URL(page).searchParams;
      const client = asked.get("client_id") ?? "";
      if (!clients.has(client)) throw new Error("unknown client");
      const code = randomUUID();
      codes.set(code, {
        client,
        challenge: asked.get("code_challenge") ?? "",
        scope: asked.get("scope") ?? "",
      });
      return { state: asked.get("state") ?? "", code, iss: origin };
    },
    close: () =>
      new Promise<void>((done) => {
        http.close(() => done());
        http.closeAllConnections();
      }),
  };

  function tokens(scope = "offline_access"): Answer {
    const access = randomUUID();
    accessTokens.add(access);
    const refresh = randomUUID();
    const refreshes =
      standIn.refreshes &&
      (!standIn.refreshNeedsScope || scope.split(" ").includes("offline_access"));
    if (refreshes) refreshTokens.add(refresh);
    return ok({
      access_token: access,
      token_type: "Bearer",
      expires_in: standIn.expiresIn,
      ...(refreshes ? { refresh_token: refresh } : {}),
    });
  }

  function authorizationServer(path: string, body: string): Answer {
    const instead = standIn.insteadOfSignIn(path);
    if (instead) return instead;
    if (path === `/.well-known/oauth-protected-resource${PATH}`)
      return ok({
        resource: standIn.address,
        authorization_servers: [origin],
        ...(standIn.refreshNeedsScope ? { scopes_supported: ["read"] } : {}),
      });
    if (path === "/.well-known/oauth-authorization-server")
      return ok({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(standIn.registers ? { registration_endpoint: `${origin}/register` } : {}),
        response_types_supported: ["code"],
        ...(standIn.refreshNeedsScope ? { scopes_supported: ["read", "offline_access"] } : {}),
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    if (path === "/register") {
      const id = randomUUID();
      clients.add(id);
      return ok({ ...JSON.parse(body), client_id: id });
    }
    if (path !== "/token") return { status: 404 };
    const form = new URLSearchParams(body);
    if (!clients.has(form.get("client_id") ?? "")) return refusal("invalid_client");
    if (form.get("resource") !== standIn.address) return refusal("invalid_target");
    if (form.get("grant_type") === "refresh_token")
      return refreshTokens.delete(form.get("refresh_token") ?? "")
        ? tokens()
        : refusal("invalid_grant");
    const code = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    return code?.challenge === challenge && code.client === form.get("client_id")
      ? tokens(code.scope)
      : refusal("invalid_grant");
  }

  async function mcpServer(
    request: IncomingMessage,
    path: string,
    body: string,
    gone: AbortSignal,
  ) {
    const token = request.headers.authorization?.replace("Bearer ", "");
    const message = JSON.parse(body) as { id?: number; method: string; params?: object };
    const { id, method, params = {} } = message;
    const received = { path, token, id, method, params, gone };
    requests.push(received);
    const instead = await standIn.instead(received);
    if (instead) return instead;
    const open =
      signIn === "none" ||
      (signIn === "optional" &&
        token === undefined &&
        !(standIn.callsNeedSignIn && method === "tools/call"));
    if (!open && !accessTokens.has(token ?? ""))
      return { status: 401, headers: { "www-authenticate": 'Bearer realm="stand-in"' } };
    const session = request.headers["mcp-session-id"];
    if (typeof session === "string" && !sessions.has(session)) return { status: 404 };
    if (message.id === undefined) return { status: 202 };
    const result = (value: unknown, headers?: Record<string, string>) =>
      ok({ jsonrpc: "2.0", id: message.id, result: value }, headers);
    switch (message.method) {
      case "initialize": {
        const id = randomUUID();
        sessions.add(id);
        return result(
          {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: standIn.name, version: "1" },
          },
          { "mcp-session-id": id },
        );
      }
      case "tools/list":
        return result({ tools: standIn.tools });
      case "tools/call":
        return result(await standIn.run(received));
      default:
        return ok({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
    }
  }

  const http = createServer((request, response) => {
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const path = new URL(request.url ?? "/", origin).pathname;
      if (request.method === "GET" && path.startsWith(PATH)) {
        standIn.listeners += 1;
        response.on("close", () => (standIn.listeners -= 1));
        response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
        return;
      }
      const answer: Answer = path.startsWith(PATH)
        ? await mcpServer(request, path, body, gone.signal)
        : signIn === "page" || signIn === "optional"
          ? authorizationServer(path, body)
          : { status: 404 };
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
      response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      response.end(text);
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  standIn.address = `${origin}${PATH}`;
  standIn.host = new URL(origin).host;
  return standIn;
}

export type StandInMcpServer = Awaited<ReturnType<typeof standInMcpServer>>;
