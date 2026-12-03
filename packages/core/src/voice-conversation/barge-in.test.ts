import { describe, expect, it } from "@rstest/core";
import { isEcho, isLateEcho, sameWords } from "./barge-in.js";

describe("late echo", () => {
  it("is Rome's last sentence, or its last few, whole", () => {
    const said = ["今天晴。", "明天下雨。"];
    expect(isLateEcho("明天下雨", said)).toBe(true);
    expect(isLateEcho("今天晴，明天下雨。", said)).toBe(true);
    expect(isLateEcho("Let me check", ["Let me check."])).toBe(true);
  });

  it("is not part of a sentence, an older sentence alone, or nothing", () => {
    const said = ["要订上午的航班，还是下午的航班？"];
    expect(isLateEcho("下午的航班", said)).toBe(false);
    expect(isLateEcho("今天晴", ["今天晴。", "明天下雨。"])).toBe(false);
    expect(isLateEcho("", said)).toBe(false);
    expect(isLateEcho("。", said)).toBe(false);
  });

  it("takes what Rome played since the turn began, after whole sentences or alone", () => {
    const said = ["我查一下。"];
    expect(isLateEcho("我查一下。今天晴", said, ["今天晴。"])).toBe(true);
    expect(isLateEcho("今天晴", said, ["今天晴。"])).toBe(true);
    expect(isLateEcho("查一下", said, ["今天晴。"])).toBe(false);
    expect(isLateEcho("我查一下明天", said, ["今天晴。"])).toBe(false);
  });
});

describe("echo with particles", () => {
  it("is Rome's words with particles recognition added after them", () => {
    expect(isEcho("我查一下啊。", ["我查一下。"])).toBe(true);
    expect(isEcho("Let me check 啊", ["Let me check."])).toBe(true);
    expect(isLateEcho("我查一下呀", ["我查一下。"])).toBe(true);
  });

  it("is not particles alone, nor other words beside Rome's", () => {
    expect(isEcho("嗯啊", ["我查一下啊。"])).toBe(false);
    expect(isEcho("我查一下明天", ["我查一下。"])).toBe(false);
  });

  it("is still Rome's own sentence that starts or ends with a particle, with or without one added", () => {
    expect(isLateEcho("要带伞哦", ["今天下雨。", "要带伞哦。"])).toBe(true);
    expect(isLateEcho("我查一下吧", ["我查一下吧。"])).toBe(true);
    expect(isLateEcho("嗯，我看一下", ["嗯，我看一下。"])).toBe(true);
    expect(isLateEcho("要带伞哦啊", ["要带伞哦。"])).toBe(true);
  });

  it("leaves an answer with a particle to the guardian", () => {
    expect(isEcho("张三吧", ["发给张三还是李四？"])).toBe(false);
    expect(isEcho("嗯订吧", ["要不要我帮你订？"])).toBe(false);
    expect(isLateEcho("张三吧", ["发给张三还是李四？"], ["张三"])).toBe(false);
    // A pick from Rome's options, said while Rome still speaks or just after.
    expect(isEcho("下午三点的吧", ["有两班，下午三点的或者晚上八点的。"])).toBe(false);
    expect(isLateEcho("下午三点的吧", ["我查一下。"], ["有两班，下午三点的或者晚上八点的。"])).toBe(
      false,
    );
    // A confirmation that repeats Rome's suggestion.
    expect(isEcho("嗯，明天上午", ["明天上午吧？"])).toBe(false);
    expect(isLateEcho("嗯，明天上午", ["明天上午吧？"])).toBe(false);
    // Rome's question repeated with a particle answers it.
    expect(isEcho("明天上午吧", ["明天上午？"])).toBe(false);
    expect(isLateEcho("明天上午啊", ["明天上午？"])).toBe(false);
  });

  it("is several of Rome's sentences whole with a particle after them, or with a symbol", () => {
    expect(isEcho("好的我查一下啊", ["好的。", "我查一下。"])).toBe(true);
    expect(isEcho("我查一下啊～", ["我查一下。"])).toBe(true);
  });
});

describe("same words", () => {
  it("are the same whatever their case, spaces and punctuation", () => {
    expect(sameWords("嗯", "嗯，")).toBe(true);
    expect(sameWords("OK", " ok. ")).toBe(true);
    expect(sameWords("嗯", "嗯对")).toBe(false);
  });
});
