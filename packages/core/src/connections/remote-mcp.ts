import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const operationMs = 60_000;

function requestOptions(expiresAt: number) {
  // Aborting fetch alone leaves the SDK waiting for a streamed reply.
  const timeout = Math.ceil(expiresAt - performance.now());
  if (timeout <= 0) throw new Error("MCP operation timed out");
  return { timeout };
}

async function* pages(client: Client, expiresAt: number) {
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const { tools, nextCursor } = await client.listTools({ cursor }, requestOptions(expiresAt));
    yield tools;
    if (nextCursor === undefined) return;
    cursor = nextCursor;
  }
  throw new Error("MCP tool catalog exceeds 100 pages");
}

/**
 * Internal to Connections. The operator must trust the endpoint and its tool schemas.
 * A successful call does not guarantee that the result satisfies JSON Schema 2020-12.
 * The default validator in MCP SDK 1.29.0 ignores `dependentRequired`. For example,
 * it accepts `{"id":1}` when `{"dependentRequired":{"id":["status"]}}` requires a status.
 */
export function remoteMcp(endpoint: string, bearer?: string) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS MCP endpoint without credentials or a fragment");
  }
  if (bearer !== undefined && !bearer.trim()) throw new Error("Empty MCP bearer token");

  async function session<T>(use: (client: Client, expiresAt: number) => Promise<T>) {
    const client = new Client({ name: "rome", version: "1" });
    const expiresAt = performance.now() + operationMs;
    const deadline = AbortSignal.timeout(operationMs);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined },
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          // Either signal can already be aborted when the SDK sends DELETE.
          signal:
            init?.method === "DELETE"
              ? AbortSignal.timeout(2_000)
              : init?.signal
                ? AbortSignal.any([init.signal, deadline])
                : deadline,
        }),
    });
    try {
      await client.connect(transport, requestOptions(expiresAt));
      return await use(client, expiresAt);
    } finally {
      // Cleanup failure says nothing about the outcome of a write.
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  return {
    listTools: () =>
      session(async (client, expiresAt) => {
        const catalog: Tool[] = [];
        for await (const tools of pages(client, expiresAt)) catalog.push(...tools);
        return catalog;
      }),
    async callTool(name: string, args: Record<string, unknown>) {
      const snapshot = JSON.parse(JSON.stringify(args));
      if (!isDeepStrictEqual(args, snapshot))
        throw new Error("MCP arguments must round-trip through JSON");
      const params = { name, arguments: snapshot };
      return session(async (client, expiresAt) => {
        for await (const tools of pages(client, expiresAt)) {
          // The SDK keeps output validators only for the last page it listed.
          if (tools.some((tool) => tool.name === name))
            return client.callTool(params, undefined, requestOptions(expiresAt));
        }
        throw new Error("Tool missing from MCP catalog");
      });
    },
  };
}
