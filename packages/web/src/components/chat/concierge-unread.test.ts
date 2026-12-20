// @rstest-environment jsdom
import { describe, expect, it, rs } from "@rstest/core";
import { act, renderHook } from "@testing-library/react";
import type { ChatMessage } from "@/lib/chat-types";
import { summarizeUnread, type UnreadAtOpen, useUnreadAtOpen } from "./concierge-unread";

const agent = (id: string): ChatMessage => ({
  id,
  sessionId: "concierge",
  role: "assistant",
  createdAt: "2026-10-27T12:00:00.000Z",
  content: JSON.stringify([{ type: "text", content: id }]),
});

const page = [agent("a1"), agent("a2"), agent("a3")];

describe("summarizeUnread", () => {
  it("divides at the first unread message when it is loaded", () => {
    expect(summarizeUnread(page, { count: 2, firstId: "a2" }, true)).toEqual({
      firstId: "a2",
      count: 2,
      more: false,
    });
  });

  it("points to an older page when the first unread message is not loaded", () => {
    expect(summarizeUnread(page, { count: 5, firstId: "a0" }, true)).toEqual({
      firstId: null,
      count: 5,
      more: true,
    });
  });

  it("offers no older page when none remains", () => {
    expect(summarizeUnread(page, { count: 5, firstId: "a0" }, false)).toEqual({
      firstId: null,
      count: 5,
      more: false,
    });
  });

  it("shows nothing when nothing was unread", () => {
    expect(summarizeUnread(page, { count: 0, firstId: null }, true)).toBeNull();
  });
});

describe("useUnreadAtOpen", () => {
  it("asks once, and holds the answer", async () => {
    const answer: UnreadAtOpen = { count: 1, firstId: "a3" };
    const load = rs.fn(() => Promise.resolve(answer));
    const { result, rerender } = renderHook(() =>
      useUnreadAtOpen({ chatId: "concierge", loadUnreadAtOpen: load }),
    );
    await act(async () => result.current.pendingMark());
    rerender();
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.unread).toEqual(answer);
  });

  it("asks nothing for a chat opened as a draft", () => {
    const load = rs.fn(() => Promise.resolve(null));
    const { result, rerender } = renderHook(
      ({ chatId }: { chatId: string | null }) =>
        useUnreadAtOpen({ chatId, loadUnreadAtOpen: load }),
      { initialProps: { chatId: null as string | null } },
    );
    rerender({ chatId: "concierge" });
    expect(load).not.toHaveBeenCalled();
    expect(result.current.pendingMark()).toBeNull();
  });
});
