// A message to the guardian speaks to them as "you". One that names them by
// their name or as "the guardian" is refused, and the Concierge writes it
// again. docs/architecture/concierge.md

/** Code, links with their text, and addresses, where a name is no way of speaking of someone. */
const NOT_PROSE = /```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^)]*\)|https?:\/\/\S+|\S+@\S+/g;

const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** The forms of `name` a message would use: the whole name and its first word. */
function nameForms(name: string | undefined): string[] {
  const whole = name?.trim() ?? "";
  if (whole.length < 2) return [];
  const first = whole.split(/\s+/)[0] ?? "";
  return [...new Set([whole, first])].filter((form) => form.length >= 2);
}

function names(prose: string, form: string): boolean {
  if (CJK.test(form)) return prose.includes(form);
  const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u").test(prose);
}

/**
 * The words in `text` that speak of the guardian in the third person: their
 * `name` as written, or "the guardian" in lower case, so "The Guardian" the
 * paper passes. Words inside code, links with their text, and addresses do
 * not count. Empty when it speaks to them as "you".
 */
export function thirdPersonOf(text: string, name: string | undefined): string[] {
  const prose = text.replace(NOT_PROSE, " ");
  const found = nameForms(name).filter((form) => names(prose, form));
  if (/\bthe guardian\b/.test(prose)) found.push("the guardian");
  return found;
}
