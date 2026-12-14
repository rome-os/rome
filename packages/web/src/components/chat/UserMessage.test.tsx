// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ThemeProvider } from "@/hooks/use-theme";
import type { ChatMessage } from "@/lib/chat-types";
import { formatMessageTimestamp } from "@/lib/message-timestamp";
import { UserMessage } from "./UserMessage";
import enChat from "@/i18n/locales/en/chat.json";
import { ReplyDraftProvider, type ReplyDraft } from "./reply/reply-draft";
import { TaskChatContext } from "./task-chat";

const viewer = rs.hoisted(() => ({
  current: { kind: "guardian", userId: "seat", displayName: "Ray", avatarUrl: null } as
    | { kind: "guardian"; userId: string; displayName: string | null; avatarUrl: string | null }
    | { kind: "visitor"; accountId: string; email: string; avatarUrl: string | null },
}));

rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({ data: viewer.current }),
}));

rs.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { name: string }) =>
      key === "senderOnBehalf" ? enChat.senderOnBehalf.replace("{{name}}", values!.name) : key,
  }),
}));

afterEach(() => cleanup());

const message: ChatMessage = {
  id: "input-1",
  sessionId: "session-1",
  role: "user",
  content: "Also include pseudocode.",
  createdAt: "2026-08-28T00:00:00.000Z",
};

function userMessage(inputState?: ChatMessage["inputState"]) {
  return (
    <ThemeProvider>
      <UserMessage msg={{ ...message, inputState }} />
    </ThemeProvider>
  );
}

