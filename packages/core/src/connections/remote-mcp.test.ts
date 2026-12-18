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
