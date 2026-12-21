import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@/lib/chat-types";

/**
 * What the server counted unread when the chat opened, before the open marked
 * it read: how many replies, and the first one's id. The server's rule is the
 * only one (docs/domains/chats.md), so every client shows the same count.
 */
export interface UnreadAtOpen {
  count: number;
  firstId: string | null;
}

/** The unread replies of a chat at open, placed among its loaded history. */
export interface UnreadSummary {
  /** The first unread message, or null while it is on an older page. */
  firstId: string | null;
  count: number;
}

/**
 * Where the "New messages" line goes among the loaded `messages`, and the
 * count its pill shows. Null when nothing was unread, or when its first
 * message is neither loaded nor on an older page, so no jump could find it.
 */
export function summarizeUnread(
  messages: ChatMessage[],
  open: UnreadAtOpen,
  hasOlder: boolean,
): UnreadSummary | null {
  if (open.count === 0) return null;
  const loaded = open.firstId !== null && messages.some((message) => message.id === open.firstId);
  if (!loaded && !hasOlder) return null;
  return { firstId: loaded ? open.firstId : null, count: open.count };
}

/** The longest the chat waits for what was unread before the chat is marked read anyway. */
const MARK_WAIT_MS = 2000;

/**
 * Remembers what a Concierge chat had unread when it opened. `loadUnreadAtOpen`
 * asks the server once, when the chat mounts; its absence means the chat does
 * no pre-read work. A chat opened without an id is a draft that a first send
 * turns into a chat, and has nothing unread.
 */
export function useUnreadAtOpen({
  chatId,
  loadUnreadAtOpen,
}: {
  chatId: string | null | undefined;
  /** Resolves with what `chatId` had unread, or null when it has no read mark. Never rejects. */
  loadUnreadAtOpen?: (chatId: string) => Promise<UnreadAtOpen | null>;
}): {
  unread: UnreadAtOpen | null;
  /**
   * Resolves once the answer is known, or after {@link MARK_WAIT_MS}. Null
   * when none is on the way. Await it before marking the chat read.
   */
  pendingMark: () => Promise<void> | null;
} {
  const openedAsDraft = useRef(!chatId);
  const request = useRef<Promise<void> | null>(null);
  const [unread, setUnread] = useState<UnreadAtOpen | null>(null);

  // The request starts in an effect that runs before the one that loads the
  // chat's messages, and nothing marks the chat read before that load.
  useEffect(() => {
    if (!chatId || !loadUnreadAtOpen || openedAsDraft.current || request.current) return;
    request.current = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, MARK_WAIT_MS);
      void loadUnreadAtOpen(chatId)
        .then(setUnread)
        .finally(() => {
          clearTimeout(timer);
          resolve();
        });
    });
  }, [chatId, loadUnreadAtOpen]);

  const pendingMark = useCallback(() => request.current, []);
  return { unread, pendingMark };
}
