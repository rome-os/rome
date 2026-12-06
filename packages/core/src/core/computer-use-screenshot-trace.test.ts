import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import * as claudeAgentSdkModule from "@anthropic-ai/claude-agent-sdk" with {
  rstest: "importActual",
};
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { AnthropicProvider } from "../agent/index.js";
import { testRomeTools } from "../test/tool-calls.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { romeAgentTraceBlocks } from "../db/schema.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import { AgentTraceRecorder } from "./agent-trace-recorder.js";
import type { AgentEvent } from "../types.js";

const { queryMock } = rs.hoisted(() => ({ queryMock: rs.fn() }));

rs.mock("@anthropic-ai/claude-agent-sdk", () => ({
  ...claudeAgentSdkModule,
  query: queryMock,
}));

// A 1x1 PNG, standing in for a screenshot of the person's Mac.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_SHA256 = createHash("sha256").update(PNG).digest("hex");

function holdsPng(bytes: Buffer): boolean {
  return (
    bytes.includes(PNG_MAGIC) || createHash("sha256").update(bytes).digest("hex") === PNG_SHA256
  );
}

/** Every string in a stored trace block that decodes to the screenshot's bytes. */
function pngStrings(value: unknown): string[] {
  if (typeof value === "string") {
    const payload = value.replace(/^data:[^,]*,/, "");
    return holdsPng(Buffer.from(payload, "base64")) || value.includes(PNG.toString("base64"))
      ? [value]
      : [];
  }
  if (Array.isArray(value)) return value.flatMap(pngStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(pngStrings);
  return [];
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

describe("a Computer Use observe turn", () => {
  let home: string;
  let testDb: TestDb;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rome-screenshot-trace-"));
    testDb = createTestDb();
  });

  afterEach(() => {
    testDb.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("leaves the screenshot in no trace row and no SDK tool-result file", async () => {
    // What the SDK does with an MCP image: it saves it under its config dir,
    // passes it inline, and names the file to the model, which may `Read` it.
    const results = join(home, ".claude/projects/-rome-home/session-1/tool-results");
    mkdirSync(results, { recursive: true });
    const spilled = join(results, "mcp-actions-blob-1765000000000-k3x9qz.png");
    writeFileSync(spilled, PNG);
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") },
    };
    const iter = {
      async *[Symbol.asyncIterator]() {
        yield {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "observe",
                name: "mcp__actions__execute_action",
                input: {
                  action_name: "system:use_computer",
                  json_args: { operation: "observe", screenshot: true },
                },
              },
            ],
          },
        };
        yield {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "observe",
                content: [
                  { type: "text", text: "TextEdit window" },
                  image,
                  { type: "text", text: `[Image: source: ${spilled}]` },
                ],
              },
            ],
          },
          session_id: "session-1",
        };
        yield {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "read", name: "Read", input: { file_path: spilled } },
            ],
          },
        };
        // The `Read` answers with the image it read before the file went.
        yield {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "read", content: [image] }],
          },
          session_id: "session-1",
        };
        yield {
          type: "result",
          subtype: "success",
          result: "A blank TextEdit window.",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        };
      },
      interrupt: rs.fn(async () => {}),
      close: rs.fn(),
    };
    queryMock.mockReturnValue(iter);

    const repo = new ChatsWebChatRepository(testDb.db);
    const recorder = new AgentTraceRecorder({
      webchatRepo: repo,
      agentName: "main",
      turnId: "turn-1",
      threadContext: { channel: "webchat", threadId: "chat-1", romeSessionId: "chat-1" },
    });
    const session = await new AnthropicProvider().openSession({
      config: { model: "claude-test", systemPrompt: "system", builtinTools: [] },
      tools: testRomeTools(),
      thread: { kind: "new" },
    });
    // Each event is written as it comes, as a live turn writes them.
    for await (const event of session.events) {
      await recorder.record(event as AgentEvent);
      if (event.type === "result" || event.type === "error") break;
    }
    await session.close();

    const rows = testDb.db
      .select({ content: romeAgentTraceBlocks.content })
      .from(romeAgentTraceBlocks)
      .where(eq(romeAgentTraceBlocks.sessionId, "chat-1"))
      .all()
      .map((row) => JSON.parse(row.content) as { type: string; toolUseId?: string });
    expect(rows.filter((row) => row.type === "tool_result").map((row) => row.toolUseId)).toEqual([
      "observe",
      "read",
    ]);
    expect(pngStrings(rows)).toEqual([]);
    expect(filesUnder(home).filter((file) => holdsPng(readFileSync(file)))).toEqual([]);
  });

  it("keeps the image file of a tool that cannot return a screenshot", async () => {
    const results = join(home, ".claude/projects/-rome-home/session-1/tool-results");
    mkdirSync(results, { recursive: true });
    const spilled = join(results, "mcp-gallery-blob-1765000000000-k3x9qz.png");
    writeFileSync(spilled, PNG);
    queryMock.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "preview", name: "mcp__gallery__preview", input: {} },
            ],
          },
        };
        yield {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "preview",
                content: [{ type: "text", text: `[Image: source: ${spilled}]` }],
              },
            ],
          },
          session_id: "session-1",
        };
        yield {
          type: "result",
          subtype: "success",
          result: "Done",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        };
      },
      interrupt: rs.fn(async () => {}),
      close: rs.fn(),
    });
    const session = await new AnthropicProvider().openSession({
      config: { model: "claude-test", systemPrompt: "system", builtinTools: [] },
      tools: testRomeTools(),
      thread: { kind: "new" },
    });
    for await (const event of session.events) {
      if (event.type === "result" || event.type === "error") break;
    }
    await session.close();
    expect(readFileSync(spilled)).toEqual(PNG);
  });
});
