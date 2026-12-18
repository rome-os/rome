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
    const result = await client.request(
      { method: "tools/list", params: { cursor } },
      ListToolsResultSchema,
      { timeout: 15000 },
    );
    remaining -= Buffer.byteLength(JSON.stringify(result.tools));
    if (remaining < 0 || tools.length + result.tools.length > 128)
      throw new Error("MCP catalog too large");
    for (const tool of result.tools) {
      const name = tool.name;
      if (names.has(name)) throw new Error("Duplicate MCP tool");
      names.add(name);
    }
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  signal.throwIfAborted();
  if (cursor) throw new Error("Cannot attach tools");
  return tools;
}
