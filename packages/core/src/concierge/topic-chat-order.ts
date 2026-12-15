// The order lists show topic chats in, and which are in Older
// (docs/domains/chats.md#topic-chat). Rome decides both, so the dashboard and
// the iOS app draw the same list.

/** How long a topic chat goes with no new message before it is in Older. */
export const OLDER_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** A topic chat as its place in a list depends on it. */
export interface TopicChatPlace {
  /** When it last moved: a Date, or unix seconds or milliseconds. */
  activityAt: Date | number;
  pinnedAt: Date | null;
  unread: number;
}

/**
 * `chats` in list order: the pinned ones first, the latest pinned on top, then
 * the rest, latest activity first; chats with the same times keep their order.
 * Each is marked `older` when it has had no new message for seven days, is not
 * pinned and has nothing unread.
 */
export function orderTopicChats<T extends TopicChatPlace>(
  chats: readonly T[],
  now: number,
): Array<T & { older: boolean }> {
  const pin = (chat: T) => (chat.pinnedAt ? chat.pinnedAt.getTime() : Number.NEGATIVE_INFINITY);
  return [...chats]
    .sort((a, b) =>
      pin(a) !== pin(b) ? pin(b) - pin(a) : millis(b.activityAt) - millis(a.activityAt),
    )
    .map((chat) => ({
      ...chat,
      older:
        chat.pinnedAt === null &&
        chat.unread === 0 &&
        millis(chat.activityAt) <= now - OLDER_AFTER_MS,
    }));
}

function millis(value: Date | number): number {
  if (value instanceof Date) return value.getTime();
  return value > 1_000_000_000_000 ? value : value * 1000;
}