describe("UserMessage input state", () => {
  it.each([
    "queued",
    "submitted",
    "accepted",
  ] as const)("breathes a normal bubble for %s without a status line", (state) => {
    render(userMessage(state));

    const bubble = screen.getByTitle(`inputState.${state}`);
    expect(bubble.getAttribute("aria-busy")).toBe("true");
    expect(bubble.textContent).toBe(message.content);
    expect(screen.getByRole("status").textContent).toBe(`inputState.${state}`);
  });

  it("restores the same bubble when the provider consumes the input", () => {
    const { rerender } = render(userMessage("queued"));
    const bubble = screen.getByTitle("inputState.queued");

    for (const state of ["submitted", "accepted"] as const) {
      rerender(userMessage(state));
      expect(screen.getByTitle(`inputState.${state}`)).toBe(bubble);
      expect(bubble.getAttribute("aria-busy")).toBe("true");
    }
    rerender(userMessage("consumed"));

    expect(bubble.isConnected).toBe(true);
    expect(bubble.hasAttribute("title")).toBe(false);
    expect(bubble.hasAttribute("aria-busy")).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it.each([
    "failed",
    "unknown",
    "cancelled",
  ] as const)("keeps %s distinct from pending delivery", (state) => {
    render(userMessage(state));

    const bubble = screen.getByTitle(`inputState.${state}`);
    expect(bubble.hasAttribute("aria-busy")).toBe(false);
    expect(bubble.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe(`inputState.${state}`);
  });

  it.each([
    undefined,
    null,
    "consumed",
  ] as const)("leaves a normal bubble for input state %s", (state) => {
    const { container } = render(userMessage(state));

    expect(screen.getByText(message.content)).toBeTruthy();
    expect(container.querySelector(".bg-primary")).not.toBeNull();
    expect(container.querySelector(".border-dashed")).toBeNull();
    expect(container.querySelector(".rome-bubble-pending")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("copies only the message, not its delivery status", async () => {
    const writeText = rs.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(userMessage("submitted"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "message.copy" }));
    });

    expect(writeText).toHaveBeenCalledWith(message.content);
  });

  it("does not add a status-only bubble for a structured input without text", () => {
    const { container } = render(
      <UserMessage
        msg={{
          ...message,
          content: JSON.stringify([{ type: "interaction_result", toolUseId: "tool-1" }]),
          inputState: "queued",
        }}
      />,
    );

    expect(container.textContent).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("UserMessage sender", () => {
  const ada = {
    kind: "visitor",
    accountId: "acct-ada",
    name: "ada@example.com",
    avatarUrl: null,
  } as const;
  const withSender = (sender: ChatMessage["sender"]) => (
    <ThemeProvider>
      <UserMessage msg={{ ...message, sender }} />
    </ThemeProvider>
  );
  const side = (container: HTMLElement) =>
    container.querySelector('[data-slot="avatar"]')?.closest(".justify-end") ? "right" : "left";

  afterEach(() => {
    viewer.current = { kind: "guardian", userId: "seat", displayName: "Ray", avatarUrl: null };
  });

  it("puts the signed-in person's own message on the right with their avatar", () => {
    const { container } = render(withSender({ kind: "guardian", name: "Ray", avatarUrl: null }));

    expect(screen.getByTitle("Ray").textContent).toBe("R");
    expect(side(container)).toBe("right");
  });

  it("puts someone else's message on the left under their name", () => {
    const { container } = render(withSender(ada));

    expect(screen.getByTitle("ada@example.com").textContent).toBe("A");
    expect(screen.getByText("ada@example.com", { selector: "span" })).toBeTruthy();
    expect(side(container)).toBe("left");
  });

  it("puts the Concierge's message in a task chat on the owner's side, under its name and mascot", () => {
    const concierge = {
      kind: "automated",
      sourceType: "agent",
      name: "Flint",
      iconUrl: null,
    } as const;
    const { container } = render(
      <ThemeProvider>
        <TaskChatContext.Provider value={true}>
          <UserMessage msg={{ ...message, sender: concierge }} />
        </TaskChatContext.Provider>
      </ThemeProvider>,
    );
    expect(container.querySelector("[data-concierge-message]")).toBeTruthy();
    expect(side(container)).toBe("right");
    expect(screen.getByText("Flint", { selector: "span" })).toBeTruthy();
    expect(container.querySelector(".rome-mascot")).toBeTruthy();
    // Not the Automated label of another agent, nor the owner's own bubble tone.
    expect(screen.queryByText("senderAutomated")).toBeNull();
    cleanup();

    // The same agent elsewhere is any other agent: on the left, marked automated.
    const elsewhere = render(withSender(concierge));
    expect(elsewhere.container.querySelector("[data-concierge-message]")).toBeNull();
    expect(side(elsewhere.container)).toBe("left");
    expect(screen.getByText("senderAutomated")).toBeTruthy();
  });

  it("tells a visitor's own message from another visitor's by account", () => {
    viewer.current = {
      kind: "visitor",
      accountId: "acct-ada",
      email: "ada@example.com",
      avatarUrl: null,
    };
    const own = render(withSender(ada));
    expect(side(own.container)).toBe("right");
    own.unmount();

    const guardian = render(withSender({ kind: "guardian", name: "Ray", avatarUrl: null }));
    expect(side(guardian.container)).toBe("left");
  });

  it.each([
    "Rome",
    "Concierge",
    "Daily Report",
  ])("shows %s acting for the guardian with an always-visible badge", (name) => {
    for (const identity of [
      { kind: "guardian", userId: "seat", displayName: "Ray", avatarUrl: null },
      { kind: "visitor", accountId: "acct-ada", email: "ada@example.com", avatarUrl: null },
    ] as const) {
      viewer.current = identity;
      const { container, unmount } = render(
        withSender({
          kind: "automated",
          sourceType: name === "Daily Report" ? "app" : "agent",
          name,
          iconUrl: "/source.svg",
          onBehalfOf: { kind: "guardian", name: "Ray", avatarUrl: null },
        }),
      );
      expect(side(container)).toBe(identity.kind === "guardian" ? "right" : "left");
      expect(!!container.querySelector(".bg-primary")).toBe(identity.kind === "guardian");
      expect(screen.getByTitle("Ray")).toBeTruthy();
      expect(container.querySelector('[data-slot="avatar"]')?.className).not.toContain("rounded-8");
      const badge = screen.getByText(`Sent by ${name}`);
      expect(badge.closest(".bg-primary")).toBeNull();
      expect(badge.closest('[class*="opacity-0"]')).toBeNull();
      expect(badge.className).toContain("truncate");
      expect(badge.className).toContain("text-muted-foreground");
      expect(screen.queryByText("senderAutomated")).toBeNull();
      if (identity.kind === "visitor")
        expect(screen.getByText("Ray", { selector: "span" })).toBeTruthy();
      unmount();
    }
  });

  it("reloads an automation when its on-behalf identity changes", () => {
    const sender = {
      kind: "automated" as const,
      sourceType: "agent" as const,
      name: "Rome",
      iconUrl: null,
    };
    const { container, rerender } = render(withSender(sender));
    expect(side(container)).toBe("left");
    rerender(
      withSender({ ...sender, onBehalfOf: { kind: "guardian", name: "Ray", avatarUrl: null } }),
    );
    expect(side(container)).toBe("right");
    expect(screen.getByText("Sent by Rome")).toBeTruthy();
    rerender(
      withSender({ ...sender, onBehalfOf: { kind: "guardian", name: "Renamed", avatarUrl: null } }),
    );
    expect(screen.getByTitle("Renamed")).toBeTruthy();
  });

  it.each([
    [message.content, "Concierge"],
    ["ok", "Concierge"],
    ["ok", "An automation with a very long name that must truncate"],
  ])("keeps the own-message badge before the actions in one footer: %s / %s", (content, name) => {
    render(
      <ThemeProvider>
        <UserMessage
          msg={{
            ...message,
            content,
            sender: {
              kind: "automated",
              sourceType: "agent",
              name,
              iconUrl: null,
              onBehalfOf: { kind: "guardian", name: "Ray", avatarUrl: null },
            },
          }}
        />
      </ThemeProvider>,
    );

    const badge = screen.getByText(`Sent by ${name}`);
    const timestamp = screen.getByText(formatMessageTimestamp(message.createdAt)!);
    const actions = timestamp.parentElement!;
    const footer = badge.parentElement!;
    expect(badge.hasAttribute("data-automated-badge")).toBe(true);
    expect(actions.parentElement).toBe(footer);
    expect(footer.children[0]).toBe(badge);
    expect(footer.children[1]).toBe(actions);
    expect(actions.contains(screen.getByRole("button", { name: "message.copy" }))).toBe(true);
    expect(
      badge.closest('[class*="opacity-0"], [class~="hidden"], [class*=":hidden"], [hidden]'),
    ).toBeNull();
  });

  it("keeps the bubble, status, and actions as siblings when there is no badge", () => {
    const { container } = render(withSender({ kind: "guardian", name: "Ray", avatarUrl: null }));

    const status = screen.getByRole("status");
    const bubble = status.previousElementSibling!;
    const timestamp = screen.getByText(formatMessageTimestamp(message.createdAt)!);
    const actions = timestamp.parentElement!;
    expect(container.querySelector("[data-automated-badge]")).toBeNull();
    expect(bubble.contains(screen.getByText(message.content))).toBe(true);
    expect(status.nextElementSibling).toBe(actions);
    expect(actions.parentElement).toBe(bubble.parentElement);
    expect(actions.contains(screen.getByRole("button", { name: "message.copy" }))).toBe(true);
  });

  it.each([
    "agent",
    "app",
    "routine",
    null,
  ] as const)("shows automated %s on the left for every viewer", (sourceType) => {
    for (const identity of [
      { kind: "guardian", userId: "seat", displayName: "Ray", avatarUrl: null },
      { kind: "visitor", accountId: "acct-ada", email: "ada@example.com", avatarUrl: null },
    ] as const) {
      viewer.current = identity;
      const { container, unmount } = render(
        withSender({
          kind: "automated",
          sourceType,
          name: sourceType ? "Morning briefing" : null,
          iconUrl: null,
        }),
      );
      expect(side(container)).toBe("left");
      expect(container.querySelector(".bg-primary")).toBeNull();
      expect(container.querySelector('[data-slot="avatar"]')?.className).toContain("rounded-8");
      expect(screen.getByText("senderAutomated")).toBeTruthy();
      expect(screen.getByText(sourceType ? "Morning briefing" : "senderAutomation")).toBeTruthy();
      if (sourceType === "routine") expect(container.querySelector(".lucide-clock")).not.toBeNull();
      unmount();
    }
  });

  it("refreshes an automation's icon and kind when reloaded", () => {
    const { container, rerender } = render(
      withSender({ kind: "guardian", name: "Ray", avatarUrl: null }),
    );
    rerender(
      withSender({
        kind: "automated",
        sourceType: "app",
        name: "Ray",
        iconUrl: "/api/apps/review/icon",
      }),
    );
    expect(side(container)).toBe("left");
    expect(screen.getByText("senderAutomated")).toBeTruthy();
  });

  it("keeps a message that recorded no sender on the right, with no avatar", () => {
    const { container } = render(withSender(undefined));

    expect(container.querySelector('[data-slot="avatar"]')).toBeNull();
    expect(container.querySelector(".justify-end")).not.toBeNull();
  });

  it("follows a sender whose name changes on a later load", () => {
    const { rerender } = render(withSender({ kind: "guardian", name: null, avatarUrl: null }));
    rerender(withSender({ kind: "guardian", name: "Ray", avatarUrl: null }));

    expect(screen.getByTitle("Ray").textContent).toBe("R");
  });
});

describe("UserMessage reply", () => {
  const draft = (overrides: Partial<ReplyDraft> = {}): ReplyDraft => ({
    sessionId: "session-1",
    target: null,
    set: rs.fn(),
    clear: rs.fn(),
    dropReply: rs.fn(),
    restore: rs.fn(),
    jump: rs.fn(),
    ...overrides,
  });
  const inChat = (
    reply: ReplyDraft,
    inputState?: ChatMessage["inputState"],
    content = message.content,
  ) => (
    <ReplyDraftProvider value={reply}>
      <ThemeProvider>
        <UserMessage msg={{ ...message, content, inputState }} />
      </ThemeProvider>
    </ReplyDraftProvider>
  );

  it("replies to a message the agent has taken in", () => {
    const reply = draft();
    render(inChat(reply, "consumed"));

    fireEvent.click(screen.getByRole("button", { name: "reply.action" }));

    expect(reply.set).toHaveBeenCalledWith({
      messageId: "input-1",
      author: "guardian",
      preview: "Also include pseudocode.",
    });
  });

  it("draws a message of comments alone, with no Reply or Copy for its empty text", () => {
    const content = JSON.stringify([
      {
        type: "comment",
        note: "why so short?",
        quotes: [{ messageId: "a1", author: "agent", text: "nine to noon" }],
      },
    ]);
    render(inChat(draft(), "consumed", content));

    expect(screen.getByText("why so short?")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "reply.action" })).toBeNull();
    expect(screen.queryByRole("button", { name: "message.copy" })).toBeNull();
  });

  it.each([
    "queued",
    "submitted",
    "failed",
  ] as const)("offers no Reply on a message that is %s", (state) => {
    render(inChat(draft(), state));

    expect(screen.queryByRole("button", { name: "reply.action" })).toBeNull();
  });

  it.each([
    false,
    true,
  ])("replies to automation with its source name, on behalf: %s", (onBehalf) => {
    const reply = draft();
    render(
      <ReplyDraftProvider value={reply}>
        <ThemeProvider>
          <UserMessage
            msg={{
              ...message,
              sender: {
                kind: "automated",
                sourceType: "routine",
                name: "Morning briefing",
                iconUrl: null,
                ...(onBehalf
                  ? { onBehalfOf: { kind: "guardian" as const, name: "Ray", avatarUrl: null } }
                  : {}),
              },
            }}
          />
        </ThemeProvider>
      </ReplyDraftProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "reply.action" }));
    expect(reply.set).toHaveBeenCalledWith({
      messageId: "input-1",
      author: "automated",
      name: "Morning briefing",
      preview: message.content,
    });
  });

  it("shows the quote a reply carries, linked to the original", () => {
    const reply = draft();
    const content = JSON.stringify([
      { type: "reply_to", messageId: "a-9", author: "agent", text: "Use a heap." },
      { type: "text", content: "Also include pseudocode." },
    ]);
    render(inChat(reply, "consumed", content));

    fireEvent.click(screen.getByRole("button", { name: "reply.jump" }));

    expect(reply.jump).toHaveBeenCalledWith("a-9", "input-1");
    expect(screen.getByText("Use a heap.")).toBeTruthy();
    expect(screen.getByText("Also include pseudocode.")).toBeTruthy();
  });
});

describe("UserMessage with a pick", () => {
  const pick = "a".repeat(32);
  const other = "b".repeat(32);
  const content = [
    "Explain this",
    "",
    "```element_pick",
    `app: "Safari"`,
    `text: "The Team plan"`,
    "```",
    "",
    `- File 1: [shot.png](</api/assets/${other}.png>)`,
    `- File 2: [pick.png](</api/assets/${pick}.png>)`,
  ].join("\n");

  it("puts pick.png in the pick's card above the words, and the other files where they were", () => {
    const { container } = render(
      <ThemeProvider>
        <UserMessage msg={{ ...message, content }} />
      </ThemeProvider>,
    );
    const card = container.querySelector("[data-element-pick]")!;
    expect(card.querySelector("img")?.getAttribute("alt")).toBe("pick.png");
    const files = container.querySelector("[data-uploaded-pictures]")!;
    expect([...files.querySelectorAll("img")].map((img) => img.getAttribute("alt"))).toEqual([
      "shot.png",
    ]);
    const bubble = container.querySelector("[data-chat-bubble]")!;
    expect(bubble.textContent).toBe("Explain this");
    expect(card.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
