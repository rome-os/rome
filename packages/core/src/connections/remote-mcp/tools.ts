import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { readCatalog } from "../../remote-mcp/catalog.js";
import { publicEndpoint, remoteFetch } from "../../remote-mcp/transport.js";

type Server = { name: string; url: string; bearer?: string };
type Connection = Server & { id: string; lifetime: AbortController };
export type Selection = { server: string; tool: string; revision: string };

function revision(connection: Connection, tool: Tool) {
  return createHash("sha256").update(connection.id).update(JSON.stringify(tool)).digest("hex");
}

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
  private readonly servers = new Map<string, Connection>();
  constructor(private readonly request: typeof remoteFetch = remoteFetch) {}

  connect(server: Server) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(server.name) || !publicEndpoint(new URL(server.url)))
      throw new Error("Invalid remote MCP server");
    if (server.bearer !== undefined && !/^[!-~]{1,8192}$/.test(server.bearer))
      throw new Error("Invalid bearer token");
    if (this.servers.size >= 16) throw new Error("Too many MCP servers");
    if (this.servers.has(server.name)) throw new Error("Duplicate remote MCP server");
    this.servers.set(server.name, { ...server, id: randomUUID(), lifetime: new AbortController() });
  }

  disconnect(name: string) {
    const server = this.servers.get(name);
    this.servers.delete(name);
    server?.lifetime.abort();
  }

  private async withCatalog<T>(
    server: Connection,
    use: (tools: Tool[], client: Client, signal: AbortSignal) => Promise<T>,
  ) {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([
      server.lifetime.signal,
      lifetime.signal,
      AbortSignal.timeout(45000),
    ]);
    const client = new Client({ name: "Rome", version: "1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: server.bearer
        ? { headers: { Authorization: "Bearer " + server.bearer } }
        : undefined,
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: (input, init) => {
        signal.throwIfAborted();
        const deadline =
          init?.method === "DELETE" ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : signal;
        return this.request(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
        });
      },
    });
    try {
      await client.connect(transport, { timeout: 10000 });
      const tools = await readCatalog(client, signal);
      signal.throwIfAborted();
      return await use(tools, client, signal);
    } finally {
      await transport.terminateSession().catch(() => {});
      lifetime.abort();
      await client.close().catch(() => {});
    }
  }

  async list() {
    const catalogs = await Promise.all(
      [...this.servers.values()].map(async (server) => {
        try {
          const entries = await this.withCatalog(server, async (tools) =>
            tools.map((tool) => ({
              server: server.name,
              tool: tool.name,
              revision: revision(server, tool),
              description: tool.description?.slice(0, 240),
            })),
          );
          return { server, entries };
        } catch {
          return { server, entries: undefined };
        }
      }),
    );
    const current = catalogs.filter(({ server }) => !server.lifetime.signal.aborted);
    return {
      tools: current.flatMap((c) => c.entries ?? []),
      unavailable: current.filter((c) => !c.entries).map((c) => c.server.name),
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
          const result = await client.callTool({ name: tool.name, arguments: args }, undefined, {
            signal,
            timeout: 30000,
          });
          signal.throwIfAborted();
          return {
            isError: result.isError === true,
            content: result.content,
            structuredContent: result.structuredContent,
          };
        } catch {
          return unknown;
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
    let dispatched = false;
    try {
      const result = await this.withCatalog(server, async (tools, client, signal) => {
        const tool = tools.find((entry) => entry.name === selection.tool);
        if (!tool || revision(server, tool) !== selection.revision) return stale;
        dispatched = invoke;
        return use(tool, client, signal);
      });
      if (!server.lifetime.signal.aborted) return result;
    } catch {
      // Only a call already handed to the SDK can have changed remote data.
    }
    return dispatched ? unknown : stale;
  }
}
