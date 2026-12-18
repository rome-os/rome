import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { readCatalog } from "../../remote-mcp/catalog.js";
import { remoteFetch } from "../../remote-mcp/transport.js";

export type McpEndpoint = {
  name: string;
  url: string;
  grantEpoch: string;
  signal: AbortSignal;
  authorize(signal: AbortSignal): Promise<string | undefined>;
};
export type Selection = { server: string; tool: string; revision: string };

function revisions(connection: McpEndpoint, tools: Tool[]) {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const canonical = JSON.stringify([connection.name, connection.grantEpoch, sorted], (_, value) =>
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
  ) {
    const lifetime = new AbortController();
    let signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(45000)]);
    const bearer = await server.authorize(signal);
    signal.throwIfAborted();
    const client = new Client({ name: "Rome", version: "1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: bearer ? { headers: { Authorization: "Bearer " + bearer } } : undefined,
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: (input, init) => {
        const deadline = init?.method === "DELETE" ? AbortSignal.timeout(2000) : signal;
        deadline.throwIfAborted();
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
      signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(32000)]);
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
          const entries = await this.withCatalog(server, async (tools) => {
            const revision = revisions(server, tools);
            return tools.map((tool) => ({
              server: server.name,
              tool: tool.name,
              revision: revision(tool),
              ...(tool.execution?.taskSupport === "required"
                ? { unsupported: "Requires MCP tasks" }
                : {}),
              description: tool.description?.slice(0, 240),
            }));
          });
          return { server, entries };
        } catch {
          return { server, entries: undefined };
        }
      }),
    );
    const current = catalogs.filter(
      ({ server }) => this.servers.get(server.name) === server && !server.signal.aborted,
    );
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
          if (tool.outputSchema && !result.isError && !result.structuredContent) return unknown;
          return {
            isError: result.isError === true,
            content: result.content,
            structuredContent: result.structuredContent,
          };
        } catch (error) {
          if (error instanceof McpError && [-32600, -32601, -32602].includes(error.code))
            return {
              error: "The server rejected the request. Check the tool name and arguments.",
            } as const;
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
        if (
          this.servers.get(server.name) !== server ||
          !tool ||
          revisions(server, tools)(tool) !== selection.revision
        )
          return stale;
        if (invoke && tool.execution?.taskSupport === "required")
          return { error: "This tool requires MCP tasks, which Rome does not support." } as const;
        dispatched = invoke;
        return use(tool, client, signal);
      });
      if (this.servers.get(server.name) === server && !server.signal.aborted) return result;
    } catch {
      // Only a call already handed to the SDK can have changed remote data.
    }
    return dispatched ? unknown : stale;
  }
}
