import { remoteClient, remoteTransport } from "./guard.js";
import { readCatalog } from "./catalog.js";
import { expect, it, rs, afterEach } from "@rstest/core";

afterEach(() => void rs.restoreAllMocks());
const event = (m: object) => "data: " + JSON.stringify(m) + "\n\n";
const headers = { "content-type": "text/event-stream" };
const endpoint = new URL("https://tools.example/mcp");
const reply = (id: number, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
async function discover(
  list: (id: number, cursor?: string) => Response,
  selected?: string,
  signal = new AbortController().signal,
) {
  const client = remoteClient();
  rs.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "tools/list") return list(id, params?.cursor);
    if (method === "tools/call") return reply(id, { content: [], structuredContent: { id: "x" } });
    if (method !== "initialize") return new Response(null, { status: 202 });
    const serverInfo = { name: "test", version: "1" };
    const protocolVersion = params.protocolVersion;
    return reply(id, { protocolVersion, capabilities: { tools: {} }, serverInfo });
  });

  try {
    await client.connect(remoteTransport(endpoint));
    await readCatalog(client, signal, selected);
    if (selected) return await client.callTool({ name: selected });
  } finally {
    if (!signal.aborted) await client.close();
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
          return new Response(batch.map(event).join(""), { headers });
        }),
      ).rejects.toThrow();
    });
  }
}
it("cancels an in-flight SDK page and its HTTP body", async () => {
  const controller = new AbortController();
  const cancel = rs.fn();
  const pending = discover(
    () => {
      setTimeout(() => controller.abort(), 10);
      return new Response(new ReadableStream({ cancel }), { headers });
    },
    undefined,
    controller.signal,
  );
  await expect(pending).rejects.toThrow();
  await rs.waitFor(() => expect(cancel).toHaveBeenCalled());
});

it("restores the selected validator on page one and rejects a changed reread", async () => {
  const inputSchema = { type: "object" };
  const $id = "http://json-schema.org/draft-07/schema#";
  function tool(name: string, type: string) {
    const outputSchema = { $id, type: "object", properties: { id: { type } } };
    return { name, inputSchema, outputSchema };
  }
  const run = (change = false) => {
    let reads = 0;
    return discover((id, cursor) => {
      const type = change && reads++ ? "string" : "number";
      const tools = [tool("one", "string"), tool("two", type), tool("unused", "invalid")];
      const result = cursor ? { tools: [] } : { tools, nextCursor: "more" };
      return reply(id, result);
    }, "two");
  };
  await expect(run()).rejects.toThrow("Structured content");
  await expect(run(true)).rejects.toThrow("MCP tool changed");
});

it("isolates unsafe schemas and validates 2020-12 keywords", async () => {
  const call = (schema: object, selected?: string) => {
    const inputSchema = { type: "object" };
    const outputSchema = { type: "object", ...schema };
    const tools = [{ name: "x", inputSchema, outputSchema }];
    return discover((id) => reply(id, { tools }), selected);
  };
  for (const schema of [
    { $ref: "#" },
    { items: { type: "object" }, uniqueItems: true },
    { $async: true },
    { patternProperties: {} },
    { properties: { x: { pattern: "x" } } },
    { description: "x".repeat(32768) },
    { $schema: "invalid" },
  ]) {
    await call(schema);
    await expect(call(schema, "x")).rejects.toThrow(/schema/);
  }
  const properties = {
    patternProperties: { type: "object", readOnly: true },
    date: { type: "string", format: "date", pattern: "x" },
  };
  await call({ properties, "x-fastmcp-wrap-result": true }, "x");
  const $schema = "https://json-schema.org/draft/2020-12/schema";
  await expect(call({ $schema, unevaluatedProperties: false }, "x")).rejects.toThrow(
    "Structured content",
  );
});
it("caps pagination and detects duplicates even after an empty cursor", async () => {
  const tool = { name: "one", inputSchema: { type: "object" } };
  const page = (tools: object[]) => discover((id) => reply(id, { tools, nextCursor: "" }));
  await expect(page([tool])).rejects.toThrow("Duplicate");
  await expect(page([])).rejects.toThrow("Cannot attach");
  await expect(page(Array(129).fill(tool))).rejects.toThrow("too large");
});

it("releases completed streams before the next page", async () => {
  let cancelled = 0;
  await discover((id) => {
    expect(cancelled).toBe(id - 1);
    const result = { tools: [], nextCursor: id < 6 ? "more" : undefined };
    const data = Buffer.from(event({ jsonrpc: "2.0", id, result }));
    const start = (c: ReadableStreamDefaultController) => c.enqueue(data);
    const stream = new ReadableStream({
      start,
      cancel: () => {
        cancelled++;
      },
    });
    return new Response(stream, { headers });
  });
});
it("rejects ambiguous media types", async () => {
  const headers = { "content-type": "application/json, text/event-stream" };
  const body = event({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  await expect(discover(() => new Response(body, { headers }))).rejects.toThrow();
});
