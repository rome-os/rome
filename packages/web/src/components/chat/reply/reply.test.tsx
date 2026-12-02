// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { QuotedReply } from "./QuotedReply";
import { ReplyButton } from "./ReplyButton";
import { ReplyBar } from "./ReplyBar";
import {
  ReplyDraftProvider,
  useReplyDraftState,
  type DraftComment,
  type ReplyDraft,
  type ReplyTarget,
} from "./reply-draft";
import { findMessageAnchor } from "./reply-source";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

function draftOf(overrides: Partial<ReplyDraft> = {}): ReplyDraft {
  return {
    sessionId: "s1",
    target: null,
    set: rs.fn(),
    clear: rs.fn(),
    dropReply: rs.fn(),
    restore: rs.fn(),
    jump: rs.fn(),
    dismiss: rs.fn(),
    show: rs.fn(),
    addComment: rs.fn(),
    editComment: rs.fn(),
    removeComment: rs.fn(),
    ...overrides,
  };
}

const withDraft = (draft: ReplyDraft, children: ReactNode) => (
  <ReplyDraftProvider value={draft}>{children}</ReplyDraftProvider>
);

const source = {
  messageId: "m1",
  sessionId: "s1",
  author: "agent" as const,
  text: "Fly to Lisbon.\nStay in Alfama.",
};

