// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

// RomeLogo (the avatar fallback) renders an SVG mask that jsdom can't construct;
// stub it so the transcript renders. Same approach as ChatComponent.test.tsx.
rs.mock("@/components/logo", () => ({
  RomeLogo: (props: Record<string, unknown>) => <div data-testid="rome-logo" {...props} />,
}));
rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({
    data: { kind: "guardian", userId: "seat", displayName: null, avatarUrl: null },
  }),
}));
rs.mock("@/components/chat/TurnBranchButton", () => ({
  TurnBranchButton: () => <button type="button">fork-branch</button>,
}));
rs.mock("@/components/chat/TurnFeedbackButtons", () => ({
  TurnFeedbackButtons: () => null,
}));
import {
  MessageList,
  type BlockActions,
  type LivePreview,
  type ShareSelection,
} from "./MessageList";
import { buildRows, type AgentIdentity } from "./chat-view";
import type { ChatMessage } from "@/lib/chat-types";
import { EMPTY_LIVE_TEXT, staticLiveText } from "@/hooks/live-text";
import { ThemeProvider } from "@/hooks/use-theme";
import { ReplyDraftProvider, type ReplyDraft } from "./reply/reply-draft";
import { questionCardRender } from "../../../mock/fixtures/question-card";
import { MemoryRouter } from "react-router-dom";
import "@/i18n";

afterEach(() => cleanup());

let seq = 0;
function humanReply(text: string): ChatMessage {
  seq += 1;
  return {
    id: `u-${seq}`,
    sessionId: "s-1",
    role: "user",
    content: text,
    createdAt: "2026-06-13T00:00:00.000Z",
  };
}

// A running turn whose row carries an inline question card. The card lives in the
// transcript row from the moment it persists, so the streaming→settled flip is a
// re-render of that row, not a remount — its mid-stream input must survive.
const IDENTITY: AgentIdentity = { name: "Rome", iconUrl: null };

function questionCardTurn(): ChatMessage {
  return {
    id: "a-card",
    sessionId: "s-1",
    role: "assistant",
    turnId: "turn-1",
    content: JSON.stringify([
      {
        type: "pending_interaction",
        toolUseId: "t-1",
        appId: "system",
        render: questionCardRender([{ id: "q1", question: "Your name?", type: "text" }]),
      },
    ]),
    createdAt: "2026-06-13T00:00:00.000Z",
  };
}

function renderList(streaming: boolean) {
  const messages = [questionCardTurn()];
  const rows = buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
    runningTurnId: "turn-1",
    isStreaming: streaming,
  });
  const live: LivePreview = {
    isStreaming: streaming,
    runningTurnId: "turn-1",
    snapshot: null,
    textStore: staticLiveText(""),
    identity: IDENTITY,
  };
  const actions: BlockActions = {
    onApprovalResolved: () => {},
    onSubmitAppComponent: () => {},
    onDismissAppComponent: () => {},
    interactionResults: new Map(),
  };
  return {
    rows,
    live,
    actions,
    element: (
      <MessageList
        rows={rows}
        live={live}
        contentRef={() => {}}
        onOpenLiveTrace={() => {}}
        onOpenStoredTrace={() => {}}
        actions={actions}
      />
    ),
  };
}

describe("MessageList archived steps", () => {
  it.each([
    true,
    false,
  ])("keeps replies and cards when assistant rows exist: %s", async (hasReply) => {
    const trace: ChatMessage = {
      id: "archived-trace",
      sessionId: "s-1",
      turnId: "turn-1",
      role: "trace",
      content: "[]",
      createdAt: "2026-06-13T00:00:00Z",
      traceArchived: true,
    };
    const reply = questionCardTurn();
    const finalReply = {
      ...reply,
      id: "final-reply",
      content: JSON.stringify([{ type: "text", content: "The final answer" }]),
    };
    const messages = hasReply ? [humanReply("My question"), reply, finalReply, trace] : [trace];
    const rows = buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });
    const { live, actions } = renderList(false);
    const onOpenStoredTrace = rs.fn();
    render(
      <ThemeProvider>
        <MessageList
          rows={rows}
          live={{ ...live, runningTurnId: null }}
          actions={actions}
          contentRef={() => {}}
          onOpenLiveTrace={() => {}}
          onOpenStoredTrace={onOpenStoredTrace}
        />
      </ThemeProvider>,
    );
    expect(screen.getAllByText("Steps from this turn are archived.")).toHaveLength(1);
    expect(onOpenStoredTrace).not.toHaveBeenCalled();
    if (hasReply) {
      expect(screen.getByText("My question")).toBeTruthy();
      expect(screen.getByText("The final answer")).toBeTruthy();
      expect(await screen.findByPlaceholderText("Type your answer…")).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /step/i })).toBeNull();
  });
});

