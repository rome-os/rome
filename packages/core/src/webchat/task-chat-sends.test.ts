import { describe, expect, it } from "@rstest/core";
import {
  TASK_CHAT_SEND_REFUSAL,
  taskChatSendGuard,
  webchatMessageTarget,
} from "./task-chat-sends.js";

describe("taskChatSendGuard", () => {
  const guard = taskChatSendGuard(async (chatId) => chatId === "task-1");
  const webchat = { platform: "webchat" };

  it("refuses a send into a task chat from a routine's fire or another chat", async () => {
    await expect(guard("webchat", "task-1", undefined)).rejects.toThrow(TASK_CHAT_SEND_REFUSAL);
    await expect(
      guard(webchat, "task-1", { channel: "webchat", threadId: "concierge" }),
    ).rejects.toThrow(TASK_CHAT_SEND_REFUSAL);
  });

  it("lets the task chat's own turn send there, and anyone send to another chat or channel", async () => {
    await guard(webchat, "task-1", { channel: "webchat", threadId: "task-1" });
    await guard("webchat", "plain", undefined);
    await guard({ platform: "telegram" }, "task-1", undefined);
  });
});

describe("webchatMessageTarget", () => {
  it("names the dashboard chat a send_message puts a message in", () => {
    const args = { channel: "webchat", threadId: "task-1", text: "Now." };
    expect(webchatMessageTarget("system:send_message", args)).toBe("task-1");
    expect(webchatMessageTarget("send_message", { ...args, channel: undefined, platform: "webchat" })).toBe(
      "task-1",
    );
  });

  it("names none for a send that starts a turn, or one on another channel", () => {
    expect(webchatMessageTarget("system:resume_session", { threadId: "task-1" })).toBeNull();
    expect(
      webchatMessageTarget("system:send_message", { channel: "telegram", threadId: "task-1" }),
    ).toBeNull();
  });
});
