import { describe, expect, it } from "@rstest/core";
import { isGoodbye } from "./goodbye.js";

describe("goodbye", () => {
  it("is a whole turn of farewell, with filler, thanks and punctuation aside", () => {
    for (const said of [
      "再见",
      "拜拜。",
      "拜拜啦～",
      "好的，再见！",
      "嗯，那就先挂了吧。",
      "我先挂了",
      "谢谢，拜拜",
      "结束通话",
      "OK，拜拜",
      "Bye.",
      "Bye-bye!",
      "Good bye",
      "Okay, thanks, bye!",
      "Talk to you later.",
      "Bye, Rome.",
      "Hang up",
    ]) {
      expect(isGoodbye(said), said).toBe(true);
    }
  });

  it("is not a reply or a decision that ends nothing alone", () => {
    for (const said of [
      "好的",
      "OK",
      "谢谢",
      "就这样吧",
      "那就这样吧",
      "行",
      "Thanks!",
      "Alright",
    ]) {
      expect(isGoodbye(said), said).toBe(false);
    }
  });

  it("is not a sentence that only holds a farewell, nor a question", () => {
    for (const said of [
      "跟他说再见",
      "拜拜之后再查一下",
      "要挂了吗？",
      "再见？",
      "Say bye to Ray for me",
      "Bye for now, but first check my flight",
      "maybe",
      "",
    ]) {
      expect(isGoodbye(said), said).toBe(false);
    }
  });
});
