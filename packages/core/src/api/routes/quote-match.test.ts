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
    expect(quoteIsPartOf("| A | B |\n|:--|--:|\n| 1 | 2 |", "A\tB\n1\t2")).toBe(true);
    expect(quoteIsPartOf("one\n\n---\n\ntwo", "one\ntwo")).toBe(true);
    expect(quoteIsPartOf("## Plan\n> keep it short", "Plan\nkeep it short")).toBe(true);
    expect(quoteIsPartOf("run `pnpm dev:all` first", "run pnpm dev:all first")).toBe(true);
    expect(quoteIsPartOf("Intro\n\n```ts\ncode\n```\n\nOutro", "Intro\ncode\nOutro")).toBe(true);
    expect(quoteIsPartOf("Intro\n\n~~~\ncode\n~~~\n\nOutro", "Intro\ncode\nOutro")).toBe(true);
    expect(
      quoteIsPartOf(
        "See [Lisbon](https://en.wikipedia.org/wiki/Lisbon_(city)) today",
        "See Lisbon today",
      ),
    ).toBe(true);
    expect(quoteIsPartOf('See [Lisbon](https://x.y "Title") today', "See Lisbon today")).toBe(true);
    expect(quoteIsPartOf("See <https://x.y/a> today", "See https://x.y/a today")).toBe(true);
    expect(quoteIsPartOf("Intro\n```foo``` then go\nOutro", "Intro\nfoo then go\nOutro")).toBe(
      true,
    );
    expect(quoteIsPartOf("Text[^1].\n\n[^1]: see **this** note", "see this note")).toBe(true);
    expect(quoteIsPartOf('See [Lisbon][1]\n\n[1]: https://x.y "Lisbon"', "See Lisbon")).toBe(true);
    expect(quoteIsPartOf("Sources:\n[1]: Smith, **2020** study", "Smith, 2020 study")).toBe(true);
    expect(quoteIsPartOf("Set **all** of `grid[r][c]` to 0", "all of grid[r]")).toBe(true);
    expect(quoteIsPartOf("See [Lisbon][1] today\n\n[1]: https://x.y", "See Lisbon today")).toBe(
      true,
    );
  });

  it("matches a selection into a line that starts with text read like a marker", () => {
    expect(quoteIsPartOf("Done.\n\n**10. Is push still on?** Yes.", "Done.\n10. Is push")).toBe(
      true,
    );
    expect(quoteIsPartOf("Done.\n\n### 3. Plan\n\nBody", "Done.\n3. Plan")).toBe(true);
    expect(quoteIsPartOf("Done.\n\n2026\\. was long", "Done.\n2026. was long")).toBe(true);
    expect(quoteIsPartOf("Done.\n\n**- Note** here", "Done.\n- Note here")).toBe(true);
    expect(quoteIsPartOf("Done.\n\n`1. x` is the case", "Done.\n1. x is the case")).toBe(true);
    expect(quoteIsPartOf("Intro.\n\n**# tag** here", "Intro.\n# tag here")).toBe(true);
    expect(quoteIsPartOf("Done.\n\n- 1. Step", "Done.\n1. Step")).toBe(true);
    expect(quoteIsPartOf("Done.\n\n**10. Is push still on?**", "Done.\n11. Is push")).toBe(false);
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
    expect(quoteIsPartOf("Take >5 mg", "Take 5 mg")).toBe(false);
    expect(quoteIsPartOf("`2 ** 3 = 8`", "2 3 = 8")).toBe(false);
    expect(quoteIsPartOf("Take 1 5mg tablet", "Take 15mg tablet")).toBe(false);
    expect(quoteIsPartOf("Keep them apart", "Keep them a part")).toBe(false);
    expect(quoteIsPartOf("Fly to Lisbon.", "Paris")).toBe(false);
    expect(quoteIsPartOf("Fly to Lisbon.", "  ")).toBe(false);
  });
});

describe("a quote of a long message", () => {
  it("is checked in linear time, however many brackets it holds", () => {
    const source = `${"[".repeat(50_000)}\\${"[](".repeat(50_000)}${" -".repeat(50_000)}${"[a](b(".repeat(20_000)}${"<https:".repeat(20_000)}${"[x][".repeat(20_000)}\n${"`".repeat(50_000)}`;
    const started = performance.now();
    quoteIsPartOf(source, "not there");
    for (const mark of ["*", "_", "~"]) quoteIsPartOf("hello", mark.repeat(50_000));
    quoteIsPartOf(`[a]: ${"x".repeat(50_000)} "${"t ".repeat(50_000)}`, "not there");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
