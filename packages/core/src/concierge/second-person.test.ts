import { describe, expect, it } from "@rstest/core";
import { thirdPersonOf } from "./second-person.js";

describe("thirdPersonOf", () => {
  it("finds the guardian's name and 'the guardian'", () => {
    expect(thirdPersonOf("Eric wants the simple version.", "Eric")).toEqual(["Eric"]);
    expect(thirdPersonOf("合并要等 Eric 定。", "Eric")).toEqual(["Eric"]);
    expect(thirdPersonOf("This is the guardian's call.", "Eric")).toEqual(["the guardian"]);
    expect(thirdPersonOf("Ask Eric Li first.", "Eric Li")).toEqual(["Eric Li", "Eric"]);
    expect(thirdPersonOf("这要小明来定。", "小明")).toEqual(["小明"]);
  });

  it("passes a message that speaks to them as you", () => {
    expect(thirdPersonOf("You decide whether to merge #2947.", "Eric")).toEqual([]);
    expect(thirdPersonOf("合并要等你定。", "Eric")).toEqual([]);
    expect(thirdPersonOf("Anything goes without a name", undefined)).toEqual([]);
  });

  it("ignores a name inside a word, code, a link or an address", () => {
    expect(thirdPersonOf("Generic and numeric checks pass.", "Eric")).toEqual([]);
    expect(thirdPersonOf("Run `git log --author=Eric` to see it.", "Eric")).toEqual([]);
    expect(thirdPersonOf("See [the PR](https://github.com/eric/rome/pull/1).", "Eric")).toEqual([]);
    expect(thirdPersonOf("Sent to eric@example.com.", "Eric")).toEqual([]);
    expect(thirdPersonOf("Done: [Eric's trip](#rome-task=abc).", "Eric")).toEqual([]);
    expect(thirdPersonOf("I read it in The Guardian.", "Eric")).toEqual([]);
    expect(thirdPersonOf("generic eric-style naming", "Eric")).toEqual([]);
  });
});
