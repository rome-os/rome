// Bounded paginated tool discovery for remote MCP servers.
// Contract: docs/design/connections.md (item 11).

import { isDeepStrictEqual } from "node:util";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { compileOutputSchema } from "./protocol.js";

const MAX_PAGES = 10;
const MAX_TOOLS = 128;
const MAX_CATALOG_BYTES = 1024 * 1024;
const PAGE_TIMEOUT_MS = 15_000;

export type DiscoverCatalogOptions = {
  signal?: AbortSignal;
  selectedTool?: string;
};

/** Reads all catalog pages within bounds and restores SDK metadata for selectedTool. */
export async function discoverMcpCatalog(
  client: Client,
  options: DiscoverCatalogOptions = {},
): Promise<Tool[]> {
  const { signal: callerSignal, selectedTool } = options;
  const tools: Tool[] = [];
  const seenNames = new Set<string>();
  let remainingBytes = MAX_CATALOG_BYTES;
  let cursor: string | undefined;
  let earlierPage: { cursor?: string; tools: Tool[] } | undefined;

  // Bridge through a per-page controller because SDK 1.29 retains abort listeners on callerSignal.
  const listPage = async (pageCursor?: string) => {
    callerSignal?.throwIfAborted();
    const pageAbort = new AbortController();
    const onAbort = () => {
      pageAbort.abort(callerSignal?.reason);
      void client.close();
    };
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await client.listTools(pageCursor === undefined ? undefined : { cursor: pageCursor }, {
        signal: pageAbort.signal,
        timeout: PAGE_TIMEOUT_MS,
      });
    } finally {
      callerSignal?.removeEventListener("abort", onAbort);
    }
  };

  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await listPage(cursor);
    remainingBytes -= Buffer.byteLength(JSON.stringify(result.tools));
    if (remainingBytes < 0 || tools.length + result.tools.length > MAX_TOOLS) {
      throw new Error("MCP catalog too large");
    }
    for (const tool of result.tools) {
      if (seenNames.has(tool.name)) throw new Error("Duplicate MCP tool");
      seenNames.add(tool.name);
      tools.push(tool);
      if (tool.name === selectedTool && result.nextCursor !== undefined) {
        earlierPage = { cursor, tools: result.tools };
      }
    }
    cursor = result.nextCursor;
    if (cursor === undefined) {
      // SDK 1.29 keeps output validators and task metadata only for the most recent page read.
      let selectedTools = result.tools;
      if (earlierPage) {
        const reread = await listPage(earlierPage.cursor);
        if (!isDeepStrictEqual(reread.tools, earlierPage.tools)) {
          throw new Error("MCP catalog changed during discovery");
        }
        selectedTools = reread.tools;
      }
      const outputSchema = selectedTools.find((tool) => tool.name === selectedTool)?.outputSchema;
      if (outputSchema) compileOutputSchema(outputSchema);
      return tools;
    }
  }
  throw new Error("MCP catalog exceeded page limit");
}
