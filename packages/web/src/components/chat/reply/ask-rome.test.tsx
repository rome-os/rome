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
import { AskRomeSelection } from "./AskRomeSelection";
import { QuoteScope } from "./QuoteScope";
import { selectionQuotes } from "./quote-scope";
import { ReplyDraftProvider, type ReplyDraft } from "./reply-draft";

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // jsdom lays nothing out, and its ranges have no box.
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

const agent = (messageId: string, text: string, sessionId = "s1") => ({
  messageId,
  sessionId,
  author: "agent" as const,
  text,
});

/** Selects from the start of `from`'s text to the end of `to`'s. */
function select(from: Node, to: Node) {
  const range = document.createRange();
  range.setStart(from, 0);
  range.setEnd(to, to.textContent?.length ?? 0);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

const textOf = (text: string) => screen.getByText(text).firstChild!;

describe("the quotes of a selection", () => {
  it("quotes each message the selection touches, in order, with its own part", () => {
    const { container } = render(
      <div>
        <QuoteScope source={agent("a1", "Camp runs **nine to noon**.\n\nThen lunch.")}>
          <p>
            Camp runs <strong>nine to noon</strong>.
          </p>
          <p>Then lunch.</p>
        </QuoteScope>
        <span>10:02</span>
        <QuoteScope source={{ ...agent("u2", "Is that all day?"), author: "guardian" }}>
          <p>Is that all day?</p>
        </QuoteScope>
      </div>,
    );
    select(screen.getByText("nine to noon").firstChild!, textOf("Is that all day?"));

    expect(selectionQuotes(container, "s1")?.quotes).toEqual([
      { messageId: "a1", author: "agent", quote: "nine to noon.\nThen lunch." },
      { messageId: "u2", author: "guardian", quote: "Is that all day?" },
    ]);
  });

  it("leaves out controls, the quote a bubble carries, and what is not the message's text", () => {
    const { container } = render(
      <div>
        <QuoteScope source={agent("a1", "Fly to Lisbon.")}>
          <div data-quote-skip>Earlier: Porto?</div>
          <p>Fly to Lisbon.</p>
          <button type="button">Copy</button>
        </QuoteScope>
        <QuoteScope source={agent("a2", "Something else")}>
          <p>A card title</p>
        </QuoteScope>
      </div>,
    );
    select(textOf("Earlier: Porto?"), textOf("A card title"));

    expect(selectionQuotes(container, "s1")?.quotes).toEqual([
      { messageId: "a1", author: "agent", quote: "Fly to Lisbon." },
    ]);
  });

  it("quotes nothing of another session, or a collapsed selection", () => {
    const { container } = render(
      <QuoteScope source={agent("a1", "Fly to Lisbon.", "other")}>
        <p>Fly to Lisbon.</p>
      </QuoteScope>,
    );
    select(textOf("Fly to Lisbon."), textOf("Fly to Lisbon."));
    expect(selectionQuotes(container, "s1")).toBeNull();

    window.getSelection()?.collapseToStart();
    expect(selectionQuotes(container, "other")).toBeNull();
  });
});

describe("Ask Rome", () => {
  function renderChat(draft: Partial<ReplyDraft> = {}) {
    const addComment = rs.fn();
    const value: ReplyDraft = {
      sessionId: "s1",
      target: null,
      set: rs.fn(),
      clear: rs.fn(),
      dropReply: rs.fn(),
      restore: rs.fn(),
      addComment,
      ...draft,
    };
    const root = document.createElement("div");
    document.body.append(root);
    render(
      <ReplyDraftProvider value={value}>
        <QuoteScope source={agent("a1", "Camp runs nine to noon.")}>
          <p>Camp runs nine to noon.</p>
        </QuoteScope>
        <QuoteScope source={agent("a2", "Lunch is at one.")}>
          <p>Lunch is at one.</p>
        </QuoteScope>
        <AskRomeSelection root={root} />
      </ReplyDraftProvider>,
      { container: root },
    );
    return { addComment };
  }

  it("adds a comment on a selection across messages, with one note for both", async () => {
    const { addComment } = renderChat();
    select(textOf("Camp runs nine to noon."), textOf("Lunch is at one."));
    fireEvent.pointerUp(document);

    // jsdom lays nothing out, so the popover reads as detached from the selection.
    const shown = { hidden: true };
    fireEvent.click(await screen.findByRole("button", { name: "Ask Rome", ...shown }));
    expect(document.querySelector("[data-ask-rome]")?.textContent).toContain("Lunch is at one.");
    const note = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
    expect(note.getAttribute("aria-label")).toBe("Comment");
    fireEvent.change(note, { target: { value: " why so short? " } });
    fireEvent.keyDown(note, { key: "Enter" });

    expect(addComment).toHaveBeenCalledWith({
      note: "why so short?",
      quotes: [
        { messageId: "a1", author: "agent", quote: "Camp runs nine to noon." },
        { messageId: "a2", author: "agent", quote: "Lunch is at one." },
      ],
    });
    expect(document.querySelector("[data-ask-rome]")).toBeNull();
  });

  it("offers nothing until the selection rests on the chat's messages", async () => {
    renderChat();
    select(textOf("Lunch is at one."), textOf("Lunch is at one."));
    fireEvent.pointerDown(document);
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    const askRome = { name: "Ask Rome", hidden: true };
    expect(screen.queryByRole("button", askRome)).toBeNull();

    fireEvent.pointerUp(document);
    expect(await screen.findByRole("button", askRome)).toBeTruthy();

    window.getSelection()?.removeAllRanges();
    fireEvent.pointerUp(document);
    await waitFor(() => expect(screen.queryByRole("button", askRome)).toBeNull());
  });

  it("is not offered where the chat takes no comments", async () => {
    renderChat({ addComment: undefined });
    select(textOf("Lunch is at one."), textOf("Lunch is at one."));
    fireEvent.pointerUp(document);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(screen.queryByRole("button", { name: "Ask Rome", hidden: true })).toBeNull();
  });
});

describe("a sent comment", () => {
  it("is left out of a new quote of its message", () => {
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
    expect(comment.hasAttribute("data-quote-skip")).toBe(true);
  });
});
