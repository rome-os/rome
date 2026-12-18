import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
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
const generations = new WeakMap<McpEndpoint, string>();
function generation(endpoint: McpEndpoint) {
  const current = generations.get(endpoint) ?? randomUUID();
  generations.set(endpoint, current);
  return current;
}

async function validOutput(schema: object, output: object) {
  const draft7 =
    "$schema" in schema && schema.$schema === "http://json-schema.org/draft-07/schema#";
  const ajv = createRequire(import.meta.url).resolve(draft7 ? "ajv" : "ajv/dist/2020.js");
  const worker = new Worker(
    `
 const {workerData:{ajv,schema,output},parentPort}=require("node:worker_threads");
 const Ajv=require(ajv);
 const validate=new Ajv({strict:false,ownProperties:true,logger:false}).compile(schema);
 parentPort.postMessage(validate(output)===true);
 `,
    {
      eval: true,
      workerData: { ajv, schema, output },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    },
  );
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      worker.once("message", (value) => resolve(value === true));
      worker.once("error", () => resolve(false));
      worker.once("exit", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  } finally {
    await worker.terminate();
  }
}
export type Selection = { server: string; tool: string; revision: string };

function revisions(name: string, connection: McpEndpoint, tools: Tool[]) {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const canonical = JSON.stringify(
    [
      name,
      generation(connection),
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
  ) {
    const lifetime = new AbortController();
    let signal = AbortSignal.any([server.signal, lifetime.signal, AbortSignal.timeout(45000)]);
    const bearer = server.auth === "anonymous" ? undefined : await server.authorize(signal);
    if (server.auth !== "anonymous" && !/^[!-~]{1,8192}$/.test(bearer ?? ""))
      throw new Error("Missing or invalid credential");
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
          const raw = await client.request(
            { method: "tools/call", params: { name: tool.name, arguments: args } },
            z.unknown(),
            {
              signal,
              timeout: 30000,
            },
          );
          signal.throwIfAborted();
          if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "content")) return unknown;
          const result = CallToolResultSchema.parse(raw);
          if (
            tool.outputSchema &&
            !result.isError &&
            (!result.structuredContent ||
              !(await validOutput(tool.outputSchema, result.structuredContent)))
          )
            return unknown;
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
          this.servers.get(selection.server) !== server ||
          !tool ||
          revisions(selection.server, server, tools)(tool) !== selection.revision
        )
          return stale;
        if (invoke && tool.execution?.taskSupport === "required")
          return { error: "This tool requires MCP tasks, which Rome does not support." } as const;
        dispatched = invoke;
        return use(tool, client, signal);
      });
      if (this.servers.get(selection.server) === server && !server.signal.aborted) return result;
    } catch {
      // Only a call already handed to the SDK can have changed remote data.
    }
    return dispatched ? unknown : stale;
  }
}
