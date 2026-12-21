import { describe, expect, it } from "@rstest/core";
import type { ChatMessage } from "./api.js";
import {
  answerAfterLastOwner,
  answerTextOf,
  taskAnswerTextOf,
  transcriptOf,
} from "./transcript.js";

const message = (role: string, text: string, reaction?: string): ChatMessage => ({
  id: text,
  role,
  content: JSON.stringify([{ type: "text", content: text }]),
  createdAt: "",
  ...(reaction ? { reaction } : {}),
});

describe("transcriptOf", () => {
  it("shows a reaction on an owner message, so it reads unlike no answer", () => {
    const reacted = transcriptOf([message("user", "thanks!", "❤️")]).lines;
    const unanswered = transcriptOf([message("user", "thanks!")]).lines;
    expect(reacted).toEqual(["OWNER: thanks!", "ASSISTANT reacted to that message with ❤️"]);
    expect(unanswered).toEqual(["OWNER: thanks!"]);
  });

  it("names the service each connect card after an owner message connects", () => {
    const card = (id: string, part: Record<string, unknown>): ChatMessage => ({
      id,
      role: "assistant",
      content: JSON.stringify([part]),
      createdAt: "",
    });
    const t = transcriptOf([
      message("user", "list my PRs"),
      card("c1", { type: "connect_card", service: "github_app", label: "GitHub" }),
      message("user", "and my issues"),
      card("c2", {
        type: "pending_interaction",
        render: { builtin: true, componentId: "connect-card", props: { kind: "linear" } },
      }),
    ]);
    expect(t.connectsAfter).toEqual([["github_app"], ["linear"]]);
    expect(t.lines).toContain("ASSISTANT showed a card that connects GitHub");
  });

  it("keeps the Concierge's text after each owner message", () => {
    const t = transcriptOf([
      message("user", "hi"),
      message("assistant", "Morning!"),
      message("user", "thanks", "🙏"),
    ]);
    expect(t.saidAfter).toEqual([["Morning!"], []]);
    expect(t.reactions).toEqual([null, "🙏"]);
  });

  it("keeps a card the Concierge composed apart from its text, by its plain-text line", () => {
    const card: ChatMessage = {
      id: "card",
      role: "assistant",
      content: JSON.stringify([
        {
          type: "widget",
          toolUseId: "t",
          appId: "core",
          text: "9:00 Belém, 13:00 lunch",
          ui: { components: [{ id: "root", component: "Text", text: "Saturday" }] },
        },
      ]),
      createdAt: "",
    };
    const t = transcriptOf([
      message("user", "plan Saturday"),
      card,
      message("assistant", "Enjoy!"),
    ]);
    expect(t.saidAfter).toEqual([["Enjoy!"]]);
    expect(t.cardsAfter).toEqual([["9:00 Belém, 13:00 lunch"]]);
    expect(t.lines[1]).toContain("showed a card");
  });
});

describe("answerAfterLastOwner", () => {
  const parts = (role: string, id: string, list: Record<string, unknown>[]): ChatMessage => ({
    id,
    role,
    content: JSON.stringify(list),
    createdAt: "",
  });

  it("leaves out mid-turn commentary from a task chat's answer, as core hands it on", () => {
    const messages = [
      message("user", "Plan my day"),
      message("assistant", "an earlier answer"),
      message("user", "And Sunday?"),
      parts("assistant", "c1", [
        { type: "text", content: "I'll check memory…", turnPhase: "commentary" },
      ]),
      parts("assistant", "f", [{ type: "text", content: "Sunday: the zoo.", turnPhase: "final" }]),
    ];
    const { owner, after } = answerAfterLastOwner(messages);
    expect(owner?.id).toBe("And Sunday?");
    expect(after.map((m) => m.id)).toEqual(["f"]);
    expect(after.map(answerTextOf)).toEqual(["Sunday: the zoo."]);
  });

  it("keeps commentary in what the owner reads, as the dashboard shows it inline", () => {
    const messages = [
      message("user", "And Sunday?"),
      parts("assistant", "c1", [
        { type: "text", content: "| day | plan |", turnPhase: "commentary" },
      ]),
      parts("assistant", "f", [{ type: "text", content: "Sunday: the zoo.", turnPhase: "final" }]),
    ];
    expect(answerAfterLastOwner(messages, false).after.map((m) => m.id)).toEqual(["c1", "f"]);
  });

  it("drops a commentary part from a message that also holds the answer", () => {
    const mixed = parts("assistant", "m", [
      { type: "text", content: "Looking it up.", turnPhase: "commentary" },
      { type: "text", content: "It is 4,546.45 a month." },
    ]);
    expect(answerTextOf(mixed)).toBe("It is 4,546.45 a month.");
  });

  it("keeps a card's plain text in a task's answer, beside its short conclusion", () => {
    const messages = [
      message("user", "Plan the trip"),
      parts("assistant", "card", [
        { type: "widget", appId: "core", ui: {}, text: "Sat 9:00 G7311 to Hangzhou, ¥73" },
      ]),
      parts("assistant", "f", [{ type: "text", content: "The plan is on the card." }]),
    ];
    expect(answerAfterLastOwner(messages).after.map(taskAnswerTextOf)).toEqual([
      "[card] Sat 9:00 G7311 to Hangzhou, ¥73",
      "The plan is on the card.",
    ]);
  });

  it("keeps a card the assistant showed", () => {
    const card = parts("assistant", "card", [
      { type: "widget", appId: "core", ui: {}, text: "Trip plan" },
    ]);
    expect(answerAfterLastOwner([message("user", "hi"), card]).after.map((m) => m.id)).toEqual([
      "card",
    ]);
  });
});
