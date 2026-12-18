import { setImmediate } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { remoteClient, remoteTransport } from "../../remote-mcp/guard.js";
import {
  ToolListChangedNotificationSchema,
  CallToolResultSchema,
  CallToolRequestSchema,
  ErrorCode,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { readCatalog } from "../../remote-mcp/catalog.js";
import { remoteFetch } from "../../remote-mcp/transport.js";

/** Keep this object across token renewals. Abort and replace it when the server or authorization changes. */
export type McpEndpoint = Readonly<
  { url: string; signal: AbortSignal } & (
    | { auth: "anonymous" }
    | {
        auth: "bearer" | "oauth";
        grantEpoch: string;
        authorize(signal: AbortSignal): Promise<string>;
      }
  )
>;
async function authorize(server: Exclude<McpEndpoint, { auth: "anonymous" }>, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    server
      .authorize(signal)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}
const generations = new WeakMap<McpEndpoint, string>();
function generation(endpoint: McpEndpoint) {
  const current = generations.get(endpoint) ?? randomUUID();
  generations.set(endpoint, current);
  return current;
}

export type Selection = { server: string; tool: string; revision: string };

function revisions(name: string, connection: McpEndpoint, tools: Tool[]) {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const epoch = connection.auth === "anonymous" ? null : connection.grantEpoch;
  const canonical = JSON.stringify(
    [name, generation(connection), connection.url, connection.auth, epoch, sorted],
    (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
  );
  const digest = createHash("sha256").update(canonical).digest();
  return (tool: Tool) =>
    createHash("sha256").update(digest).update(JSON.stringify(tool.name)).digest("hex");
}

const explicitContent = CallToolResultSchema.extend({
  content: CallToolResultSchema.shape.content.removeDefault().default(() => {
    throw new Error("Missing tool content");
  }),
});
const stale = {
  error: "Tool unavailable or changed. Read the MCP tools again before deciding what to do.",
} as const;
const unknown = {
  error:
    "The tool may have run. Check the remote service before trying again. Do not repeat the call automatically.",
} as const;

/** Shared remote tools for one Rome. A selection expires on disconnect,
 *  replacement of the grant, a definition change or process restart. */
export class RemoteMcpTools {
  constructor(
    private readonly servers: ReadonlyMap<string, McpEndpoint>,
    private readonly request: typeof remoteFetch = remoteFetch,
  ) {}

  private async withCatalog<T>(
    server: McpEndpoint,
    use: (tools: Tool[], client: Client, signal: AbortSignal) => Promise<T>,
    call?: { selection: Selection; sent: boolean },
  ) {
    const lifetime = new AbortController();
    let signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(45000)]);
    const url = server.url;
    const client = remoteClient();
    let token: string | undefined;
    const transport = remoteTransport(new URL(url), {
      fetch: async (input, init) => {
        const msg = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const sending = msg?.method === "tools/call";
        if (sending) CallToolRequestSchema.parse(msg);
        const deadline =
          init?.method === "DELETE"
            ? AbortSignal.timeout(2000)
            : init?.signal
              ? AbortSignal.any([signal, init.signal])
              : signal;
        deadline.throwIfAborted();
        const headers = new Headers(init?.headers);
        if (server.auth !== "anonymous") {
          if (init?.method !== "DELETE") token = await authorize(server, deadline);
          if (!token || !/^[!-~]{1,8192}$/.test(token)) throw new Error("Invalid credential");
          headers.set("Authorization", "Bearer " + token);
        }
        if (sending) await setImmediate();
        deadline.throwIfAborted();
        if (
          server.url !== url ||
          (call && sending && this.servers.get(call.selection.server) !== server)
        )
          throw new Error("MCP endpoint changed");
        if (call && sending) call.sent = true;
        return this.request(input, { ...init, headers, signal: deadline });
      },
    });
    transport.onclose = () => lifetime.abort();
    const guard = transport.onmessage;
    transport.onmessage = (m) => {
      guard?.(m);
      if (!call?.sent && ToolListChangedNotificationSchema.safeParse(m).success) lifetime.abort();
    };
    try {
      await client.connect(transport, { timeout: 10000 });
      const tools = await readCatalog(client, signal, call?.selection.tool);
      signal.throwIfAborted();
      if (server.url !== url) throw new Error("MCP endpoint changed");
      signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(30000)]);
      const outcome = await use(tools, client, signal);
      signal.throwIfAborted();
      return outcome;
    } finally {
      lifetime.abort();
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  async list() {
    const catalogs = await Promise.all(
      [...this.servers].map(async ([name, server]) => {
        try {
          const entries = await this.withCatalog(server, async (tools) => {
            const revision = revisions(name, server, tools);
            return tools.map((tool) => ({
              server: name,
              tool: tool.name,
              revision: revision(tool),
              ...(tool.execution?.taskSupport === "required"
                ? { unsupported: "Requires MCP tasks" }
                : {}),
              description: tool.description?.slice(0, 240),
            }));
          });
          return { name, server, entries };
        } catch {
          return { name, server, entries: undefined };
        }
      }),
    );
    const current = catalogs.filter(
      ({ name, server }) => this.servers.get(name) === server && !server.signal.aborted,
    );
    return {
      tools: current.flatMap((c) => c.entries ?? []),
      unavailable: current.filter((c) => !c.entries).map((c) => c.name),
    };
  }

  async inspect(selection: Selection) {
    return this.select(selection, async (tool) => ({
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  async run(selection: Selection, args: Record<string, unknown>) {
    return this.select(
      selection,
      async (tool, client, signal) => {
        try {
          const result = await client.callTool(
            { name: tool.name, arguments: args },
            tool.outputSchema ? undefined : explicitContent,
            { signal },
          );
          signal.throwIfAborted();
          const { isError = false, content, structuredContent } = result;
          return { isError, content, structuredContent };
        } catch (error) {
          if (error instanceof McpError && error.code === ErrorCode.MethodNotFound)
            return { error: "The server rejected the unknown tool." } as const;
          throw error;
        }
      },
      true,
    );
  }

  private async select<T>(
    selection: Selection,
    use: (tool: Tool, client: Client, signal: AbortSignal) => Promise<T>,
    invoke = false,
  ) {
    const server = this.servers.get(selection.server);
    if (!server) return stale;
    const call = invoke ? { selection, sent: false } : undefined;
    try {
      const result = await this.withCatalog(
        server,
        async (tools, client, signal) => {
          const tool = tools.find((entry) => entry.name === selection.tool);
          if (
            this.servers.get(selection.server) !== server ||
            !tool ||
            revisions(selection.server, server, tools)(tool) !== selection.revision
          )
            return stale;
          if (invoke && tool.execution?.taskSupport === "required")
            return { error: "This tool requires MCP tasks, which Rome does not support." } as const;
          const outcome = await use(tool, client, signal);
          return call && !call.sent ? stale : outcome;
        },
        call,
      );
      if (this.servers.get(selection.server) === server && !server.signal.aborted) return result;
    } catch {
      // Local authorization failures leave the request unsent.
    }
    return call?.sent ? unknown : stale;
  }
}
