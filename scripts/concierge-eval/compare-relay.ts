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

/**
 * A name as a word of its own. A Latin name must not run into other Latin
 * letters or digits ("Erica" is not "Eric"), but Chinese is written without
 * spaces, so Chinese characters next to it never matter ("Eric说", "让Eric来定").
 * A name in Chinese characters has no such boundary at all.
 */
function namePattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!/^[\x20-\x7e]+$/.test(name)) return new RegExp(escaped, "gu");
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g");
}

/** Places `text` speaks of the owner in the third person. */
export function thirdPersonIn(text: string, ownerName?: string): number {
  const named = ownerName?.trim() ? count(text, namePattern(ownerName.trim())) : 0;
  return named + THIRD_PERSON.reduce((sum, pattern) => sum + count(text, pattern), 0);
}

/** Places `text` names the Concierge or a task chat. */
export const internalIn = (text: string) => count(text, INTERNAL);

type Card = {
  kind?: string;
  render?: { props?: { questions?: { question?: unknown; options?: unknown }[] } };
  preview?: { title?: unknown; summary?: unknown; text?: unknown };
};

/** A task chat part that shows the owner a question or an approval, as the API sends it. */
const isTaskAsk = (p: Record<string, unknown>) =>
  p.type === "task_chat" &&
  (p.show === "ask" || ["question", "approval"].includes(String((p.card as Card)?.kind)));

/** Whether a message asks the owner something: a question card or an approval, its own or a task's. */
export function asks(message: ChatMessage): boolean {
  return partsOf(message).some(
    (p) => isTaskAsk(p) || p.type === "pending_interaction" || p.type === "approval_card",
  );
}

/** What a card that asks shows the owner: each question with its options, or what an approval asks to do. */
export function askTextOf(message: ChatMessage): string {
  const lines: string[] = [];
  const text = (value: unknown) => {
    if (typeof value === "string" && value.trim()) lines.push(value.trim());
  };
  const fromCard = (card: Card | undefined) => {
    for (const q of card?.render?.props?.questions ?? []) {
      text(q.question);
      if (Array.isArray(q.options)) q.options.forEach(text);
    }
    text(card?.preview?.title);
    text(card?.preview?.summary);
    text(card?.preview?.text);
  };
  for (const p of partsOf(message)) {
    if (p.type === "pending_interaction" || p.type === "approval_card") fromCard(p as Card);
    else if (isTaskAsk(p)) fromCard(p.card as Card | undefined);
  }
  return lines.join("\n");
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
