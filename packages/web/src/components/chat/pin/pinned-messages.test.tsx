// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import "@/i18n";
import { ConciergeMessageMeta } from "@/components/chat/ConciergeMessageMeta";
import { TurnActions } from "@/components/chat/TurnActions";
import { ThemeProvider } from "@/hooks/use-theme";
import { PinnedMessageTab } from "./PinnedMessageTab";
import {
  clearAllPinnedMessages,
  clearPinnedMessages,
  MAX_PINNED_MESSAGES,
  pinnedMessagesKey,
  readPinnedMessages,
} from "@/lib/pinned-message-storage";
import {
  PinnedMessagesProvider,
  usePinnedMessagesState,
  type PinnedMessages,
} from "./pinned-messages";

rs.mock("@/components/chat/TurnFeedbackButtons", () => ({ TurnFeedbackButtons: () => null }));
rs.mock("@/components/chat/TurnBranchButton", () => ({ TurnBranchButton: () => null }));

const source = (messageId: string, text: string, sessionId = "chat-1") => ({
  messageId,
  sessionId,
  author: "agent" as const,
  text,
});

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  rs.clearAllMocks();
});

describe("pinned messages", () => {
  it("pins and unpins a message, keeping a copy of its text in this browser", () => {
    const { result } = renderHook(() => usePinnedMessagesState("chat-1"));
    act(() => result.current?.toggle(source("m-1", "1. Open Settings\n2. Turn on voice")));
    expect(result.current?.isPinned(source("m-1", "1. Open Settings\n2. Turn on voice"))).toBe(
      true,
    );
    expect(readPinnedMessages("chat-1")).toMatchObject([
      { messageId: "m-1", text: "1. Open Settings\n2. Turn on voice", author: "agent" },
    ]);
    act(() => result.current?.toggle(source("m-1", "1. Open Settings\n2. Turn on voice")));
    expect(result.current?.pins).toEqual([]);
    expect(window.localStorage.getItem(pinnedMessagesKey("chat-1"))).toBeNull();
  });

  it("keeps each chat's pins apart and drops the oldest past the limit", () => {
    const { result } = renderHook(() => usePinnedMessagesState("chat-1"));
    act(() => {
      for (let n = 0; n <= MAX_PINNED_MESSAGES; n++)
        result.current?.toggle(source(`m-${n}`, `Step ${n}`));
    });
    expect(result.current?.pins).toHaveLength(MAX_PINNED_MESSAGES);
    expect(result.current?.isPinned(source("m-0", "Step 0"))).toBe(false);
    expect(readPinnedMessages("chat-2")).toEqual([]);
  });

  it("forgets a deleted chat's pins, and every chat's on logging out", () => {
    const pin = [{ messageId: "m-1", text: "Hi", author: "agent", pinnedAt: "x" }];
    for (const chat of ["chat-1", "chat-2"]) {
      window.localStorage.setItem(pinnedMessagesKey(chat), JSON.stringify(pin));
    }
    window.localStorage.setItem("rome.lang", "en");
    clearPinnedMessages("chat-1");
    expect(readPinnedMessages("chat-1")).toEqual([]);
    expect(readPinnedMessages("chat-2")).toHaveLength(1);
    clearAllPinnedMessages();
    expect(readPinnedMessages("chat-2")).toEqual([]);
    expect(window.localStorage.getItem("rome.lang")).toBe("en");
  });

  it("reads past malformed storage", () => {
    window.localStorage.setItem(
      pinnedMessagesKey("chat-1"),
      JSON.stringify([
        { messageId: 3 },
        { messageId: "m-1", text: "Hi", author: "agent", pinnedAt: "x" },
      ]),
    );
    expect(readPinnedMessages("chat-1").map((pin) => pin.messageId)).toEqual(["m-1"]);
    window.localStorage.setItem(pinnedMessagesKey("chat-1"), "not json");
    expect(readPinnedMessages("chat-1")).toEqual([]);
  });
});

function Harness({ children }: { children: (pins: PinnedMessages) => ReactNode }) {
  const pins = usePinnedMessagesState("chat-1");
  return pins ? (
    <PinnedMessagesProvider value={pins}>{children(pins)}</PinnedMessagesProvider>
  ) : null;
}

