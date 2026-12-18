import { checkAccountGate } from "@rome-os/libs/feature-flags";
import type { SessionActor } from "../access/session-actor.js";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  auth,
  type OAuthDiscoveryState,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { RomeTool } from "../agent/index.js";
import type { SessionToolContext } from "../core/session-tools.js";
import { publicEndpoint, remoteFetch } from "./transport.js";

export const connectionInput = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,19}$/),
  url: z
    .string()
    .url()
    .refine((value) => {
      try {
        return publicEndpoint(new URL(value));
      } catch {
        return false;
      }
    }),
  auth: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }),
    z.object({ kind: z.literal("bearer"), token: z.string().regex(/^[!-~]{1,8192}$/) }),
    z.object({ kind: z.literal("oauth"), clientId: z.string().trim().min(1).optional() }),
  ]),
});
type Input = z.infer<typeof connectionInput>;

class Grant implements OAuthClientProvider {
  private client?: OAuthClientInformationMixed;
  private token?: OAuthTokens;
  private verifier = "";
  private discovery?: OAuthDiscoveryState;

  // Require a complete first discovery. The SDK otherwise rediscovers missing
  // metadata during code exchange or refresh, potentially changing recipients.
  saveDiscoveryState(state: OAuthDiscoveryState) {
    const metadata = state.authorizationServerMetadata;
    if (
      !metadata ||
      !publicEndpoint(new URL(metadata.token_endpoint)) ||
      new URL(metadata.issuer).href !== new URL(state.authorizationServerUrl).href
    )
      throw new Error("Invalid OAuth issuer or token endpoint");
    if (
      this.discovery &&
      (state.authorizationServerUrl !== this.discovery.authorizationServerUrl ||
        metadata.token_endpoint !== this.discovery.authorizationServerMetadata?.token_endpoint)
    )
      throw new Error("OAuth destination changed");
    this.discovery ??= structuredClone(state);
  }
  discoveryState() {
    return this.discovery && structuredClone(this.discovery);
  }
  readonly nonce = randomUUID();
  readonly expires = Date.now() + 600000;
  authorize?: string;
  constructor(
    readonly redirectUrl: string,
    clientId?: string,
  ) {
    if (clientId) this.client = { client_id: clientId };
  }
  get clientMetadata() {
    return {
      client_name: "Rome",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return this.nonce;
  }
  clientInformation() {
    return this.client;
  }
  saveClientInformation(client: OAuthClientInformationMixed) {
    this.client = client;
  }
  tokens() {
    return this.token;
  }
  saveTokens(value: OAuthTokens) {
    this.token = value;
  }
  codeVerifier() {
    return this.verifier;
  }
  saveCodeVerifier(value: string) {
    this.verifier = value;
  }
  redirectToAuthorization(url: URL) {
    if (!publicEndpoint(url)) throw new Error("Invalid authorization endpoint");
    this.authorize = url.href;
  }
}

export function remoteToolName(server: string, tool: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([server, tool]))
    .digest("hex")
    .slice(0, 16);
  return "mcp_" + (server + "_" + tool).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 39) + "_" + digest;
}

type Connection = {
  id: string;
  input: Input;
  grant?: Grant;
  client?: Client;
  tools: Tool[];
  status: "connecting" | "authorizing" | "ready" | "failed";
};

export class RemoteMcp {
  private revision = 1;
  revisionFor(name: string) {
    return ["core:main", "core:concierge"].includes(name) ? this.revision : 0;
  }
  private servers = new Map<string, Connection>();
  constructor(
    private readonly seat: () => Promise<
      { accountId: string | null; email: string | null } | undefined
    >,
    private readonly guardianChat: (key: string) => Promise<boolean>,
    private readonly request = remoteFetch,
  ) {}

  private async allowedSeat(actor?: SessionActor): Promise<boolean> {
    try {
      const seat = await this.seat();
      const email = seat?.email?.trim().toLowerCase();
      if (!seat?.accountId || !email) return false;
      if (
        actor &&
        (actor.kind !== "guardian" ||
          actor.accountId !== seat.accountId ||
          actor.email?.trim().toLowerCase() !== email)
      )
        return false;
      return await checkAccountGate("rome_remote_mcp", seat.accountId, email);
    } catch {
      return false;
    }
  }

  async canUse(actor: SessionActor | undefined): Promise<boolean> {
    return (
      actor?.kind === "guardian" &&
      actor.via === "cookie" &&
      actor.cloudLogin === true &&
      this.allowedSeat(actor)
    );
  }

  list() {
    return Array.from(this.servers.values(), (server) => {
      const { input, tools, grant } = server;
      if (server.status === "authorizing" && grant && grant.expires < Date.now())
        server.status = "failed";
      return {
        authorize: server.status === "authorizing" ? grant?.authorize : undefined,
        id: server.id,
        name: input.name,
        host: new URL(input.url).host,
        auth: input.auth.kind,
        status: server.status,
        tools: tools.map((t) => t.name),
        descriptions: tools.map((t) => t.description ?? ""),
        schemas: tools.map((t) => t.inputSchema),
      };
    });
  }

