import type { ChatMessage } from "@/lib/chat-types";
import { fetchJson } from "@/lib/fetch-json";

/**
 * A visitor chat: the one chat a visitor of a shared app has about it
 * (docs/domains/chats.md#visitor-chat). The server finds the chat from the
 * visitor and the app, so every call names the app alone.
 */
function base(appId: string): string {
  return `/api/visitor-chat/${encodeURIComponent(appId)}`;
}

export interface VisitorChatTranscript {
  /** The visitor's messages and the agent's replies, without the work behind them. */
  messages: ChatMessage[];
  /** The chat's turns that have not ended. */
  turns: { turnId: string; status: "running" | "queued" }[];
}

/** Makes the chat on its first open, and finds it after. */
export function openVisitorChat(appId: string): Promise<{ chatId: string; name: string }> {
  return fetchJson(`${base(appId)}/open`, { method: "POST", fallback: "" });
}

export function readVisitorChat(appId: string): Promise<VisitorChatTranscript> {
  return fetchJson(`${base(appId)}/messages`, { fallback: "" });
}

/** Sends the visitor's text, or their answer to a card, and answers the turn it starts or joins. */
export function sendVisitorMessage(
  appId: string,
  body: { text?: string; parts?: unknown[]; inputId: string; workspace?: unknown },
): Promise<{ turnId?: string }> {
  return fetchJson(`${base(appId)}/turns`, { method: "POST", json: body, fallback: "" });
}

/** Where a card of the visitor's chat sends its events: the agent's question cards. */
export function visitorWidgetEventPath(appId: string): (widgetId: string) => string {
  return (widgetId) => `${base(appId)}/widgets/${encodeURIComponent(widgetId)}/events`;
}

/** The chat's live events: its messages as they are said, typing, reactions. */
export function openVisitorChatEvents(appId: string): EventSource {
  return new EventSource(`${base(appId)}/events`, { withCredentials: true });
}

export async function stopVisitorTurn(appId: string, turnId: string): Promise<void> {
  await fetch(`${base(appId)}/turns/${encodeURIComponent(turnId)}/interrupt`, {
    method: "POST",
    credentials: "include",
  });
}
