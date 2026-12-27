// Reading a task chat the way Concierge does: through the dashboard channel's
// Messages.

import type { ChatId } from "@rome-os/app-runtime";
import { sql } from "drizzle-orm";
import { type AgentCardPart, agentCardIn, SHOW_CARD_TOOL } from "../chats/agent-card.js";
import { bareTool } from "../lib/tool-name.js";
import { messageContentText } from "../chats/history/messages-agent.js";
import type { SaidMessage as StoredLine } from "../chats/storage/message.js";
import { MessageRepository as ChatLines } from "../chats/storage/message-repository.js";
import { placeIn as placeInChat } from "../chats/storage/place.js";
import type { DrizzleDb } from "../db/index.js";
import { TurnLinks, type TurnLink, visibleInHistory } from "../sessions/turn-links.js";
import { DASHBOARD_PLATFORM, WEBCHAT_CHANNEL } from "../webchat/dashboard-account.js";
import type { SaidMessage } from "../chats/message.js";
import type { MessagePage, MessageRepository } from "../chats/message-repository.js";
import { chatKey, placeIn, type Place } from "../chats/place.js";

/** A task chat is a direct message on the dashboard, read through its channel. */
const DASHBOARD = { channel: WEBCHAT_CHANNEL };

export const MAX_READ_LIMIT = 30;

/**
 * A task event carries an answer whole up to this many characters, so a
 * runaway answer cannot flood the Concierge's context. A longer one carries
 * its start, and says the rest is for `chat_read`.
 */
export const ANSWER_MAX_CHARS = 30_000;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * At most `max` characters of `text` (by default {@link ANSWER_MAX_CHARS})
 * from character `from` on, with its whole length, so a long answer is read a part at a
 * time. Characters are graphemes, as a task event counts them.
 */
export function answerPart(
  text: string,
  from: number,
  max: number = ANSWER_MAX_CHARS,
): { text: string; total: number } {
  const chars = Array.from(graphemes.segment(text), (part) => part.segment);
  return { text: chars.slice(from, from + max).join(""), total: chars.length };
}

export function taskChatPlace(chatId: string): Place {
  return placeIn(chatKey(DASHBOARD_PLATFORM, chatId as ChatId));
}

export const hasText = (message: SaidMessage) => message.body.text.trim() !== "";

/** The newest `limit` messages of a place that `keep` keeps, oldest first,
 *  paging back past the rest, such as messages that carry only cards. */
export async function latestSaid(
  messages: Pick<MessageRepository, "recent" | "before">,
  place: Place,
  limit: number,
  keep: (message: SaidMessage) => boolean,
): Promise<SaidMessage[]> {
  const pageSize = Math.max(limit, MAX_READ_LIMIT);
  const found: SaidMessage[] = [];
  let page = await messages.recent(place, pageSize, DASHBOARD);
  for (;;) {
    found.unshift(...page.messages.filter(keep));
    if (found.length >= limit || !page.older) return found.slice(-limit);
    page = await messages.before(place, page.older, pageSize, DASHBOARD);
  }
}

/** An agent card a task chat showed, with the id of the message that holds
 *  it. Each card is a message of its own, so the id names the card in its
 *  chat. */
export interface CardMessage {
  readonly id: string;
  readonly card: AgentCardPart;
}

/** A task chat's final answer, by the turn that said Rome's latest message
 *  with text or a card: that turn's latest text, and every agent card it
 *  showed, oldest first. A turn that showed only cards has no text, and the
 *  cards are its answer. A message no turn is linked to, such as an older
 *  row, answers alone. */
export interface FinalAnswer {
  readonly answer?: SaidMessage;
  readonly cards: readonly CardMessage[];
  /** The turn that said it, when a turn is linked. */
  readonly turnId?: string;
}

/** The final answer of a task chat, or null for none yet. Turns are told
 *  apart by the turn that said each message, never by where a prompt sits:
 *  a defer wake-up or an approval's resumption answers with no prompt of its
 *  own, and a card-only turn has no text to stop at. With `ownText`, a
 *  message whose text is only its widgets' lines, such as an approval's
 *  preview, answers nothing, though its turn is still the latest one. */
