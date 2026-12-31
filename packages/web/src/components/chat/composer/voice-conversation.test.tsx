// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { ReplyDraftHarness } from "../reply/reply-draft-harness";
import type { ChatComposerHandle, ChatComposerSnapshot } from "../ChatComposer";
import { endCall, resetVoiceCallForTests } from "@/lib/voice-conversation/call";
import { ConciergeComposer } from "./ConciergeComposer";

// The conversation itself: the test plays Rome.
const conversation = rs.hoisted(() => ({
  started: [] as Array<string | (() => Promise<string>)>,
  handlers: null as null | {
    onState(state: string): void;
    onEnded(reason: string | null, unsent: string): void;
    onHeard?(text: string): void;
    onCaption?(text: string, own: boolean): void;
    onPlayed?(ended: boolean): void;
    onTurn?(text: string, inputId: string): void;
  },
  muted: [] as boolean[],
  ended: 0,
  unsent: "",
}));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (
    chat: string | (() => Promise<string>),
    handlers: typeof conversation.handlers,
  ) => {
    conversation.started.push(chat);
    conversation.handlers = handlers;
    return {
      end: () => {
        conversation.ended += 1;
        handlers?.onEnded(null, conversation.unsent);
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
  // The conversation belongs to the page, so it outlives a test's fields.
  resetVoiceCallForTests();
  rs.restoreAllMocks();
  conversation.started = [];
  conversation.handlers = null;
  conversation.muted = [];
  conversation.ended = 0;
  conversation.unsent = "";
  // Drafts are saved per chat, and every test talks in the same one.
  localStorage.clear();
});

// The chat's header starts the call, through the field's handle.
let start = () => {};

function renderComposer(
  available: boolean,
  ref = createRef<ChatComposerHandle>(),
  chat: {
    chatId: string | null;
    startChat?: () => Promise<string>;
    onVoiceStart?: () => void;
    onVoiceHeard?: (text: string) => void;
    onVoiceTurn?: (text: string, inputId: string) => void;
    isStreaming?: boolean;
    onStop?: () => void;
    onSend?: (snapshot: ChatComposerSnapshot) => void;
  } = { chatId: "concierge" },
) {
  rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://rome.test").pathname;
    if (path === "/api/voice-conversation") return Response.json({ available });
    if (path === "/api/voice-input") return Response.json({ available: true, place: null });
    if (path === "/api/settings") return Response.json({});
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (props: typeof chat) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <ReplyDraftHarness>
          <ConciergeComposer ref={ref} {...props} onSend={props.onSend ?? (() => {})} />
        </ReplyDraftHarness>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree(chat));
  start = () => act(() => ref.current?.startVoiceConversation?.());
  return { ...view, rerender: (props: typeof chat) => view.rerender(tree(props)) };
}

// A tap on Send's place right after another, on what replaced it, is the
// second tap of a double tap and is dropped. A later tap is the guardian's.
function later() {
  const at = Date.now() + 1_000;
  rs.spyOn(Date, "now").mockReturnValue(at);
}

