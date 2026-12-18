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
        fetch: remoteFetch,
      }),
    );
    const errors = rs.fn();
    client.onerror = errors;
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n'),
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    expect(await readCatalog(client, controller.signal)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(errors).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", id: 2, error: { code: -32603, message: "refused" } }),
    );
    await expect(readCatalog(client, controller.signal)).rejects.toThrow("refused");
    expect(
      fetchMock.mock.calls.some(([, init]) =>
        String(init?.body).includes("notifications/cancelled"),
      ),
    ).toBe(false);
    fetchMock.mockClear();
    const pending = readCatalog(client, controller.signal);
    await rs.waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => String(init?.body).includes("tools/list")),
      ).toBe(true),
    );
    controller.abort(new Error("private reason"));
    await expect(pending).rejects.toThrow("private reason");
    expect(
      fetchMock.mock.calls.some(([, init]) => String(init?.body).includes("private reason")),
    ).toBe(false);
    await rs.waitFor(() => expect(cancelled).toHaveBeenCalled());
  } finally {
    await client.close();
    fetchMock.mockRestore();
  }
});
