// Whether what the guardian said on a call is a goodbye that ends it: the whole
// turn is one of a few fixed farewells, such as "拜拜", "好的，再见" or
// "OK, bye", with filler and punctuation aside. A sentence that only holds a
// farewell ("跟他说再见") is not one, nor is a question ("要挂了吗？"). Words
// that also answer or decide something ("好的", "OK", "谢谢", "就这样吧") end
// nothing alone: on a call with a secretary they are a reply.

// Words that may come before the farewell: an answer, thanks, "那我就先", or
// "先这样". None ends anything alone: "就这样吧" is a decision.
const LEADS = [
  "先这样吧",
  "先这样",
  "就这样吧",
  "就这样",
  "这样吧",
  "这样",
  "好的",
  "好吧",
  "好嘞",
  "好",
  "行",
  "嗯",
  "那就",
  "那",
  "我",
  "先",
  "谢谢你",
  "谢谢",
  "多谢",
  "okay",
  "ok",
  "alright",
  "allright",
  "thankyou",
  "thanks",
  "thx",
];
// The farewells, one or more of them. English is matched with its spaces taken
// out. "挂了" says something failed as often as it hangs up, as in "我挂了" or
// "挂了吧", so only "先挂了" and the plain "挂断" or "挂电话" hang up.
const FAREWELLS = [
  "再见",
  "拜拜",
  "拜",
  "先挂了",
  "挂电话",
  "挂断",
  "结束通话",
  "结束对话",
  "结束语音对话",
  "bye",
  "goodbye",
  "byenow",
  "seeya",
  "seeyoulater",
  "seeyou",
  "talktoyoulater",
  "endthecall",
  "endcall",
  "hangup",
];
// Particles after it, as in "拜拜啦", and Rome named, as in "Bye Rome".
const TAILS = ["rome", "啦", "了", "吧", "哈", "呀", "啊", "喽", "咯", "哦", "噢"];
const QUESTION = /[?？吗么]\s*$/u;
// A goodbye is a few words: anything longer is not one, and is not read through.
const LONGEST = 40;

/** The text as the farewells are matched: lower case, without spaces or punctuation. */
const compact = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Whether `text` is leads, then farewells, then tails, each part made only of
 * its words. Each place in the text is read once in each part, so a long run
 * of near misses costs no more than its length.
 */
function farewellOnly(text: string): boolean {
  // 0: leads, 1: farewells (at least one read), 2: tails.
  const seen = new Set<string>();
  const from = (at: number, part: 0 | 1 | 2): boolean => {
    if (at === text.length) return part > 0;
    const key = `${at}:${part}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const next = (words: string[], to: 0 | 1 | 2) =>
      words.some((word) => text.startsWith(word, at) && from(at + word.length, to));
    if (part === 0) return next(LEADS, 0) || next(FAREWELLS, 1);
    if (part === 1) return next(FAREWELLS, 1) || next(TAILS, 2);
    return next(TAILS, 2);
  };
  return from(0, 0);
}

/** Whether the guardian's whole turn `text` says goodbye. */
export function isGoodbye(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || QUESTION.test(trimmed)) return false;
  const words = compact(trimmed);
  return words.length > 0 && words.length <= LONGEST && farewellOnly(words);
}
