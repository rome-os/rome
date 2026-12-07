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
  isPinned: (source: ReplySource) => boolean;
  /** Pins `source`, or unpins it when it is pinned. */
  toggle: (source: ReplySource) => void;
  unpin: (pin: PinnedMessage) => void;
}

/**
 * Whether `pin` holds `source`. The bubbles of one Concierge message share
 * its id, and each quotes its own text, so a pin is its id and its text.
 */
function holds(pin: PinnedMessage, source: Pick<PinnedMessage, "messageId" | "text">): boolean {
  return pin.messageId === source.messageId && pin.text === source.text;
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
        current.some((pin) => holds(pin, source))
          ? current.filter((pin) => !holds(pin, source))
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
    (unpinned: PinnedMessage) => save((current) => current.filter((pin) => !holds(pin, unpinned))),
    [save],
  );

  const isPinned = useCallback(
    (source: ReplySource) => pins.some((pin) => holds(pin, source)),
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
