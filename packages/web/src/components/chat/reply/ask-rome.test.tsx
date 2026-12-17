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
import { AskRomeSelection } from "./AskRomeSelection";
import { QuoteScope } from "./QuoteScope";
import { selectionQuotes } from "./quote-scope";
import { ReplyDraftProvider, type ReplyDraft } from "./reply-draft";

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

  it("quotes a selection into a bold line that starts with a number", () => {
    const { container } = render(
      <QuoteScope source={agent("a1", "Use the push.\n\n**10. Is push still on?** Yes.")}>
        <p>Use the push.</p>
        <p>
          <strong>10. Is push still on?</strong> Yes.
        </p>
      </QuoteScope>,
    );
    const bold = textOf("10. Is push still on?");
    const range = document.createRange();
    range.setStart(textOf("Use the push."), 0);
    range.setEnd(bold, "10. Is push".length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    expect(selectionQuotes(container, "s1")?.quotes).toEqual([
      { messageId: "a1", author: "agent", quote: "Use the push.\n10. Is push" },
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

  it("quotes only an agent turn's answer, not its narration or cards", () => {
    const { container } = render(
      <QuoteScope source={agent("a1", "Fly to Lisbon.")} answerOnly>
        <div>Let me check flights.</div>
        <div data-quote-text>
          <p>Fly to Lisbon.</p>
        </div>
        <div>Card: book it</div>
      </QuoteScope>,
    );
    select(textOf("Let me check flights."), textOf("Card: book it"));

    expect(selectionQuotes(container, "s1")?.quotes).toEqual([
      { messageId: "a1", author: "agent", quote: "Fly to Lisbon." },
    ]);
  });

  it("quotes a highlighted code block line by line, without its hidden header", () => {
    const source = "Delete it when it goes over:\n\n```bash\n# at 03:00\nused=85\n```";
    const { container } = render(
      <QuoteScope source={agent("a1", source)}>
        <p>Delete it when it goes over:</p>
        <div data-streamdown="code-block">
          <div data-streamdown="code-block-header">
            <span>bash</span>
          </div>
          <pre>
            <code>
              <span>
                <span># at 03:00</span>
              </span>
              <span>
                <span>used=85</span>
              </span>
            </code>
          </pre>
        </div>
      </QuoteScope>,
    );
    select(textOf("Delete it when it goes over:"), textOf("used=85"));

    expect(selectionQuotes(container, "s1")?.quotes[0].quote).toBe(
      "Delete it when it goes over:\n# at 03:00\nused=85",
    );
  });

  it("keeps the line breaks of a selection made inside one code block", () => {
    const { container } = render(
      <QuoteScope source={agent("a1", "```bash\n# at 03:00\nused=85\n```")}>
        <pre>
          <code>
            <span>
              <span># at 03:00</span>
            </span>
            <span>
              <span>used=85</span>
            </span>
          </code>
        </pre>
      </QuoteScope>,
    );
    select(textOf("# at 03:00"), textOf("used=85"));

    expect(selectionQuotes(container, "s1")?.quotes[0].quote).toBe("# at 03:00\nused=85");
  });

  it("keeps a space between table cells", () => {
    const { container } = render(
      <QuoteScope source={agent("a1", "| Name | Age |\n|---|---|\n| Ada | 36 |")}>
        <table>
          <tbody>
            <tr>
              <td>Name</td>
              <td>Age</td>
            </tr>
            <tr>
              <td>Ada</td>
              <td>36</td>
            </tr>
          </tbody>
        </table>
      </QuoteScope>,
    );
    select(textOf("Name"), textOf("36"));

    expect(selectionQuotes(container, "s1")?.quotes[0].quote).toBe("Name Age\nAda 36");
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
  function renderChat(draft: Partial<ReplyDraft> = {}, extra = 0) {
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
        {Array.from({ length: extra }, (_, index) => (
          <QuoteScope key={index} source={agent(`x${index}`, `Note ${index}.`)}>
            <p>{`Note ${index}.`}</p>
          </QuoteScope>
        ))}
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

  // jsdom lays nothing out, so the popover reads as detached from the selection.
  const card = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Ask Rome", hidden: true }));
    return document.querySelector("[data-ask-rome]") as HTMLElement;
  };

  it.each([
    [8, true],
    [9, false],
  ])("takes a selection of up to 10 messages: %i between two", async (extra, allowed) => {
    renderChat({}, extra);
    select(textOf("Camp runs nine to noon."), textOf("Lunch is at one."));
    fireEvent.pointerUp(document);

    const shown = await card();

    const add = shown.querySelector("button[type=submit]") as HTMLButtonElement;
    expect(add.disabled).toBe(!allowed);
    expect(shown.textContent?.includes("at most 10 messages")).toBe(!allowed);
  });

  it("takes no 11th comment", async () => {
    const quote = { messageId: "a1", author: "agent" as const, quote: "Camp" };
    renderChat({
      comments: Array.from({ length: 10 }, (_, index) => ({
        id: `${index}`,
        note: "",
        quotes: [quote],
      })),
    });
    select(textOf("Lunch is at one."), textOf("Lunch is at one."));
    fireEvent.pointerUp(document);

    const shown = await card();

    expect((shown.querySelector("button[type=submit]") as HTMLButtonElement).disabled).toBe(true);
    expect(shown.textContent).toContain("at most 10 comments");
  });

  it("reads a touch selection whose press ends in a cancel", async () => {
    renderChat();
    select(textOf("Lunch is at one."), textOf("Lunch is at one."));
    fireEvent.pointerDown(document);
    fireEvent(document, new Event("pointercancel"));
    fireEvent(document, new Event("selectionchange"));

    expect(await screen.findByRole("button", { name: "Ask Rome", hidden: true })).toBeTruthy();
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
      { wrapper: Page },
    );

    const comment = document.querySelector("[data-comment]") as HTMLElement;
    expect(comment.hasAttribute("data-quote-skip")).toBe(true);
  });
});
