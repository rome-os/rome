import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterEach, expect, it, rs } from "@rstest/core";
import { z } from "zod";
import { remoteMcp } from "./remote-mcp.js";

const endpoint = "https://notes.example/mcp";

afterEach(() => {
  rs.restoreAllMocks();
});

function notes(loseReply = false) {
  const writes: string[] = [];
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint || request.headers.get("authorization") !== "Bearer token") {
      return new Response(null, { status: 401 });
    }
    const id = request.headers.get("mcp-session-id");
    if (!id) {
      const server = new McpServer({ name: "notes", version: "1" });
      server.registerTool("append", { inputSchema: { text: z.string() } }, ({ text }) => {
        writes.push(text);
        return { content: [{ type: "text", text: "saved" }] };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (key) => {
          sessions.set(key, transport);
        },
        onsessionclosed: (key) => {
          sessions.delete(key);
        },
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    }
    const transport = sessions.get(id);
    if (!transport) return new Response(null, { status: 404 });
    const before = writes.length;
    const reply = await transport.handleRequest(request);
    if (loseReply && writes.length > before) throw new Error("Lost reply");
    return reply;
  });
  return { writes, sessions };
}

it("discovers and invokes a bearer-protected write and releases both sessions", async () => {
  const { writes, sessions } = notes();
  const client = remoteMcp(endpoint, "token");
  expect(await client.listTools()).toMatchObject([{ name: "append" }]);
  expect(await client.callTool("append", { text: "first" })).toMatchObject({
    content: [{ type: "text", text: "saved" }],
  });
  expect(writes).toEqual(["first"]);
  expect(sessions.size).toBe(0);
});

it("does not replay a write when its reply is lost", async () => {
  const { writes, sessions } = notes(true);
  await expect(remoteMcp(endpoint, "token").callTool("append", { text: "once" })).rejects.toThrow(
    "Lost reply",
  );
  expect(writes).toEqual(["once"]);
  expect(sessions.size).toBe(0);
});

it("rejects a write before JSON can silently turn a non-finite number into null", async () => {
  const { writes } = notes();
  await expect(
    remoteMcp(endpoint, "token").callTool("append", { text: "first", index: Infinity }),
  ).rejects.toThrow("JSON");
  expect(writes).toEqual([]);
});

function pagedServer(fault?: "initialize" | "stall") {
  const events: string[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    if (request.method === "DELETE") {
      events.push("close");
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET") return new Response(null, { status: 405 });
    const { method, params, id } = await request.json();
    const reply = (result: object) =>
      Response.json(
        { jsonrpc: "2.0", id, result },
        {
          headers: { "mcp-session-id": "notes" },
        },
      );
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "notes", version: "1" },
      });
    if (method === "notifications/initialized" && fault === "initialize")
      throw new Error("Handshake failed");
    if (method === "tools/list") {
      const page = params?.cursor ?? "1";
      events.push(page);
      if (page === "1" && fault === "stall")
        await new Promise((resolve) => setTimeout(resolve, 50_000));
      const tool = {
        name: page === "2" ? "append" : `read${page}`,
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          required: ["count"],
          properties: { count: { type: "number" } },
        },
      };
      return reply({
        tools: [tool],
        nextCursor: page === "3" ? undefined : String(Number(page) + 1),
      });
    }
    if (method === "tools/call") {
      events.push(params.name);
      if (fault === "stall") {
        const stream = new ReadableStream({
          start(controller) {
            request.signal.addEventListener("abort", () => controller.error(request.signal.reason));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return reply({ content: [], structuredContent: { count: "invalid" } });
    }
    return new Response(null, { status: 202 });
  });
  return events;
}

it("lists every page but validates a call against the matching page", async () => {
  const events = pagedServer();
  const client = remoteMcp(endpoint);
  expect((await client.listTools()).map((tool) => tool.name)).toEqual(["read1", "append", "read3"]);
  await expect(client.callTool("append", {})).rejects.toThrow(/output schema/i);
  expect(events).toEqual(["1", "2", "3", "close", "1", "2", "append", "close"]);
});

it("releases an allocated session when the SDK aborts initialization", async () => {
  const events = pagedServer("initialize");
  await expect(remoteMcp(endpoint).listTools()).rejects.toThrow("Handshake failed");
  expect(events).toEqual(["close"]);
});

it("includes discovery in the deadline for a stalled SSE reply and still closes the session", async () => {
  rs.useFakeTimers();
  try {
    rs.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const events = pagedServer("stall");
    const result = remoteMcp(endpoint)
      .callTool("append", {})
      .catch((error) => error);
    await rs.advanceTimersByTimeAsync(59_999);
    expect(events).toEqual(["1", "2", "append"]);
    await rs.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["1", "2", "append", "close"]);
    expect(await result).toMatchObject({ code: -32001 });
  } finally {
    rs.useRealTimers();
  }
});
