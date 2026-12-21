// A call no one speaks on ends by itself, as a phone call does. Once Rome has
// nothing to do and no one has spoken for `ASK_AFTER_MS`, it asks whether the
// guardian is still there; with no answer in `ANSWER_WITHIN_MS`, it says it
// hangs up, and the call ends. Muted, the guardian cannot answer, so Rome does
// not ask: after `MUTED_HANG_UP_MS` it says it hangs up, and the call ends.
// Work still running, such as a task, does not keep the call open: its result
// reaches the chat as usual. A minute before the call's time limit, Rome says
// so once.

import type { ReplyLanguage } from "./speakable.js";

/** How long Rome and the guardian are both quiet before Rome asks whether they are still there. */
export const ASK_AFTER_MS = 3 * 60_000;
/** How long after its question has played Rome waits for an answer before it hangs up. */
export const ANSWER_WITHIN_MS = 30_000;
/** How long the guardian stays muted, with Rome quiet, before Rome hangs up. */
export const MUTED_HANG_UP_MS = 10 * 60_000;
/**
 * How long no microphone audio comes before the guardian counts as muted. A
 * client sends audio every few hundred milliseconds unless muted.
 */
export const MUTED_AFTER_MS = 5_000;
/**
 * How long the words of a turn under way stay the same before the turn counts
 * as stalled: recognition may never end it, though the microphone stays on.
 */
export const STALLED_AFTER_MS = 60_000;
/** How long before the call's time limit Rome says the time is nearly up. */
export const TIME_LEFT_WARNING_MS = 60_000;

/** What Rome asks once no one has spoken for a while. */
export const STILL_THERE = {
  zh: "你还在吗？",
  en: "Are you still there?",
} satisfies Record<ReplyLanguage, string>;
/** What Rome says before it hangs up a call no one speaks on. */
export const IDLE_FAREWELL = {
  zh: "那我先挂了，记录都在聊天里。",
  en: "I'll hang up now. Everything is in the chat.",
} satisfies Record<ReplyLanguage, string>;
/** What Rome says a minute before the call's time limit. */
export const TIME_LEFT = {
  zh: "这次通话还剩一分钟。",
  en: "One minute left on this call.",
} satisfies Record<ReplyLanguage, string>;

// Answers to "are you still there?" that say only that, with English matched
// with its spaces taken out. Anything else is a turn of its own, as is a plain
// "好的" or "OK", which more likely agrees to something Rome asked before.
const HERE = [
  "我还在",
  "我在听",
  "还在",
  "我在",
  "在的",
  "在呢",
  "在在",
  "在",
  "听着",
  "有人",
  "有",
  "是的",
  "是",
  "对的",
  "对",
  "嗯嗯",
  "嗯",
  "imstillhere",
  "iamstillhere",
  "imhere",
  "iamhere",
  "stillhere",
  "here",
  "yes",
  "yeah",
  "yep",
  "yup",
  "mhm",
  "uhhuh",
  "hmm",
  "hm",
  "iam",
  "im",
];
// Particles after it, as in "在呢啊", and Rome named, as in "I'm here, Rome".
const TAILS = ["rome", "啊", "呀", "呢", "哦", "噢", "啦", "哈", "的"];
const QUESTION = /[?？吗么]\s*$/u;
const LONGEST = 20;

const compact = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Whether `text` is made of answers, then particles, each place read once in each part. */
function hereOnly(text: string): boolean {
  const seen = new Set<string>();
  const from = (at: number, tail: boolean): boolean => {
    if (at === text.length) return true;
    const key = `${at}:${tail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const next = (words: string[], toTail: boolean) =>
      words.some((word) => text.startsWith(word, at) && from(at + word.length, toTail));
    return (!tail && next(HERE, false)) || next(TAILS, true);
  };
  // At least one answer comes first.
  return HERE.some((word) => text.startsWith(word) && from(word.length, false));
}

/** Whether the guardian's whole turn `text` only answers that they are still there. */
export function isStillHere(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || QUESTION.test(trimmed)) return false;
  const words = compact(trimmed);
  return words.length > 0 && words.length <= LONGEST && hereOnly(words);
}