describe("Pin on a message", () => {
  it("pins from a Concierge bubble and a common chat's answer, and only messages of the open chat", () => {
    render(
      <Harness>
        {() => (
          <>
            <ConciergeMessageMeta
              copyText="Day one"
              createdAt=""
              feedbackTurn={null}
              reply={source("m-1", "Day one")}
            />
            <TurnActions
              copyText="Day two"
              feedbackTurn={null}
              showBranch={false}
              reply={source("m-2", "Day two")}
            />
            <TurnActions
              copyText="Elsewhere"
              feedbackTurn={null}
              showBranch={false}
              reply={source("m-3", "Elsewhere", "subagent-1")}
            />
          </>
        )}
      </Harness>,
    );
    const pins = screen.getAllByRole("button", { name: "Pin to top" });
    expect(pins).toHaveLength(2);
    fireEvent.click(pins[0] as HTMLElement);
    expect(screen.getAllByRole("button", { name: "Unpin" })).toHaveLength(1);
    expect(readPinnedMessages("chat-1").map((pin) => pin.messageId)).toEqual(["m-1"]);
  });

  it("closes the touch row it sits in once it pins", () => {
    const onAct = rs.fn();
    render(
      <Harness>
        {() => (
          <ConciergeMessageMeta
            copyText="Day one"
            createdAt=""
            feedbackTurn={null}
            reply={source("m-1", "Day one")}
            onAct={onAct}
          />
        )}
      </Harness>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pin to top" }));
    expect(onAct).toHaveBeenCalledOnce();
  });

  it("pins one bubble of a Concierge message, not its siblings", () => {
    render(
      <Harness>
        {() => (
          <>
            <ConciergeMessageMeta
              copyText="Sunny"
              createdAt=""
              feedbackTurn={null}
              reply={{ ...source("m-1", "Sunny"), ownBubble: true }}
            />
            <ConciergeMessageMeta
              copyText="Steps"
              createdAt=""
              feedbackTurn={null}
              reply={{ ...source("m-1", "1. Open Settings"), ownBubble: true }}
            />
          </>
        )}
      </Harness>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Pin to top" })[1] as HTMLElement);
    expect(screen.getAllByRole("button", { name: "Unpin" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Pin to top" })).toHaveLength(1);
    expect(readPinnedMessages("chat-1").map((pin) => pin.text)).toEqual(["1. Open Settings"]);
  });

  it("offers nothing where the chat takes no pins", () => {
    render(
      <TurnActions
        copyText="Day one"
        feedbackTurn={null}
        showBranch={false}
        reply={source("m-1", "Day one")}
      />,
    );
    expect(screen.queryByRole("button", { name: "Pin to top" })).toBeNull();
  });
});

describe("the pinned tab", () => {
  const renderBar = (onJump = rs.fn()) => {
    const view = render(
      <ThemeProvider>
        <Harness>{(pins) => <PinnedMessageTab pinned={pins} onJump={onJump} />}</Harness>
      </ThemeProvider>,
    );
    return { ...view, onJump };
  };

  it("shows nothing until a message is pinned", () => {
    renderBar();
    expect(screen.queryByRole("region", { name: "Pinned messages" })).toBeNull();
  });

  it("shows the newest pin's first line, steps between pins, and unpins the one shown", () => {
    window.localStorage.setItem(
      pinnedMessagesKey("chat-1"),
      JSON.stringify([
        {
          messageId: "m-1",
          text: "## Steps\n\n1. **Open** Settings",
          author: "agent",
          pinnedAt: "a",
        },
        { messageId: "m-2", text: "Run the build", author: "guardian", pinnedAt: "b" },
      ]),
    );
    renderBar();
    const bar = screen.getByRole("region", { name: "Pinned messages" });
    expect(bar.textContent).toContain("2/2");
    expect(bar.textContent).toContain("Run the build");
    fireEvent.click(screen.getByRole("button", { name: "Next pinned message" }));
    expect(bar.textContent).toContain("1/2");
    expect(bar.textContent).toContain("Steps");
    fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
    expect(readPinnedMessages("chat-1").map((pin) => pin.messageId)).toEqual(["m-2"]);
    expect(bar.textContent).not.toContain("2/2");
    expect(bar.textContent).toContain("Run the build");
  });

  it("shows a new pin at once, also when it pushes out the oldest at the limit", () => {
    const full = Array.from({ length: MAX_PINNED_MESSAGES }, (_, n) => ({
      messageId: `m-${n}`,
      text: `Step ${n}`,
      author: "agent",
      pinnedAt: `2026-12-01T00:00:0${n}.000Z`,
    }));
    window.localStorage.setItem(pinnedMessagesKey("chat-1"), JSON.stringify(full));
    let pins: PinnedMessages | null = null;
    render(
      <ThemeProvider>
        <Harness>
          {(state) => {
            pins = state;
            return <PinnedMessageTab pinned={state} onJump={rs.fn()} />;
          }}
        </Harness>
      </ThemeProvider>,
    );
    const bar = screen.getByRole("region", { name: "Pinned messages" });
    fireEvent.click(screen.getByRole("button", { name: "Next pinned message" }));
    expect(bar.textContent).toContain("Step 0");
    act(() => (pins as PinnedMessages | null)?.toggle(source("m-new", "Step new")));
    expect(bar.textContent).toContain(`${MAX_PINNED_MESSAGES}/${MAX_PINNED_MESSAGES}`);
    expect(bar.textContent).toContain("Step new");
  });

  it("opens the whole message in place, and goes to it from the line", () => {
    window.localStorage.setItem(
      pinnedMessagesKey("chat-1"),
      JSON.stringify([
        {
          messageId: "m-1",
          text: "Do these:\n\n1. Open Settings\n2. Turn on voice",
          author: "agent",
          pinnedAt: "a",
        },
      ]),
    );
    const { onJump } = renderBar();
    const line = screen.getByRole("button", { expanded: false });
    expect(screen.queryByText("Turn on voice")).toBeNull();
    expect(screen.queryByRole("button", { name: "Go to message" })).toBeNull();
    fireEvent.click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Turn on voice")).toBeTruthy();
    fireEvent.click(line);
    expect(screen.queryByText("Turn on voice")).toBeNull();
    fireEvent.click(line);
    fireEvent.click(screen.getByRole("button", { name: "Go to message" }));
    expect(onJump).toHaveBeenCalledWith("m-1");
    expect(screen.queryByText("Turn on voice")).toBeNull();
  });
});