  async add(input: Input, redirectUrl: string) {
    if (
      [...this.servers.values()].some((s) => s.input.name === input.name) ||
      this.servers.size >= 12
    )
      throw new Error("Name unavailable");
    const server: Connection = { id: randomUUID(), input, tools: [], status: "connecting" };
    this.servers.set(server.id, server);
    try {
      if (input.auth.kind === "oauth") {
        const grant = new Grant(redirectUrl, input.auth.clientId);
        server.grant = grant;
        await auth(grant, { serverUrl: input.url, fetchFn: this.request });
        if (!grant.authorize) throw new Error("No authorization URL");
        server.status = "authorizing";
        return {};
      }
      await this.connect(server);
      return {};
    } catch (error) {
      if (this.servers.get(server.id) === server) this.servers.delete(server.id);
      throw error;
    }
  }

  async finish(state: string, code?: string) {
    const server = [...this.servers.values()].find(
      (s) => s.status === "authorizing" && s.grant?.nonce === state,
    );
    if (!server?.grant) return false;
    server.status = "connecting";
    try {
      if (!code || server.grant.expires < Date.now()) throw new Error("Authorization expired");
      const result = await auth(server.grant, {
        serverUrl: server.input.url,
        authorizationCode: code,
        fetchFn: this.request,
      });
      if (result !== "AUTHORIZED") throw new Error("Authorization incomplete");
      await this.connect(server);
      return true;
    } catch {
      server.status = "failed";
      return false;
    }
  }

  private async connect(server: Connection) {
    const { input, grant } = server;
    const client = new Client({ name: "Rome", version: "1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(input.url), {
      fetch: this.request,
      authProvider: grant,
      requestInit:
        input.auth.kind === "bearer"
          ? { headers: { Authorization: "Bearer " + input.auth.token } }
          : undefined,
    });
    try {
      await client.connect(transport, { timeout: 15000 });
      const tools: Tool[] = [];
      let cursor: string | undefined;
      let remaining = 1024 * 1024;
      const names = new Set(
        [...this.servers.values()].flatMap((s) =>
          s.tools.map((t) => remoteToolName(s.input.name, t.name)),
        ),
      );
      for (let page = 0; page < 10; page++) {
        const result = await client.listTools({ cursor }, { timeout: 15000 });
        remaining -= Buffer.byteLength(JSON.stringify(result.tools));
        if (remaining < 0 || tools.length + result.tools.length > 128)
          throw new Error("MCP catalog too large");
        for (const tool of result.tools) {
          const name = remoteToolName(input.name, tool.name);
          if (names.has(name)) throw new Error("Duplicate MCP tool");
          names.add(name);
        }
        tools.push(...result.tools);
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      if (cursor || tools.length > 128 || this.servers.get(server.id) !== server)
        throw new Error("Cannot attach tools");
      server.tools = tools;
      server.client = client;
      server.status = "ready";
      this.revision++;
      client.onclose = () => {
        if (this.servers.get(server.id) === server) this.revision++;
        server.status = "failed";
      };
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  has(id: string) {
    return this.servers.has(id);
  }

  async remove(id: string) {
    const server = this.servers.get(id);
    if (server?.status === "ready") this.revision++;
    this.servers.delete(id);
    await server?.client?.close();
  }

  async call(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<RomeTool["handler"]>>> {
    const server = this.servers.get(id);
    if (
      !server?.client ||
      server.status !== "ready" ||
      !server.tools.some((t) => t.name === toolName)
    )
      return { isError: true, content: [{ type: "text", text: "MCP tool unavailable" }] };
    const client = server.client;
    try {
      const result = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: 30000,
      });
      return {
        isError: result.isError === true,
        content: [
          {
            type: "text",
            text: (Array.isArray(result.content) &&
            result.content.length &&
            result.content.every((item) => item.type === "text")
              ? result.content.map((item) => item.text).join("\n")
              : JSON.stringify(result.structuredContent ?? result.content ?? [])
            ).slice(0, 50000),
          },
        ],
      };
    } catch {
      return {
        isError: true,
        content: [{ type: "text", text: "MCP call failed. Check the connection in Settings." }],
      };
    }
  }

  async catalog(key: Pick<SessionToolContext, "agentName" | "channelThreadKey">) {
    const tools = await this.tools({ ...key, isSubagent: false });
    if (!tools.length) return undefined;
    return createHash("sha256")
      .update(
        JSON.stringify(
          tools.map(({ name, description, inputSchema }) => [name, description, inputSchema]),
        ),
      )
      .digest("hex");
  }

  async tools(
    context: Pick<
      SessionToolContext,
      "agentName" | "channelThreadKey" | "isSubagent" | "getTurnActor"
    >,
  ): Promise<RomeTool[]> {
    if (context.isSubagent || !this.revisionFor(context.agentName)) return [];
    // Providers can open before a turn. Recheck the actual caller on every invocation.
    if (
      !this.servers.size ||
      !(await this.guardianChat(context.channelThreadKey)) ||
      !(await this.allowedSeat())
    )
      return [];
    return [...this.servers.values()].flatMap((server) => {
      const { input, client } = server;
      if (!client || server.status !== "ready") return [];
      return server.tools.map(
        (tool): RomeTool => ({
          name: remoteToolName(input.name, tool.name),
          description: tool.description || tool.name,
          inputSchema: tool.inputSchema,
          handler: async (args) => {
            const actor = context.getTurnActor?.();
            if (
              !(await this.canUse(actor)) ||
              this.servers.get(server.id) !== server ||
              server.status !== "ready"
            )
              return { isError: true, content: [{ type: "text", text: "MCP access unavailable" }] };
            return this.call(server.id, tool.name, args);
          },
        }),
      );
    });
  }
}
