import { describe, expect, it } from "@rstest/core";
import { quoteIsPartOf } from "@rome/api-types/chat";

// What a quote of a reply or a comment must be (docs/domains/chats.md#chat-thread).
describe("a quote of a message", () => {
  it("matches a selection across rendered Markdown", () => {
    expect(quoteIsPartOf("Camp runs **nine to noon**.", "Camp runs nine to noon.")).toBe(true);
    expect(quoteIsPartOf("See [the map](https://x.test/m) first", "See the map first")).toBe(true);
    expect(quoteIsPartOf("1. Fly to Lisbon\n2. Stay in Alfama", "Fly to Lisbon\nStay in")).toBe(
      true,
    );
    expect(quoteIsPartOf("| A | 2 Mar |\n|---|---|", "A\t2 Mar")).toBe(true);
  });

  it("matches a selection of symbols alone", () => {
    expect(quoteIsPartOf("Looks good 👍", "👍")).toBe(true);
    expect(quoteIsPartOf("use `===` here", "===")).toBe(true);
  });

  it("refuses a quote that changes the numbers, signs or punctuation said", () => {
    expect(quoteIsPartOf("The fee is $10.00", "The fee is $1000")).toBe(false);
    expect(quoteIsPartOf("-5 to 5", "5 to -5")).toBe(false);
    expect(quoteIsPartOf("costs $1.50", "costs €150")).toBe(false);
    expect(quoteIsPartOf("a < b", "a > b")).toBe(false);
    expect(quoteIsPartOf("Fly to Lisbon.", "Paris")).toBe(false);
    expect(quoteIsPartOf("Fly to Lisbon.", "  ")).toBe(false);
  });
});
