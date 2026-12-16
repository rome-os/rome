import { describe, expect, it } from "@rstest/core";
import { orderTopicChats } from "@rome/api-types/topic-chat-order";

const NOW = Date.parse("2029-01-30T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function chat(
  id: string,
  daysAgo: number,
  extra: { pinnedDaysAgo?: number; unread?: number } = {},
) {
  return {
    id,
    activityAt: NOW - daysAgo * DAY,
    pinnedAt: extra.pinnedDaysAgo === undefined ? null : NOW - extra.pinnedDaysAgo * DAY,
    unread: extra.unread ?? 0,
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
});
