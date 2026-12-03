// Builds the snapshot a WebChat reply stores and quotes to the agent.

import {
  MAX_COMMENT_QUOTES,
  MAX_COMMENTS,
  quoteIsPartOf,
  type CommentPart,
  type CommentRequest,
  type ReplyToPart,
} from "@rome/api-types/chat";
import { messageElement } from "../../agent/index.js";
import type { ApiDeps } from "../deps.js";
import { taskCardLine } from "../../concierge/task-cards.js";
import { resolveChatSenders, whoWrote } from "./chat-senders.js";
import { quoteSpans, textSpans, truncateQuote, type TextSpan } from "../../webchat/reply-quote.js";

export type ReplyResolution =
  | { ok: true; part: ReplyToPart; promptElement: string }
  | { ok: false; error: string };

/**
 * Looks up the replied-to message in `sessionId` and snapshots what the reply quotes.
 *
 * A user row quotes itself. An assistant row quotes itself when `ownRowOnly` is
 * set, which holds for an agent that speaks through one tool call per message,
 * and otherwise quotes the answer text of its whole turn: the turn's rows
 * without commentary, or all their text when nothing else remains. A
 * `quote` that is not part of that text, as {@link quoteIsPartOf} reads it,
 * is rejected.
 */
export async function resolveReply(
  deps: Pick<
    ApiDeps,
    "db" | "settingsRepo" | "webchatRepo" | "agentLoader" | "appCatalog" | "concierge"
  >,
  input: { sessionId: string; messageId: string; quote?: string; ownRowOnly: boolean },
): Promise<ReplyResolution> {
  const { sessionId, messageId } = input;
  const target = await deps.webchatRepo.getReplyTarget(sessionId, messageId);
  if (!target) return { ok: false, error: "replyToMessageId is not a message of this chat" };

  const { concierge } = deps;
  // Read only for an `ask` card, which quotes its question or approval.
  const cardLine = concierge
    ? (chatId: string, waitedOn: Parameters<typeof taskCardLine>[2]) =>
        taskCardLine(concierge.taskCardSources(), chatId, waitedOn)
    : undefined;
  // The quote the guardian sees, and the text the agent reads, which names a card's chat.
  const answerOf = (spans: TextSpan[]) => {
    const answer = spans.filter((span) => !span.commentary);
    return answer.length > 0 ? answer : spans;
  };
  const join = (spans: TextSpan[]) => spans.map((span) => span.text).join("\n\n");
  let rows: { content: string }[] = [target];
  if (target.role === "assistant" && target.turnId && !input.ownRowOnly) {
    rows = (await deps.webchatRepo.getTurnChatMessages(sessionId, target.turnId)).filter(
      (row) => row.role === "assistant",
    );
  }
  const whole = rows.length === 1 && rows[0] === target;
  const shownSpans = (
    await Promise.all(rows.map((row) => quoteSpans(row.content, cardLine)))
  ).flat();
  const readSpans = rows.flatMap((row) => textSpans(row.content));
  const full = join(whole ? shownSpans : answerOf(shownSpans));
  const agentFull = join(whole ? readSpans : answerOf(readSpans));
  if (!full.trim()) return { ok: false, error: "The replied-to message has no text to quote" };

  let text = full;
  if (input.quote !== undefined) {
    const quote = input.quote.trim();
    if (!quote || !quoteIsPartOf(full, quote)) {
      return { ok: false, error: "replyQuote is not part of the replied-to message" };
    }
    text = quote;
  }
  const agentText = truncateQuote(input.quote !== undefined ? text : agentFull);
  text = truncateQuote(text);

  let author: ReplyToPart["author"] = target.role === "user" ? "guardian" : "agent";
  let name: string | undefined;
  let who: string | null = null;
  if (target.role === "user") {
    const senders = await resolveChatSenders(
      deps,
      new Map(target.actor ? [[target.id, target.actor]] : []),
      new Map(target.senderId ? [[target.id, target.senderId]] : []),
    );
    const sender = senders.get(target.id);
    if (sender?.kind === "automated") author = "automated";
    name = sender?.name ?? (author === "automated" ? "Automation" : undefined);
    who = sender ? whoWrote(sender) : author === "automated" ? "automation" : "guardian";
  }
  return {
    ok: true,
    part: { type: "reply_to", messageId, author, ...(name ? { name } : {}), text },
    // Rome's own message reads as it does in catch-up: from Rome.
    promptElement: messageElement(
      { id: target.id, at: target.createdAt, ...(who ? { who } : { from: "Rome" }) },
      agentText,
    ),
  };
}

export type CommentsResolution =
  | { ok: true; parts: CommentPart[]; prompt: { quotes: string[]; note: string }[] }
  | { ok: false; error: string };

/**
 * Checks the comments a message carries and snapshots each quote as
 * {@link resolveReply} does for a reply's selection. `raw` is what the client
 * sent: a list of {@link CommentRequest}, or its JSON from a form.
 */
export async function resolveComments(
  deps: Parameters<typeof resolveReply>[0],
  input: { sessionId: string; raw: unknown; ownRowOnly: boolean },
): Promise<CommentsResolution> {
  let raw = input.raw;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ok: false, error: "comments must be JSON" };
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "comments must be a list of at least one comment" };
  }
  if (raw.length > MAX_COMMENTS) {
    return { ok: false, error: `A message carries at most ${MAX_COMMENTS} comments` };
  }
  const parts: CommentPart[] = [];
  const prompt: { quotes: string[]; note: string }[] = [];
  for (const comment of raw as Partial<CommentRequest>[]) {
    const { note, quotes } = comment ?? {};
    if (typeof note !== "string" || !Array.isArray(quotes) || quotes.length === 0) {
      return { ok: false, error: "A comment needs a note and at least one quote" };
    }
    if (quotes.length > MAX_COMMENT_QUOTES) {
      return { ok: false, error: `A comment quotes at most ${MAX_COMMENT_QUOTES} messages` };
    }
    const part: CommentPart = { type: "comment", quotes: [], note: note.trim() };
    const lines: string[] = [];
    for (const quote of quotes) {
      if (typeof quote?.messageId !== "string" || typeof quote.quote !== "string") {
        return { ok: false, error: "A comment's quote needs a messageId and a quote" };
      }
      const resolved = await resolveReply(deps, {
        sessionId: input.sessionId,
        messageId: quote.messageId,
        quote: quote.quote,
        ownRowOnly: input.ownRowOnly,
      });
      if (!resolved.ok) return resolved;
      const { type: _type, ...quoted } = resolved.part;
      part.quotes.push(quoted);
      lines.push(resolved.promptElement);
    }
    parts.push(part);
    prompt.push({ quotes: lines, note: part.note });
  }
  return { ok: true, parts, prompt };
}