describe("MessageList inline-card state across streaming→settled", () => {
  it("keeps an inline question card's typed input when the turn finalizes", () => {
    const streamingView = renderList(true);
    const { rerender } = render(streamingView.element);

    // Type into the card mid-stream.
    const input = screen.getByPlaceholderText("Type your answer…") as HTMLTextAreaElement;
    expect(input.closest<HTMLElement>("[data-chat-card-message]")?.dataset.chatCardMessage).toBe(
      "a-card",
    );
    fireEvent.change(input, { target: { value: "Alice" } });
    expect(input.value).toBe("Alice");

    // The turn finalizes: same row (stable id) now renders settled. A remount
    // would reset the card's local draft to empty; an in-place re-render keeps it.
    rerender(renderList(false).element);
    expect((screen.getByPlaceholderText("Type your answer…") as HTMLTextAreaElement).value).toBe(
      "Alice",
    );
  });
});

describe("MessageList fork eligibility", () => {
  const renderSettledTurn = (turnStatus?: "completed" | "interrupted" | "error", fork = true) => {
    const messages: ChatMessage[] = [
      {
        id: "assistant-fork",
        sessionId: "s-1",
        turnId: "turn-fork",
        role: "assistant",
        content: JSON.stringify([{ type: "text", content: "Turn output" }]),
        createdAt: "2026-06-13T00:00:00.000Z",
      },
      {
        id: "trace-fork",
        sessionId: "s-1",
        turnId: "turn-fork",
        role: "trace",
        content: "[]",
        createdAt: "2026-06-13T00:00:01.000Z",
        traceSummary: {
          distinctApps: [],
          totalSteps: 0,
          invocationCounts: {},
          turnStatus,
        },
      },
    ];
    const rows = buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });
    render(
      <ThemeProvider>
        <MessageList
          rows={rows}
          live={{
            isStreaming: false,
            runningTurnId: null,
            snapshot: null,
            textStore: EMPTY_LIVE_TEXT,
            identity: IDENTITY,
          }}
          contentRef={() => {}}
          onOpenLiveTrace={() => {}}
          onOpenStoredTrace={() => {}}
          actions={{
            onApprovalResolved: () => {},
            onSubmitAppComponent: () => {},
            onDismissAppComponent: () => {},
            interactionResults: new Map(),
          }}
          feedback
          fork={fork}
        />
      </ThemeProvider>,
    );
  };

  it("shows the fork button only for completed turns", () => {
    renderSettledTurn("completed");
    expect(screen.getByRole("button", { name: "fork-branch" })).toBeTruthy();
  });

  it("hides the fork button in a chat that cannot be forked", () => {
    renderSettledTurn("completed", false);
    expect(screen.queryByRole("button", { name: "fork-branch" })).toBeNull();
  });

  it.each([
    "interrupted",
    "error",
    undefined,
  ] as const)("hides the fork button when turn status is %s", (status) => {
    renderSettledTurn(status);
    expect(screen.queryByRole("button", { name: "fork-branch" })).toBeNull();
  });
});

function commentary(text: string, id = "a-text", blockIx: number | null = 0): ChatMessage {
  return {
    id,
    sessionId: "s-1",
    turnId: "turn-1",
    role: "assistant",
    content: JSON.stringify([
      {
        type: "text",
        content: text,
        turnPhase: "commentary",
        ...(blockIx !== null ? { blockIx } : {}),
      },
    ]),
    createdAt: "2026-06-13T00:00:01.000Z",
  };
}

