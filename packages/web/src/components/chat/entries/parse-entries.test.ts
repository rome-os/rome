import { describe, expect, it } from "@rstest/core";
import { parseEntries } from "./parse-entries";

describe("parseEntries", () => {
  it("degrades non-array content to one text part", () => {
    expect(parseEntries("hello")).toEqual([{ type: "text", content: "hello" }]);
    expect(parseEntries("42")).toEqual([{ type: "text", content: "42" }]);
  });

  it("drops or repairs malformed client-posted parts", () => {
    const content = JSON.stringify([
      null,
      "text",
      { type: "text" },
      { type: "interaction_result", toolUseId: "t1", output: null },
      { type: "interaction_result", output: {} },
      { type: "text", content: "kept" },
      { type: "interaction_result", toolUseId: "t2", output: { dismissed: true } },
    ]);
    expect(parseEntries(content)).toEqual([
      { type: "interaction_result", toolUseId: "t1", output: {} },
      { type: "text", content: "kept" },
      { type: "interaction_result", toolUseId: "t2", output: { dismissed: true } },
    ]);
  });

  it("drops a Computer Use card an old message holds, and keeps the rest of it", () => {
    const card = {
      type: "computer_access",
      deviceId: "mac",
      requestId: "r1",
      status: "authorized",
    };
    expect(parseEntries(JSON.stringify([card]))).toEqual([]);
    expect(parseEntries(JSON.stringify([{ type: "text", content: "done" }, card]))).toEqual([
      { type: "text", content: "done" },
    ]);
  });

  it("keeps a connect card and drops one missing its entry", () => {
    const card = {
      type: "connect_card",
      service: "mail",
      label: "Mail",
      connect: { kind: "dashboard" },
    };
    expect(
      parseEntries(
        JSON.stringify([card, { type: "connect_card", service: "mail", label: "Mail" }]),
      ),
    ).toEqual([card]);
  });

  it("drops parts of unknown kinds and cards missing required fields", () => {
    const card = { type: "approval_card", approvalId: "a1", actionName: "send", status: "pending" };
    const content = JSON.stringify([
      card,
      { type: "pending_interaction", toolUseId: "t1", appId: "app" },
      { type: "routine_draft_card", toolUseId: "t2" },
      { ...card, preview: { kind: "generic", title: "T", summary: "S" } },
      { type: "tool_use" },
    ]);
    expect(parseEntries(content)).toEqual([
      { ...card, preview: { kind: "generic", title: "T", summary: "S" } },
    ]);
  });

  it("keeps a stored widget and drops one that names no component", () => {
    const widget = {
      type: "widget",
      toolUseId: "w1",
      appId: "meals",
      componentId: "today",
      props: { date: "2026-11-11" },
      text: "Showing today's meals as a card.",
    };
    const content = JSON.stringify([widget, { type: "widget", toolUseId: "w2", appId: "meals" }]);

    expect(parseEntries(content)).toEqual([widget]);
  });

  it("keeps a reply part and drops one without its quote", () => {
    const reply = { type: "reply_to", messageId: "m1", author: "agent", name: "Rome", text: "Hi" };
    const content = JSON.stringify([
      reply,
      { type: "reply_to", messageId: "m2", author: "agent" },
      { type: "text", content: "answer" },
    ]);

    expect(parseEntries(content)).toEqual([reply, { type: "text", content: "answer" }]);
  });
});

describe("provider parts", () => {
  it("keeps a provider failure card and an outage notice, and drops malformed ones", () => {
    const failure = {
      type: "provider_failure",
      provider: "anthropic",
      reason: "quota",
      until: "2026-11-16T15:00:00.000Z",
      followsDefault: true,
      alternatives: ["openai"],
      chatId: "c1",
    };
    const outage = {
      type: "provider_outage",
      outageId: "o1",
      provider: "anthropic",
      reason: "quota",
      chatIds: ["t1", "t2"],
      alternatives: ["openai"],
    };
    expect(
      parseEntries(
        JSON.stringify([
          failure,
          { ...failure, alternatives: undefined },
          outage,
          { ...outage, chatIds: "t1" },
        ]),
      ),
    ).toEqual([failure, outage]);
  });
});
