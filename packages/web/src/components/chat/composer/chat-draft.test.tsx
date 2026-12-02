// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, type Ref } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { archiveSession, deleteSession } from "@/lib/chat-api";
import { clearAllChatDrafts, loadChatDraft } from "@/lib/chat-draft-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { ChatComposer, type ChatComposerHandle } from "../ChatComposer";
import { ConciergeComposer } from "./ConciergeComposer";
import { ReplyDraftHarness } from "../reply/reply-draft-harness";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  localStorage.clear();
  rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({}, { status: 404 })) as typeof fetch);
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

type OnSend = () => Promise<void>;
const reply = { messageId: "m1", author: "agent", preview: "the plan we made" } as const;
const comment = {
  note: "check this number",
  quotes: [{ messageId: "m1", author: "agent" as const, quote: "42 tasks" }],
};
const withComment = [comment];
// Each holds its chat's reply as Chat does, picked at first with `replyTo`.
const composers = {
  chat: (
    chatId: string | null,
    onSend: OnSend,
    ref: Ref<ChatComposerHandle>,
    replyTo?: typeof reply,
  ) => (
    <ReplyDraftHarness
      chatId={chatId ?? undefined}
      initial={replyTo}
      comments={replyTo ? withComment : undefined}
    >
      <ChatComposer ref={ref} chatId={chatId} onSend={onSend} />
    </ReplyDraftHarness>
  ),
  concierge: (
    chatId: string | null,
    onSend: OnSend,
    ref: Ref<ChatComposerHandle>,
    replyTo?: typeof reply,
  ) => (
    <ReplyDraftHarness
      chatId={chatId ?? undefined}
      initial={replyTo}
      comments={replyTo ? withComment : undefined}
    >
      <ConciergeComposer ref={ref} chatId={chatId} onSend={onSend} />
    </ReplyDraftHarness>
  ),
  // A topic chat not started yet: it has no id, and its first send starts it.
  topic: (
    chatId: string | null,
    onSend: OnSend,
    ref: Ref<ChatComposerHandle>,
    replyTo?: typeof reply,
  ) => (
    <ReplyDraftHarness
      chatId={chatId ?? undefined}
      initial={replyTo}
      comments={replyTo ? withComment : undefined}
    >
      <ConciergeComposer
        ref={ref}
        chatId={chatId}
        onSend={onSend}
        startChat={async () => "topic-new"}
      />
    </ReplyDraftHarness>
  ),
};

/**
 * Opens the chat's message field, as navigating to the chat or reloading does.
 * A null `chatId` is a chat not made yet; `made` gives it its id, as the first
 * send does.
 */
function openChat(
  kind: keyof typeof composers,
  chatId: string | null,
  onSend = rs.fn(async () => {}),
  replyTo?: typeof reply,
) {
  const handle = createRef<ChatComposerHandle>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (id: string | null) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        {composers[kind](id, onSend, handle, replyTo)}
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree(chatId));
  const field = () => view.container.querySelector("form textarea") as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
  const made = (id: string) => view.rerender(tree(id));
  return { onSend, field, type, handle, made, leave: view.unmount };
}

/** A send the test settles by hand, after the field may be gone. */
function heldSend() {
  let settle: (accepted: boolean) => void = () => {};
  const onSend = rs.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        settle = (accepted) => (accepted ? resolve() : reject(new Error("refused")));
      }),
  );
  return { onSend, settle: (accepted: boolean) => act(async () => settle(accepted)) };
}

