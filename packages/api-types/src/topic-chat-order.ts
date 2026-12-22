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

/** A pinned topic chat and when it was pinned, in milliseconds. */
export interface TopicChatPin {
  id: string;
  pinnedAt: number;
}

/**
 * The pin times that move pinned chat `id` one place up or down. `pins` are one
 * owner's pinned chats in list order. A list is ordered by pin time alone, so
 * the chat trades times with its neighbor. Pin times are stored in whole
 * seconds, so ones that would tie are set a second apart, always earlier and
 * never later: the next chat pinned still goes on top. Answers only the pins
 * whose time changes, and none when the chat is already at that end.
 */
export function movePinnedChat(
  pins: readonly TopicChatPin[],
  id: string,
  direction: "up" | "down",
): TopicChatPin[] {
  const from = pins.findIndex((pin) => pin.id === id);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from === -1 || to < 0 || to >= pins.length) return [];
  const ids = pins.map((pin) => pin.id);
  [ids[from], ids[to]] = [ids[to], ids[from]];
  const before = new Map(pins.map((pin) => [pin.id, pin.pinnedAt]));
  let latest = Number.POSITIVE_INFINITY;
  return ids
    .map((pinId, index) => {
      latest = Math.min(pins[index].pinnedAt, latest - 1000);
      return { id: pinId, pinnedAt: latest };
    })
    .filter((pin) => before.get(pin.id) !== pin.pinnedAt);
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
