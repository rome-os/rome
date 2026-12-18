import { remoteClient, remoteTransport } from "./guard.js";
import { remoteFetch } from "./transport.js";
import { readCatalog } from "./catalog.js";
import { expect, it, rs } from "@rstest/core";

async function discover(
  list: (id: number, cursor?: string) => Response,
  controller = new AbortController(),
  selected?: string,
) {
  const client = remoteClient();
  const mock = rs.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "tools/list") return list(id, params?.cursor);
    if (method === "tools/call")
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [], structuredContent: { id: "x" } },
      });
    if (method !== "initialize") return new Response(null, { status: 202 });
    const serverInfo = { name: "test", version: "1" };
    const result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo,
    };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const { signal } = controller;
  try {
    await client.connect(
      remoteTransport(new URL("https://tools.example/mcp"), {
        fetch: (url, init) => remoteFetch(url, { ...init, signal }),
      }),
    );
    await readCatalog(client, signal, selected);
    if (selected) return await client.callTool({ name: selected });
  } finally {
    await client.close();
    mock.mockRestore();
  }
}

for (const events of [true, false]) {
  for (const mode of ["requests", "id", "nested"]) {
    it("limits " + mode + " over " + (events ? "SSE" : "JSON"), async () => {
      await expect(
        discover((id) => {
          const jsonrpc = "2.0";
          const ping = (_: unknown, i: number) => ({ jsonrpc, method: "ping", id: 100 + i });
          const messages = mode === "requests" ? Array.from({ length: 10 }, ping) : [];
          const inputSchema = { type: "object", required: Array(1000).fill("x") };
          const tools = mode === "nested" ? [{ name: "foo", inputSchema }] : [];
          const batch = [
            ...messages,
            { jsonrpc, id: mode === "id" ? "0" + id : id, result: { tools } },
          ];
          if (!events) return Response.json(batch);
          const body = batch.map((m) => "data: " + JSON.stringify(m) + "\n\n").join("");
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }),
      ).rejects.toThrow();
    });
  }
}
it("cancels an in-flight SDK page and its HTTP body", async () => {
  const controller = new AbortController();
  const cancel = rs.fn();
  const pending = discover(() => {
    setTimeout(() => controller.abort(), 10);
    return new Response(new ReadableStream({ cancel }), {
      headers: { "content-type": "text/event-stream" },
    });
  }, controller);
  await expect(pending).rejects.toThrow();
  await rs.waitFor(() => expect(cancel).toHaveBeenCalled());
});

it("restores the selected validator on page one and rejects a changed reread", async () => {
  const tool = (name: string, type: string) => ({
    name,
    inputSchema: { type: "object" },
    outputSchema: {
      $id: "https://example.org/receipt",
      type: "object",
      properties: { id: { type } },
    },
  });
  const run = (change = false) => {
    let reads = 0;
    return discover(
      (id, cursor) => {
        const type = change && reads++ ? "string" : "number";
        const tools = [tool("one", "string"), tool("two", type), tool("unused", "invalid")];
        const result = cursor ? { tools: [] } : { tools, nextCursor: "more" };
        return Response.json({ jsonrpc: "2.0", id, result });
      },
      undefined,
      "two",
    );
  };
  await expect(run()).rejects.toThrow("Structured content");
  await expect(run(true)).rejects.toThrow("MCP tool changed");
});

it("rejects oversized, regex and asynchronous schemas during discovery", async () => {
  for (const schema of [
    { properties: { text: { pattern: "a+" } } },
    { patternProperties: {} },
    { $async: true },
    { description: "x".repeat(32768) },
  ]) {
    const outputSchema = { type: "object", ...schema };
    const tools = [{ name: "x", inputSchema: { type: "object" }, outputSchema }];
    await expect(
      discover((id) => Response.json({ jsonrpc: "2.0", id, result: { tools } })),
    ).rejects.toThrow(/schema/);
  }
});
it("uses the destination guard by default", async () => {
  const mock = rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unprotected"));
  try {
    await expect(
      remoteClient().connect(remoteTransport(new URL("https://127.0.0.1/"), {})),
    ).rejects.toThrow("public HTTPS");
    expect(mock).not.toHaveBeenCalled();
  } finally {
    mock.mockRestore();
  }
});
