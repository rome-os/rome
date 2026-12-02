// @rstest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { UserMessageBubble } from "../UserMessageBubble";
import { useReplyDraftState } from "./reply-draft";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
});

describe("the draft's comments", () => {
  const quote = { messageId: "a1", author: "agent" as const, quote: "nine to noon" };
  const hook = (chatId: string) =>
    useReplyDraftState({ chatId, sessionId: chatId, jump: () => {}, focusComposer: () => {} });

  it("adds, edits and drops comments, and a send clears them with the reply", () => {
    const { result } = renderHook(() => hook("c1"));
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));
    act(() => result.current.addComment?.({ quotes: [quote], note: "" }));
    const [first, second] = result.current.comments ?? [];
    act(() => result.current.editComment?.(first.id, "too short"));
    act(() => result.current.removeComment?.(second.id));
    expect(result.current.comments).toEqual([{ id: first.id, quotes: [quote], note: "too short" }]);

    act(() =>
      result.current.set({ messageId: "a1", author: "agent", preview: "x" }, { quiet: true }),
    );
    act(() => result.current.dropReply());
    expect(result.current.comments).toHaveLength(1);

    let since = 0;
    act(() => {
      since = result.current.clear();
    });
    expect(result.current.comments).toEqual([]);
    act(() => result.current.restore(undefined, since, [first]));
    expect(result.current.comments?.map((comment) => comment.id)).toEqual([first.id]);
  });

  it("keeps each chat's comments while another chat is open", () => {
    const { result, rerender } = renderHook(({ chatId }) => hook(chatId), {
      initialProps: { chatId: "c1" },
    });
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));

    rerender({ chatId: "c2" });
    expect(result.current.comments).toEqual([]);
    rerender({ chatId: "c1" });
    expect(result.current.comments?.[0].note).toBe("short");
  });
});

describe("a sent comment", () => {
  it("shows its quotes and note in the bubble, which draws without text", () => {
    render(
      <UserMessageBubble
        own
        text=""
        msg={{
          id: "u1",
          sessionId: "s1",
          role: "user",
          createdAt: "2026-12-01T10:00:00Z",
          content: JSON.stringify([
            {
              type: "comment",
              note: "why so short?",
              quotes: [
                { messageId: "a1", author: "agent", text: "nine to noon" },
                { messageId: "u0", author: "guardian", text: "all day?" },
              ],
            },
            { type: "text", content: "" },
          ]),
        }}
      />,
    );

    const comment = document.querySelector("[data-comment]") as HTMLElement;
    expect(comment.querySelectorAll("blockquote")).toHaveLength(2);
    expect(screen.getByText("why so short?")).toBeTruthy();
  });
});
