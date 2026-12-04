import type { ThreadContext } from "@rome-os/app-runtime";
import type { WebChatRepository } from "../webchat/repository.js";
import { TASK_CHAT_TRIGGER_KIND } from "../webchat/privacy.js";

// A task chat's conclusion: the closing section of each final answer, which
// the Concierge judges the result by, and tells an outcome from, when it does
// not forward the answer's body whole. The
// marker is an HTML comment pair, so the dashboard's Markdown hides it and the
// section reads as a paragraph of its own (docs/architecture/concierge.md).

/** The longest conclusion a task chat writes, in characters. A longer one reads as no conclusion. */
export const CONCLUSION_MAX_CHARS = 1200;

/** How a task chat's answer tells the Concierge the guardian wants its work to recur. */
export const RECURRING_PREFIX = "Recurring:";

/** The answer's recurring line, without its prefix, or null for none. */
export function recurringOf(answer: string): string | null {
  const lines = withoutConclusion(answer).split("\n");
  const line = lines[recurringLineIn(lines)]?.trim();
  return line ? line.slice(RECURRING_PREFIX.length).trim() || null : null;
}

const FENCE = /^(```|~~~)/;

/** The index of the first line that starts with {@link RECURRING_PREFIX}
 *  outside a fenced code block, or -1 for none. */
function recurringLineIn(lines: readonly string[]): number {
  let fenced = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (FENCE.test(trimmed)) fenced = !fenced;
    else if (!fenced && trimmed.startsWith(RECURRING_PREFIX)) return index;
  }
  return -1;
}

/** The conclusion of an answer that has nothing new for the guardian. */
export const NOTHING_TO_REPORT = "Nothing to report.";

export const CONCLUSION_OPEN = "<!-- rome:conclusion -->";
export const CONCLUSION_CLOSE = "<!-- /rome:conclusion -->";

// Spaces inside the comment are forgiven, and the closing marker is optional:
// a section the task forgot to close runs to the end of its answer.
const OPEN = /<!--\s*rome:conclusion\s*-->/g;
const OPEN_ONE = /<!--\s*rome:conclusion\s*-->/;
const CLOSE = /<!--\s*\/rome:conclusion\s*-->/;
const ANY_MARKER = /<!--\s*\/?rome:conclusion\s*-->/g;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const lengthOf = (text: string) => Array.from(graphemes.segment(text)).length;

/**
 * What kind of result an answer is, as its conclusion's first line states it.
 * It decides how the result reaches the guardian: a deliverable goes whole,
 * a report as the Concierge's own short message with the task's link. A
 * report covers a revision, a discussion and an outcome.
 */
export const RESULT_KINDS = ["deliverable", "report"] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

/** How a conclusion's first line names its kind, such as `Kind: report`. */
export const KIND_PREFIX = "Kind:";

// The words an older task chat may still write for a report.
const REPORT_WORDS = ["revision", "discussion", "outcome"];

// Markdown emphasis, a list, heading or quote mark, a full-width colon and
// text after the kind's word ("Kind: report — day 2") are forgiven, and so
// is a line that holds only the kind's word. Without "Kind:", the word must
// stand alone: "Outcome of the vote" opens a deliverable.
const KINDS = [...RESULT_KINDS, ...REPORT_WORDS].join("|");
const KIND_LINE = new RegExp(
  `^[-#>*_\\s]*(?:kind[*_\\s]*[:：][*_\\s]*(${KINDS})(?![a-z])[*_\\s]*(?:[—–:：,;.-][*_\\s]*)?(.*)|(${KINDS})[*_.\\s]*)$`,
  "i",
);

/**
 * The kind a conclusion's first line states, the conclusion without that
 * line (any text after the kind's word stays, as its first line), and
 * whether a kind was stated. A first line that names no kind reads as a
 * deliverable, and the conclusion stays whole: an unsure task's result goes
 * whole, as it would have before kinds.
 */
export function resultKindOf(conclusion: string): {
  resultKind: ResultKind;
  text: string;
  stated: boolean;
} {
  const [first = "", ...rest] = conclusion.trim().split("\n");
  const match = KIND_LINE.exec(first.trim());
  const named = (match?.[1] ?? match?.[3])?.toLowerCase();
  if (!named) return { resultKind: "deliverable", text: conclusion.trim(), stated: false };
  const after = match?.[2]?.trim() ?? "";
  return {
    resultKind: named === "deliverable" ? "deliverable" : "report",
    text: [after, ...rest].join("\n").trim(),
    stated: true,
  };
}

export type Conclusion =
  | { kind: "found"; text: string; resultKind: ResultKind }
  | { kind: "missing" }
  | { kind: "too_long"; length: number };

/**
 * The conclusion of a task chat's answer: what lies between the last opening
 * marker and its closing marker, trimmed, with the kind its first line
 * states ({@link resultKindOf}) and without that line. A missing or empty
 * section is `missing`, and one over {@link CONCLUSION_MAX_CHARS} is
 * `too_long`, which is never cut: the Concierge reports in its own words
 * instead.
 */
export function conclusionOf(answer: string): Conclusion {
  const opens = [...answer.matchAll(OPEN)];
  const open = opens.at(-1);
  if (!open) return { kind: "missing" };
  const rest = answer.slice(open.index + open[0].length);
  const close = CLOSE.exec(rest);
  const text = (close ? rest.slice(0, close.index) : rest).trim();
  if (!text) return { kind: "missing" };
  const length = lengthOf(text);
  if (length > CONCLUSION_MAX_CHARS) return { kind: "too_long", length };
  // A conclusion that is only its kind line is that kind, with nothing to
  // tell: the gate still holds for it.
  const { resultKind, text: told } = resultKindOf(text);
  return { kind: "found", text: told, resultKind };
}

/**
 * The answer with the conclusion's markers removed and everything else
 * untouched: a line the markers leave empty goes with them, and no other
 * whitespace changes, so a code block's blank lines stay as written.
 */
export function withoutMarkers(answer: string): string {
  return answer
    .split("\n")
    .flatMap((line) => {
      const stripped = line.replace(ANY_MARKER, "");
      return stripped === line || stripped.trim() !== "" ? [stripped] : [];
    })
    .join("\n");
}

/** The answer without its conclusion section, markers included. */
export function withoutConclusion(answer: string): string {
  const open = [...answer.matchAll(OPEN)].at(-1);
  if (!open) return answer.trim();
  const rest = answer.slice(open.index + open[0].length);
  const close = CLOSE.exec(rest);
  const after = close ? rest.slice(close.index + close[0].length) : "";
  // An excerpt for the Concierge to read, so the gap the section leaves closes.
  return `${answer.slice(0, open.index)}${after}`.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The part of an answer the guardian reads when the Concierge forwards it
 * whole: the answer without its conclusion sections, any stray marker, and
 * the recurring line {@link recurringOf} reads, which are for the Concierge.
 * Every other line stays as written, a code block's blank lines and a
 * recurring line inside a code block included. Empty when the answer is
 * only those.
 */
export function answerBody(answer: string): string {
  // Every section goes, not only the last one the Concierge reads: a second
  // section is a summary the guardian would read twice.
  const pieces: string[] = [];
  let rest = answer;
  for (;;) {
    const open = OPEN_ONE.exec(rest);
    if (!open) {
      pieces.push(rest);
      break;
    }
    pieces.push(rest.slice(0, open.index));
    const after = rest.slice(open.index + open[0].length);
    const close = CLOSE.exec(after);
    if (!close) break;
    rest = after.slice(close.index + close[0].length);
  }
  const body = pieces
    .map((piece) => piece.replace(/^\s*\n/, "").trimEnd())
    .filter((piece) => piece.trim() !== "")
    .join("\n\n");
  const lines = withoutMarkers(body).split("\n");
  const recurring = recurringLineIn(lines);
  return lines
    .filter((_, index) => index !== recurring)
    .join("\n")
    .trim();
}

/**
 * What every task chat is told, whoever writes to it. It rides the chat's
 * system prompt, so a follow-up, a continuation and the guardian's own
 * message get it too. The conclusion follows the language of the guardian's
 * request as the Concierge's brief gives it.
 */
export const CONCLUSION_INSTRUCTION = [
  "## Your answer and its conclusion",
  "",
  "The guardian's Concierge started this chat for a task. Your final answer is the full text. The Concierge sends it to the guardian whole when it is a deliverable, and otherwise reports your result in its own words from the conclusion below, with a link to this chat where they read the answer whole. Write the answer for them to read whole: lead with the result, written in the language of the guardian's request as your brief gives it, and keep its full content. Open it with no account of what you did and close it with no summary or recap: the conclusion section below is that summary.",
  "",
  'Write the answer to the guardian directly: call them "you", never by their name or as "the guardian", even when the brief speaks of them by name. Never mention the Concierge, the brief or this task chat in it.',
  "",
  "End every final answer with a separate conclusion section, in the same language, on lines of their own between these two markers, exactly:",
  "",
  CONCLUSION_OPEN,
  "the conclusion",
  CONCLUSION_CLOSE,
  "",
  `The conclusion is a report for the Concierge, which reads it and writes to the guardian in its own words: write it plainly, for the Concierge. It is at most ${CONCLUSION_MAX_CHARS} characters and stands on its own. Its first line states what kind of result this answer is: exactly "${KIND_PREFIX} " and one of these words, unchanged whatever the guardian's language:`,
  "",
  "- deliverable: content the guardian reads or uses, such as an itinerary, a comparison table, a rules document or an email draft. It goes to them whole.",
  "- report: everything else: a change to a deliverable you gave earlier in this chat, a proposal or analysis for them to decide on, or something done, such as a PR opened or a mail sent. The Concierge tells it in its own words.",
  "",
  "When unsure, write deliverable. Then up to three short parts, each opening with its label in the guardian's language:",
  "",
  "- Result: the facts: what happened and what you concluded, covering every point the request asked for and nothing it did not, with the numbers, names, dates, prices, ids and links copied exactly from the answer. When this answer revises one you gave earlier in this chat, only what changed since the last version, unless your brief says the guardian has not seen it.",
  "- To decide: only what blocks the next step and only the guardian can settle, each with the option you recommend and why. Leave out what can wait, and the whole part when nothing is theirs to decide.",
  "- Not included: one line naming what the answer holds that the conclusion leaves out, such as a table, a schema or the steps. Leave it out when nothing is.",
  "",
  `Put in everything the guardian needs to decide and act; the details stay in the answer, one tap away. A short answer needs only a short result. The Concierge judges your result by this section and tells the guardian from it, so never point elsewhere for what a decision needs, with words such as "see the task chat" or "details above". Never put a secret, code, password or token in it: when your answer holds one, say in the conclusion that it does, without the secret. Write it in every final answer, after a follow-up and when the guardian writes to you directly too.`,
  "",
  `The conclusion is news for the guardian, not a receipt. When your result only confirms or carries out what they just chose on a card or approved, such as saving the option they picked or writing the file they approved, they already know it: the conclusion is then exactly "${NOTHING_TO_REPORT}", word for word whatever their language, and the Concierge sends nothing. The same holds when they turned an approval down and you did nothing. Report a result, a finding, a failure, or a question for them.`,
  "",
  'Show a card with `show_card` only for a few key numbers against their usual ranges, such as a daily health or budget summary, each number with its `range`. The Concierge forwards that card to the guardian as it is, or its `text` where cards cannot show, and the guardian may receive only the card, so everything they need from those numbers goes on it, a note such as a bill due tomorrow included, as its callout. An itinerary, steps, or options compared side by side go in the body of your answer, as a Markdown table where rows and columns read better, never on a card. Never a card for a short answer, a single fact, or a result that needs the guardian to decide or answer something. Never point the body at a card, with words such as "see the card above": the body stands on its own. With a card, still write the conclusion section, for the Concierge to judge the result by: restate the card\'s gist in a sentence or two, and add nothing the card does not hold.',
  "",
  "Your answer here is how your result reaches the guardian: the Concierge tells them from its conclusion, sends the answer itself, or forwards your card. Never send a message into the guardian's Concierge chat yourself, with `system:send_message` or any other tool, and never set up a routine that does.",
  "",
  'Before you conclude work that changed code, opened a PR or sends something outward, or an important deliverable, have it checked by a subagent that starts with a fresh context, against the request as your brief states it, not against your own account of the work. Fix what the check finds. Then say in one line of your answer, before the conclusion, what was checked and how it came out, starting with "Checked:".',
  "",
  "In long work, before your final answer, record a milestone with `progress_report`: plan_set once you settle the plan, phase_done when a large part is finished. It shows in the guardian's progress view and reaches them only when they ask, so it is never how you ask them something or report a problem: a question goes on a question card, and a failure in your answer. Never on a timer, and never for the result itself.",
  "",
  `Only when the guardian asks for recurring work for themselves ("every day at 10:00", "each Monday"): set up no routine or schedule yourself, since the Concierge makes it a scheduled task of this chat. Do the work now if they asked for it now, and put one line before the conclusion, starting with "${RECURRING_PREFIX}" and saying when, such as "${RECURRING_PREFIX} every day at 10:00". Keep it out of the conclusion, which the guardian reads. When they asked for no recurring work, write no such line at all, not even one that says none was asked. Checks you defer while you work on the task are yours to keep.`,
].join("\n");

/**
 * The agent context's `chatInstructions` for Rome: for a task chat, whichever
 * way its session opens, the conclusion instruction and the instructions of
 * the Concierge chat it was started from (`sourceInstructions`); nothing for
 * any other chat.
 */
export function taskChatInstructions(deps: {
  webchatRepo: Pick<WebChatRepository, "getSession">;
  sourceInstructions?: (taskChatId: string) => Promise<string | null>;
}): (thread: Pick<ThreadContext, "channel" | "threadId"> | undefined) => Promise<string | null> {
  return async (thread) => {
    if (thread?.channel !== "webchat" || !thread.threadId) return null;
    const chat = await deps.webchatRepo.getSession(thread.threadId);
    if (chat?.triggerKind !== TASK_CHAT_TRIGGER_KIND) return null;
    const source = await deps.sourceInstructions?.(thread.threadId);
    return source ? `${CONCLUSION_INSTRUCTION}\n\n${source}` : CONCLUSION_INSTRUCTION;
  };
}
