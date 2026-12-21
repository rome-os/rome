// A scenario chat as the judge and the checks read it: the owner's messages,
// the Concierge's text, the cards it composed, and each reaction the
// Concierge put on an owner message, which answers it as a reply would.
// docs/concierge-eval.md#baseline

import { type ChatMessage, partsOf } from "./api.js";

export function textOf(message: ChatMessage): string {
  return partsOf(message)
    .filter((p) => p.type === "text")
    .map((p) => String(p.content ?? p.text ?? ""))
    .join("\n")
    .trim();
}

/**
 * A message's text without the mid-turn narration the chat stores with
 * `turnPhase: "commentary"`: the closing answer core hands the Concierge from
 * a task chat. The dashboard shows commentary inline, so what the guardian
 * reads is `textOf`.
 */
export function answerTextOf(message: ChatMessage): string {
  return partsOf(message)
    .filter((p) => p.type === "text" && p.turnPhase !== "commentary")
    .map((p) => String(p.content ?? p.text ?? ""))
    .join("\n")
    .trim();
}

/** The plain-text line of an agent card the Concierge composed, or null for any other message. */
export function cardTextOf(message: ChatMessage): string | null {
  const card = partsOf(message).find((p) => p.type === "widget" && p.appId === "core" && p.ui);
  return card ? String(card.text ?? "").trim() : null;
}

/**
 * The service a card that connects one names, or null for any other message:
 * the Concierge's own connect card, or the one `connect_service` shows elsewhere.
 */
export function connectCardOf(message: ChatMessage): { service: string; label: string } | null {
  for (const part of partsOf(message)) {
    if (part.type === "connect_card" && typeof part.service === "string") {
      return { service: part.service, label: String(part.label ?? part.service) };
    }
    const render = part.render as { componentId?: unknown; props?: { kind?: unknown } } | undefined;
    if (part.type === "pending_interaction" && render?.componentId === "connect-card") {
      const kind = String(render.props?.kind ?? "");
      if (kind) return { service: kind, label: kind };
    }
  }
  return null;
}

/** What a task chat's message adds to its closing answer: a card's plain text, or its text without commentary. */
export function taskAnswerTextOf(message: ChatMessage): string {
  const card = cardTextOf(message);
  return card !== null ? `[card] ${card}` : answerTextOf(message);
}

const isOwner = (m: ChatMessage) =>
  m.role === "user" && partsOf(m).some((p) => p.type === "text") && textOf(m) !== "";

/**
 * The owner's last message and the assistant messages after it with text or
 * a card. `answerOnly` counts only answer text, as the task chat's closing
 * answer does; without it, commentary counts too, as the dashboard shows it.
 */
export function answerAfterLastOwner(
  messages: ChatMessage[],
  answerOnly = true,
): {
  owner: ChatMessage | undefined;
  after: ChatMessage[];
} {
  const last = messages.findLastIndex(isOwner);
  const text = answerOnly ? answerTextOf : textOf;
  return {
    owner: messages[last],
    after: messages
      .slice(last + 1)
      .filter((m) => m.role === "assistant" && (text(m) !== "" || cardTextOf(m) !== null)),
  };
}

export interface Transcript {
  /** One line per owner message, Concierge text and reaction, in order. */
  lines: string[];
  /** The Concierge's text messages after each owner message, in order. */
  saidAfter: string[][];
  /** The plain-text lines of the cards the Concierge composed after each owner message. */
  cardsAfter: string[][];
  /** The Concierge's reaction to each owner message, in order; null for none. */
  reactions: (string | null)[];
  /** The services the connect cards after each owner message name. */
  connectsAfter: string[][];
}

export function transcriptOf(messages: ChatMessage[]): Transcript {
  const lines: string[] = [];
  const saidAfter: string[][] = [];
  const cardsAfter: string[][] = [];
  const reactions: (string | null)[] = [];
  const connectsAfter: string[][] = [];
  for (const m of messages) {
    if (isOwner(m)) {
      saidAfter.push([]);
      cardsAfter.push([]);
      connectsAfter.push([]);
      reactions.push(m.reaction ?? null);
      lines.push(`OWNER: ${textOf(m)}`);
      if (m.reaction) lines.push(`ASSISTANT reacted to that message with ${m.reaction}`);
    } else if (m.role === "assistant") {
      const connect = connectCardOf(m);
      if (connect) {
        connectsAfter.at(-1)?.push(connect.service);
        lines.push(`ASSISTANT showed a card that connects ${connect.label}`);
        continue;
      }
      const card = cardTextOf(m);
      if (card !== null) {
        cardsAfter.at(-1)?.push(card);
        lines.push(`ASSISTANT showed a card, whose plain text reads: ${card}`);
        continue;
      }
      const text = textOf(m);
      if (!text) continue;
      saidAfter.at(-1)?.push(text);
      lines.push(`ASSISTANT: ${text}`);
    }
  }
  return { lines, saidAfter, cardsAfter, reactions, connectsAfter };
}
