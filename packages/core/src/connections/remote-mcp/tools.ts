import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ToolListChangedNotificationSchema,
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
  const cancelled = Promise.withResolvers<never>();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([server.authorize(signal), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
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
  const canonical = JSON.stringify(
    [
      name,
      generation(connection),
      connection.url,
      connection.auth,
      connection.auth === "anonymous" ? null : connection.grantEpoch,
      sorted,
    ],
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
    selected?: string,
  ) {
    const lifetime = new AbortController();
    let signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(45000)]);
    const url = server.url;
    const client = new Client({ name: "Rome", version: "1.0" });
    let discovering = true;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (discovering) lifetime.abort();
    });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: async (input, init) => {
        const deadline =
          init?.method === "DELETE"
            ? AbortSignal.timeout(2000)
            : init?.signal
              ? AbortSignal.any([signal, init.signal])
              : signal;
        deadline.throwIfAborted();
        const headers = new Headers(init?.headers);
        if (server.auth !== "anonymous") {
          const token = await authorize(server, deadline);
          if (!/^[!-~]{1,8192}$/.test(token)) throw new Error("Invalid credential");
          headers.set("Authorization", "Bearer " + token);
        }
        deadline.throwIfAborted();
        if (server.url !== url) throw new Error("MCP endpoint changed");
        return this.request(input, { ...init, headers, signal: deadline });
      },
    });
    try {
      await client.connect(transport, { timeout: 10000 });
      const tools = await readCatalog(client, signal, selected);
      signal.throwIfAborted();
      discovering = false;
      if (server.url !== url) throw new Error("MCP endpoint changed");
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
        } catch (error) {
          // The SDK also uses InvalidParams and InvalidRequest for output validation after dispatch.
          if (
            error instanceof McpError &&
            (error.code === ErrorCode.MethodNotFound ||
              (!tool.outputSchema &&
                (error.code === ErrorCode.InvalidParams ||
                  error.code === ErrorCode.InvalidRequest)))
          )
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
          dispatched = invoke;
          return use(tool, client, signal);
        },
        invoke ? selection.tool : undefined,
      );
      if (this.servers.get(selection.server) === server && !server.signal.aborted) return result;
    } catch {
      // Only a call already handed to the SDK can have changed remote data.
    }
    return dispatched ? unknown : stale;
  }
}
