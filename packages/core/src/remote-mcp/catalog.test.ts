import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { it, expect, rs } from "@rstest/core";
import { readCatalog } from "./catalog.js";

it("rejects duplicate names across pages and stops at the page limit", async () => {
  const client = new Client({ name: "test", version: "1" });
  const request = rs.spyOn(client, "listTools").mockResolvedValue({
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
    nextCursor: "more",
  });
  const { signal } = new AbortController();
  await expect(readCatalog(client, signal)).rejects.toThrow("Duplicate MCP tool");
  request.mockClear().mockResolvedValue({ tools: [], nextCursor: "more" });
  await expect(readCatalog(client, signal)).rejects.toThrow("Cannot attach tools");
  expect(request).toHaveBeenCalledTimes(10);
});

it("follows an empty cursor and bounds the combined page count", async () => {
  const client = new Client({ name: "test", version: "1" });
  const request = rs
    .spyOn(client, "listTools")
    .mockResolvedValueOnce({
      tools: [{ name: "one", inputSchema: { type: "object" } }],
      nextCursor: "",
    })
    .mockResolvedValueOnce({ tools: Array(128).fill({}) });
  await expect(readCatalog(client, new AbortController().signal)).rejects.toThrow(
    "MCP catalog too large",
  );
  expect(request.mock.calls[1]?.[0]).toEqual({ cursor: "" });
});

it("cancels an in-flight page", async () => {
  const client = new Client({ name: "test", version: "1" });
  rs.spyOn(client, "listTools").mockImplementation(
    (_req, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)),
      ),
  );
  const controller = new AbortController();
  const pending = readCatalog(client, controller.signal);
  controller.abort(new Error("stopped"));
  await expect(pending).rejects.toThrow("stopped");
});

it("stops the HTTP body when discovery is cancelled through the SDK", async () => {
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  const { remoteFetch } = await import("./transport.js");
  const client = new Client({ name: "test", version: "1" });
  const cancelled = rs.fn();
  const controller = new AbortController();
  const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "initialize")
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        },
      });
    if (method !== "tools/list") return new Response(null, { status: 202 });
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(": ping\n\n"));
        },
        cancel: cancelled,
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://tools.example/mcp"), {
        fetch: (url, init) => remoteFetch(url, { ...init, signal: controller.signal }),
      }),
    );
    fetchMock.mockClear();
    const pending = readCatalog(client, controller.signal);
    await rs.waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => String(init?.body).includes("tools/list")),
      ).toBe(true),
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    await rs.waitFor(() => expect(cancelled).toHaveBeenCalled());
  } finally {
    await client.close();
    fetchMock.mockRestore();
  }
});
