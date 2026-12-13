import type { ThreadContext } from "@rome-os/app-runtime";
import type { WebChatRepository } from "../webchat/repository.js";
import { TASK_CHAT_TRIGGER_KIND } from "../webchat/privacy.js";

// What a task chat's answer holds for the Concierge beyond what the guardian
// reads: a recurring line. The Concierge reads the rest whole and tells the
// guardian what they need from it (docs/architecture/concierge.md).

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

/**
 * The part of an answer that is about the work: the answer without the recurring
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

/**
 * What every task chat is told, whoever writes to it. It rides the chat's
 * system prompt, so a follow-up, a continuation and the guardian's own
 * message get it too. The answer follows the language of the guardian's
 * request as the Concierge's brief gives it.
 */
export const TASK_ANSWER_INSTRUCTION = [
  "## Your answer",
  "",
  'Resolve what was asked before you answer. When a search comes up short, try different search terms or sources while further investigation is likely to improve the answer: a first search\'s "not found" or generic advice is not an answer. Say you could not confirm something only once reasonable avenues are exhausted, with what you checked and the closest you found, and keep what is uncertain marked as uncertain.',
  "",
  "The guardian's Concierge started this chat for a task. It reads your final answer whole and tells the guardian what they need from it, so answer as you would to them, in the language of the guardian's request as your brief gives it. A file you write for them, such as a document or data, goes in your working folder, linked in your answer with a Markdown link to its absolute path, so they and the Concierge can open it. Copy a file that lies on a device under your projects folder first, and link the copy. Name anything lasting you added or changed, such as an app, skill or workflow, and where it is.",
  "",
  "Show a card with `show_card` only for a few key numbers against their usual ranges, such as a daily health or budget summary, each number with its `range`. The Concierge forwards that card to the guardian as it is, or its `text` where cards cannot show, and the guardian may receive only the card, so everything they need from those numbers goes on it, a note such as a bill due tomorrow included, as its callout. An itinerary, steps, or options compared side by side go in the body of your answer, as a Markdown table where rows and columns read better, never on a card. Never a card for a short answer, a single fact, or a result that needs the guardian to decide or answer something.",
  "",
  "Your answer here is how your result reaches the guardian, through the Concierge, and your card. Never send a message into the guardian's Concierge chat yourself, with `system:send_message` or any other tool, and never set up a routine that does.",
  "",
  "In long work, before your final answer, record a milestone with `progress_report`: plan_set once you settle the plan, phase_done when a large part is finished. It shows in the guardian's progress view and reaches them only when they ask, so it is never how you ask them something or report a problem: a question goes on a question card, and a failure in your answer. Never on a timer, and never for the result itself.",
  "",
  `Telling the guardian something at a later time, once or again and again, is the Concierge's, never yours: set up no routine, schedule or \`defer\` that would tell them later, even when they ask you to remind them. Only when the guardian asks for recurring work for themselves ("every day at 10:00", "each Monday"), do the work now if they asked for it now, and put one line at the end of your answer, starting with "${RECURRING_PREFIX}" and saying when, such as "${RECURRING_PREFIX} every day at 10:00": the Concierge makes it a scheduled task of this chat. When they want to be told something once at a later time, say in your answer what and when, and the Concierge sets it. When they asked for no recurring work, write no such line at all, not even one that says none was asked. A check you \`defer\` for your own work, such as looking at CI again in three minutes, is yours to keep.`,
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
