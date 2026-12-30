import { describe, expect, it } from "@rstest/core";
import { stripHostOnlyPartsFromContent, withoutHostOnlyParts } from "./host-only-parts.js";

const CARD = {
  type: "connect_card",
  service: "mail",
  label: "Mail",
  connect: { kind: "dashboard" },
};

describe("host-only parts", () => {
  it("strips a connect card, which carries a link and an API path the dashboard acts on", () => {
    const text = { type: "text", content: "hi" };
    expect(withoutHostOnlyParts([text, CARD])).toEqual([text]);
    expect(stripHostOnlyPartsFromContent(JSON.stringify([text, CARD]))).toBe(
      JSON.stringify([text]),
    );
  });

  it("strips a status line, which only Rome says", () => {
    const line = { type: "status_line", text: { en: "Done", "zh-CN": "完成", "zh-TW": "完成" } };
    expect(withoutHostOnlyParts([line])).toEqual([]);
  });

  it("leaves content with no host-only part, and content that is not parts, unchanged", () => {
    const content = JSON.stringify([{ type: "task_chat", chatId: "c1", title: "T" }]);
    expect(stripHostOnlyPartsFromContent(content)).toBe(content);
    expect(stripHostOnlyPartsFromContent("plain")).toBe("plain");
  });
});
