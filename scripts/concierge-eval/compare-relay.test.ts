import { describe, expect, it } from "@rstest/core";
import type { ChatMessage } from "./api.js";
import { asks, internalIn, relayCounts, thirdPersonIn } from "./compare-relay.js";

const message = (role: string, parts: unknown[]): ChatMessage => ({
  id: "m",
  role,
  content: JSON.stringify(parts),
  createdAt: "2026-12-01 10:00:00",
});

describe("compare relay counts", () => {
  it("counts the owner spoken of in the third person, by name or as the guardian", () => {
    expect(thirdPersonIn("Merge is Eric's call. Eric 说要简单。", "Eric")).toBe(2);
    expect(thirdPersonIn("The guardian wants it; the owner's pick stands.", "Eric")).toBe(2);
    // A name inside a longer word is someone else.
    expect(thirdPersonIn("Erica and Frederick agreed.", "Eric")).toBe(0);
    expect(thirdPersonIn("You decide, 你来定。", "Eric")).toBe(0);
    expect(thirdPersonIn("Eric said so.", undefined)).toBe(0);
  });

  it("counts the machinery named to the owner", () => {
    expect(internalIn("The Concierge asked the task chat; 任务对话里有全文。")).toBe(3);
    expect(internalIn("A concise plan.")).toBe(0);
  });

  it("counts a card that asks, its own, a task's or an approval, and nothing else", () => {
    expect(asks(message("assistant", [{ type: "pending_interaction", toolUseId: "q" }]))).toBe(
      true,
    );
    expect(asks(message("assistant", [{ type: "task_chat", show: "ask" }]))).toBe(true);
    expect(asks(message("assistant", [{ type: "approval_card", status: "pending" }]))).toBe(true);
    expect(asks(message("assistant", [{ type: "task_chat", show: "start" }]))).toBe(false);
    expect(asks(message("assistant", [{ type: "text", content: "Which one?" }]))).toBe(false);
  });

  it("adds up a chat: characters read over every step, asks, and how it spoke of the owner", () => {
    const messages = [
      message("user", [{ type: "text", content: "Design it" }]),
      message("assistant", [{ type: "text", content: "v1" }]),
      message("assistant", [{ type: "pending_interaction", toolUseId: "q" }]),
      message("user", [{ type: "interaction_result", toolUseId: "q" }]),
    ];
    expect(relayCounts(["方案一", "Eric picks"], messages, "Eric")).toEqual({
      readChars: 13,
      asked: 1,
      thirdPerson: 1,
      internal: 0,
    });
  });
});
