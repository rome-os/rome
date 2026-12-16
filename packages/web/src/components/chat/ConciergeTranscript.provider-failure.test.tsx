// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter } from "react-router-dom";
import "@/i18n";

rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({
    data: { kind: "guardian", userId: "seat", displayName: null, avatarUrl: null },
  }),
}));

import { type AgentIdentity, buildRows } from "./chat-view";
import { ConciergeTranscript } from "./ConciergeTranscript";
import type { BlockActions, LivePreview } from "./MessageList";
import { EMPTY_LIVE_TEXT } from "@/hooks/live-text";
import { ThemeProvider } from "@/hooks/use-theme";
import type { ChatMessage } from "@/lib/chat-types";

beforeEach(() => {
  rs.stubGlobal(
    "matchMedia",
    rs.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: rs.fn(),
      removeEventListener: rs.fn(),
    })),
  );
  rs.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>(() => {}));
});
afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
  rs.restoreAllMocks();
});

const IDENTITY: AgentIdentity = { name: "Concierge", iconUrl: null };
const live: LivePreview = {
  isStreaming: false,
  runningTurnId: null,
  snapshot: null,
  textStore: EMPTY_LIVE_TEXT,
  identity: IDENTITY,
};
const actions: BlockActions = {
  onApprovalResolved: () => {},
  onSubmitAppComponent: () => {},
  onDismissAppComponent: () => {},
  interactionResults: new Map(),
};

const ERROR = {
  type: "error",
  error: "Selected model provider is unavailable: Claude has reached its usage limit",
  code: "model_provider_unavailable",
  provider: "anthropic",
  reason: "quota_exhausted",
};
const CARD = {
  type: "provider_failure",
  provider: "anthropic",
  reason: "quota",
  followsDefault: true,
  alternatives: ["openai"],
  chatId: "topic",
  card: "wait",
};

// A turn the model resolver refused: the guardian's message, and Rome's
// message with the error and, when the chat shows one, the card beside it.
function refused(parts: unknown[]): ChatMessage[] {
  return [
    {
      id: "u1",
      sessionId: "topic",
      turnId: "t1",
      role: "user",
      content: JSON.stringify([{ type: "text", content: "look at this" }]),
      createdAt: "2026-12-15T18:23:00.000Z",
    },
    {
      id: "a1",
      sessionId: "topic",
      turnId: "t1",
      role: "assistant",
      content: JSON.stringify(parts),
      createdAt: "2026-12-15T18:23:01.000Z",
    },
  ];
}

function transcript(list: ChatMessage[]) {
  const rows = buildRows(list, new Map(), IDENTITY, { runningTurnId: null, isStreaming: false });
  return (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ThemeProvider>
          <ConciergeTranscript rows={rows} live={live} actions={actions} contentRef={() => {}} />
        </ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("a refused turn in the Concierge transcript", () => {
  it("shows the provider failure card in place of the error written beside it", () => {
    const { container } = render(transcript(refused([ERROR, CARD])));

    expect(container.querySelector("[data-provider-failure]")).not.toBeNull();
    expect(container.textContent).not.toContain("Claude usage limit reached");
  });

  it("still shows the error when no card was written beside it", () => {
    const { container } = render(transcript(refused([ERROR])));

    expect(container.querySelector("[data-provider-failure]")).toBeNull();
    expect(container.textContent).toContain("Claude usage limit reached");
  });
});
