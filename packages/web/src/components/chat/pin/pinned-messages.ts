import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  MAX_PINNED_MESSAGES,
  readPinnedMessages,
  writePinnedMessages,
  type PinnedMessage,
} from "@/lib/pinned-message-storage";
import type { ReplySource } from "@/components/chat/reply/reply-source";

export interface PinnedMessages {
  chatId: string;
  /** Oldest first. */
  pins: PinnedMessage[];
  isPinned: (messageId: string) => boolean;
  /** Pins `source`, or unpins it when it is pinned. */
  toggle: (source: ReplySource) => void;
  unpin: (messageId: string) => void;
}

/**
 * The pins of `chatId`. A change reads the stored pins first, so a pin made
 * in another tab of the same chat is kept.
 */
export function usePinnedMessagesState(chatId: string | null): PinnedMessages | null {
  const [pins, setPins] = useState<PinnedMessage[]>(() =>
    chatId ? readPinnedMessages(chatId) : [],
  );

  // Another chat opened in the same view reads its own pins.
  useEffect(() => {
    setPins(chatId ? readPinnedMessages(chatId) : []);
  }, [chatId]);

  const save = useCallback(
    (update: (current: PinnedMessage[]) => PinnedMessage[]) => {
      if (!chatId) return;
      const next = update(readPinnedMessages(chatId));
      writePinnedMessages(chatId, next);
      setPins(next);
    },
    [chatId],
  );

  const toggle = useCallback(
    (source: ReplySource) =>
      save((current) =>
        current.some((pin) => pin.messageId === source.messageId)
          ? current.filter((pin) => pin.messageId !== source.messageId)
          : [
              ...current,
              {
                messageId: source.messageId,
                text: source.text,
                author: source.author,
                pinnedAt: new Date().toISOString(),
              },
            ].slice(-MAX_PINNED_MESSAGES),
      ),
    [save],
  );

  const unpin = useCallback(
    (messageId: string) => save((current) => current.filter((pin) => pin.messageId !== messageId)),
    [save],
  );

  const isPinned = useCallback(
    (messageId: string) => pins.some((pin) => pin.messageId === messageId),
    [pins],
  );

  return useMemo(
    () => (chatId ? { chatId, pins, isPinned, toggle, unpin } : null),
    [chatId, pins, isPinned, toggle, unpin],
  );
}

const PinnedMessagesContext = createContext<PinnedMessages | null>(null);

export const PinnedMessagesProvider = PinnedMessagesContext.Provider;

/** The open chat's pins, or null where messages cannot be pinned, as on a share page. */
export function usePinnedMessages(): PinnedMessages | null {
  return useContext(PinnedMessagesContext);
}
