import { describe, expect, it } from "@rstest/core";
import { answerArgs, parseAnswerArgs } from "./answer-action.js";
import type { AnswerRequest } from "./answer.js";

const request: AnswerRequest = {
  connectionId: "connection:telegram",
  channel: "telegram",
  channelUserId: "u1",
  threadId: "c1",
  threadType: "private",
  displayName: "Sam",
  text: "hello",
  timestamp: new Date("2026-11-30T03:00:00.000Z"),
  attachments: [{ type: "image", mimeType: "image/png", localPath: "/tmp/a.png" }],
  messageId: "m1",
  replyTo: { messageId: "m0", content: "earlier" },
  addressing: "direct",
  wake: "wake",
};

describe("the args core:answer_message takes", () => {
  it("carry a request to a worker and back unchanged", () => {
    const crossed = JSON.parse(JSON.stringify(answerArgs(request))) as Record<string, unknown>;

    expect(parseAnswerArgs(crossed)).toEqual({ ok: true, request });
  });

  it("refuse args that name no message", () => {
    const { messageId: _id, ...args } = answerArgs(request);

    const parsed = parseAnswerArgs(args);

    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toContain("messageId");
  });
});
