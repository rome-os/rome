import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

async function* pages(client: Client) {
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const { tools, nextCursor } = await client.listTools({ cursor });
    yield tools;
    if (nextCursor === undefined) return;
    cursor = nextCursor;
  }
  throw new Error("MCP tool catalog exceeds 100 pages");
}

/** Internal to Connections. The operator must trust the endpoint and its tool schemas. */
export function remoteMcp(endpoint: string, bearer?: string) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS MCP endpoint without credentials or a fragment");
  }
  if (bearer !== undefined && !bearer.trim()) throw new Error("Empty MCP bearer token");

  async function session<T>(use: (client: Client) => Promise<T>) {
    const client = new Client({ name: "rome", version: "1" });
    const deadline = AbortSignal.timeout(60_000);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined },
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
        }),
    });
    try {
      await client.connect(transport);
      return await use(client);
    } finally {
      // Cleanup failure says nothing about the outcome of a write.
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  return {
    listTools: () =>
      session(async (client) => {
        const catalog: Tool[] = [];
        for await (const tools of pages(client)) catalog.push(...tools);
        return catalog;
      }),
    async callTool(name: string, args: Record<string, unknown>) {
      const snapshot = JSON.parse(JSON.stringify(args));
      if (!isDeepStrictEqual(args, snapshot))
        throw new Error("MCP arguments must round-trip through JSON");
      const params = { name, arguments: snapshot };
      return session(async (client) => {
        for await (const tools of pages(client)) {
          // The SDK keeps output validators only for the last page it listed.
          if (tools.some((tool) => tool.name === name)) return client.callTool(params);
        }
        throw new Error("Tool missing from MCP catalog");
      });
    },
  };
}
