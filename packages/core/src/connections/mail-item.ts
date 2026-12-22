// What Gmail and Outlook share when a mail becomes an Item: clean text, the
// addresses in a header, and labels its headers give. The Connector app's watch
// normalizers (rome_apps/connector/src/watch/shared) apply the same rules to a
// mail that arrives. An app cannot import core, so change both together.

import type { ItemBody, PullWindow } from "./pull.js";

const SUMMARY_CHARS = 500;
const BODY_CHARS = 20_000;

/** Characters that show nothing, which marketing mail pads its preview with. */
const INVISIBLE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;
const SPACES = /[\s\u00A0\u2000-\u200A\u202F\u205F\u3000]+/g;

export function cleanText(text: unknown): string {
  return typeof text === "string" ? text.replace(INVISIBLE, "").replace(SPACES, " ").trim() : "";
}

export function summaryOf(text: unknown): string {
  const cleaned = cleanText(text);
  return cleaned.length > SUMMARY_CHARS ? `${cleaned.slice(0, SUMMARY_CHARS)}…` : cleaned;
}

export function mailBody(text: string, attachments: ItemBody["attachments"]): ItemBody {
  return { text: text.slice(0, BODY_CHARS), truncated: text.length > BODY_CHARS, attachments };
}

/** Header values by lower-case name, from Gmail's or Graph's list of them. */
export function headersOf(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const header of Array.isArray(raw) ? raw : []) {
    const { name, value } = (header ?? {}) as { name?: unknown; value?: unknown };
    if (typeof name === "string" && typeof value === "string") out.set(name.toLowerCase(), value);
  }
  return out;
}

/** Words of a search as Gmail and Graph both take them, where each must match. A
 *  phrase in double quotes stays one, and what either would read as an operator
 *  is quoted, so that it is looked for as it is. */
export function searchTerms(text: string): string {
  return [...text.replace(/[“”]/g, '"').matchAll(/"([^"]*)"|[^\s"]+/g)]
    .map(([word, phrase]) => ({ text: (phrase ?? word).replaceAll("\\", " "), whole: !phrase }))
    .filter(({ text }) => /[\p{L}\p{N}]/u.test(text))
    .map(({ text, whole }) =>
      whole && /^[\p{L}\p{M}\p{N}]+$/u.test(text) && !/^(?:AND|OR|NOT|O?NEAR|AROUND)$/.test(text)
        ? text
        : `"${text}"`,
    )
    .join(" ");
}

/** Whether `at` lies in the window, which counts whole seconds. */
export function inWindow(
  at: number,
  { since = 0, until = Number.POSITIVE_INFINITY }: Partial<PullWindow>,
): boolean {
  return at >= Math.floor(since / 1000) * 1000 && at < Math.floor(until / 1000) * 1000;
}

/** The bare addresses in a header such as `Ana <ana@x.io>, bo@y.io`, lower-cased. */
export function addressesIn(value: string | undefined): string[] {
  return [...(value ?? "").matchAll(/[^\s<>,;"']+@[^\s<>,;"']+/g)].map(([at]) => at.toLowerCase());
}

/** A no-reply, notification, bounce or mailer token as a whole word of the
 *  address's local part, so `noriko@` and `bouncer.lee@` are people. */
const AUTOMATED =
  /(^|[._+-])(no-?reply|do-?not-?reply|notifications?|notify|mailer-daemon|postmaster|bounces?)($|[._+-])/;

/** The labels a mail's sender and headers give it, which never change. */
export function mailLabels(sender: string | undefined, head: Map<string, string>): string[] {
  return [
    ...(AUTOMATED.test(sender?.split("@")[0]?.toLowerCase() ?? "") ? ["automated"] : []),
    ...(head.has("list-unsubscribe") || head.has("list-id") ? ["mailing-list"] : []),
    ...(/^(bulk|list|junk)$/i.test(head.get("precedence")?.trim() ?? "") ? ["bulk"] : []),
  ];
}

export function addressedTo(me: string, to: readonly string[], cc: readonly string[]) {
  return to.includes(me) ? "direct" : cc.includes(me) ? "copy" : "other";
}
