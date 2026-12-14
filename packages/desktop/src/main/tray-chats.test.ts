import { describe, expect, it } from "@rstest/core";
import {
  type TrayChat,
  trayChatGroups,
  trayChatsSchema,
  trayCountSchema,
  unreadLabel,
} from "./tray-chats";

function chat(fields: Partial<TrayChat> & Pick<TrayChat, "id">): TrayChat {
  return { name: fields.id, main: false, unread: 0, pinnedAt: null, activityAt: null, ...fields };
}

describe("trayChatGroups", () => {
  it("puts the main chat and the latest pinned first, then the latest unread, and leaves read chats out", () => {
    const groups = trayChatGroups([
      chat({ id: "old-pin", pinnedAt: "2026-11-01T00:00:00Z", unread: 1 }),
      chat({ id: "quiet", activityAt: "2026-12-10T00:00:00Z" }),
      chat({ id: "older-unread", unread: 4, activityAt: "2026-12-01T00:00:00Z" }),
      chat({ id: "main", main: true }),
      chat({ id: "new-pin", pinnedAt: "2026-12-01T00:00:00Z" }),
      chat({ id: "newer-unread", unread: 1, activityAt: "2026-12-09T00:00:00Z" }),
    ]);
    expect(groups.map((group) => group.map(({ id }) => id))).toEqual([
      ["main", "new-pin", "old-pin"],
      ["newer-unread", "older-unread"],
    ]);
  });
});

describe("unreadLabel", () => {
  it("prints nothing for none and 99+ from the cap", () => {
    expect([0, 1, 99, 100, 250].map(unreadLabel)).toEqual([null, "1", "99", "99+", "99+"]);
  });
});

describe("trayCountSchema", () => {
  it("takes a whole count from 0 up and nothing else", () => {
    expect([0, 5, 250].map((count) => trayCountSchema.safeParse(count).success)).toEqual([
      true,
      true,
      true,
    ]);
    expect([-1, 1.5, "5", null].map((count) => trayCountSchema.safeParse(count).success)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("trayChatsSchema", () => {
  it("refuses a chat without the fields the tray reads", () => {
    expect(trayChatsSchema.safeParse([{ id: "a", name: "A", main: false }]).success).toBe(false);
    expect(trayChatsSchema.safeParse([chat({ id: "a", unread: -1 })]).success).toBe(false);
    expect(trayChatsSchema.safeParse([chat({ id: "a" })]).success).toBe(true);
  });
});