describe("voice conversation in the Concierge's message field", () => {
  it("starts in a new topic chat, which the conversation creates and stays in", async () => {
    const startChat = rs.fn(async () => "topic-1");
    const { rerender } = renderComposer(true, undefined, { chatId: null, startChat });
    await screen.findByRole("textbox");
    start();
    expect(conversation.started).toHaveLength(1);
    const makeChat = conversation.started[0];
    expect(typeof makeChat).toBe("function");
    await act(async () => {
      expect(await (makeChat as () => Promise<string>)()).toBe("topic-1");
    });
    expect(startChat).toHaveBeenCalledTimes(1);

    // The draft becomes the chat it created: the conversation carries on.
    rerender({ chatId: "topic-1", startChat });
    expect(conversation.ended).toBe(0);
  });

  it("keeps the conversation going in its chat while another chat shows a plain field", async () => {
    const sent: Array<[string, string | undefined]> = [];
    const heard: string[] = [];
    const turns: string[] = [];
    const chat = (chatId: string) => ({
      chatId,
      onVoiceHeard: (text: string) => heard.push(text),
      onVoiceTurn: (text: string) => turns.push(text),
      onSend: (snapshot: ChatComposerSnapshot) => sent.push([snapshot.text, snapshot.priority]),
    });
    const { rerender } = renderComposer(true, undefined, chat("concierge"));
    await screen.findByRole("textbox");
    start();

    // Another chat: the conversation goes on.
    rerender(chat("topic-2"));
    expect(conversation.ended).toBe(0);
    // No voice input: both would use the microphone.
    expect(screen.queryByRole("button", { name: "Start voice input" })).toBeNull();
    // Its words and turns stay out of this chat.
    act(() => conversation.handlers?.onHeard?.("Book a"));
    expect(heard.at(-1) ?? "").toBe("");
    act(() => conversation.handlers?.onTurn?.("Book a table", "spoken-1"));
    expect(turns).toEqual([]);
    // Typed words go as an ordinary message.
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    later();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sent).toEqual([["hi", undefined]]);

    // Back in its chat, the words not sent yet show again.
    rerender(chat("concierge"));
    act(() => conversation.handlers?.onHeard?.("Book a table for"));
    expect(heard.at(-1)).toBe("Book a table for");
    act(() => endCall());
    expect(conversation.ended).toBe(1);
  });

  it("hands the chat the words not sent yet and each sent turn but nothing heard while Rome's reply plays", async () => {
    const heard: string[] = [];
    const turns: Array<[string, string]> = [];
    renderComposer(true, undefined, {
      chatId: "concierge",
      onVoiceHeard: (text) => heard.push(text),
      onVoiceTurn: (text, inputId) => turns.push([text, inputId]),
    });
    await screen.findByRole("textbox");
    start();

    act(() => conversation.handlers?.onHeard?.("Book a table for"));
    expect(heard.at(-1)).toBe("Book a table for");

    act(() => {
      conversation.handlers?.onHeard?.("");
      conversation.handlers?.onTurn?.("Book a table for four", "spoken-1");
    });
    expect(heard.at(-1)).toBe("");
    expect(turns).toEqual([["Book a table for four", "spoken-1"]]);

    act(() => {
      conversation.handlers?.onState("speaking");
      conversation.handlers?.onCaption?.("For how many?", false);
    });
    // What is heard while Rome speaks may be its own voice: the chat gets none of it.
    act(() => conversation.handlers?.onHeard?.("for how"));
    expect(heard.at(-1)).toBe("");
    // Rome says listening while its audio still plays here.
    act(() => conversation.handlers?.onState("listening"));
    expect(heard.at(-1)).toBe("");
    act(() => conversation.handlers?.onPlayed?.(true));
    act(() => conversation.handlers?.onHeard?.("Four"));
    expect(heard.at(-1)).toBe("Four");
  });

  it("puts the words a conversation ended before sending in the field", async () => {
    renderComposer(true);
    await screen.findByRole("textbox");
    start();
    // The field still takes typing during the conversation.
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Also" } });

    conversation.unsent = "remind me at seven";
    act(() => endCall());
    expect(field.value).toBe("Also remind me at seven");
    // Nothing is sent: the guardian decides.
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("keeps the conversation when its chat's field goes away, and saves words it ends with as the chat's draft", async () => {
    const { unmount } = renderComposer(true);
    await screen.findByRole("textbox");
    start();
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Also" } });

    unmount();
    expect(conversation.ended).toBe(0);
    // Ended from elsewhere, as from the shell's line, with words not sent yet.
    conversation.unsent = "remind me at seven";
    act(() => conversation.handlers?.onEnded(null, conversation.unsent));

    renderComposer(true);
    const reopened = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    expect(reopened.value).toBe("Also remind me at seven");
  });

  it("sends typed words during a conversation, which goes on", async () => {
    const sent: Array<[string, string | undefined]> = [];
    renderComposer(true, undefined, {
      chatId: "concierge",
      onSend: (snapshot) => sent.push([snapshot.text, snapshot.priority]),
    });
    // Outside a conversation a message supersedes the running turn, as the chat sends by default.
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "before" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    start();
    // Files can be added as in any turn.
    expect(
      (screen.getByRole("button", { name: "Add to message" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "https://rome.test/pr/1" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // It joins the turn Rome is answering, or waits for it: the spoken reply is not cut off.
    expect(sent).toEqual([
      ["before", undefined],
      ["https://rome.test/pr/1", "next"],
    ]);
    expect(conversation.ended).toBe(0);
  });

  it("does not stop the turn a send just started on a double tap", async () => {
    const onStop = rs.fn();
    const { rerender } = renderComposer(true, undefined, { chatId: "concierge", onStop });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // The send starts a turn, and Stop takes Send's place.
    rerender({ chatId: "concierge", onStop, isStreaming: true });
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(onStop).not.toHaveBeenCalled();

    later();
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("tells the chat a conversation starts, as the click starts it", async () => {
    const order: string[] = [];
    renderComposer(true, undefined, {
      chatId: "concierge",
      onVoiceStart: () => order.push("chat"),
    });
    await screen.findByRole("textbox");
    start();
    order.push(`started ${conversation.started.length}`);
    expect(order).toEqual(["chat", "started 1"]);
  });

  it("takes the words not sent yet out of the chat when the composer goes away", async () => {
    const heard: string[] = [];
    const { unmount } = renderComposer(true, undefined, {
      chatId: "concierge",
      onVoiceHeard: (text) => heard.push(text),
    });
    await screen.findByRole("textbox");
    start();
    act(() => conversation.handlers?.onHeard?.("Book a"));
    expect(heard.at(-1)).toBe("Book a");
    unmount();
    expect(heard.at(-1)).toBe("");
  });

  it("keeps the conversation when the host hides the composer without unmounting it", async () => {
    const ref = createRef<ChatComposerHandle>();
    renderComposer(true, ref);
    await screen.findByRole("textbox");
    start();

    // What the chat calls when sharing or a pane covers the composer: its
    // controls come back with the composer.
    act(() => ref.current?.stopVoiceInput());
    expect(conversation.ended).toBe(0);
  });

  it("says why a conversation ended on its own", async () => {
    renderComposer(true);
    await screen.findByRole("textbox");
    start();
    act(() => conversation.handlers?.onEnded("chat-refused", ""));
    expect(screen.getByRole("status").textContent).toBe(
      "This chat can't take a voice conversation",
    );
  });

  it("says when Rome hung up as no one spoke", async () => {
    renderComposer(true);
    await screen.findByRole("textbox");
    start();
    act(() => conversation.handlers?.onEnded("idle", ""));
    expect(screen.getByRole("status").textContent).toBe(
      "No one spoke for a while, so the voice conversation ended",
    );
  });

  it("says why in its own chat, not another, when it ended while that chat was away", async () => {
    const { rerender } = renderComposer(true);
    await screen.findByRole("textbox");
    start();
    rerender({ chatId: "topic-2" });
    act(() => conversation.handlers?.onEnded("connection-lost", ""));
    expect(screen.queryByRole("status")).toBeNull();
    // A send in another chat leaves the notice for its own chat.
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    rerender({ chatId: "concierge" });
    expect(screen.getByRole("status").textContent).toBe(
      "Connection to Rome lost. The voice conversation ended",
    );
  });
});
