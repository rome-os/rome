import { describe, expect, it } from "@rstest/core";
import { openQuestion } from "./transcript.js";

const card = (componentId: string, props: unknown = {}) =>
  JSON.stringify([
    { type: "pending_interaction", appId: "core", render: { builtin: true, componentId, props } },
  ]);

describe("a task chat's open card", () => {
  it("reads the card that asks a member before their first commit, so the Concierge forwards it", () => {
    expect(
      openQuestion([
        { id: "m1", role: "assistant", content: card("commit-credit-card", { personId: "mei" }) },
      ]),
    ).toEqual({
      messageId: "m1",
      line: "Put the requester's GitHub name on this work's commits? (Link GitHub | Not this time)",
      kind: "connect",
    });
  });

  it("reads a connect card, and nothing from a card it does not know", () => {
    expect(
      openQuestion([
        { id: "m1", role: "assistant", content: card("connect-card", { kind: "github" }) },
      ])?.kind,
    ).toBe("connect");
    expect(openQuestion([{ id: "m1", role: "assistant", content: card("other") }])).toBeNull();
  });
});
