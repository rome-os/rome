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

it("follows an empty cursor and checks the remaining count before parsing tools", async () => {
  const client = new Client({ name: "test", version: "1" });
  const request = rs
    .spyOn(client, "request")
    .mockResolvedValueOnce({
      tools: [{ name: "one", inputSchema: { type: "object" } }],
      nextCursor: "",
    })
    .mockResolvedValueOnce({ tools: Array(128).fill({}) });
  await expect(readCatalog(client, new AbortController().signal)).rejects.toThrow(
    "MCP catalog too large",
  );
  expect(request.mock.calls[1]?.[0].params).toEqual({ cursor: "" });
});

it("cancels an in-flight page", async () => {
  const client = new Client({ name: "test", version: "1" });
  rs.spyOn(client, "request").mockImplementation(
    (_req, _schema, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)),
      ),
  );
  const controller = new AbortController();
  const pending = readCatalog(client, controller.signal);
  controller.abort(new Error("stopped"));
  await expect(pending).rejects.toThrow("stopped");
});
