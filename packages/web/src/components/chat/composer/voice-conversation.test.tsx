// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { ReplyDraftHarness } from "../reply/reply-draft-harness";
import type { ChatComposerHandle, ChatComposerSnapshot } from "../ChatComposer";
import { resetVoiceCallForTests } from "@/lib/voice-conversation/call";
import { ConciergeComposer } from "./ConciergeComposer";

// The conversation itself: the test plays Rome.
const conversation = rs.hoisted(() => ({
  started: [] as Array<string | (() => Promise<string>)>,
  handlers: null as null | {
    onState(state: string): void;
    onEnded(reason: string | null, unsent: string): void;
    onHeard?(text: string): void;
    onCaption?(text: string): void;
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
  return { ...view, rerender: (props: typeof chat) => view.rerender(tree(props)) };
}

// A tap on Send's place right after another, on what replaced it, is the
// second tap of a double tap and is dropped. A later tap is the guardian's.
function later() {
  const at = Date.now() + 1_000;
  rs.spyOn(Date, "now").mockReturnValue(at);
}

describe("voice conversation in the Concierge's message field", () => {
  it("offers the button beside voice input only while voice mode is on", async () => {
    renderComposer(true);
    expect(await screen.findByRole("button", { name: "Voice conversation" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start voice input" })).toBeTruthy();
  });

  it("offers the button in a new topic chat, which the conversation creates and stays in", async () => {
    const startChat = rs.fn(async () => "topic-1");
    const { rerender } = renderComposer(true, undefined, { chatId: null, startChat });
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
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
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();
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
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));

    // Another chat: the conversation goes on, but its controls stay with its chat.
    rerender(chat("topic-2"));
    expect(conversation.ended).toBe(0);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeNull();
    expect(screen.queryByRole("button", { name: "End voice conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mute" })).toBeNull();
    // No second conversation, and no voice input: both would use the microphone.
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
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

    // Back in its chat, the controls and the words not sent yet show again.
    rerender(chat("concierge"));
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();
    act(() => conversation.handlers?.onHeard?.("Book a table for"));
    expect(heard.at(-1)).toBe("Book a table for");
    later();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
  });

  it("offers no button in a draft that cannot start a chat", async () => {
    renderComposer(true, undefined, { chatId: null });
    await screen.findByRole("button", { name: "Start voice input" });
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
  });

  it("offers no button while voice mode is off", async () => {
    renderComposer(false);
    await screen.findByRole("button", { name: "Start voice input" });
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
  });

  it("shows the capsule above the field, and mute and end in place of send", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    expect(conversation.started).toEqual(["concierge"]);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Listening");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start voice input" })).toBeNull();

    act(() => conversation.handlers?.onState("speaking"));
    expect(screen.getByRole("status").textContent).toBe("Speaking");

    // The icon shows the microphone as it is: on, then struck through once muted.
    const icon = (name: string) =>
      screen.getByRole("button", { name }).querySelector("svg")?.getAttribute("class") ?? "";
    expect(icon("Mute")).toMatch(/\blucide-mic\b(?!-)/);
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(conversation.muted).toEqual([true]);
    expect(screen.getByRole("button", { name: "Unmute" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(icon("Unmute")).toContain("lucide-mic-off");
    expect(screen.getByRole("status").textContent).toBe("Muted");

    later();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeNull();
    expect(screen.getByRole("button", { name: "Voice conversation" })).toBeTruthy();
  });

  it("hands the chat the words not sent yet and each sent turn, and shows Rome's sentence while its audio plays", async () => {
    const heard: string[] = [];
    const turns: Array<[string, string]> = [];
    renderComposer(true, undefined, {
      chatId: "concierge",
      onVoiceHeard: (text) => heard.push(text),
      onVoiceTurn: (text, inputId) => turns.push([text, inputId]),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    const shown = () => document.querySelector("[data-voice-conversation-text]");
    expect(shown()).toBeNull();

    // The guardian's words grow in the chat, not under the capsule.
    act(() => conversation.handlers?.onHeard?.("Book a table for"));
    expect(heard.at(-1)).toBe("Book a table for");
    expect(shown()).toBeNull();

    act(() => {
      conversation.handlers?.onHeard?.("");
      conversation.handlers?.onTurn?.("Book a table for four", "spoken-1");
    });
    expect(heard.at(-1)).toBe("");
    expect(turns).toEqual([["Book a table for four", "spoken-1"]]);

    act(() => {
      conversation.handlers?.onState("speaking");
      conversation.handlers?.onCaption?.("For how many?");
    });
    expect(shown()?.textContent).toBe("For how many?");
    // While Rome's sentence shows, what is heard may be its own voice: the chat gets none of it.
    act(() => conversation.handlers?.onHeard?.("for how"));
    expect(heard.at(-1)).toBe("");

    // Rome says listening while its audio still plays here: the sentence stays until it ends.
    act(() => conversation.handlers?.onState("listening"));
    expect(shown()?.textContent).toBe("For how many?");
    act(() => conversation.handlers?.onCaption?.(""));
    expect(shown()).toBeNull();
  });

  it("puts the words a conversation ended before sending in the field", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    // The field still takes typing during the conversation.
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Also" } });

    conversation.unsent = "remind me at seven";
    later();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(field.value).toBe("Also remind me at seven");
    // Nothing is sent: the guardian decides.
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("keeps the conversation when its chat's field goes away, and saves words it ends with as the chat's draft", async () => {
    const { unmount } = renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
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

  it("holds the voice conversation in Send's place while the field is empty, and Send once it is not", async () => {
    renderComposer(true);
    expect(await screen.findByRole("button", { name: "Voice conversation" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Voice conversation" })).toBeTruthy();
  });

  it("sends typed words during a conversation, with End beside Mute until the field empties", async () => {
    const sent: Array<[string, string | undefined]> = [];
    renderComposer(true, undefined, {
      chatId: "concierge",
      onSend: (snapshot) => sent.push([snapshot.text, snapshot.priority]),
    });
    // Outside a conversation a message supersedes the running turn, as the chat sends by default.
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "before" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sent).toEqual([["before", undefined]]);
    sent.length = 0;
    later();
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    // Files can be added as in any turn.
    expect(
      (screen.getByRole("button", { name: "Add files or change the model" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    const ends = () => screen.getAllByRole("button", { name: "End voice conversation" });
    const last = () => {
      const buttons = document.querySelectorAll("[data-chat-composer-box] button");
      return buttons[buttons.length - 1]?.getAttribute("aria-label");
    };
    expect(last()).toBe("End voice conversation");

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "https://rome.test/pr/1" } });
    // Send takes End's place; End, one only, waits beside Mute.
    expect(last()).toBe("Send");
    expect(ends()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Mute" }).nextElementSibling).toBe(ends()[0]);

    later();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // It joins the turn Rome is answering, or waits for it: the spoken reply is not cut off.
    expect(sent).toEqual([["https://rome.test/pr/1", "next"]]);
    // The conversation goes on, and End is back in Send's place.
    expect(conversation.ended).toBe(0);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();
    expect(last()).toBe("End voice conversation");
    // A second tap of the send's double tap does not end it.
    fireEvent.click(ends()[0]);
    expect(conversation.ended).toBe(0);
  });

  it("ends the conversation from beside Mute while typed words wait, keeping them", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "draft" } });
    later();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
    expect(field.value).toBe("draft");
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("holds Stop there instead while a turn runs", async () => {
    renderComposer(true, undefined, { chatId: "concierge", isStreaming: true, onStop: () => {} });
    await screen.findByRole("button", { name: "Start voice input" });
    expect(screen.getByRole("button", { name: "Stop generating" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  });

  it("drops the second tap of a double tap on what took the first one's place", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    // At once on the end that took its place: the same double tap.
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(0);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();

    later();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(conversation.ended).toBe(1);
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
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    order.push(`started ${conversation.started.length}`);
    expect(order).toEqual(["chat", "started 1"]);
  });

  it("takes the words not sent yet out of the chat when the composer goes away", async () => {
    const heard: string[] = [];
    const { unmount } = renderComposer(true, undefined, {
      chatId: "concierge",
      onVoiceHeard: (text) => heard.push(text),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    act(() => conversation.handlers?.onHeard?.("Book a"));
    expect(heard.at(-1)).toBe("Book a");
    unmount();
    expect(heard.at(-1)).toBe("");
  });

  it("keeps the conversation when the host hides the composer without unmounting it", async () => {
    const ref = createRef<ChatComposerHandle>();
    renderComposer(true, ref);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();

    // What the chat calls when sharing or a pane covers the composer: its
    // controls come back with the composer.
    act(() => ref.current?.stopVoiceInput());
    expect(conversation.ended).toBe(0);
    expect(document.querySelector("[data-voice-conversation-capsule]")).toBeTruthy();
  });

  it("says why a conversation ended on its own", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    act(() => conversation.handlers?.onEnded("chat-refused", ""));
    expect(screen.getByRole("status").textContent).toBe(
      "This chat can't take a voice conversation",
    );
  });

  it("says when Rome hung up as no one spoke", async () => {
    renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
    act(() => conversation.handlers?.onEnded("idle", ""));
    expect(screen.getByRole("status").textContent).toBe(
      "No one spoke for a while, so the voice conversation ended",
    );
  });

  it("says why in its own chat, not another, when it ended while that chat was away", async () => {
    const { rerender } = renderComposer(true);
    fireEvent.click(await screen.findByRole("button", { name: "Voice conversation" }));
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