describe("ReplyBar", () => {
  const target: ReplyTarget = { messageId: "m1", author: "agent", preview: "Fly to Lisbon." };
  const comment: DraftComment = {
    id: "c1",
    note: "why Lisbon?",
    quotes: [
      { messageId: "m1", author: "agent", quote: "Fly to Lisbon." },
      { messageId: "m2", author: "guardian", quote: "a week in May" },
    ],
  };

  it("shows the reply as a chip that reads Reply: and the quote's first line", () => {
    const { container } = render(withDraft(draftOf({ target }), <ReplyBar />));

    const chip = container.querySelector("[data-reply-chip]") as HTMLElement;
    expect(chip.querySelector("svg.lucide-reply")).not.toBeNull();
    expect(chip.textContent).toBe("Reply: Fly to Lisbon.");
    expect(chip.getAttribute("title")).toBe("Fly to Lisbon.");
    expect(chip.querySelector("button")?.getAttribute("aria-label")).toBe("Cancel reply");
  });

  it("names the automated source in both the composer and stored quote", () => {
    const target: ReplyTarget = {
      messageId: "m1",
      author: "automated",
      name: "Morning briefing",
      preview: "Prepare today's briefing.",
    };
    const { unmount } = render(withDraft(draftOf({ target }), <ReplyBar />));
    expect(screen.getByText(/Morning briefing/)).toBeTruthy();
    expect(screen.queryByText("Guardian")).toBeNull();
    unmount();
    render(
      <QuotedReply
        from="m2"
        part={{
          type: "reply_to",
          messageId: "m1",
          author: "automated",
          name: "Morning briefing",
          text: target.preview,
        }}
      />,
    );
    expect(screen.getByText("Morning briefing")).toBeTruthy();
    expect(screen.queryByText("Guardian")).toBeNull();
  });

  it("drops only the reply from its ×", () => {
    const draft = draftOf({ target, comments: [comment] });
    render(withDraft(draft, <ReplyBar />));

    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));

    expect(draft.dismiss).toHaveBeenCalledOnce();
    expect(draft.clear).not.toHaveBeenCalled();
  });

  it("draws the chips muted, as the folder chips are, with × always shown", () => {
    const { container } = render(withDraft(draftOf({ target, comments: [comment] }), <ReplyBar />));

    for (const chip of container.querySelectorAll("[data-reply-chip], [data-comment-chip]")) {
      expect(chip.className).toContain("text-muted-foreground");
      expect(chip.className).not.toContain("hover:text-foreground");
      const remove = chip.querySelector("button[aria-label]:last-child") as HTMLElement;
      expect(remove.className).not.toMatch(/opacity-0/);
    }
  });

  it("cancels an edit with Cancel or Escape, keeping the note and the preview", () => {
    const draft = draftOf({ comments: [comment] });
    render(withDraft(draft, <ReplyBar />));
    fireEvent.click(screen.getByRole("button", { name: "Comment: why Lisbon?" }));

    fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Comment" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(document.querySelector("[data-comment-preview]")?.textContent).toContain("why Lisbon?");

    expect(draft.editComment).not.toHaveBeenCalled();
  });

  it("shows each comment beside the reply as a speech bubble and its note", () => {
    const { container } = render(
      withDraft(
        draftOf({ target, comments: [comment, { ...comment, id: "c2", note: "" }] }),
        <ReplyBar />,
      ),
    );

    const chips = container.querySelectorAll("[data-comment-chip]");
    expect(container.querySelector("[data-reply-bar] [data-reply-chip]")).not.toBeNull();
    expect(chips).toHaveLength(2);
    expect(chips[0].querySelector("svg.lucide-message-circle")).not.toBeNull();
    expect(chips[0].textContent).toBe("why Lisbon?");
    // A comment without a note reads as what it quotes.
    expect(chips[1].textContent).toBe("Fly to Lisbon.");
  });

  it("drops a comment from its ×", () => {
    const draft = draftOf({ comments: [comment] });
    render(withDraft(draft, <ReplyBar />));

    fireEvent.click(screen.getByRole("button", { name: "Remove comment" }));

    expect(draft.removeComment).toHaveBeenCalledWith("c1");
  });

  it("previews a comment's quotes and note, and edits, drops, closes, or follows it from there", () => {
    const draft = draftOf({ comments: [comment] });
    render(withDraft(draft, <ReplyBar />));

    fireEvent.click(screen.getByRole("button", { name: "Comment: why Lisbon?" }));
    const preview = document.querySelector("[data-comment-preview]") as HTMLElement;
    expect(preview.textContent).toContain("a week in May");
    expect(preview.textContent).toContain("why Lisbon?");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.querySelector("[data-comment-preview]")).toBeNull();

    // Each quote goes to the message it quotes.
    fireEvent.click(screen.getByRole("button", { name: "Comment: why Lisbon?" }));
    const quotes = screen.getAllByRole("button", { name: "Go to the original message" });
    expect(quotes).toHaveLength(2);
    fireEvent.click(quotes[1]);
    expect(draft.show).toHaveBeenCalledWith("m2");
    expect(document.querySelector("[data-comment-preview]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Comment: why Lisbon?" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
    const field = screen.getByRole("textbox", { name: "Comment" });
    fireEvent.change(field, { target: { value: " why not Porto? " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(draft.editComment).toHaveBeenCalledWith("c1", "why not Porto?");

    const removes = screen.getAllByRole("button", { name: "Remove comment" });
    fireEvent.click(removes[removes.length - 1]);
    expect(draft.removeComment).toHaveBeenCalledWith("c1");
  });

  it("draws nothing without a reply or a comment", () => {
    const { container } = render(withDraft(draftOf(), <ReplyBar />));

    expect(container.textContent).toBe("");
  });
});

describe("ReplyButton", () => {
  const scope = (
    <div data-timeline-anchor="m0 m1">
      <p>Fly to Lisbon.</p>
      <p>Stay in Alfama.</p>
    </div>
  );

  it("offers no Reply where the chat has no reply state", () => {
    render(<ReplyButton source={source} />);

    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });

  it("offers no Reply for a message of a session the composer does not send to", () => {
    render(withDraft(draftOf({ sessionId: "other" }), <ReplyButton source={source} />));

    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });

  it("replies to the whole message when nothing is selected", () => {
    const draft = draftOf();
    const onReply = rs.fn();
    render(withDraft(draft, <ReplyButton source={source} onReply={onReply} />));

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(draft.set).toHaveBeenCalledWith({
      messageId: "m1",
      author: "agent",
      preview: "Fly to Lisbon.\nStay in Alfama.",
    });
    expect(onReply).toHaveBeenCalledOnce();
  });

  it("quotes a selection inside the message", () => {
    const draft = draftOf();
    render(
      withDraft(
        draft,
        <>
          {scope}
          <ReplyButton source={source} />
        </>,
      ),
    );
    const paragraph = screen.getByText("Stay in Alfama.");
    window.getSelection()?.selectAllChildren(paragraph);

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(draft.set).toHaveBeenCalledWith(
      expect.objectContaining({ quote: "Stay in Alfama.", preview: "Stay in Alfama." }),
    );
  });

  it("replies to the whole message when the selection leaves it", () => {
    const draft = draftOf();
    render(
      withDraft(
        draft,
        <>
          {scope}
          <p>Elsewhere on the page.</p>
          <ReplyButton source={source} />
        </>,
      ),
    );
    window
      .getSelection()
      ?.selectAllChildren(screen.getByText("Elsewhere on the page.").parentElement!);

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(draft.set.mock.calls[0][0]).not.toHaveProperty("quote");
  });

  it("quotes a selection across rendered Markdown, which reads differently from its source", () => {
    const draft = draftOf();
    render(
      withDraft(
        draft,
        <>
          <div data-timeline-anchor="m1">
            <strong>Lisbon</strong>.
          </div>
          <ReplyButton source={{ ...source, text: "Fly to **Lisbon**." }} />
        </>,
      ),
    );
    window.getSelection()?.selectAllChildren(screen.getByText("Lisbon").parentElement!);

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(draft.set.mock.calls[0][0]).toMatchObject({ quote: "Lisbon." });
  });

  it("replies to the whole message when the selection is not in the message", () => {
    const draft = draftOf();
    render(
      withDraft(
        draft,
        <>
          <div data-timeline-anchor="m1">Porto</div>
          <ReplyButton source={{ ...source, text: "Fly to **Lisbon**." }} />
        </>,
      ),
    );
    window.getSelection()?.selectAllChildren(screen.getByText("Porto"));

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(draft.set.mock.calls[0][0]).not.toHaveProperty("quote");
  });

  it("caps the preview at what core stores", () => {
    const draft = draftOf();
    render(withDraft(draft, <ReplyButton source={{ ...source, text: "x".repeat(1500) }} />));

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    const { preview } = draft.set.mock.calls[0][0] as ReplyTarget;
    expect(preview).toHaveLength(1000);
    expect(preview.endsWith("…")).toBe(true);
  });
});

describe("QuotedReply", () => {
  const part = {
    type: "reply_to" as const,
    messageId: "m1",
    author: "agent" as const,
    text: "Fly to Lisbon.",
  };

  it("goes to the original when pressed, which the chat loads when it must", () => {
    const draft = draftOf();
    render(withDraft(draft, <QuotedReply part={part} from="m2" />));

    fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }));

    expect(draft.jump).toHaveBeenCalledWith("m1", "m2");
    expect(screen.getByText("Fly to Lisbon.")).toBeTruthy();
    expect(screen.queryByText("Rome")).toBeNull();
  });

  it("reads markdown as plain text", () => {
    render(
      withDraft(
        draftOf(),
        <QuotedReply
          from="m2"
          part={{ ...part, text: "**Day 1: Alfama**\n\n- Morning: the `Sé`" }}
        />,
      ),
    );

    // One line: the first line of the quoted message, as plain text.
    expect(screen.getByText("Day 1: Alfama")).toBeTruthy();
    expect(screen.queryByText(/Morning/)).toBeNull();
  });

  it("is a reply arrow and one muted line, with no bar and no box", () => {
    render(withDraft(draftOf(), <QuotedReply part={part} from="m2" />));

    const quote = screen.getByRole("button", { name: "Go to the original message" });
    expect(quote.className).toContain("text-muted-foreground");
    expect(quote.className).not.toMatch(/rounded|border-l|bg-/);
    expect(quote.querySelector("svg.lucide-reply")).not.toBeNull();
    expect(quote.getAttribute("title")).toBe("Fly to Lisbon.");
  });

  it("is plain text where the chat has reply state but no way to follow a quote, as in a chain in focus", () => {
    render(withDraft(draftOf({ jump: undefined }), <QuotedReply part={part} from="m2" />));

    expect(screen.queryByRole("button", { name: "Go to the original message" })).toBeNull();
    expect(screen.getByText("Fly to Lisbon.")).toBeTruthy();
  });

  it("shows the snapshot without a button where the chat has no reply state", () => {
    render(<QuotedReply from="m2" part={{ ...part, author: "guardian", name: "Ray" }} />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Fly to Lisbon.")).toBeTruthy();
    expect(screen.queryByText("Ray")).toBeNull();
  });
});

// History may load only a window of the chat, so a quote may name a message
// the transcript does not draw yet.
describe("the anchor of a quoted message", () => {
  it("finds no anchor for a message the transcript does not draw", () => {
    const root = document.createElement("div");
    root.innerHTML = '<div data-timeline-anchor="newer a2 a3"></div>';

    expect(findMessageAnchor(root, "older")).toBeNull();
    expect(findMessageAnchor(root, "a2")).toBe(root.firstElementChild);
  });
});
