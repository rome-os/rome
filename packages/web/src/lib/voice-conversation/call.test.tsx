// @rstest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { loadChatDraft } from "@/lib/chat-draft-storage";
import {
  attachCallField,
  endCallIn,
  resetVoiceCallForTests,
  startCall,
  useVoiceCallSelect,
} from "./call";

const conversation = rs.hoisted(() => ({
  ended: 0,
  unsent: "",
  handlers: null as null | {
    onEnded(reason: string | null, unsent: string): void;
    onTurn?(text: string, inputId: string): void;
    onHeard?(text: string): void;
  },
}));
rs.mock("./conversation", () => ({
  startVoiceConversation: (_chat: unknown, handlers: typeof conversation.handlers) => {
    conversation.handlers = handlers;
    return {
      end: () => {
        conversation.ended += 1;
        handlers?.onEnded(null, conversation.unsent);
      },
      setMuted: () => {},
      micLevel: () => 0,
      replyLevel: () => 0,
    };
  },
}));

afterEach(() => {
  cleanup();
  resetVoiceCallForTests();
  conversation.ended = 0;
  conversation.unsent = "";
  conversation.handlers = null;
  localStorage.clear();
});

describe("the page's voice conversation", () => {
  it("runs one at a time", () => {
    startCall({}, "topic-1");
    startCall({}, "topic-2");
    endCallIn("topic-2");
    expect(conversation.ended).toBe(0);
    endCallIn("topic-1");
    expect(conversation.ended).toBe(1);
  });

  it("hands turns to the field of its chat only", () => {
    const turns: string[] = [];
    attachCallField({ token: {}, chatId: "topic-2", onTurn: () => turns.push("topic-2") });
    startCall({}, "topic-1");
    conversation.handlers?.onTurn?.("hi", "spoken-1");
    expect(turns).toEqual([]);
    attachCallField({ token: {}, chatId: "topic-1", onTurn: () => turns.push("topic-1") });
    conversation.handlers?.onTurn?.("hi", "spoken-2");
    expect(turns).toEqual(["topic-1"]);
  });

  it("keeps the words it ended with in its chat's draft while that chat is away", () => {
    startCall({}, "topic-1");
    conversation.unsent = "remind me at seven";
    endCallIn("topic-1");
    expect(loadChatDraft("topic-1")?.text).toBe("remind me at seven");
  });

  it("renders a picker of one value again only when that value changes", () => {
    let renders = 0;
    function Running() {
      renders += 1;
      return <p>{String(useVoiceCallSelect((call) => call.active))}</p>;
    }
    render(<Running />);
    expect(renders).toBe(1);
    act(() => startCall({}, "topic-1"));
    expect(renders).toBe(2);
    // Words Rome hears change nothing it shows.
    act(() => conversation.handlers?.onHeard?.("Book a"));
    act(() => conversation.handlers?.onHeard?.("Book a table"));
    expect(renders).toBe(2);
  });
});
