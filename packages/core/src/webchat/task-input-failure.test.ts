import { expect, it } from "@rstest/core";
import { and, eq } from "drizzle-orm";
import { agentTurnMessages, romeAgentMessages } from "../db/schema.js";
import type { DrizzleDb } from "../db/index.js";
import { createTestDb } from "../test/db.js";
import { ChatsWebChatRepository } from "./chats-webchat-repository.js";
import { readWebchatMessages } from "./adapter.js";
import { WebChatRepository } from "./repository.js";

for (const kind of ["legacy", "chats"] as const) {
  const makeRepo = (db: DrizzleDb) =>
    kind === "legacy" ? new WebChatRepository(db) : new ChatsWebChatRepository(db);
  it(`${kind}: a running model cannot read pending GPT input or quote a cancelled OpenCode reply`, async () => {
    const testDb = createTestDb();
    const repo = makeRepo(testDb.db);
    try {
      const chat = "switch";
      const text = (content: string) => JSON.stringify([{ type: "text", content }]);
      await repo.createSession(chat, "Switch");
      await repo.addMessage("root", chat, "assistant", text("question"));
      await repo.updateSessionLargeModelSelection(
        chat,
        "opencode/google/gemini-3.8-flash",
        "owner",
      );
      await repo.recordUserInput(
        "old",
        chat,
        text("refused reply"),
        undefined,
        undefined,
        "root",
        "google/gemini-3.8-flash",
      );
      await repo.settleQueuedUserInput(chat, "old", "cancelled");
      await repo.updateSessionLargeModelSelection(chat, "openai/gpt-6-luna", "owner");
      expect(await repo.getReplyTarget(chat, "old")).toBeNull();
      expect(await repo.getReplyTarget(chat, "root")).not.toBeNull();
      await repo.recordUserInput("new", chat, text("GPT only"), undefined, undefined, "root");
      for (const state of ["queued", "submitted", "accepted", "consumed"] as const) {
        await repo.updateUserInput(chat, { type: "input_status", inputId: "new", state });
        expect(Boolean(await repo.getReplyTarget(chat, "new"))).toBe(state === "consumed");
        const history = await readWebchatMessages(repo, chat, new Date(0));
        expect(history.map((m) => m.text).sort()).toEqual(
          state === "consumed" ? ["GPT only", "question"] : ["question"],
        );
      }
    } finally {
      testDb.close();
    }
  });

  for (const state of [
    "queued",
    "submitted",
    "accepted",
    "consumed",
    "unknown",
    "failed",
  ] as const) {
    it.each([
      "failed",
      "cancelled",
    ] as const)(`${kind}: only settles a queued input as %s, preserving the ${state} state's turn link`, async (result) => {
      const testDb = createTestDb();
      const repo = makeRepo(testDb.db);
      try {
        await repo.createSession("synthetic-task", "Synthetic");
        await repo.recordUserInput("synthetic-input", "synthetic-task", "[]");
        await repo.updateUserInput("synthetic-task", {
          type: "input_status",
          inputId: "synthetic-input",
          state,
          turnId: "existing-turn",
        });
        await repo.settleQueuedUserInput("synthetic-task", "synthetic-input", result);
        await repo.settleQueuedUserInput("synthetic-task", "synthetic-input");
        expect(await repo.getUserInput("synthetic-task", "synthetic-input")).toEqual({
          inputState: state === "queued" ? result : state,
          turnId: "existing-turn",
        });
      } finally {
        testDb.close();
      }
    });
  }

  it(`${kind}: does not create a missing input or change a different chat's input`, async () => {
    const testDb = createTestDb();
    const repo = makeRepo(testDb.db);
    try {
      await repo.createSession("synthetic-task", "Synthetic");
      await repo.createSession("other-task", "Other");
      await repo.recordUserInput("synthetic-input", "synthetic-task", "[]");
      await repo.settleQueuedUserInput("other-task", "synthetic-input");
      await repo.settleQueuedUserInput("synthetic-task", "absent");
      expect(await repo.getUserInput("synthetic-task", "synthetic-input")).toEqual({
        inputState: "queued",
        turnId: null,
      });
      expect(await repo.getUserInput("synthetic-task", "absent")).toBeUndefined();
    } finally {
      testDb.close();
    }
  });

  it(`${kind}: does not overwrite consumption after a stale queued read`, async () => {
    const testDb = createTestDb();
    const repo = makeRepo(testDb.db);
    try {
      await repo.createSession("synthetic-task", "Synthetic");
      await repo.recordUserInput("synthetic-input", "synthetic-task", "[]");
      expect((await repo.getUserInput("synthetic-task", "synthetic-input"))?.inputState).toBe(
        "queued",
      );
      await repo.updateUserInput("synthetic-task", {
        type: "input_status",
        inputId: "synthetic-input",
        state: "consumed",
        turnId: "existing-turn",
      });
      await repo.settleQueuedUserInput("synthetic-task", "synthetic-input");
      expect(await repo.getUserInput("synthetic-task", "synthetic-input")).toEqual({
        inputState: "consumed",
        turnId: "existing-turn",
      });
    } finally {
      testDb.close();
    }
  });

  it(`${kind}: does not change an assistant message even if it has a queued state`, async () => {
    const testDb = createTestDb();
    const repo = makeRepo(testDb.db);
    try {
      await repo.createSession("synthetic-task", "Synthetic");
      await repo.addMessage(
        "synthetic-assistant",
        "synthetic-task",
        "assistant",
        "[]",
        "existing-turn",
      );
      if (kind === "legacy") {
        await testDb.db
          .update(romeAgentMessages)
          .set({ inputState: "queued" })
          .where(eq(romeAgentMessages.id, "synthetic-assistant"));
      } else {
        await testDb.db
          .update(agentTurnMessages)
          .set({ inputState: "queued" })
          .where(
            and(
              eq(agentTurnMessages.sessionId, "synthetic-task"),
              eq(agentTurnMessages.role, "answer"),
            ),
          );
      }
      await repo.settleQueuedUserInput("synthetic-task", "synthetic-assistant");
      const row =
        kind === "legacy"
          ? await testDb.db
              .select({ state: romeAgentMessages.inputState })
              .from(romeAgentMessages)
              .where(eq(romeAgentMessages.id, "synthetic-assistant"))
              .get()
          : await testDb.db
              .select({ state: agentTurnMessages.inputState })
              .from(agentTurnMessages)
              .where(
                and(
                  eq(agentTurnMessages.sessionId, "synthetic-task"),
                  eq(agentTurnMessages.role, "answer"),
                ),
              )
              .get();
      expect(row?.state).toBe("queued");
    } finally {
      testDb.close();
    }
  });
}