function streamingList(messages: ChatMessage[], text: string, blockIx = 0) {
  const { live, actions } = renderList(true);
  return (
    <ThemeProvider>
      <MessageList
        rows={buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
          runningTurnId: live.runningTurnId,
          isStreaming: true,
        })}
        live={{ ...live, textStore: staticLiveText(text), blockIx }}
        contentRef={() => {}}
        onOpenLiveTrace={() => {}}
        onOpenStoredTrace={() => {}}
        actions={actions}
      />
    </ThemeProvider>
  );
}

function expectBefore(earlier: HTMLElement, later: HTMLElement) {
  expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("MessageList streaming input", () => {
  it("keeps a code fence collapsed when its live block becomes persisted", () => {
    const text = "```\nlong code\n```";
    const { rerender } = render(streamingList([], text));
    const liveToggle = screen.getByRole("button", { name: "Code" });
    fireEvent.click(liveToggle);
    expect(liveToggle.getAttribute("aria-expanded")).toBe("false");

    rerender(streamingList([commentary(text)], text));

    expect(screen.getByRole("button", { name: "Code" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("does not repeat persisted commentary after a follow-up input", () => {
    const original = commentary("I am checking the implementation.");
    const followup = humanReply("Please include pseudocode.");
    const { rerender } = render(streamingList([original], "I am checking the implementation."));

    rerender(streamingList([original, followup], "I am checking the implementation."));

    expect(screen.getAllByText("I am checking the implementation.")).toHaveLength(1);
    expectBefore(screen.getByLabelText("Working"), screen.getByText("Please include pseudocode."));
  });

  it("keeps a live block in its row when follow-up inputs arrive", () => {
    const original = commentary("The first step is complete.");
    const followup = humanReply("Please include pseudocode.");
    const another = humanReply("Use TypeScript.");
    const { rerender } = render(streamingList([original], "Now checking", 1));
    const liveText = screen.getByText("Now checking");

    rerender(streamingList([original, followup, another], "Now checking the next step.", 1));

    expect(screen.getByText("Now checking the next step.")).toBe(liveText);
    expectBefore(liveText, screen.getByText("Please include pseudocode."));
    expectBefore(liveText, screen.getByText("Use TypeScript."));
  });

  it("keeps the first unpersisted block before a follow-up input", () => {
    const initial = humanReply("Explain the implementation.");
    const followup = humanReply("Please include pseudocode.");
    const { rerender } = render(streamingList([initial], "I am checking"));
    const liveText = screen.getByText("I am checking");

    rerender(streamingList([initial, followup], "I am checking the implementation."));

    expect(screen.getByText("I am checking the implementation.")).toBe(liveText);
    expectBefore(liveText, screen.getByText("Please include pseudocode."));
  });

  it("places the next block after the follow-up without replaying the previous block", () => {
    const original = commentary("The first step is complete.");
    const followup = humanReply("Please include pseudocode.");
    const { rerender } = render(streamingList([original], "The first step is complete."));
    rerender(streamingList([original, followup], "The first step is complete."));

    rerender(streamingList([original, followup], "Here is the pseudocode.", 1));

    expect(screen.getAllByText("The first step is complete.")).toHaveLength(1);
    expectBefore(
      screen.getByText("Please include pseudocode."),
      screen.getByText("Here is the pseudocode."),
    );
  });

  it("deduplicates a replayed block when the last row is a follow-up input", () => {
    render(
      streamingList(
        [commentary("I am checking the implementation."), humanReply("Please include pseudocode.")],
        "I am checking the implementation.",
      ),
    );

    expect(screen.getAllByText("I am checking the implementation.")).toHaveLength(1);
    expectBefore(screen.getByLabelText("Working"), screen.getByText("Please include pseudocode."));
  });

  it("uses the source text to suppress a persisted block while typing catches up", () => {
    render(
      streamingList(
        [commentary("I am checking the implementation."), humanReply("Please include pseudocode.")],
        "I am checking",
        0,
        "I am checking the implementation.",
      ),
    );

    expect(screen.queryByText("I am checking", { exact: true })).toBeNull();
    expect(screen.getAllByText("I am checking the implementation.")).toHaveLength(1);
  });

  it("does not mistake a new block with identical text for an old persisted block", () => {
    const original = commentary("Checking the implementation.");
    const followup = humanReply("Check once more.");
    const { rerender } = render(
      streamingList([original, followup], "Checking the implementation.", 0),
    );

    rerender(streamingList([original, followup], "Checking the implementation.", 1));

    const copies = screen.getAllByText("Checking the implementation.");
    expect(copies).toHaveLength(2);
    expectBefore(screen.getByText("Check once more."), copies[1]);
  });

  it("renders legacy commentary without blockIx without matching it to a live block", () => {
    render(
      streamingList(
        [commentary("Historical commentary.", "legacy", null), humanReply("Continue from here.")],
        "Current live block.",
        0,
      ),
    );

    expect(screen.getByText("Historical commentary.")).toBeTruthy();
    expect(screen.getByText("Current live block.")).toBeTruthy();
  });

  it("does not move the previous block's live text below the follow-up at a block boundary", () => {
    const original = commentary("The first step is complete.");
    const followup = humanReply("Please include pseudocode.");
    const { rerender } = render(streamingList([original], "The first step is complete."));

    // The new block starts empty: the live text store moves on with the block.
    rerender(streamingList([original, followup], "", 1));

    expect(screen.getAllByText("The first step is complete.")).toHaveLength(1);
    expectBefore(screen.getByText("Please include pseudocode."), screen.getByLabelText("Working"));
  });
});

describe("MessageList Plan placement", () => {
  it("groups a collapsed completed Plan and collapsed Recap after turn text", () => {
    const messages: ChatMessage[] = [
      {
        id: "a-plan-1",
        sessionId: "s-1",
        role: "assistant",
        turnId: "turn-plan",
        content: JSON.stringify([{ type: "text", content: "First text message" }]),
        createdAt: "2026-06-13T00:00:00.000Z",
      },
      {
        id: "trace-plan",
        sessionId: "s-1",
        role: "trace",
        turnId: "turn-plan",
        content: "[]",
        createdAt: "2026-06-13T00:00:01.000Z",
        traceSummary: {
          distinctApps: [],
          totalSteps: 1,
          invocationCounts: {},
          plan: { steps: [{ text: "Verify the result", status: "completed" }] },
        },
      },
      {
        id: "a-plan-2",
        sessionId: "s-1",
        role: "assistant",
        turnId: "turn-plan",
        content: JSON.stringify([{ type: "text", content: "Last text message" }]),
        createdAt: "2026-06-13T00:00:02.000Z",
      },
      {
        id: "a-plan-recap",
        sessionId: "s-1",
        role: "assistant",
        turnId: "turn-plan",
        content: JSON.stringify([
          { type: "turn_recap", turnId: "turn-plan", content: "Concise recap" },
        ]),
        createdAt: "2026-06-13T00:00:03.000Z",
      },
    ];
    const rows = buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });
    const actions: BlockActions = {
      onApprovalResolved: () => {},
      onSubmitAppComponent: () => {},
      onDismissAppComponent: () => {},
      interactionResults: new Map(),
    };

    render(
      <ThemeProvider>
        <MessageList
          rows={rows}
          live={{
            isStreaming: false,
            runningTurnId: null,
            snapshot: null,
            textStore: EMPTY_LIVE_TEXT,
            identity: IDENTITY,
          }}
          contentRef={() => {}}
          onOpenLiveTrace={() => {}}
          onOpenStoredTrace={() => {}}
          actions={actions}
        />
      </ThemeProvider>,
    );

    const lastText = screen.getByText("Last text message");
    const group = screen.getByLabelText("Turn summary");
    const planToggle = within(group).getByRole("button", { name: /Plan Completed 1 of 1/ });
    const recapToggle = within(group).getByRole("button", { name: "Recap" });
    const recapContent = document.getElementById(recapToggle.getAttribute("aria-controls") ?? "");

    expect(lastText.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group.querySelectorAll("[data-summary-item]").length).toBe(2);
    expect(planToggle.getAttribute("aria-expanded")).toBe("false");
    expect(recapToggle.getAttribute("aria-expanded")).toBe("false");
    expect(recapContent?.hidden).toBe(true);

    fireEvent.click(recapToggle);

    expect(recapToggle.getAttribute("aria-expanded")).toBe("true");
    expect(recapContent?.hidden).toBe(false);
    expect(screen.getByText("Concise recap")).toBeTruthy();
  });
});

// The timeline rail finds its scroll targets by this attribute, and Chat paints
// the post-jump landing tint on the same wrapper. Both break silently if a
// render branch drops it, so each branch is covered.
function questionTurn(text: string, id: string, turnId?: string): ChatMessage {
  return {
    id,
    sessionId: "s-1",
    ...(turnId ? { turnId } : {}),
    role: "user",
    content: text,
    createdAt: "2026-06-13T00:00:00.000Z",
  };
}

function settledList(messages: ChatMessage[], selection?: ShareSelection) {
  const actions: BlockActions = {
    onApprovalResolved: () => {},
    onSubmitAppComponent: () => {},
    onDismissAppComponent: () => {},
    interactionResults: new Map(),
  };
  return (
    <ThemeProvider>
      <MessageList
        rows={buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
          runningTurnId: null,
          isStreaming: false,
        })}
        live={{
          isStreaming: false,
          runningTurnId: null,
          snapshot: null,
          textStore: EMPTY_LIVE_TEXT,
          identity: IDENTITY,
        }}
        selection={selection}
        contentRef={() => {}}
        onOpenLiveTrace={() => {}}
        onOpenStoredTrace={() => {}}
        actions={actions}
      />
    </ThemeProvider>
  );
}

function anchorIds(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("[data-timeline-anchor]")].map((el) =>
    el.getAttribute("data-timeline-anchor"),
  );
}

describe("timeline anchors", () => {
  it("tags every user row with its message id and every agent row with all of its ids", () => {
    const first = questionTurn("first question", "u-first");
    const second = questionTurn("second question", "u-second");
    const { container } = render(
      settledList([
        first,
        commentary("an answer", "a-answer"),
        { ...commentary("more", "a-more"), turnId: "turn-1" },
        second,
      ]),
    );

    expect(anchorIds(container)).toEqual(["u-first", "a-answer a-more", "u-second"]);
  });

  it("keeps the anchor on a selectable row during share selection", () => {
    // Share mode wraps the row in SelectableRow with a click overlay. The
    // anchor has to survive that branch or the rail silently stops working
    // whenever share mode is on.
    const question = questionTurn("still addressable", "u-share", "turn-9");
    const { container } = render(
      settledList([question], {
        selectedTurns: new Set<string>(),
        selectableSessionId: "s-1",
        onToggleTurn: () => {},
      }),
    );

    expect(anchorIds(container)).toEqual(["u-share"]);
    // The overlay still works — the anchor wrapper sits inside SelectableRow,
    // not around it, so it cannot swallow the toggle.
    expect(screen.getByRole("button", { name: "Select message" })).toBeTruthy();
  });

  it("lets a status line be left out of a share", () => {
    const toggled: string[] = [];
    const line = {
      ...commentary("", "a-status"),
      turnId: "call",
      content: JSON.stringify([{ type: "status_line", text: { en: "Paused" } }]),
    };
    render(
      settledList([line], {
        selectedTurns: new Set(["call"]),
        selectableSessionId: "s-1",
        onToggleTurn: (turnId) => toggled.push(turnId),
      }),
    );
    expect(screen.getByText("Paused")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /select message/i }));
    expect(toggled).toEqual(["call"]);
  });

  it("keeps the anchor on a row share mode cannot select", () => {
    // No turnId, so this row is dimmed rather than made selectable — a third
    // render branch, and it still has to carry the anchor.
    const question = questionTurn("no turn id", "u-dimmed");
    const { container } = render(
      settledList([question], {
        selectedTurns: new Set<string>(),
        selectableSessionId: "s-1",
        onToggleTurn: () => {},
      }),
    );

    expect(anchorIds(container)).toEqual(["u-dimmed"]);
  });
});

