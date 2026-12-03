// Whether what Rome hears while it speaks is the guardian talking over it.
// Loudness cannot tell: on an iPhone the guardian's voice barely rises above
// the room. So it goes by recognised words: at least three Chinese characters
// or two English words, that are not just Rome's own speech coming back
// through the microphone.

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_WORD = /[\p{Script=Latin}\p{N}]+(?:['’][\p{Script=Latin}]+)?/gu;

const BARGE_IN_CJK_CHARS = 3;
const BARGE_IN_LATIN_WORDS = 2;

/** Whether `heard` holds enough words to be the guardian speaking. */
export function enoughWords(heard: string): boolean {
  const cjk = heard.match(CJK_CHAR)?.length ?? 0;
  const latin = heard.replace(CJK_CHAR, " ").match(LATIN_WORD)?.length ?? 0;
  return cjk >= BARGE_IN_CJK_CHARS || latin >= BARGE_IN_LATIN_WORDS;
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Whether `a` and `b` are the same words, whatever their case, spaces and punctuation. */
export const sameWords = (a: string, b: string) => normalize(a) === normalize(b);

// Particles recognition adds after Rome's words coming back, as in
// "我查一下啊": they are not words Rome said, nor words of the guardian's.
const PARTICLES = /[啊嗯呀吧呢哦噢哈嘛呃哎唉欸诶]+$/u;
// The same, with anything else that is not a letter or number around them,
// such as spaces, punctuation or a ～, on text not yet normalized.
const TRAILING = /(?:[^\p{L}\p{N}]|[啊嗯呀吧呢哦噢哈嘛呃哎唉欸诶])+$/u;
const unwrapped = (words: string) => words.replace(PARTICLES, "");
// A question of Rome's: repeating it with a particle, "明天上午吧" after
// "明天上午？", answers it, so it is never matched without the particle.
const asks = (sentence: string) => /[?？]\s*$/u.test(sentence);

/**
 * What was heard without the particles after it, or null when there were
 * none, or when what is left is too few words, counted before spaces go, to
 * be anything but the guardian's, as "张三吧" is.
 */
function bareOf(heard: string): string | null {
  const trimmed = heard.replace(TRAILING, "");
  const bare = normalize(trimmed);
  return bare !== normalize(heard) && enoughWords(trimmed) ? bare : null;
}

/** Whether `bare` is a run of whole sentences of `said`, in order, that does not end in a question. */
function wholeSentences(bare: string, said: readonly string[]): boolean {
  for (let start = 0; start < said.length; start++) {
    let run = "";
    for (let end = start; end < said.length; end++) {
      const sentence = said[end] as string;
      run += normalize(sentence);
      if (unwrapped(run).length > bare.length) break;
      if (!asks(sentence) && unwrapped(run) === bare) return true;
    }
  }
  return false;
}

/**
 * Whether every word of `heard` is in what Rome said, its sentences `said`:
 * its own voice, not the guardian's. With particles after it, the rest must
 * be one or more of those sentences whole, and not a question: "我查一下啊"
 * is Rome's line coming back, and "下午三点的吧" picks from Rome's options.
 */
export function isEcho(heard: string, said: readonly string[]): boolean {
  const words = normalize(heard);
  if (words === "") return false;
  if (normalize(said.join(" ")).includes(words)) return true;
  const bare = bareOf(heard);
  return bare !== null && wholeSentences(bare, said);
}

/**
 * Whether `heard` is exactly Rome's last sentence, or its last few: the late
 * echo of audio that has already played. Part of a sentence is the guardian
 * picking from what Rome said, as in "下午的航班". `after` is what Rome
 * played since the turn began: any of its words may come back too, following
 * the whole sentences or on their own. With particles after it, the rest must
 * be Rome's last sentences whole, or one sentence it played since, whole.
 */
export function isLateEcho(
  heard: string,
  sentences: readonly string[],
  after: readonly string[] = [],
): boolean {
  const words = normalize(heard);
  if (words === "") return false;
  const next = normalize(after.join(" "));
  if (next !== "" && next.includes(words)) return true;
  let tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    tail = normalize(sentences[i] as string) + tail;
    if (tail.length > words.length) break;
    if (words.startsWith(tail) && next.startsWith(words.slice(tail.length))) return true;
  }
  const bare = bareOf(heard);
  if (bare === null) return false;
  if (after.some((sentence) => !asks(sentence) && unwrapped(normalize(sentence)) === bare)) {
    return true;
  }
  // Rome's last sentences end with its last one: never with a question.
  const last = sentences.at(-1);
  if (last === undefined || asks(last)) return false;
  tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    tail = normalize(sentences[i] as string) + tail;
    if (unwrapped(tail) === bare) return true;
  }
  return false;
}