export async function finalAnswer(
  messages: Pick<MessageRepository, "recent" | "before">,
  place: Place,
  { ownText = false }: { ownText?: boolean } = {},
): Promise<FinalAnswer | null> {
  let claimed = false;
  let turn: string | undefined;
  let answer: SaidMessage | undefined;
  const cards: CardMessage[] = [];
  const found = (): FinalAnswer | null =>
    answer || cards.length > 0
      ? {
          ...(answer ? { answer } : {}),
          cards: [...cards].reverse(),
          ...(turn ? { turnId: turn } : {}),
        }
      : null;
  let page = await messages.recent(place, MAX_READ_LIMIT, DASHBOARD);
  for (;;) {
    // Newest message first.
    for (const message of [...page.messages].reverse()) {
      if (message.direction !== "fromRome" || (!message.card && !hasText(message))) continue;
      // Only the latest answering turn counts.
      if (!claimed) {
        claimed = true;
        turn = message.turnId;
      } else if (!turn || message.turnId !== turn) {
        return found();
      }
      // A preview still claims its turn, so an older turn's answer never
      // stands in for it.
      if (ownText && !message.card && message.widgetLinesOnly) {
        if (!turn) return found();
        continue;
      }
      if (message.card) cards.push({ id: message.id, card: message.card });
      else answer ??= message;
      if (!turn) return found();
    }
    if (!page.older) return found();
    page = await messages.before(place, page.older, MAX_READ_LIMIT, DASHBOARD);
  }
}

/**
 * The answer a task chat's turn wrote, read from the turn's trace events: its
 * root agent's text after its last tool call other than `show_card`, a
 * subagent call included, oldest
 * first, narration included. A body the agent wrote before it showed a card
 * is narration to the stored messages, since a tool call followed it, but it
 * is the answer. The root agent is the one the trace's `turn_start` names, or
 * else the first event that names one, as the session tags it, such as
 * `core:main` or a task chat's own agent. Null when the trace holds no such
 * text.
 */
export function answerTextIn(trace: readonly unknown[]): string | null {
  const root = rootAgentOf(trace);
  let texts: string[] = [];
  for (const event of trace) {
    if (typeof event !== "object" || event === null) continue;
    const { type, agent, tool, content } = event as {
      type?: unknown;
      agent?: unknown;
      tool?: unknown;
      content?: unknown;
    };
    // Another agent's events are its own work, not the answer.
    if (agent !== undefined && root !== undefined && agent !== root) continue;
    // A subagent call shows as `subagent_start` and `subagent_result`, never
    // as the root agent's `tool_use`: it is a tool call all the same.
    const called =
      (type === "tool_use" && typeof tool === "string" && bareTool(tool) !== SHOW_CARD_TOOL) ||
      type === "subagent_start" ||
      type === "subagent_result";
    if (called) {
      texts = [];
    } else if (type === "text" && typeof content === "string" && content.trim() !== "") {
      texts.push(content);
    }
  }
  return texts.length > 0 ? texts.join("\n\n") : null;
}

/** The agent a turn's trace runs as: the one its `turn_start` names, or the
 *  first event's that names one. */
function rootAgentOf(trace: readonly unknown[]): string | undefined {
  const agentOf = (event: unknown) =>
    typeof event === "object" &&
    event !== null &&
    typeof (event as { agent?: unknown }).agent === "string"
      ? (event as { agent: string }).agent
      : undefined;
  const start = trace.find(
    (event) =>
      typeof event === "object" &&
      event !== null &&
      (event as { type?: unknown }).type === "turn_start",
  );
  return agentOf(start) ?? trace.map(agentOf).find((agent) => agent !== undefined);
}

/** What Concierge reads of the chats it works in: their messages, and the
 *  agent card a dashboard chat's message holds. */
export interface TaskChatMessages extends Pick<MessageRepository, "recent" | "before"> {
  /** The agent card in the message keyed `id` and the id of the dashboard chat
   *  it is in, or null when no such message holds one. A key is unique only
   *  in its chat, so a key two chats share answers the newest. */
  cardIn(id: string): Promise<{ chatId: string; card: AgentCardPart } | null>;
}

/**
 * A task chat's messages read from Chats, for Concierge: the same pages
 * `latestSaid` walks, from the lines Chats holds for the dashboard chat in
 * place of `rome_agent_messages`. Only the reads Concierge makes. A message's
 * text is its text parts without the narration that led to an answer, as
 * Concierge reads it from the legacy table. The page cursor is opaque, and
 * names Chats' line. Vocabulary: docs/domains/chats.md.
 */
