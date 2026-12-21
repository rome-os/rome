// Prefilter for the brief's "dates the owner mentioned" candidates. Contract: docs/architecture/concierge-briefs.md.

const EN = [
  /\b(today|tonight|tomorrow|tmrw?|yesterday|weekend|noon|midnight|morning|afternoon|evening|deadline|eod|eow|o'clock)\b/,
  /\bdue\b(?!\s+to\b)/,
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu|thurs?|fri|sat|sun)\b/,
  /\b(january|february|march|april|june|july|august|september|october|november|december)\b/,
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)\.?\s+\d{1,2}(st|nd|rd|th)?\b/,
  /\b\d{1,2}(st|nd|rd|th)?\s+(of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)\b/,
  /\b(next|this|last|coming)\s+(week|month|year|quarter)\b/,
  /\bend\s+of\s+(the\s+)?(day|week|month|year|quarter)\b/,
  /\b(\d+|an?|one|two|three|four|five|six|seven|few|couple\s+of)\s+(minute|hour|day|week|month|year)s?\b/,
  /\b\d{1,2}(:\d{2})?\s*(am\b|pm\b|a\.m\.|p\.m\.)/,
  /\b\d{1,2}(st|nd|rd|th)\b/,
];

const CN_NUM = "[\\d一二三四五六七八九十两兩几幾半]";

// Simplified and Traditional forms side by side, such as 周/週, 礼拜/禮拜, 号/號 and 点/點.
const ZH = [
  /大?[后後]天|[今明昨前]天|[今明昨]日|[今明昨]早|[今明昨]晚|今夜|[上中下]午|早上|晚上|凌晨|傍晚|半夜|[周週]末|[月年][底初中末]|截止|截至|到期|期限/,
  /([周週]|星期|[礼禮]拜)[一二三四五六日天1-7]/,
  /[上下这這本][个個]?([周週]|星期|[礼禮]拜|月)|[今明去]年/,
  /\d{1,4}\s*[年月号號日]/,
  /[一二三四五六七八九十]{1,3}[月号號]/,
  // 一点 alone usually means "a little", so a written one o'clock needs 半 or 钟.
  /\d{1,2}\s*[点點]|(十[一二]?|[二三四五六七八九两兩])[点點]|[一二三四五六七八九十两兩]{1,3}[点點][半钟鐘]/,
  new RegExp(
    `${CN_NUM}+\\s*[个個]?(天|[周週]|星期|[礼禮]拜|月|年|小[时時]|[钟鐘]头|[钟鐘]頭|分[钟鐘])([后後]|[内內]|前|以[内內]|之[内內]|之[后後]|以[后後]|之前|以前)`,
  ),
  /[过過][一二两兩三几幾]天/,
];

const NUMERIC = [
  /\b\d{4}-\d{1,2}-\d{1,2}\b/,
  /\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/,
  /\d{1,2}[:：]\d{2}/,
];

/**
 * True when the text names a date or a time of day, in English or Chinese, such as
 * "Friday", "12/18", "3pm", "明天" or "下周三". Deliberately loose: it only keeps text with
 * no date or time word out of the brief, and the Concierge still judges each match.
 */
export function mentionsDateOrTime(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    EN.some((pattern) => pattern.test(lower)) ||
    ZH.some((pattern) => pattern.test(text)) ||
    NUMERIC.some((pattern) => pattern.test(text))
  );
}
