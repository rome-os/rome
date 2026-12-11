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
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/hooks/use-theme";
import i18n from "@/i18n";
import { UserMessageBubble } from "../UserMessageBubble";
import { useReplyDraftState } from "./reply-draft";

// A sent comment's note is Markdown, which reads the theme and may hold links.
function Page({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <MemoryRouter>{children}</MemoryRouter>
    </ThemeProvider>
  );
}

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

  it("focuses the composer once a comment is added, so Enter sends it", async () => {
    const focusComposer = rs.fn();
    const { result } = renderHook(() =>
      useReplyDraftState({ chatId: "c1", sessionId: "c1", jump: () => {}, focusComposer }),
    );
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));
    await waitFor(() => expect(focusComposer).toHaveBeenCalledTimes(1));
  });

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

  it("drops only what a send carried once it went through", () => {
    const { result } = renderHook(() => hook("c1"));
    const reply = { messageId: "a1", author: "agent" as const, preview: "x" };
    act(() => result.current.set(reply, { quiet: true }));
    act(() => result.current.addComment?.({ quotes: [quote], note: "sent" }));
    const sent = result.current.comments ?? [];
    // Added while the send was uploading.
    act(() => result.current.addComment?.({ quotes: [quote], note: "later" }));

    act(() => result.current.clearSent?.(reply, sent));

    expect(result.current.comments?.map((comment) => comment.note)).toEqual(["later"]);
    expect(result.current.target).toBeNull();
  });

  it("keeps a note edited while the send was uploading", () => {
    const { result } = renderHook(() => hook("c1"));
    act(() => result.current.addComment?.({ quotes: [quote], note: "sent" }));
    const sent = result.current.comments ?? [];
    act(() => result.current.editComment?.(sent[0].id, "edited"));

    act(() => result.current.clearSent?.(undefined, sent));

    expect(result.current.comments?.map((comment) => comment.note)).toEqual(["edited"]);
  });

  it("keeps a reply picked while the send was uploading", () => {
    const { result } = renderHook(() => hook("c1"));
    const sentReply = { messageId: "a1", author: "agent" as const, preview: "x" };
    const newer = { messageId: "a2", author: "agent" as const, preview: "y" };
    act(() => result.current.set(sentReply, { quiet: true }));
    act(() => result.current.set(newer, { quiet: true }));

    act(() => result.current.clearSent?.(sentReply, []));

    expect(result.current.target).toEqual(newer);
  });

  it("drops the reply and the comments when another chat opens", () => {
    const { result, rerender } = renderHook(({ chatId }) => hook(chatId), {
      initialProps: { chatId: "c1" },
    });
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));

    rerender({ chatId: "c2" });

    expect(result.current.comments).toEqual([]);
  });

  it("puts a failed send's comments back though the draft changed while it was pending", () => {
    const { result } = renderHook(() => hook("c1"));
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));
    const sent = result.current.comments ?? [];
    let since = 0;
    act(() => {
      since = result.current.clear();
    });
    act(() =>
      result.current.set({ messageId: "a2", author: "agent", preview: "y" }, { quiet: true }),
    );
    act(() => result.current.addComment?.({ quotes: [quote], note: "later" }));

    act(() => result.current.restore(undefined, since, sent));

    expect(result.current.comments?.map((comment) => comment.note)).toEqual(["short", "later"]);
    expect(result.current.target?.messageId).toBe("a2");
  });

  it("puts no comments back into another chat", () => {
    const { result, rerender } = renderHook(({ chatId }) => hook(chatId), {
      initialProps: { chatId: "c1" },
    });
    act(() => result.current.addComment?.({ quotes: [quote], note: "short" }));
    const sent = result.current.comments ?? [];
    act(() => {
      result.current.clear();
    });
    rerender({ chatId: "c2" });

    act(() => result.current.restore(undefined, undefined, sent));

    expect(result.current.comments).toEqual([]);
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
      { wrapper: Page },
    );

    const comment = document.querySelector("[data-comment]") as HTMLElement;
    expect(comment.querySelectorAll("blockquote")).toHaveLength(2);
    expect(screen.getByText("why so short?")).toBeTruthy();
  });

  // The note and its quotes read at the message text's type, not the
  // transcript's smaller UI size they would otherwise take.
  it("sets its quotes and note in the message text's type, as the text under it is", () => {
    render(
      <UserMessageBubble
        own
        text="and the evening?"
        msg={{
          id: "u1",
          sessionId: "s1",
          role: "user",
          createdAt: "2026-12-01T10:00:00Z",
          content: JSON.stringify([
            {
              type: "comment",
              note: "why so short?",
              quotes: [{ messageId: "a1", author: "agent", text: "nine to noon" }],
            },
            { type: "text", content: "and the evening?" },
          ]),
        }}
      />,
      { wrapper: Page },
    );

    const note = screen.getByText("why so short?").closest(".rome-markdown");
    const body = screen.getByText("and the evening?").closest(".rome-markdown");
    expect(note?.closest("[data-comment]")).toBeTruthy();
    expect(note?.className).toBe(body?.className);
    const quote = document.querySelector("[data-comment] blockquote") as HTMLElement;
    expect(quote.className).toContain("line-clamp-2");
    // The quote takes its size from the message's prose root, not a UI role.
    expect(quote.className).not.toContain("text-aux");
    expect(quote.closest(".rome-markdown-message")).toBeTruthy();
  });
});