export function chatsTaskChatMessages(db: DrizzleDb): TaskChatMessages {
  const lines = new ChatLines(db);
  const turns = new TurnLinks(db);
  const page = (
    place: Place,
    limit: number,
    before?: { readonly at: Date; readonly id: string },
  ): MessagePage => {
    const [chat] = db.all<{ id: number }>(sql`
      SELECT id FROM chats WHERE platform = ${place.chat.platform} AND key = ${place.chat.id}
    `);
    if (!chat) return { messages: [], older: null };
    const read = lines.read(
      placeInChat({ platform: place.chat.platform, id: chat.id }, place.threadId),
      {
        before: before ? { at: before.at, id: Number(before.id) } : null,
        limit,
      },
    );
    const links = turns.turnsOf(read.messages.map((line) => line.id));
    return {
      messages: read.messages.flatMap((line) => {
        const link = links.get(line.id);
        return visibleInHistory(link?.inputState) ? [saidIn(place, line, link)] : [];
      }),
      older: read.older ? { at: read.older.at, id: String(read.older.id) } : null,
    };
  };
  return {
    recent: async (place, limit) => page(place, limit),
    before: async (place, cursor, limit) => page(place, limit, cursor),
    // By the message key's own index. Only a line Rome said holds a card.
    cardIn: async (id) => {
      const rows = db.all<{ chat: string; parts: string }>(sql`
        SELECT c.key AS chat, m.parts AS parts FROM chat_messages m
        JOIN chats c ON c.id = m.chat_id
        WHERE m.key = ${id} AND c.platform = ${DASHBOARD_PLATFORM} AND m.sender_agent IS NOT NULL
        ORDER BY m.id DESC LIMIT 1
      `);
      const card = rows[0] && agentCardOf(rows[0].parts);
      return rows[0] && card ? { chatId: rows[0].chat, card } : null;
    },
  };
}

/** Chats' line as Concierge reads a message. A line that prompted a turn is
 *  input to the task, also Concierge's own follow-up, which one of Rome's
 *  agents said; any other line from Rome is the task's. */
function saidIn(place: Place, line: StoredLine, link: TurnLink | undefined): SaidMessage {
  const card = agentCardOf(line.parts);
  const text = messageContentText(line.parts) ?? "";
  return {
    id: line.key,
    direction: link?.role === "prompt" ? "toRome" : line.direction,
    place,
    ...(line.saidBy && !line.saidBy.agent ? { saidBy: { account: line.saidBy.account } } : {}),
    ...(line.senderName === undefined ? {} : { senderName: line.senderName }),
    body: { text },
    at: line.at,
    ...(line.chatThread === undefined ? {} : { chatThread: line.chatThread }),
    ...(card ? { card } : {}),
    ...(text.trim() !== "" && !hasOwnText(line.parts) ? { widgetLinesOnly: true as const } : {}),
    ...(link?.turnId ? { turnId: link.turnId } : {}),
  };
}

/** Whether a stored line's parts say text of their own, beside any widget's
 *  line: a text part that is no narration. */
function hasOwnText(parts: string): boolean {
  try {
    const parsed: unknown = JSON.parse(parts);
    return (
      Array.isArray(parsed) &&
      parsed.some((part: unknown) => {
        const { type, content, turnPhase } = (part ?? {}) as Record<string, unknown>;
        return (
          type === "text" &&
          typeof content === "string" &&
          content.trim() !== "" &&
          turnPhase !== "commentary"
        );
      })
    );
  } catch {
    return false;
  }
}

function agentCardOf(parts: string): AgentCardPart | undefined {
  try {
    const parsed: unknown = JSON.parse(parts);
    return Array.isArray(parsed) ? agentCardIn(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The whole text of a task chat's final answer: read from its turn's trace,
 * where a body the task wrote before it showed a card is still the answer
 * (see {@link answerTextIn}), else the stored message's text. Null when it
 * has none.
 */
export async function finalAnswerText(
  traces: {
    getTraceContentByTurn(
      sessionId: string,
      turnId: string,
    ): Promise<{ content: string } | null | undefined>;
  },
  taskChatId: string,
  final: FinalAnswer | null,
): Promise<string | null> {
  if (!final) return null;
  if (final.turnId) {
    try {
      const trace = await traces.getTraceContentByTurn(taskChatId, final.turnId);
      const events: unknown = trace?.content ? JSON.parse(trace.content) : null;
      const text = Array.isArray(events) ? answerTextIn(events) : null;
      if (text?.trim()) return text;
    } catch {
      // A trace that is gone or unreadable leaves the stored text.
    }
  }
  const stored = final.answer?.body.text;
  return stored?.trim() ? stored : null;
}
