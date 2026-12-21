// Prefilter for the brief's "dates the owner mentioned" candidates. Contract: docs/architecture/concierge-briefs.md.

const EN = [
  /\b(today|tonight|tomorrow|tmrw|yesterday|weekend|noon|midnight|morning|afternoon|evening|deadline|eod|eow|o'clock)\b/,
  /\bdue\b(?!\s+to\b)/,
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu|thurs?|fri|sat|sun)\b/,
  /\b(january|february|march|april|june|july|august|september|october|november|december)\b/,
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)\.?\s+\d{1,2}(st|nd|rd|th)?\b/,
  /\b\d{1,2}(st|nd|rd|th)?\s+(of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)/,
  /\b(next|this|last|coming)\s+(week|month|year|quarter)\b/,
  /\bend\s+of\s+(the\s+)?(day|week|month|year|quarter)\b/,
  /\b(\d+|an?|one|two|three|four|five|six|seven|few|couple\s+of)\s+(minute|hour|day|week|month|year)s?\b/,
  /\b\d{1,2}(:\d{2})?\s*(am\b|pm\b|a\.m\.|p\.m\.)/,
  /\b\d{1,2}(st|nd|rd|th)\b/,
];

const CN_NUM = "[\\d一二三四五六七八九十两几半]";

const ZH = [
  /大?后天|[今明昨前]天|[今明昨]早|[今明昨]晚|今夜|[上中下]午|早上|晚上|凌晨|傍晚|半夜|周末|[月年][底初中末]|截止|截至|到期|期限/,
  /(周|星期|礼拜)[一二三四五六日天1-7]/,
  /[上下这本]个?(周|星期|礼拜|月)|[今明去]年/,
  /\d{1,4}\s*[年月号日]/,
  /[一二三四五六七八九十]{1,3}[月号]/,
  /\d{1,2}\s*点|[一二三四五六七八九十两]{1,3}点[半钟]/,
  new RegExp(
    `${CN_NUM}+\\s*个?(天|周|星期|礼拜|月|年|小时|钟头|分钟)(后|内|前|以内|之内|之后|以后|之前|以前)`,
  ),
  /过[一二两三几]天/,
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
