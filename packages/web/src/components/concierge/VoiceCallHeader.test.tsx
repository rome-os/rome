// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import {
  attachCallField,
  resetVoiceCallForTests,
  startCall,
  useVoiceCallSelect,
} from "@/lib/voice-conversation/call";
import { ConciergeHeaderStatus } from "./ConciergeHeaderStatus";

const conversation = rs.hoisted(() => ({
  muted: [] as boolean[],
  ended: 0,
  handlers: null as null | {
    onState(state: string): void;
    onEnded(reason: string | null, unsent: string): void;
    onReconnecting?(reconnecting: boolean): void;
  },
}));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (_chat: unknown, handlers: typeof conversation.handlers) => {
    conversation.handlers = handlers;
    return {
      end: () => {
        conversation.ended += 1;
        handlers?.onEnded(null, "");
      },
      setMuted: (muted: boolean) => conversation.muted.push(muted),
    };
  },
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  resetVoiceCallForTests();
  conversation.muted = [];
  conversation.ended = 0;
});

/** The header as the chat of the call shows it. */
function Header() {
  const call = useVoiceCallSelect((c) => (c.active ? (c.folded ? "folded" : "open") : undefined));
  return <ConciergeHeaderStatus name="Milo" call={call} />;
}

function renderCall() {
  const token = {};
  attachCallField({ token, chatId: "concierge" });
  const view = render(<Header />);
  act(() => startCall(token, "concierge"));
  return view;
}

const card = () => document.querySelector("[data-voice-call-card]");
const status = () => screen.getByRole("status").textContent;

describe("the voice conversation in the chat's header", () => {
  it("is a card with the agent, the call's time, mute and end", () => {
    renderCall();
    expect(card()?.textContent).toContain("Milo");
    // Rome has not picked up.
    expect(status()).toBe("Connecting");
    expect(document.querySelector("[data-voice-call-time]")).toBeNull();

    act(() => conversation.handlers?.onState("listening"));
    expect(status()).toBe("");
    expect(document.querySelector("[data-voice-call-time]")?.textContent).toBe("0:00");

    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(conversation.muted).toEqual([true]);
    expect(screen.getByRole("button", { name: "Unmute" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
    expect(card()).toBeNull();
  });

  it("folds into the badge, whose clock takes the name's place, and opens again", () => {
    renderCall();
    act(() => conversation.handlers?.onState("listening"));
    fireEvent.click(screen.getByRole("button", { name: "Fold the call" }));
    expect(card()).toBeNull();
    const tag = document.querySelector("[data-concierge-header-name]");
    expect(tag?.textContent).toBe("0:00");
    fireEvent.click(screen.getByRole("button", { name: "Show the call" }));
    expect(card()).toBeTruthy();
  });

  it("shows the same mascot whatever the call does", () => {
    renderCall();
    const figure = () => document.querySelector(".voice-call-figure")?.outerHTML;
    const before = figure();
    expect(before).toContain("rome-mascot-eyes");
    for (const state of ["listening", "thinking", "speaking"]) {
      act(() => conversation.handlers?.onState(state));
      expect(figure()).toBe(before);
    }
    act(() => conversation.handlers?.onReconnecting?.(true));
    expect(figure()).toBe(before);
  });

  it("says it calls again, and goes on with the same clock", () => {
    renderCall();
    const now = rs.spyOn(Date, "now");
    const at = Date.now();
    now.mockReturnValue(at);
    act(() => conversation.handlers?.onState("listening"));
    act(() => conversation.handlers?.onReconnecting?.(true));
    expect(status()).toBe("Reconnecting");
    now.mockReturnValue(at + 65_000);
    act(() => conversation.handlers?.onReconnecting?.(false));
    act(() => conversation.handlers?.onState("listening"));
    expect(status()).toBe("");
    expect(document.querySelector("[data-voice-call-time]")?.textContent).toBe("1:05");
    now.mockRestore();
  });
});
