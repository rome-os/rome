import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@rstest/core";
import { MODEL_SELECTIONS } from "../../../domain/model-selection.js";
import { testRomeTools } from "../../../../test/tool-calls.js";
import { buildAnthropicMcpServers } from "./mcp-servers.js";
import {
  AnthropicProvider,
  builtinGateHooks,
  CLAUDE_AGENT_SDK_ENV,
  CLAUDE_AGENT_SDK_SETTINGS,
} from "./provider.js";

type Block = Record<string, unknown>;

/** One streamed Messages API response holding `block`. */
function streamed(block: Block, stopReason: "tool_use" | "end_turn"): string {
  const events: Block[] = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "mock",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    block.type === "tool_use"
      ? { type: "content_block_start", index: 0, content_block: { ...block, input: {} } }
      : { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    block.type === "tool_use"
      ? {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        }
      : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/** The tool results the request carries, by tool use id. */
function toolResults(body: { messages?: Array<{ content?: unknown }> }): Map<string, Block> {
  const results = new Map<string, Block>();
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as Block[]) {
      if (part.type === "tool_result") results.set(String(part.tool_use_id), part);
    }
  }
  return results;
}

/**
 * Smoke the bundled Claude Code CLI against a mock model: on a turn with
 * limited tools (docs/design/access.md) Rome's PreToolUse hook refuses a
 * shell call before it runs, though the session runs bypassPermissions. A CLI
 * upgrade that stops honoring the hook's deny fails here.
 */
describe("bundled Claude Code, on a turn with limited tools", () => {
  const model = Object.values(MODEL_SELECTIONS).find(
    (selection) => selection.providerId === "anthropic",
  )!.model;

  it("refuses the shell before it runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "rome-claude-limited-"));
    const marker = join(home, "ran");
    const turns: Array<Map<string, Block>> = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += chunk;
      });
      request.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        if (request.method !== "POST" || !request.url?.startsWith("/v1/messages")) {
          response.writeHead(404).end();
          return;
        }
        if (body.stream !== true) {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              id: "msg_q",
              type: "message",
              role: "assistant",
              model: "mock",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          );
          return;
        }
        const results = toolResults(body);
        turns.push(results);
        const next = !results.has("toolu_shell")
          ? streamed(
              {
                type: "tool_use",
                id: "toolu_shell",
                name: "Bash",
                input: { command: `touch ${marker}`, description: "touch" },
              },
              "tool_use",
            )
          : streamed({ type: "text", text: "done" }, "end_turn");
        response.writeHead(200, { "content-type": "text/event-stream" }).end(next);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("mock model did not bind");
    const tools = testRomeTools({ widgetsShow: true });
    // A limited turn's gate, as the session builds it: the shell is refused.
    const gate = {
      limited: () => true,
      refusal: async (tool: string) =>
        tool === "Bash" ? "Refused: this turn has no shell." : null,
    };
    const abortController = new AbortController();
    const q = query({
      prompt: "go",
      options: {
        abortController,
        model,
        env: {
          HOME: home,
          PATH: process.env.PATH ?? "",
          ANTHROPIC_API_KEY: "sk-ant-test",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          ...CLAUDE_AGENT_SDK_ENV,
        },
        tools: [...new AnthropicProvider().builtinTools],
        mcpServers: buildAnthropicMcpServers({ tools }),
        strictMcpConfig: true,
        hooks: { PreToolUse: builtinGateHooks(gate, tools) },
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        settings: CLAUDE_AGENT_SDK_SETTINGS,
        cwd: home,
      },
    });
    try {
      for await (const message of q) {
        if (message.type === "result") break;
      }
      const shell = turns.find((results) => results.has("toolu_shell"))?.get("toolu_shell");
      // The shell was refused before it ran, under bypassPermissions.
      expect(shell?.is_error).toBe(true);
      expect(JSON.stringify(shell?.content)).toContain("has no shell");
      await expect(access(marker)).rejects.toThrow();
    } finally {
      abortController.abort();
      q.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 60_000);
});