describe("replying to an agent turn", () => {
  const turn = (id: string, content: unknown[]): ChatMessage => ({
    id,
    sessionId: "s-1",
    turnId: "turn-1",
    role: "assistant",
    content: JSON.stringify(content),
    createdAt: "2026-06-13T00:00:01.000Z",
  });
  const draftOf = (overrides: Partial<ReplyDraft> = {}): ReplyDraft => ({
    sessionId: "s-1",
    target: null,
    set: rs.fn(),
    clear: rs.fn(),
    dropReply: rs.fn(),
    restore: rs.fn(),
    jump: rs.fn(),
    ...overrides,
  });
  const messages = [
    questionTurn("plan it", "u-1", "turn-1"),
    turn("a-1", [{ type: "text", content: "Checking flights.", turnPhase: "commentary" }]),
    turn("a-2", [{ type: "text", content: "Fly to Lisbon.", turnPhase: "final" }]),
    turn("a-3", [{ type: "pending_interaction", toolUseId: "t", appId: "x", render: {} }]),
  ];

  it("quotes the turn's answer, named by its last row with text", () => {
    const draft = draftOf();
    render(<ReplyDraftProvider value={draft}>{settledList(messages)}</ReplyDraftProvider>);

    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[1]);

    expect(draft.set).toHaveBeenCalledWith({
      messageId: "a-2",
      author: "agent",
      preview: "Fly to Lisbon.",
    });
  });

  it("offers Reply on the guardian's own message too", () => {
    const draft = draftOf();
    render(<ReplyDraftProvider value={draft}>{settledList(messages)}</ReplyDraftProvider>);

    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);

    expect(draft.set).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "u-1", author: "guardian", preview: "plan it" }),
    );
  });

  it("offers no Reply where the chat has no reply state", () => {
    render(settledList(messages));

    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });

  it("offers no Reply on a turn of a session the composer does not send to", () => {
    render(
      <ReplyDraftProvider value={draftOf({ sessionId: "child" })}>
        {settledList(messages)}
      </ReplyDraftProvider>,
    );

    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });
});

