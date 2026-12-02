// Whether what the guardian said on a call is a goodbye that ends it: the whole
// turn is one of a few fixed farewells, such as "拜拜", "好的，再见" or
// "OK, bye", with filler and punctuation aside. A sentence that only holds a
// farewell ("跟他说再见") is not one, nor is a question ("要挂了吗？"). Words
// that also answer or decide something ("好的", "OK", "谢谢", "就这样吧") end
// nothing alone: on a call with a secretary they are a reply.

// Words that may come before the farewell: an answer, thanks, or "那我就先".
const LEAD =
  "(?:好的?|好吧|好嘞|行|嗯+|那就?|我|先|谢谢你?|多谢|ok(?:ay)?|alright|allright|thanks|thankyou|thx)*";
// The farewells. English is matched with its spaces taken out. "挂了" alone
// says something failed, so it hangs up only as "先挂了", "我挂了" or "挂了吧".
const FAREWELL =
  "(?:再见|拜拜|拜|(?<=[先我])挂了|挂了吧|挂掉吧|挂断|挂电话|结束通话|结束对话|结束语音对话|bye(?:bye)?|goodbye|byenow|seeya|seeyou|seeyoulater|talktoyoulater|endcall|endthecall|hangup)+";
// Particles after it, as in "拜拜啦" or "挂了吧", and Rome named, as in "Bye Rome".
const TAIL = "(?:rome)?(?:啦|了|吧|哈|呀|啊|喽|咯|哦|噢)*";
const GOODBYE = new RegExp(`^${LEAD}${FAREWELL}${TAIL}$`, "u");
const QUESTION = /[?？吗么]\s*$/u;

/** The text as the farewells are matched: lower case, without spaces or punctuation. */
export function compact(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Whether the guardian's whole turn `text` says goodbye. */
export function isGoodbye(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || QUESTION.test(trimmed)) return false;
  return GOODBYE.test(compact(trimmed));
}
