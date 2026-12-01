import { describe, expect, it } from "@rstest/core";
import { fitsOneMessage } from "./telegram.js";
import { splitMarkdown, TELEGRAM_TEXT_LIMIT, tablesAsLists } from "./telegram-text.js";

describe("tablesAsLists", () => {
  it("writes each row as a list item of header: value cells, leaving the rest as written", () => {
    const markdown = [
      "Two options:",
      "",
      "| Hotel | Price | Note |",
      "| --- | --- | --- |",
      "| **Lakeview** | ¥680 | |",
      "| Garden | ¥520 | breakfast |",
      "",
      "Book by Friday.",
    ].join("\n");
    expect(tablesAsLists(markdown)).toBe(
      [
        "Two options:",
        "",
        "- Hotel: **Lakeview** · Price: ¥680",
        "- Hotel: Garden · Price: ¥520 · Note: breakfast",
        "",
        "Book by Friday.",
      ].join("\n"),
    );
  });

  it("leaves a table inside a code block, and text with no table, untouched", () => {
    const code = "```\n| a | b |\n| - | - |\n| 1 | 2 |\n```";
    expect(tablesAsLists(code)).toBe(code);
    expect(tablesAsLists("Just text.")).toBe("Just text.");
  });
});

describe("splitMarkdown", () => {
  const under = (limit: number) => (chunk: string) => chunk.length <= limit;

  it("keeps text that fits as one piece", () => {
    expect(splitMarkdown("  Short.  ", under(100))).toEqual(["Short."]);
    expect(splitMarkdown("", under(100))).toEqual([]);
  });

  it("cuts between blocks, never inside a code block that fits", () => {
    const code = "```ts\nconst a = 1;\nconst b = 2;\n```";
    const text = `${"a".repeat(30)}\n\n${code}\n\n${"b".repeat(30)}`;
    const pieces = splitMarkdown(text, under(50));
    expect(pieces).toEqual(["a".repeat(30), code, "b".repeat(30)]);
  });

  it("gives each piece of a code block too long for one message its own fences", () => {
    const code = `\`\`\`py\n${Array.from({ length: 10 }, (_, i) => `line_${i} = ${i}`).join("\n")}\n\`\`\``;
    const pieces = splitMarkdown(code, under(60));
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(60);
      expect(piece.startsWith("```py\n")).toBe(true);
      expect(piece.endsWith("\n```")).toBe(true);
    }
    expect(pieces.join("\n").match(/line_\d/g)).toHaveLength(10);
  });

  it("cuts a long block at its lines, and a line too long for a message where it must", () => {
    const list = Array.from({ length: 6 }, (_, i) => `- item ${i}`).join("\n");
    const pieces = splitMarkdown(list, under(20));
    expect(pieces).toEqual(["- item 0\n- item 1", "- item 2\n- item 3", "- item 4\n- item 5"]);
    expect(splitMarkdown("x".repeat(25), under(10))).toEqual([
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(5),
    ]);
  });

  it("keeps the blank line between an oversized block's last piece and the next block", () => {
    const code = `\`\`\`\n${Array.from({ length: 10 }, (_, i) => `line_${i}`).join("\n")}\n\`\`\``;
    const pieces = splitMarkdown(`${code}\n\n## After`, under(60));
    for (const piece of pieces) expect(piece).not.toMatch(/```#/);
    expect(pieces.at(-1)).toMatch(/\n```\n\n## After$/);
    const paragraph = "word ".repeat(30).trim();
    const words = splitMarkdown(`${paragraph}\n\n## Heading`, under(100));
    expect(words.join("|")).not.toContain("word## Heading");
    expect(words.at(-1)).toMatch(/word\n\n## Heading$/);
  });

  it("keeps every Telegram message within its limit after the HTML conversion", () => {
    // Bold and links grow when they become HTML.
    const line = "**bold** [link](https://example.com/a/long/path) and text";
    const text = Array.from({ length: 200 }, () => line).join("\n\n");
    const pieces = splitMarkdown(text, fitsOneMessage);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(fitsOneMessage(piece)).toBe(true);
    expect(pieces.join("\n\n")).toBe(text);
    expect(TELEGRAM_TEXT_LIMIT).toBe(4096);
  });
});
