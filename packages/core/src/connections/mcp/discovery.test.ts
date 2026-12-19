import { getEventListeners } from "node:events";
import { afterEach, expect, it, rs } from "@rstest/core";
import { discoverMcpCatalog } from "./catalog.js";
import { createRemoteMcpClient, createRemoteMcpTransport } from "./protocol.js";

afterEach(() => void rs.restoreAllMocks());

const endpoint = new URL("https://tools.example/mcp");
const sseHeaders = { "content-type": "text/event-stream" };
const ok = (id: number | string, result: unknown) => ({ jsonrpc: "2.0", id, result });
const reply = (id: number, result: unknown) => Response.json(ok(id, result));
const sse = (msgs: object[]) =>
  new Response(msgs.map((m) => `data: ${JSON.stringify(m)}\n\n`).join(""), { headers: sseHeaders });

async function discover(
  onList: (id: number, cursor?: string) => Response,
  options: { selectedTool?: string; signal?: AbortSignal } = {},
) {
  const client = createRemoteMcpClient();
  rs.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "tools/list") return onList(id, params?.cursor);
    if (method === "tools/call") return reply(id, { content: [], structuredContent: { id: 1 } });
    if (method !== "initialize") return new Response(null, { status: 202 });
    return reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
    });
  });
  try {
    await client.connect(createRemoteMcpTransport(endpoint));
    const tools = await discoverMcpCatalog(client, options);
    return options.selectedTool ? await client.callTool({ name: options.selectedTool }) : tools;
  } finally {
    if (!options.signal?.aborted) await client.close();
  }
}

it("rejects conflicting or duplicate JSON batches before dispatching element 0", async () => {
  await expect(
    discover((id) => Response.json([ok(id, { tools: [] }), ok(id + 99, { tools: [] })])),
  ).rejects.toThrow();
  await expect(
    discover((id) => Response.json([ok(id, { tools: [] }), ok(id, { tools: [] })])),
  ).rejects.toThrow();
});

for (const useSse of [true, false]) {
  for (const mode of ["requests", "id", "nested"] as const) {
    it(`limits ${mode} over ${useSse ? "SSE" : "JSON"}`, async () => {
      await expect(
        discover((id) => {
          const pings =
            mode === "requests"
              ? Array.from({ length: 6 }, (_, i) => ({
                  jsonrpc: "2.0",
                  method: "ping",
                  id: 100 + i,
                }))
              : [];
          const reqs =
            mode === "nested"
              ? [{ name: "foo", inputSchema: { type: "object", required: Array(600).fill("x") } }]
              : [];
          const msgs = [...pings, ok(mode === "id" ? `0${id}` : id, { tools: reqs })];
          return useSse ? sse(msgs) : Response.json(msgs);
        }),
      ).rejects.toThrow();
    });
  }
}

it("releases SSE streams per page without leaking abort listeners", async () => {
  const controller = new AbortController();
  let cancelled = 0;
  let pages = 0;
  await discover(
    (id) => {
      expect(cancelled).toBe(pages++);
      const result = { tools: [], nextCursor: pages < 6 ? "next" : undefined };
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(Buffer.from(`data: ${JSON.stringify(ok(id, result))}\n\n`)),
        cancel: () => void cancelled++,
      });
      return new Response(stream, { headers: sseHeaders });
    },
    { signal: controller.signal },
  );
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("restores page-1 validators, rejects changed rereads, and enforces 2020-12 dependentRequired", async () => {
  const inputSchema = { type: "object" };
  const dep = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { id: { type: "number" }, status: { type: "string" } },
    dependentRequired: { id: ["status"] },
  };
  const d7 = (type: string) => ({
    $id: "https://example.com/shared",
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: { id: { type } },
  });
  const run = (selectedTool: string, schema: object, change = false) => {
    let reads = 0;
    return discover(
      (id, cursor) => {
        const s = change && reads++ ? d7("number") : schema;
        const tools = [
          { name: "other", inputSchema, outputSchema: d7("number") },
          { name: selectedTool, inputSchema, outputSchema: s },
        ];
        return reply(id, cursor ? { tools: [] } : { tools, nextCursor: "more" });
      },
      { selectedTool },
    );
  };
  await expect(run("dep", dep)).rejects.toThrow("Structured content");
  await expect(run("str", d7("string"))).rejects.toThrow("Structured content");
  await expect(run("str", d7("string"), true)).rejects.toThrow("changed");
});

it("rejects unsupported schemas including pattern with format while keeping discovery working", async () => {
  const call = (extra: object, selectedTool?: string) =>
    discover(
      (id) =>
        reply(id, {
          tools: [
            {
              name: "x",
              inputSchema: { type: "object" },
              outputSchema: { type: "object", ...extra },
            },
          ],
        }),
      { selectedTool },
    );
  const bad = [
    { $ref: "#" },
    { items: { type: "object" }, uniqueItems: true },
    { $async: true },
    { patternProperties: {} },
    { properties: { code: { type: "string", pattern: "^a$" } } },
    { properties: { date: { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } } },
    { description: "x".repeat(32_769) },
    { $schema: "https://invalid.example/schema" },
  ];
  for (const extra of bad) {
    await call(extra);
    await expect(call(extra, "x")).rejects.toThrow(/schema/i);
  }
  await expect(call({ "x-vendor": true, unevaluatedProperties: false }, "x")).rejects.toThrow(
    "Structured content",
  );
});

it("caps pagination and rejects duplicate tool names even with empty cursor", async () => {
  const tool = { name: "one", inputSchema: { type: "object" } };
  const page = (tools: object[]) => discover((id) => reply(id, { tools, nextCursor: "" }));
  await expect(page([tool])).rejects.toThrow("Duplicate");
  await expect(page([])).rejects.toThrow("page limit");
});
