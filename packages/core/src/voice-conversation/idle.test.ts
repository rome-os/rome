import { describe, expect, it } from "@rstest/core";
import { isStillHere } from "./idle.js";

describe("isStillHere", () => {
  it("is an answer that only says the guardian is there", () => {
    for (const said of [
      "在",
      "在呢",
      "嗯，在",
      "我还在啊",
      "嗯嗯",
      "是的",
      "Yes",
      "I'm here.",
      "Yeah, I'm still here",
      "Still here, Rome",
      "mhm",
    ]) {
      expect(isStillHere(said), said).toBe(true);
    }
  });

  it("is not a turn that says more, asks, or says nothing", () => {
    for (const said of [
      "",
      "在，帮我订个会议室",
      "在吗？",
      "你在吗",
      "Yes, book the room",
      "Are you there?",
      "我在想明天的会",
      "here we go",
      // Agreeing, more likely to something Rome asked before.
      "好的",
      "OK",
      "sure",
      "在在在在在在在在在在在在在在在在在在在在在",
    ]) {
      expect(isStillHere(said), said).toBe(false);
    }
  });
});
