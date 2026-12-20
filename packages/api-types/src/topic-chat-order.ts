// The order lists show topic chats in, and which are in Older or Channels
// (docs/domains/chats.md#topic-chat). Rome decides both, so the dashboard and
// the iOS app draw the same list; mock mode imports the same rule.

/** How long a topic chat goes with no new message before it is in Older. */
export const OLDER_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** What a topic chat's place in a list depends on, times in milliseconds. */
export interface TopicChatPlace {
  activityAt: number;
  pinnedAt: number | null;
  unread: number;
  /** A chat on a connection (docs/domains/chats.md#chat-on-a-connection). */
  onConnection?: boolean;
}

/**
 * `chats` in list order: the pinned ones first, the latest pinned on top, then
 * the rest, latest activity first; chats with the same times keep their order.
 * Each is marked `older` when it has had no new message for seven days, is
 * not pinned and has nothing unread. A chat on a connection that is not pinned
 * and not older is marked `channels` instead, however unread it is: a client
 * that knows the mark puts it in Channels, and every older chat, one on a
 * connection too, goes in the one Older group. A client before the mark goes
 * by `older` alone.
 */
export function orderTopicChats<T>(
  chats: readonly T[],
  placeOf: (chat: T) => TopicChatPlace,
  now: number,
): Array<T & { older: boolean; channels: boolean }> {
  const placed = chats.map((chat) => ({ chat, place: placeOf(chat) }));
  const pin = (place: TopicChatPlace) => place.pinnedAt ?? Number.NEGATIVE_INFINITY;
  return placed
    .sort((a, b) =>
      pin(a.place) !== pin(b.place)
        ? pin(b.place) - pin(a.place)
        : b.place.activityAt - a.place.activityAt,
    )
    .map(({ chat, place }) => {
      const older =
        place.pinnedAt === null && place.unread === 0 && place.activityAt <= now - OLDER_AFTER_MS;
      return {
        ...chat,
        channels: place.onConnection === true && place.pinnedAt === null && !older,
        older,
      };
    });
}
