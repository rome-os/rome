import { describe, expect, it } from "@rstest/core";
import { movePinnedChat, orderTopicChats, placePinnedChat } from "@rome/api-types/topic-chat-order";

const NOW = Date.parse("2029-01-30T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function chat(
  id: string,
  daysAgo: number,
  extra: { pinnedDaysAgo?: number; unread?: number; onConnection?: boolean } = {},
) {
  return {
    id,
    activityAt: NOW - daysAgo * DAY,
    pinnedAt: extra.pinnedDaysAgo === undefined ? null : NOW - extra.pinnedDaysAgo * DAY,
    unread: extra.unread ?? 0,
    onConnection: extra.onConnection ?? false,
  };
}

describe("orderTopicChats", () => {
  it("lists the pinned ones first, the latest pinned on top, then the rest, latest activity first", () => {
    const listed = orderTopicChats(
      [
        chat("old-pin", 1, { pinnedDaysAgo: 20 }),
        chat("quiet", 3),
        chat("new-pin", 30, { pinnedDaysAgo: 2 }),
        chat("busy", 0),
      ],
      (c) => c,
      NOW,
    );
    expect(listed.map((c) => c.id)).toEqual(["new-pin", "old-pin", "busy", "quiet"]);
  });

  it("puts in Older a chat with no new message for seven days, unless it is pinned or unread", () => {
    const listed = orderTopicChats(
      [
        chat("six-days", 6),
        chat("seven-days", 7),
        chat("pinned", 30, { pinnedDaysAgo: 1 }),
        chat("unread", 30, { unread: 2 }),
      ],
      (c) => c,
      NOW,
    );
    expect(Object.fromEntries(listed.map((c) => [c.id, c.older]))).toEqual({
      "six-days": false,
      "seven-days": true,
      pinned: false,
      unread: false,
    });
  });

  it("puts a chat on a connection in Channels, new or unread, unless it is pinned, and an old one in the one Older group", () => {
    const listed = orderTopicChats(
      [
        chat("topic", 30),
        chat("fresh", 0, { onConnection: true }),
        chat("stale", 30, { onConnection: true }),
        chat("unread", 30, { onConnection: true, unread: 3 }),
        chat("pinned", 30, { onConnection: true, pinnedDaysAgo: 1 }),
      ],
      (c) => c,
      NOW,
    );
    expect(Object.fromEntries(listed.map((c) => [c.id, [c.channels, c.older]]))).toEqual({
      topic: [false, true],
      fresh: [true, false],
      stale: [false, true],
      unread: [true, false],
      pinned: [false, false],
    });
    expect(listed.map((c) => c.id)).toEqual(["pinned", "fresh", "topic", "stale", "unread"]);
  });
});

describe("movePinnedChat", () => {
  const pins = [
    { id: "a", pinnedAt: 9000 },
    { id: "b", pinnedAt: 5000 },
    { id: "c", pinnedAt: 1000 },
  ];

  it("trades the chat's pin time with its neighbor's, and leaves the others", () => {
    expect(movePinnedChat(pins, "c", "up")).toEqual([
      { id: "c", pinnedAt: 5000 },
      { id: "b", pinnedAt: 1000 },
    ]);
    expect(movePinnedChat(pins, "a", "down")).toEqual([
      { id: "b", pinnedAt: 9000 },
      { id: "a", pinnedAt: 5000 },
    ]);
  });

  it("changes nothing at the end it moves to, or for a chat that is not pinned", () => {
    expect(movePinnedChat(pins, "a", "up")).toEqual([]);
    expect(movePinnedChat(pins, "c", "down")).toEqual([]);
    expect(movePinnedChat(pins, "other", "up")).toEqual([]);
  });

  it("sets pins of the same second apart, never later than they were", () => {
    const tied = ["a", "b", "c"].map((id) => ({ id, pinnedAt: 5000 }));
    expect(movePinnedChat(tied, "c", "up")).toEqual([
      { id: "c", pinnedAt: 4000 },
      { id: "b", pinnedAt: 3000 },
    ]);
  });
});

describe("placePinnedChat", () => {
  const pins = [
    { id: "a", pinnedAt: 9000 },
    { id: "b", pinnedAt: 5000 },
    { id: "c", pinnedAt: 3000 },
    { id: "d", pinnedAt: 1000 },
  ];

  it("puts the chat under another or on top, and keeps the pins it does not pass", () => {
    expect(placePinnedChat(pins, "a", "c")).toEqual([
      { id: "b", pinnedAt: 9000 },
      { id: "c", pinnedAt: 5000 },
      { id: "a", pinnedAt: 3000 },
    ]);
    expect(placePinnedChat(pins, "c", null)).toEqual([
      { id: "c", pinnedAt: 9000 },
      { id: "a", pinnedAt: 5000 },
      { id: "b", pinnedAt: 3000 },
    ]);
  });

  it("changes nothing where the chat already is, or for a chat that is not pinned", () => {
    expect(placePinnedChat(pins, "a", null)).toEqual([]);
    expect(placePinnedChat(pins, "b", "a")).toEqual([]);
    expect(placePinnedChat(pins, "b", "b")).toEqual([]);
    expect(placePinnedChat(pins, "b", "other")).toEqual([]);
    expect(placePinnedChat(pins, "other", "a")).toEqual([]);
  });
});
