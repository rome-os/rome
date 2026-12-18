import { remoteClient, remoteTransport } from "./guard.js";
import { remoteFetch } from "./transport.js";
import { readCatalog } from "./catalog.js";
import { expect, it, rs } from "@rstest/core";

async function discover(list: (id: number) => Response, controller = new AbortController()) {
  const client = remoteClient();
  const mock = rs.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "tools/list") return list(id);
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
    return await readCatalog(client, signal);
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

it("defers compilation until invocation and isolates reused schema IDs", async () => {
  const client = remoteClient();
  const tool = (name: string, type: string) => ({
    name,
    inputSchema: { type: "object" },
    outputSchema: {
      $id: "https://example.org/receipt",
      type: "object",
      properties: { id: { type } },
    },
  });
  const transport = remoteTransport(new URL("https://tools.example/mcp"), {
    fetch: async (_, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = JSON.parse(String(init.body));
      if (id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "x", version: "1" },
        });
      if (method === "tools/list")
        return reply({
          tools: [tool("one", "string"), tool("two", "number"), tool("unused", "invalid")],
        });
      return reply({ content: [], structuredContent: { id: "string" } });
    },
  });
  try {
    await client.connect(transport);
    await readCatalog(client, new AbortController().signal);
    await expect(client.callTool({ name: "one" })).resolves.toHaveProperty("content");
    await expect(client.callTool({ name: "two" })).rejects.toThrow("Structured content");
  } finally {
    await client.close();
  }
});

it("rejects oversized schemas during discovery", async () => {
  const outputSchema = { type: "object", description: "x".repeat(32768) };
  const tools = [{ name: "x", inputSchema: { type: "object" }, outputSchema }];
  await expect(
    discover((id) => Response.json({ jsonrpc: "2.0", id, result: { tools } })),
  ).rejects.toThrow("schema too large");
});
