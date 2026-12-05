import { describe, expect, it } from "@rstest/core";
import type { ChatMessage } from "./api.js";
import { askTextOf, asks, internalIn, relayCounts, thirdPersonIn } from "./compare-relay.js";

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
    // Chinese runs into the name with no space, and a Chinese name has no word boundary.
    expect(thirdPersonIn("Eric说要简单，让Eric来定。", "Eric")).toBe(2);
    expect(thirdPersonIn("这个要小明拍板，小明的选择。", "小明")).toBe(2);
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

  it("reads what a card that asks shows, as the API sends it", () => {
    const questions = [
      { question: "Which store?", type: "single", options: ["Postgres", "SQLite"] },
    ];
    expect(
      askTextOf(
        message("assistant", [{ type: "pending_interaction", render: { props: { questions } } }]),
      ),
    ).toBe("Which store?\nPostgres\nSQLite");
    const forwarded = message("assistant", [
      {
        type: "task_chat",
        chatId: "t",
        card: { kind: "question", render: { props: { questions } } },
      },
    ]);
    expect(asks(forwarded)).toBe(true);
    expect(askTextOf(forwarded)).toBe("Which store?\nPostgres\nSQLite");
    const approval = message("assistant", [
      {
        type: "approval_card",
        status: "pending",
        preview: { kind: "generic", title: "Merge PR", summary: "Eric's PR goes to main." },
      },
    ]);
    expect(askTextOf(approval)).toBe("Merge PR\nEric's PR goes to main.");
    expect(askTextOf(message("assistant", [{ type: "text", content: "Hi" }]))).toBe("");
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
