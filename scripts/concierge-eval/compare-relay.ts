// What a whole compare chat cost its owner: how much they read, how often
// they were asked to decide something, and how often a message spoke of them
// as someone else or named the machinery behind the chat. Pure, so it is
// tested apart from a stack. docs/concierge-eval.md#compare

import { type ChatMessage, partsOf } from "./api.js";

export interface RelayCounts {
  /** Characters of every message the owner read, over every step of the chat. */
  readChars: number;
  /** Cards that asked the owner to answer or decide something. */
  asked: number;
  /** Places a message spoke of the owner in the third person, by name or as "the guardian". */
  thirdPerson: number;
  /** Places a message named the Concierge or a task chat to the owner. */
  internal: number;
}

/** How a message speaks of the owner as someone else, whatever their name. */
const THIRD_PERSON = [/\bthe (?:guardian|owner)\b/gi, /监护人|守护者/g];

/** What the owner never needs to hear about: the parts behind the chat. */
const INTERNAL = /\bConcierge\b|\btask chat\b|任务对话|任务聊天/gi;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** A name as a word of its own, in English or among Chinese characters. */
function namePattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu");
}

/** Places `text` speaks of the owner in the third person. */
export function thirdPersonIn(text: string, ownerName?: string): number {
  const named = ownerName?.trim() ? count(text, namePattern(ownerName.trim())) : 0;
  return named + THIRD_PERSON.reduce((sum, pattern) => sum + count(text, pattern), 0);
}

/** Places `text` names the Concierge or a task chat. */
export const internalIn = (text: string) => count(text, INTERNAL);

/** Whether a message asks the owner something: a question card or an approval, its own or a task's. */
export function asks(message: ChatMessage): boolean {
  return partsOf(message).some(
    (p) =>
      (p.type === "task_chat" && p.show === "ask") ||
      p.type === "pending_interaction" ||
      p.type === "approval_card",
  );
}

/**
 * The counts over a chat: `shown` is every message the owner read, as text,
 * and `messages` the chat's messages, whose cards count as asks.
 */
export function relayCounts(
  shown: string[],
  messages: ChatMessage[],
  ownerName?: string,
): RelayCounts {
  const all = shown.join("\n\n");
  return {
    readChars: Array.from(shown.join("")).length,
    asked: messages.filter((m) => m.role === "assistant" && asks(m)).length,
    thirdPerson: thirdPersonIn(all, ownerName),
    internal: internalIn(all),
  };
}
