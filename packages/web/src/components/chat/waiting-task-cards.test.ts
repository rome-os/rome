import { describe, expect, it } from "@rstest/core";
import type { TaskCard } from "@rome/api-types/chat";
import { cardWaits } from "./waiting-task-cards";

const question = (id: string, extra: Partial<TaskCard> = {}): TaskCard =>
  ({
    kind: "question",
    id,
    messageId: `m-${id}`,
    render: null,
    since: 1,
    expired: false,
    closed: false,
    ...extra,
  }) as TaskCard;

describe("cardWaits", () => {
  it("waits while the card has no outcome, did not expire and was not closed", () => {
    expect(cardWaits(question("q"))).toBe(true);
    expect(cardWaits(question("q", { outcome: { kind: "dismissed" } }))).toBe(false);
    expect(cardWaits(question("q", { expired: true }))).toBe(false);
    expect(cardWaits(question("q", { closed: true }))).toBe(false);
    expect(cardWaits({ kind: "unavailable" })).toBe(false);
    expect(cardWaits(undefined)).toBe(false);
  });

  it("reads a card from a server before `closed` by its outcome alone", () => {
    const { closed: _closed, ...old } = question("q") as Extract<TaskCard, { kind: "question" }>;
    expect(cardWaits(old)).toBe(true);
  });
});
