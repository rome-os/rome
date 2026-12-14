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

/** Sends the visitor's text, and answers the turn it starts or joins. */
export function sendVisitorMessage(
  appId: string,
  body: { text: string; inputId: string; workspace?: unknown },
): Promise<{ turnId?: string }> {
  return fetchJson(`${base(appId)}/turns`, { method: "POST", json: body, fallback: "" });
}

/** The turn's reply text as it is written, as server-sent events. */
export function openVisitorTurnStream(
  appId: string,
  turnId: string,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`${base(appId)}/turns/${encodeURIComponent(turnId)}/stream`, {
    credentials: "include",
    signal,
  });
}

export async function stopVisitorTurn(appId: string, turnId: string): Promise<void> {
  await fetch(`${base(appId)}/turns/${encodeURIComponent(turnId)}/interrupt`, {
    method: "POST",
    credentials: "include",
  });
}
