import { describe, expect, it } from "@rstest/core";
import type { MessagePart } from "../types.js";
import { messageContentText } from "./history/messages-agent.js";
import { partsText } from "./storage/message.js";

const comment = {
  type: "comment",
  note: "why so short?",
  quotes: [
    { messageId: "a1", author: "agent", text: "nine to\nnoon" },
    { messageId: "u1", author: "guardian", text: "all day?" },
  ],
};

// docs/domains/chats.md#comment
describe("a comment where only text is read", () => {
  it("reads as its quotes and note, ahead of the message's text", () => {
    const parts = [comment, { type: "text", content: "and lunch?" }];

    const line = 'On "nine to noon" and "all day?": why so short?';
    expect(partsText(parts as unknown as MessagePart[])).toBe(`${line}\nand lunch?`);
    expect(messageContentText(JSON.stringify(parts))).toBe(`${line}\nand lunch?`);
  });

  it("keeps a message of comments alone, a comment without a note as its quotes", () => {
    const parts = [{ ...comment, note: "" }];

    expect(messageContentText(JSON.stringify(parts))).toBe('On "nine to noon" and "all day?"');
  });
});
