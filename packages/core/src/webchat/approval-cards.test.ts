import { describe, expect, it, rs } from "@rstest/core";
import type { ChatId } from "@rome-os/app-runtime";
import { CONCIERGE_CHAT_ID } from "@rome/api-types/concierge";
import { createTestDb } from "../test/db.js";
import { WebChatAdapter } from "./adapter.js";
import { ChatsWebChatRepository } from "./chats-webchat-repository.js";
import { ApprovalsRepository } from "../apps/repositories/approvals.js";
import { cardChatOf, keepApprovalCardsCurrent } from "./approval-cards.js";

const IN_CHAT = { channel: "webchat", threadId: "chat-1", threadType: "private" };

async function setup() {
  const { db } = createTestDb();
  const webchatRepo = new ChatsWebChatRepository(db);
  const approvals = new ApprovalsRepository(db);
  await webchatRepo.createSession("chat-1", "Chat");
  await webchatRepo.addMessage(
    "said",
    "chat-1",
    "user",
    JSON.stringify([{ type: "text", content: "send it" }]),
  );
  const stop = keepApprovalCardsCurrent({ approvals, messages: webchatRepo });
  const updated: Array<{ id: string; sessionId: string; content: string }> = [];
  webchatRepo.onMessageUpdated((message) => updated.push(message));
  const inserted: string[] = [];
  webchatRepo.onMessageInserted((message) => inserted.push(message.id));

  /** An approval asked in chat-1, with its card there as the dashboard shows it. */
  const ask = async () => {
    const id = await approvals.create({
      type: "action_execution",
      requestedBy: "agent",
      description: "Send the email",
      payload: { actionName: "mail:send", args: {}, channelContext: IN_CHAT },
    });
    const receipt = await new WebChatAdapter(webchatRepo).send("chat-1" as ChatId, {
      parts: [
        {
          type: "approval_card",
          approvalId: id,
          actionName: "mail:send",
          preview: { kind: "generic", title: "Send the email", summary: "" },
          status: "pending",
        },
      ],
    });
    inserted.length = 0;
    return { id, messageId: receipt.messageId ?? "" };
  };
  const cardOf = async (messageId: string) => {
    const lines = await webchatRepo.getMessages("chat-1");
    const line = lines.find((l) => l.id === messageId);
    return { count: lines.length, part: line ? JSON.parse(line.content)[0] : undefined };
  };
  return { webchatRepo, approvals, ask, cardOf, updated, inserted, stop };
}

describe("an approval card", () => {
  it("is rewritten in place, in the same message, as its approval is decided and run", async () => {
    const { approvals, ask, cardOf, updated, inserted } = await setup();
    const { id, messageId } = await ask();
    const before = await cardOf(messageId);

    await approvals.resolvePending(id, "approve", "guardian");
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("approved"));
    await approvals.claimExecution(id);
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("executing"));
    await approvals.markExecuted(id);
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("executed"));

    const after = await cardOf(messageId);
    // The same message changed: none was added, and the live view was told to replace it by id.
    expect(after.count).toBe(before.count);
    expect(inserted).toEqual([]);
    expect(updated.map((m) => [m.id, m.sessionId])).toEqual([
      [messageId, "chat-1"],
      [messageId, "chat-1"],
      [messageId, "chat-1"],
    ]);
    expect(after.part).toMatchObject({
      type: "approval_card",
      approvalId: id,
      actionName: "mail:send",
      preview: { title: "Send the email" },
      status: "executed",
    });
    expect(after.part.resolvedAt).toEqual(expect.any(String));
    // Which person decided stays on the approval, which only the guardian reads.
    expect(after.part.resolvedBy).toBeUndefined();
  });

  it("never goes back to an older state when the changes come at once", async () => {
    const { approvals, ask, cardOf } = await setup();
    const { id, messageId } = await ask();
    await approvals.resolvePending(id, "approve", "guardian");
    await approvals.claimExecution(id);
    await approvals.markExecutionFailed(id, "SMTP refused");
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("failed"));
    // Every queued rewrite ran, and the last one read the approval as it ended.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { part } = await cardOf(messageId);
    expect(part.status).toBe("failed");
    // Why it failed stays on the approval too: a visitor or a share link reads the card.
    expect(part.executionError).toBeUndefined();
  });

  it("is read as it stands by a client that missed the live update, as after a reconnect", async () => {
    const { webchatRepo, approvals, ask, updated } = await setup();
    const { id, messageId } = await ask();
    await approvals.resolvePending(id, "reject", "rome:task-ended");
    await rs.waitFor(() => expect(updated).toHaveLength(1));
    const page = await webchatRepo.getMessagesPage("chat-1", { limit: 50 });
    const line = page.rows.find((row) => row.id === messageId);
    expect(JSON.parse(line?.content ?? "[]")[0]).toMatchObject({
      status: "rejected",
      resolvedBy: "rome:task-ended",
    });
  });

  it("is rewritten again when a failed run is queued again", async () => {
    const { approvals, ask, cardOf } = await setup();
    const { id, messageId } = await ask();
    await approvals.resolvePending(id, "approve", "guardian");
    await approvals.claimExecution(id);
    await approvals.markExecutionFailed(id, "timeout");
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("failed"));
    await approvals.retryFailedExecution(id);
    await rs.waitFor(async () => expect((await cardOf(messageId)).part.status).toBe("approved"));
  });

  it("stays as it is once the watch stops", async () => {
    const { approvals, ask, cardOf, stop, updated } = await setup();
    const { id, messageId } = await ask();
    stop();
    await approvals.resolvePending(id, "approve", "guardian");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updated).toEqual([]);
    expect((await cardOf(messageId)).part.status).toBe("pending");
  });
});

describe("cardChatOf", () => {
  it("is the chat a dashboard approval was asked in, the main chat for one asked in none, else none", () => {
    expect(cardChatOf({ channelContext: IN_CHAT })).toBe("chat-1");
    expect(cardChatOf({ actionName: "x" })).toBe(CONCIERGE_CHAT_ID);
    expect(cardChatOf({ channelContext: { channel: "telegram_user", threadId: "t1" } })).toBeNull();
  });
});