describe("MessageList model switch notice", () => {
  it("shows a centered line naming the provider the chat moved to", () => {
    const turn = (turnId: string, model: string): ChatMessage[] => [
      {
        id: `u-${turnId}`,
        sessionId: "s-1",
        turnId,
        role: "user",
        content: `ask ${turnId}`,
        createdAt: "2026-10-26T00:00:00.000Z",
      },
      {
        id: `t-${turnId}`,
        sessionId: "s-1",
        turnId,
        role: "trace",
        content: "[]",
        createdAt: "2026-10-26T00:00:00.000Z",
        traceSummary: { distinctApps: [], totalSteps: 0, invocationCounts: {}, model },
      },
      {
        id: `a-${turnId}`,
        sessionId: "s-1",
        turnId,
        role: "assistant",
        content: JSON.stringify([{ type: "text", content: `reply ${turnId}` }]),
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ];
    const rows = buildRows(
      [...turn("t1", "claude-sonnet-5-5"), ...turn("t2", "gpt-6-luna")],
      new Map([["s-1", IDENTITY]]),
      IDENTITY,
      { runningTurnId: null, isStreaming: false },
    );
    render(
      <ThemeProvider>
        <MessageList
          rows={rows}
          live={{
            isStreaming: false,
            runningTurnId: null,
            snapshot: null,
            textStore: EMPTY_LIVE_TEXT,
            identity: IDENTITY,
          }}
          contentRef={() => {}}
          onOpenLiveTrace={() => {}}
          onOpenStoredTrace={() => {}}
          actions={{
            onApprovalResolved: () => {},
            onSubmitAppComponent: () => {},
            onDismissAppComponent: () => {},
            interactionResults: new Map(),
          }}
        />
      </ThemeProvider>,
    );
    const notes = screen.getAllByRole("note");
    // Claude to ChatGPT is a move to another provider, so the line names the provider.
    expect(notes.map((note) => note.textContent)).toEqual(["Switched to ChatGPT"]);
  });
});

describe("a turn that failed, read back after a reload", () => {
  const renderFailed = (
    summary: Partial<NonNullable<ChatMessage["traceSummary"]>>,
    before: ChatMessage[] = [],
    after: ChatMessage[] = [],
  ) => {
    const messages: ChatMessage[] = [
      ...before,
      {
        id: "trace-failed",
        sessionId: "s-1",
        turnId: "turn-failed",
        role: "trace",
        content: "[]",
        createdAt: "2026-06-13T00:00:01.000Z",
        traceSummary: {
          distinctApps: [],
          totalSteps: 0,
          invocationCounts: {},
          turnStatus: "error",
          terminalError: "402 Payment Required: credit balance is 0",
          ...summary,
        },
      },
      ...after,
    ];
    const rows = buildRows(messages, new Map([["s-1", IDENTITY]]), IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });
    render(
      // A provider card reads the default provider, as it does in the app.
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ThemeProvider>
            <MessageList
              rows={rows}
              live={{
                isStreaming: false,
                runningTurnId: null,
                snapshot: null,
                textStore: EMPTY_LIVE_TEXT,
                identity: IDENTITY,
              }}
              contentRef={() => {}}
              onOpenLiveTrace={() => {}}
              onOpenStoredTrace={() => {}}
              actions={{
                onApprovalResolved: () => {},
                onSubmitAppComponent: () => {},
                onDismissAppComponent: () => {},
                interactionResults: new Map(),
              }}
            />
          </ThemeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it("shows the live banner's guidance, not the provider's raw text", () => {
    renderFailed({ terminalErrorCode: "credits_used_up", terminalErrorProvider: "openai" });
    expect(screen.getByText("Rome credits used up")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Connect an AI/ }).getAttribute("href")).toBe(
      "/settings/general",
    );
    expect(screen.queryByText(/credit balance is 0/)).toBeNull();
  });

  it("leaves the raw error out of the trace line when a provider card explains it", () => {
    renderFailed(
      { terminalError: "API Error: Request rejected (429) · Claude usage limit reached" },
      [],
      [
        {
          id: "card",
          sessionId: "s-1",
          turnId: "turn-failed",
          role: "assistant",
          content: JSON.stringify([
            {
              type: "provider_failure",
              provider: "anthropic",
              reason: "quota",
              card: "wait",
              followsDefault: true,
              alternatives: ["openai"],
              chatId: "s-1",
            },
          ]),
          createdAt: "2026-06-13T00:00:02.000Z",
        },
      ],
    );
    expect(screen.queryByText(/Request rejected/)).toBeNull();
    expect(screen.getByText(/Claude quota used up/)).toBeTruthy();
  });

  it("puts the guidance in the row's body, below its one-line trace header", () => {
    renderFailed({ terminalErrorCode: "credits_used_up" });
    const header = screen.getByRole("button", { name: /Error/ }).closest(".h-5");
    expect(header).not.toBeNull();
    expect(header?.contains(screen.getByText("Rome credits used up"))).toBe(false);
  });

  it("shows the guidance once for a turn whose error is stored as its own message", () => {
    renderFailed(
      {
        terminalError: "Claude is not signed in",
        terminalErrorCode: "model_provider_unavailable",
        terminalErrorProvider: "anthropic",
        terminalErrorReason: "not_logged_in",
      },
      [
        {
          id: "a-failed",
          sessionId: "s-1",
          turnId: "turn-failed",
          role: "assistant",
          content: JSON.stringify([
            {
              type: "error",
              error: "Claude is not signed in",
              code: "model_provider_unavailable",
              provider: "anthropic",
              reason: "not_logged_in",
            },
          ]),
          createdAt: "2026-06-13T00:00:00.000Z",
        },
      ],
    );
    expect(screen.getAllByText("Claude is not signed in")).toHaveLength(1);
  });

  it("keeps the raw text for an error with no guidance, or from an older server", () => {
    renderFailed({});
    expect(screen.getByText("Error: 402 Payment Required: credit balance is 0")).toBeTruthy();
    expect(screen.queryByText("Rome credits used up")).toBeNull();
  });
});
