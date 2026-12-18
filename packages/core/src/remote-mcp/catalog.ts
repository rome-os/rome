import { operationSignal } from "./transport.js";
import { z } from "zod";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

export async function readCatalog(client: Client, signal: AbortSignal) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  let remaining = 1024 * 1024;
  const names = new Set<string>();
  for (let page = 0; page < 10; page++) {
    signal.throwIfAborted();
    // Validate the MCP envelope without compiling arbitrary remote
    // output schemas into the SDK client's long-lived Ajv cache.
    // SDK 1.29 keeps abort listeners after success. Forward cancellation
    // only while this page is pending, including during the first request.
    const pageAbort = new AbortController();
    const cancel = () => pageAbort.abort();
    signal.addEventListener("abort", cancel);
    const network = new AbortController();
    let raw: unknown;
    try {
      raw = await operationSignal.run(network.signal, () =>
        client.request({ method: "tools/list", params: { cursor } }, z.unknown(), {
          timeout: 15000,
          signal: pageAbort.signal,
        }),
      );
    } catch (error) {
      // A rejected send can leave a handler installed in SDK 1.29.
      network.abort();
      if (!pageAbort.signal.aborted) pageAbort.abort();
      signal.throwIfAborted();
      throw error;
    } finally {
      network.abort();
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    if (!raw || typeof raw !== "object" || !("tools" in raw) || !Array.isArray(raw.tools))
      throw new Error("Invalid MCP catalog");
    if (tools.length + raw.tools.length > 128) throw new Error("MCP catalog too large");
    remaining -= Buffer.byteLength(JSON.stringify(raw.tools));
    if (remaining < 0) throw new Error("MCP catalog too large");
    const result = ListToolsResultSchema.parse(raw);
    for (const tool of result.tools) {
      const name = tool.name;
      if (names.has(name)) throw new Error("Duplicate MCP tool");
      names.add(name);
    }
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  signal.throwIfAborted();
  if (cursor !== undefined) throw new Error("Cannot attach tools");
  return tools;
}
