import { readStoredJson, writeStored, writeStoredJson } from "./stored-preference";

/**
 * A message pinned to the top of its chat: the steps you are following, kept
 * in reach while you ask about them below. Each device keeps its own pins, in
 * this browser's storage, with a copy of the text so the pin still reads when
 * its message is no longer loaded. docs/domains/chats.md#pinned-message
 */
export interface PinnedMessage {
  messageId: string;
  /** The message's text as Markdown, as Reply would quote it. */
  text: string;
  author: "guardian" | "agent" | "automated";
  pinnedAt: string;
}

/** A chat keeps at most this many pins; pinning one more drops the oldest. */
export const MAX_PINNED_MESSAGES = 10;

const STORAGE_PREFIX = "rome.chat.pinnedMessages.";

export function pinnedMessagesKey(chatId: string): string {
  return `${STORAGE_PREFIX}${chatId}`;
}

function isPinnedMessage(value: unknown): value is PinnedMessage {
  if (!value || typeof value !== "object") return false;
  const pin = value as Record<string, unknown>;
  return (
    typeof pin.messageId === "string" &&
    typeof pin.text === "string" &&
    typeof pin.pinnedAt === "string" &&
    (pin.author === "guardian" || pin.author === "agent" || pin.author === "automated")
  );
}

/** The chat's pins, oldest first. Anything malformed in storage is skipped. */
export function readPinnedMessages(chatId: string): PinnedMessage[] {
  const stored = readStoredJson(pinnedMessagesKey(chatId));
  return Array.isArray(stored) ? stored.filter(isPinnedMessage) : [];
}

/** Stores the chat's pins, oldest first, or forgets them when there are none. */
export function writePinnedMessages(chatId: string, pins: PinnedMessage[]): void {
  if (pins.length > 0) writeStoredJson(pinnedMessagesKey(chatId), pins);
  else writeStored(pinnedMessagesKey(chatId), null);
}

/** Forgets a deleted chat's pins. */
export function clearPinnedMessages(chatId: string): void {
  writePinnedMessages(chatId, []);
}

/** Forgets every chat's pins, as logging out does, since they copy the chats' words. */
export function clearAllPinnedMessages(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    // Storage is unavailable, so nothing was kept.
  }
}
