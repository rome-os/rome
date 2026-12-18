import { prepare } from "./guard.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { isDeepStrictEqual } from "node:util";

export async function readCatalog(client: Client, signal: AbortSignal, selected?: string) {
  const tools: Tool[] = [];
  const names = new Set<string>();
  let remaining = 1024 * 1024;
  let cursor: string | undefined;
  let earlier: { cursor?: string; tools: Tool[] } | undefined;
  const list = (cursor?: string) => {
    signal.throwIfAborted();
    const close = () => void client.close();
    signal.addEventListener("abort", close, { once: true });
    return client
      .listTools({ cursor }, { signal, timeout: 15000 })
      .finally(() => signal.removeEventListener("abort", close));
  };
  for (let page = 0; page < 10; page++) {
    const result = await list(cursor);
    remaining -= Buffer.byteLength(JSON.stringify(result.tools));
    if (remaining < 0 || tools.length + result.tools.length > 128)
      throw new Error("MCP catalog too large");
    for (const tool of result.tools) {
      if (names.has(tool.name)) throw new Error("Duplicate MCP tool");
      names.add(tool.name);
      tools.push(tool);
      if (tool.name === selected && result.nextCursor !== undefined)
        earlier = { cursor, tools: result.tools };
    }
    cursor = result.nextCursor;
    if (cursor === undefined) {
      // SDK 1.29 retains task metadata and output validators only for the last page read.
      let selectedPage = result.tools;
      if (earlier) {
        const page = await list(earlier.cursor);
        selectedPage = page.tools;
        if (!isDeepStrictEqual(page.tools, earlier.tools)) throw new Error("MCP tool changed");
      }
      const output = selectedPage.find((t) => t.name === selected)?.outputSchema;
      if (output) prepare(output);
      return tools;
    }
  }
  throw new Error("Cannot attach tools");
}
