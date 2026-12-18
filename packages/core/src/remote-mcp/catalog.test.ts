import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { it, expect, rs } from "@rstest/core";
import { readCatalog } from "./catalog.js";

it("rejects duplicate names across pages and stops at the page limit", async () => {
  const client = new Client({ name: "test", version: "1" });
  const request = rs.spyOn(client, "request").mockResolvedValue({
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
    nextCursor: "more",
  });
  const { signal } = new AbortController();
  await expect(readCatalog(client, signal)).rejects.toThrow("Duplicate MCP tool");
  request.mockClear().mockResolvedValue({ tools: [], nextCursor: "more" });
  await expect(readCatalog(client, signal)).rejects.toThrow("Cannot attach tools");
  expect(request).toHaveBeenCalledTimes(10);
});
