// @rstest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { ChatMessage } from "@/lib/chat-types";
import { resetVoiceCallForTests, startCall } from "@/lib/voice-conversation/call";
import { useSpokenReply } from "./use-spoken-reply";

// The conversation itself: the test plays Rome.
const rome = rs.hoisted(() => ({
  handlers: null as null | {
    onState(state: string): void;
    onEnded(reason: string | null, unsent: string): void;
    onCaption?(text: string, own: boolean): void;
    onPlayed?(ended: boolean): void;
  },
}));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (_chat: unknown, handlers: typeof rome.handlers) => {
    rome.handlers = handlers;
    return { end: () => handlers?.onEnded(null, ""), setMuted: () => {} };
  },
}));

afterEach(() => {
  cleanup();
  resetVoiceCallForTests();
});

const message = (id: string, role: "user" | "assistant", text: string): ChatMessage => ({
  id,
  sessionId: "chat",
  turnId: "t",
  role,
  content: JSON.stringify([{ type: "text", content: text }]),
  createdAt: "2026-12-24T10:00:00Z",
});

function setup() {
  const before = [message("old", "assistant", "Hello."), message("ask", "user", "When?")];
  const view = renderHook(({ messages }) => useSpokenReply("chat", messages), {
    initialProps: { messages: before },
  });
  act(() => startCall({}, "chat"));
  act(() => rome.handlers?.onState("listening"));
  let all = before;
  return {
    ids: () => view.result.current.messages.map((m) => m.id),
    spoken: () => view.result.current.spoken,
    voiced: () => [...view.result.current.voiced],
    store: (...added: ChatMessage[]) => {
      all = [...all, ...added];
      view.rerender({ messages: all });
    },
    state: (state: string) => act(() => rome.handlers?.onState(state)),
    say: (text: string, own = false) => act(() => rome.handlers?.onCaption?.(text, own)),
    played: (ended: boolean) => act(() => rome.handlers?.onPlayed?.(ended)),
  };
}

describe("the reply on a voice conversation", () => {
  it("shows a stored message sentence by sentence, then itself once it has played", () => {
    const c = setup();
    c.state("thinking");
    c.store(message("a", "assistant", "**At nine.** Shall I book it?"));
    expect(c.ids()).toEqual(["old", "ask"]);
    expect(c.spoken()).toBe("");
    c.state("speaking");
    c.say("At nine.");
    expect(c.spoken()).toBe("At nine.");
    c.say("Shall I book it?");
    expect(c.spoken()).toBe("At nine. Shall I book it?");
    // Rome listens, but the audio still plays here.
    c.state("listening");
    expect(c.ids()).toEqual(["old", "ask"]);
    c.played(true);
    expect(c.ids()).toEqual(["old", "ask", "a"]);
    expect(c.spoken()).toBe("");
    expect(c.voiced()).toEqual(["a"]);
  });

  it("keeps what was said until its message is stored, and starts anew for the next message", () => {
    const c = setup();
    c.state("thinking");
    c.state("speaking");
    c.say("我先看一下日历。");
    c.state("thinking");
    c.played(false);
    // Spoken as it was written: nothing is stored yet to take its place.
    expect(c.spoken()).toBe("我先看一下日历。");
    c.store(message("a", "assistant", "我先看一下日历。"));
    c.played(false);
    expect(c.ids()).toEqual(["old", "ask", "a"]);
    expect(c.spoken()).toBe("");

    c.state("speaking");
    c.say("周五下午");
    c.say("有空。");
    expect(c.spoken()).toBe("周五下午有空。");
  });

  it("does not repeat a message on the page already, and leaves out Rome's own lines", () => {
    const c = setup();
    // The answer to a typed message shows at once, and is read out after.
    c.store(message("a", "assistant", "It is *done*."));
    expect(c.ids()).toEqual(["old", "ask", "a"]);
    c.state("speaking");
    c.say("It is done.");
    c.say("Are you still there?", true);
    expect(c.spoken()).toBe("");
  });

  it("shows every message once the call ends", () => {
    const c = setup();
    c.state("thinking");
    c.store(message("a", "assistant", "At nine."));
    act(() => rome.handlers?.onEnded("connection-lost", ""));
    expect(c.ids()).toEqual(["old", "ask", "a"]);
  });
});