describe.each(["chat", "concierge"] as const)("the %s message field's draft", (kind) => {
  it("comes back after leaving the chat or reloading the page", () => {
    const first = openChat(kind, "chat-a");
    first.type("half a thought");
    first.leave();

    expect(openChat(kind, "chat-a").field().value).toBe("half a thought");
  });

  it("belongs to one chat", () => {
    const a = openChat(kind, "chat-a");
    a.type("for a");
    a.leave();

    expect(openChat(kind, "chat-b").field().value).toBe("");
  });

  it("is gone once the message is sent", async () => {
    const first = openChat(kind, "chat-a");
    first.type("send me");
    fireEvent.keyDown(first.field(), { key: "Enter" });
    await waitFor(() => expect(first.onSend).toHaveBeenCalled());
    first.leave();

    expect(openChat(kind, "chat-a").field().value).toBe("");
  });

  it("is gone once a send with a file is accepted after the guardian left", async () => {
    const send = heldSend();
    const first = openChat(kind, "chat-a", send.onSend);
    act(() => first.handle.current?.addFiles([new File(["x"], "plan.txt")]));
    first.type("with a file");
    fireEvent.keyDown(first.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    first.leave();
    await send.settle(true);

    expect(openChat(kind, "chat-a").field().value).toBe("");
  });

  it("is gone once a new chat's first send is accepted after the guardian left", async () => {
    const send = heldSend();
    const first = openChat(kind, null, send.onSend);
    act(() => first.handle.current?.addFiles([new File(["x"], "plan.txt")]));
    first.type("with a file");
    fireEvent.keyDown(first.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    first.made("chat-new");
    first.leave();
    await send.settle(true);

    expect(openChat(kind, "chat-new").field().value).toBe("");
  });

  it("comes back when a send fails after the guardian left", async () => {
    const send = heldSend();
    const first = openChat(kind, "chat-a", send.onSend);
    first.type("send me");
    fireEvent.keyDown(first.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    first.leave();
    await send.settle(false);

    expect(openChat(kind, "chat-a").field().value).toBe("send me");
  });

  it("keeps text typed after a failed send", async () => {
    const send = heldSend();
    const view = openChat(kind, "chat-a", send.onSend);
    view.type("first message");
    fireEvent.keyDown(view.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    view.type("newer text");
    await send.settle(false);

    expect(view.field().value).toBe("newer text");
    expect(loadChatDraft("chat-a")?.text).toBe("newer text");
  });

  it("puts the failed text back when nothing newer was typed", async () => {
    const send = heldSend();
    const view = openChat(kind, "chat-a", send.onSend);
    view.type("send me");
    fireEvent.keyDown(view.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    await send.settle(false);

    expect(view.field().value).toBe("send me");
    expect(loadChatDraft("chat-a")?.text).toBe("send me");
  });

  it("does not restore a draft after logout", async () => {
    const send = heldSend();
    const view = openChat(kind, "chat-a", send.onSend);
    view.type("send me");
    fireEvent.keyDown(view.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    invalidateNewChatDrafts();
    clearAllChatDrafts();
    await send.settle(false);

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("is gone once the chat is deleted", async () => {
    const first = openChat(kind, "chat-a");
    first.type("about to go");
    first.leave();
    rs.spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response(null, { status: 204 })) as typeof fetch,
    );
    await deleteSession("chat-a");

    expect(openChat(kind, "chat-a").field().value).toBe("");
  });

  it("is gone after logging out", () => {
    const first = openChat(kind, "chat-a");
    first.type("private");
    first.leave();
    invalidateNewChatDrafts();
    clearAllChatDrafts();

    expect(openChat(kind, "chat-a").field().value).toBe("");
  });
});

describe("the new chat page's draft", () => {
  it("comes back in the chat its first send made when that send fails after the guardian left", async () => {
    const send = heldSend();
    const handle = createRef<ChatComposerHandle>();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (chatId: string | null) => (
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <ChatComposer ref={handle} persistNewChatDraft chatId={chatId} onSend={send.onSend} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    const view = render(tree(null));
    const field = view.container.querySelector("form textarea") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "first words" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    view.rerender(tree("chat-new"));
    view.unmount();
    await send.settle(false);

    expect(openChat("chat", "chat-new").field().value).toBe("first words");
  });
});

describe.each(["chat", "concierge"] as const)("the rest of the %s draft", (kind) => {
  it("keeps its files, skill and reply after leaving the chat", async () => {
    const first = openChat(kind, "chat-a", undefined, reply);
    act(() => {
      first.handle.current?.addFiles([new File(["x"], "plan.txt")]);
      first.handle.current?.setSkillSelection({ name: "pdf" });
    });
    first.leave();

    const back = openChat(kind, "chat-a");
    expect(back.field().value).toBe("");
    expect(screen.getByText("plan.txt")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    expect(screen.getByText("the plan we made")).toBeTruthy();
    expect(screen.getByText("check this number")).toBeTruthy();
  });

  it("sends what it kept, and is empty after", async () => {
    const first = openChat(kind, "chat-a", undefined, reply);
    act(() => first.handle.current?.setSkillSelection({ name: "pdf" }));
    first.type("about the plan");
    first.leave();

    const back = openChat(kind, "chat-a");
    fireEvent.keyDown(back.field(), { key: "Enter" });
    await waitFor(() =>
      expect(back.onSend).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "about the plan",
          skillName: "pdf",
          replyTo: reply,
          comments: [expect.objectContaining({ note: "check this number" })],
        }),
        expect.anything(),
      ),
    );
    back.leave();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("is gone once the chat is archived", async () => {
    const first = openChat(kind, "chat-a");
    first.type("about to go");
    first.leave();
    rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ id: "chat-a" })) as typeof fetch);
    await archiveSession("chat-a", true);

    expect(loadChatDraft("chat-a")).toBeNull();
  });
});

describe("a topic chat not started yet", () => {
  it("keeps its draft after leaving it", () => {
    const first = openChat("topic", null);
    first.type("an idea for a topic");
    act(() => first.handle.current?.addFiles([new File(["x"], "notes.txt")]));
    first.leave();

    const back = openChat("topic", null);
    expect(back.field().value).toBe("an idea for a topic");
    expect(screen.getByText("notes.txt")).toBeTruthy();
  });

  it("hands its draft to the chat its first send starts", async () => {
    const send = heldSend();
    const first = openChat("topic", null, send.onSend);
    first.type("start the topic");
    fireEvent.keyDown(first.field(), { key: "Enter" });
    await waitFor(() => expect(send.onSend).toHaveBeenCalled());
    first.made("topic-new");
    first.type("a second thought");
    first.leave();

    expect(openChat("topic", "topic-new").field().value).toBe("a second thought");
    expect(openChat("topic", null).field().value).toBe("");
  });
});
