// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { attachCallField, resetVoiceCallForTests, startCall } from "@/lib/voice-conversation/call";
import { VoiceConversationReturnBar } from "./voice-conversation-return-bar";

const conversation = rs.hoisted(() => ({
  ended: 0,
  handlers: null as null | { onEnded(reason: string | null, unsent: string): void },
}));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (_chat: unknown, handlers: typeof conversation.handlers) => {
    conversation.handlers = handlers;
    return {
      end: () => {
        conversation.ended += 1;
        handlers?.onEnded(null, "");
      },
      setMuted: () => {},
      micLevel: () => 0,
      replyLevel: () => 0,
    };
  },
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  resetVoiceCallForTests();
  conversation.ended = 0;
  conversation.handlers = null;
});

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderBar() {
  const client = new QueryClient();
  return render(
    <MemoryRouter initialEntries={["/apps"]}>
      <QueryClientProvider client={client}>
        <VoiceConversationReturnBar />
        <Where />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("the line back to a voice conversation", () => {
  it("shows while no field of the conversation's chat is on the page, and goes back to it", () => {
    renderBar();
    expect(screen.queryByText("Voice conversation in progress")).toBeNull();

    const owner = {};
    let detach = () => {};
    act(() => {
      detach = attachCallField({ token: owner, chatId: "topic-1" });
      startCall(owner, "topic-1");
    });
    // Its chat is on the page: the chat's own field shows it.
    expect(screen.queryByText("Voice conversation in progress")).toBeNull();

    act(() => detach());
    expect(screen.getByText("Voice conversation in progress")).toBeTruthy();
    // Another chat's field on the page changes nothing.
    act(() => {
      attachCallField({ token: {}, chatId: "topic-2" });
    });
    expect(screen.getByText("Voice conversation in progress")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to the voice conversation" }));
    expect(screen.getByTestId("where").textContent).toBe("/chat/topic-1");
    expect(conversation.ended).toBe(0);
  });

  it("shows, with only its ×, while its chat's field is on the page but out of sight", () => {
    renderBar();
    const owner = {};
    let detach = () => {};
    act(() => {
      detach = attachCallField({ token: owner, chatId: "topic-1" });
      startCall(owner, "topic-1");
    });
    expect(screen.queryByText("Voice conversation in progress")).toBeNull();

    // Share mode or a pane hides the field: its chat is here, so nothing to go back to.
    act(() => {
      detach();
      detach = attachCallField({ token: owner, chatId: "topic-1", hidden: true });
    });
    expect(screen.getByText("Voice conversation in progress")).toBeTruthy();
    expect(screen.queryByText("Back")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
  });

  it("ends the conversation from its ×", () => {
    renderBar();
    act(() => startCall({}, "topic-1"));
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
    expect(screen.queryByText("Voice conversation in progress")).toBeNull();
  });

  it("offers only the × while a new topic chat's conversation is still making its chat", () => {
    renderBar();
    act(() => startCall({}, null, () => new Promise<string>(() => {})));
    expect(screen.getByText("Voice conversation in progress")).toBeTruthy();
    expect(screen.queryByText("Back")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Back to the voice conversation" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("goes when the conversation ends on its own", () => {
    renderBar();
    act(() => startCall({}, "topic-1"));
    act(() => conversation.handlers?.onEnded("connection-lost", ""));
    expect(screen.queryByText("Voice conversation in progress")).toBeNull();
  });
});
