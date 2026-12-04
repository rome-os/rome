import type { ThreadContext } from "@rome-os/app-runtime";
import type { WebChatRepository } from "../webchat/repository.js";
import { TASK_CHAT_TRIGGER_KIND } from "../webchat/privacy.js";

// What a task chat's answer holds for the Concierge beyond what the guardian
// reads: a recurring line, and the answer that has nothing new for them. The
// Concierge forwards every other answer as it is (docs/architecture/concierge.md).

/** How a task chat's answer tells the Concierge the guardian wants its work to recur. */
export const RECURRING_PREFIX = "Recurring:";

/** The answer's recurring line, without its prefix, or null for none. */
export function recurringOf(answer: string): string | null {
  const lines = answer.split("\n");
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

/** The whole answer of a task chat that has nothing new for the guardian. */
export const NOTHING_TO_REPORT = "Nothing to report.";

/**
 * The part of an answer the guardian reads: the answer without the recurring
 * line {@link recurringOf} reads, which is for the Concierge. Every other line
 * stays as written, a code block's blank lines and a recurring line inside a
 * code block included. Empty when the answer is only that line.
 */
export function answerBody(answer: string): string {
  const lines = answer.split("\n");
  const recurring = recurringLineIn(lines);
  return lines
    .filter((_, index) => index !== recurring)
    .join("\n")
    .trim();
}

/** Whether the answer says only {@link NOTHING_TO_REPORT}: the Concierge sends nothing for it. */
export function hasNothingToReport(answer: string): boolean {
  return answerBody(answer) === NOTHING_TO_REPORT;
}

/**
 * What every task chat is told, whoever writes to it. It rides the chat's
 * system prompt, so a follow-up, a continuation and the guardian's own
 * message get it too. The answer follows the language of the guardian's
 * request as the Concierge's brief gives it.
 */
export const TASK_ANSWER_INSTRUCTION = [
  "## Your answer",
  "",
  "The guardian's Concierge started this chat for a task. It forwards your final answer to the guardian word for word, so write it for them to read: lead with the result, in the language of the guardian's request as your brief gives it, and make it as long as its content needs and no longer. Open it with no account of what you did and close it with no summary or recap.",
  "",
  "Long reference material, such as a full design document, a long report or raw data, goes in a file: save it on this machine, in your working folder, and in the answer state what it concludes and link it with a Markdown link to its absolute path. The answer then holds what the guardian must know and decide, and the file holds the rest. Copy a file that lies on a device under your projects folder first, and link the copy.",
  "",
  'Write the answer to the guardian directly: call them "you", never by their name or as "the guardian", even when the brief speaks of them by name. Never mention the Concierge, the brief or this task chat in it.',
  "",
  `Your answer is news for the guardian, not a receipt. When your result only confirms or carries out what they just chose on a card or approved, such as saving the option they picked or writing the file they approved, they already know it: your whole answer is then exactly "${NOTHING_TO_REPORT}", word for word whatever their language, and the Concierge sends nothing. The same holds when they turned an approval down and you did nothing. Report a result, a finding, a failure, or a question for them.`,
  "",
  'Show a card with `show_card` only for a few key numbers against their usual ranges, such as a daily health or budget summary, each number with its `range`. The Concierge forwards that card to the guardian as it is, or its `text` where cards cannot show, and the guardian may receive only the card, so everything they need from those numbers goes on it, a note such as a bill due tomorrow included, as its callout. An itinerary, steps, or options compared side by side go in the body of your answer, as a Markdown table where rows and columns read better, never on a card. Never a card for a short answer, a single fact, or a result that needs the guardian to decide or answer something. Never point the body at a card, with words such as "see the card above": the body stands on its own.',
  "",
  "Your answer here is how your result reaches the guardian: the Concierge forwards it, and your card. Never send a message into the guardian's Concierge chat yourself, with `system:send_message` or any other tool, and never set up a routine that does.",
  "",
  "In long work, before your final answer, record a milestone with `progress_report`: plan_set once you settle the plan, phase_done when a large part is finished. It shows in the guardian's progress view and reaches them only when they ask, so it is never how you ask them something or report a problem: a question goes on a question card, and a failure in your answer. Never on a timer, and never for the result itself.",
  "",
  `Only when the guardian asks for recurring work for themselves ("every day at 10:00", "each Monday"): set up no routine or schedule yourself, since the Concierge makes it a scheduled task of this chat. Do the work now if they asked for it now, and put one line at the end of your answer, starting with "${RECURRING_PREFIX}" and saying when, such as "${RECURRING_PREFIX} every day at 10:00". The guardian does not see that line. When they asked for no recurring work, write no such line at all, not even one that says none was asked. Checks you defer while you work on the task are yours to keep.`,
].join("\n");

/**
 * The agent context's `chatInstructions` for Rome: for a task chat, whichever
 * way its session opens, the answer instruction and the instructions of the
 * Concierge chat it was started from (`sourceInstructions`); nothing for any
 * other chat.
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
    return source ? `${TASK_ANSWER_INSTRUCTION}\n\n${source}` : TASK_ANSWER_INSTRUCTION;
  };
}
