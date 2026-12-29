// @rstest-environment jsdom
import { createRef, useState, type Ref } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import {
  loadNewChatDraft,
  saveNewChatDraft,
  type NewChatDraft,
} from "@/lib/new-chat-draft-storage";
import i18n from "@/i18n";
import * as coarsePointerModule from "@/hooks/use-coarse-pointer" with { rstest: "importActual" };
import {
  ChatComposer,
  type ChatComposerHandle,
  type ChatComposerProps,
  type ChatComposerSendControls,
} from "./ChatComposer";
import { ReplyDraftHarness } from "./reply/reply-draft-harness";
import { type ReplyDraft, type ReplyTarget, useReplyDraft } from "./reply/reply-draft";

// The composer reads this once each time it renders.
const composerRenders = rs.hoisted(() => ({ count: 0 }));
rs.mock("@/hooks/use-coarse-pointer", () => ({
  useCoarsePointer: () => {
    composerRenders.count += 1;
    return coarsePointerModule.useCoarsePointer();
  },
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

/** jsdom has no matchMedia; stub one whose coarse-pointer query answers `matches`. */
function stubCoarsePointer(matches: boolean) {
  rs.stubGlobal(
    "matchMedia",
    rs.fn((query: string) => ({
      matches: query === "(hover: none) and (pointer: coarse)" ? matches : false,
      media: query,
      addEventListener: rs.fn(),
      removeEventListener: rs.fn(),
    })),
  );
}

interface RenderComposerOptions {
  composerRef?: Ref<ChatComposerHandle>;
  settings?: Record<string, unknown>;
  newChatModels?: string[];
  settingsPromise?: Promise<Record<string, unknown>>;
  modelsNotInPlan?: string[] | Promise<string[]>;
}

/** Answers the requests a mounted composer makes. */
function mockComposerFetch(options: RenderComposerOptions = {}) {
  return rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/ai-tools/default" && options.newChatModels)
      return Response.json({ defaultProvider: { newChatModels: options.newChatModels } });
    if (url === "/api/settings") {
      const settings = options.settingsPromise ? await options.settingsPromise : options.settings;
      return Response.json({ guardianName: "Ada", ...settings });
    }
    if (url === "/api/ai-tools/default" && options.modelsNotInPlan) {
      return Response.json({
        defaultProvider: {
          provider: "openai",
          signedIn: { anthropic: false, openai: true, rome_credits: false },
          modelsNotInPlan: await options.modelsNotInPlan,
        },
      });
    }
    if (url === "/api/chat/locations?needsUpdate=1") {
      return Response.json({
        projects: {
          rootPath: "/projects",
          defaultPath: "/projects/default",
          projects: [{ name: "alpha", path: "alpha" }],
        },
        devices: [{ id: "mac", name: "macbook", platform: "macos" }],
      });
    }
    if (url === "/api/skills") {
      return Response.json({
        skills: [
          {
            name: "@ray/scoped-app:identity_probe",
            localName: "identity_probe",
            description: "Scoped identity probe",
            tools: [],
            ownerType: "app",
            ownerId: "@ray/scoped-app",
            ownerLabel: "Scoped App",
            ownerDescription: "Scoped app test fixture",
            iconUrl: null,
          },
        ],
      });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
}

function renderComposer(props: Partial<ChatComposerProps>, options: RenderComposerOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const fetchSpy = mockComposerFetch(options);

  const tree = (next: Partial<ChatComposerProps>) => (
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <ChatComposer onSend={rs.fn()} {...next} ref={options.composerRef} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree(props));
  return {
    fetchSpy,
    queryClient,
    ...view,
    rerenderWith: (next: Partial<ChatComposerProps>) => view.rerender(tree(next)),
  };
}

describe("text-only composer", () => {
  afterEach(() => {
    cleanup();
    rs.restoreAllMocks();
  });

  it("offers text and Send only, under the placeholder it is given", async () => {
    const onSend = rs.fn();
    renderComposer({ textOnly: true, placeholder: "Message Muse", onSend });

    const box = await screen.findByPlaceholderText("Message Muse");
    expect(screen.queryByRole("button", { name: "Upload files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reasoning effort" })).toBeNull();

    // A leading slash is text here, not a skill.
    await userEvent.type(box, "/status please{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0]![0].text).toBe("/status please");
  });
});

describe("Send's place", () => {
  afterEach(() => {
    cleanup();
    rs.restoreAllMocks();
  });

  it("does not stop the turn a send just started on a double tap", async () => {
    const onStop = rs.fn();
    const { rerenderWith } = renderComposer({ onStop });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // The send starts a turn, and Stop moves into Send's place.
    rerenderWith({ onStop, isStreaming: true });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(onStop).not.toHaveBeenCalled();

    // A later tap is the guardian's.
    rs.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe("placeholder hints", () => {
  it("restores its original placeholder without replacing the input or changing its draft", () => {
    const { rerenderWith } = renderComposer({});
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const original = box.placeholder;
    fireEvent.input(box, { target: { value: "Saved normal draft" } });
    rerenderWith({ placeholder: "Message in thread" });
    expect(screen.getByPlaceholderText("Message in thread")).toBe(box);
    expect(box.value).toBe("Saved normal draft");
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
    rerenderWith({});
    expect(screen.getByRole("textbox")).toBe(box);
    expect(box.placeholder).toBe(original);
    expect(box.value).toBe("Saved normal draft");
  });

  it("shows a different hint after each send", async () => {
    stubCoarsePointer(false);
    rs.spyOn(Math, "random").mockReturnValue(0);
    const onSend = rs.fn();
    renderComposer({ showProjectSelector: true, onSend });

    const box = await screen.findByPlaceholderText("How can I help you today?");
    await userEvent.type(box, "hi{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(await screen.findByPlaceholderText("Type / to use a skill")).toBe(box);
  });

  it("offers neither @ nor keyboard hints in an open chat on a phone", async () => {
    stubCoarsePointer(true);
    rs.spyOn(Math, "random").mockReturnValue(0.99);
    renderComposer({ lockAgentMention: true });

    expect(
      await screen.findByPlaceholderText("Send anytime, even while the agent is working"),
    ).toBeTruthy();
  });
});

describe("composer error status", () => {
  it("renders the recovery status outside the chatbox with a primary action", () => {
    renderComposer({
      streamError: {
        message: "Selected model provider is unavailable: Codex",
        code: "model_provider_unavailable",
        provider: "openai",
        reason: "not_logged_in",
      },
    });

    const status = screen.getByRole("alert");
    const chatbox = document.querySelector("[data-chat-composer-box]");
    const action = screen.getByRole("link", { name: /go to sign in/i });

    expect(chatbox?.contains(status)).toBe(false);
    expect(status.compareDocumentPosition(chatbox as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(action.className).toContain("bg-primary");
  });
});

// Enter-to-send is a desktop convention: keyboards there have Shift+Enter for
// newlines. On touch-first devices (no hover, coarse pointer) the popular
// design is the opposite — Enter inserts a newline and the send button sends —
// so a stray tap on the soft keyboard's return key can't fire a half-written
// message.
describe("composer Enter key", () => {
  it("sends on Enter on desktop (fine pointer)", () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].text).toBe("hello");
  });

  it("does not send on Enter on touch-first devices (Enter is a newline there)", () => {
    stubCoarsePointer(true);
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    // Enter falls through to the textarea's default newline behavior; only
    // the send button submits.
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].text).toBe("hello");
  });
});

describe("composer lock", () => {
  const reason = "Answer the card above to continue.";

  it("replaces the box with a locked strip that says why, while a card is the only way to answer", () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend, lockedReason: reason });

    expect(screen.getByRole("status").textContent).toBe(reason);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /send/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload files" })).toBeNull();
  });

  it("brings the box back with the draft intact once the lock lifts", () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    const { rerender } = renderComposer({ onSend });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "build me X" } });
    // Same tree as renderComposer, so the composer keeps its state across the
    // prop change.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withLock = (lockedReason: string | null) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ChatComposer onSend={onSend} lockedReason={lockedReason} />
        </QueryClientProvider>
      </MemoryRouter>
    );

    rerender(withLock(reason));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(reason);

    rerender(withLock(null));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.value).toBe("build me X");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].text).toBe("build me X");
  });

  it("closes an open menu as the lock engages", async () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    const { rerender } = renderComposer({ onSend });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "/" } });
    expect(await screen.findByText("Scoped App")).toBeTruthy();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ChatComposer onSend={onSend} lockedReason={reason} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByText("Scoped App")).toBeNull());
  });

  it("sends once the lock lifts even when the draft changed while locked", () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    const ref = createRef<ChatComposerHandle>();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withLock = (lockedReason: string | null) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ChatComposer ref={ref} onSend={onSend} lockedReason={lockedReason} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    const { rerender } = render(withLock(reason));

    act(() => ref.current?.insertText("build me Y"));
    rerender(withLock(null));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].text).toBe("build me Y");
  });
});

// Upload progress now rides inside each attachment chip as a ring, so there is
// no reveal delay to wait out — and, crucially, nothing that mounts or unmounts
// under the tray and shifts the composer.
const ringFor = (name: string) =>
  screen.getByRole("progressbar", { name: `Upload progress for ${name}` });
const ringValue = (name: string) => ringFor(name).getAttribute("aria-valuenow");

describe("composer attachment uploads", () => {
  it("shows request progress and locks the composer until the upload finishes", async () => {
    let controls: ChatComposerSendControls | null = null;
    let resolveSend: (() => void) | null = null;
    const sendPending = new Promise<void>((resolve) => {
      resolveSend = resolve;
    });
    const onSend = rs.fn((_snapshot, nextControls: ChatComposerSendControls) => {
      controls = nextControls;
      return sendPending;
    });
    const composerRef = createRef<ChatComposerHandle>();
    const { container } = renderComposer({ onSend, showProjectSelector: true }, { composerRef });
    await screen.findByRole("button", { name: "Project" });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");
    const first = new File([new Uint8Array(25)], "first.txt", { type: "text/plain" });
    const second = new File([new Uint8Array(75)], "second.txt", { type: "text/plain" });

    fireEvent.change(fileInput, { target: { files: [first, second] } });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "inspect these" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onSend).toHaveBeenCalledTimes(1);
    // Send is replaced by Cancel for the duration, in the same slot.
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Project" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    // The lock is immediate; the progress bar is not — it waits out the delay
    // so short uploads stay silent.
    if (!controls) throw new Error("send controls not captured");
    // One ring per file, shown as soon as the upload starts.
    expect(ringValue("first.txt")).toBe("0");
    expect(ringValue("second.txt")).toBe("0");

    // The body is written sequentially, so the aggregate maps onto the files in
    // order: 25 of 100 bytes means the 25-byte first file is done and the
    // 75-byte second has not started.
    act(() => controls?.onUploadProgress(0.25));
    expect(ringValue("first.txt")).toBe("100");
    expect(ringValue("second.txt")).toBe("0");

    // Halfway overall is the first file plus a third of the second.
    act(() => controls?.onUploadProgress(0.5));
    expect(ringValue("first.txt")).toBe("100");
    expect(ringValue("second.txt")).toBe("33");

    // Parent drop zones and clipboard pastes bypass the disabled file input,
    // so the shared add-files boundary must reject both paths too.
    act(() => composerRef.current?.addFiles([new File(["drop"], "dropped.txt")]));
    fireEvent.paste(screen.getByRole("textbox"), {
      clipboardData: { files: [new File(["paste"], "pasted.txt")], items: [] },
    });
    expect(screen.queryByText("dropped.txt")).toBeNull();
    expect(screen.queryByText("pasted.txt")).toBeNull();

    expect(onSend).toHaveBeenCalledTimes(1);

    act(() => resolveSend?.());
    await waitFor(() => expect(screen.queryByText("first.txt")).toBeNull());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("keeps the typed message on screen for the whole upload, then clears it", async () => {
    let resolveSend: (() => void) | null = null;
    const onSend = rs.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");

    fireEvent.change(fileInput, {
      target: { files: [new File(["doc"], "notes.txt", { type: "text/plain" })] },
    });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "summarize this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // The text is what the user is still deciding whether to cancel, so it
    // stays put rather than wiping optimistically the way a text-only turn does.
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("summarize this");
    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("summarize this");

    // Acceptance by the server is what clears it.
    act(() => resolveSend?.());
    await waitFor(() =>
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(""),
    );
    expect(screen.queryByText("notes.txt")).toBeNull();
  });

  it("clears a text-only turn optimistically (no upload to wait on)", () => {
    const onSend = rs.fn(() => new Promise<void>(() => {}));
    renderComposer({ onSend });

    fireEvent.input(screen.getByRole("textbox"), { target: { value: "just text" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("does not add or remove any row when an upload starts", async () => {
    // The reason progress lives in the chips: a separate progress row mounts
    // under the tray on every send and shoves the whole composer down. The chip
    // count and the tray's child count must be identical before and during.
    let controls: ChatComposerSendControls | null = null;
    const onSend = rs.fn(
      (_snapshot, nextControls: ChatComposerSendControls) =>
        new Promise<void>(() => {
          controls = nextControls;
        }),
    );
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");

    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array(10)], "a.txt", { type: "text/plain" }),
          new File([new Uint8Array(30)], "b.txt", { type: "text/plain" }),
        ],
      },
    });

    const tray = container.querySelector(".mb-3");
    if (!tray) throw new Error("upload tray not found");
    const before = {
      rows: tray.childElementCount,
      chips: tray.querySelectorAll("span.inline-flex").length,
    };

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    if (!controls) throw new Error("send controls not captured");
    act(() => controls?.onUploadProgress(0.4));

    expect(tray.childElementCount).toBe(before.rows);
    expect(tray.querySelectorAll("span.inline-flex").length).toBe(before.chips);
    // The ring occupies the remove button's slot rather than joining it.
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(ringFor("a.txt")).toBeTruthy();
  });

  it("reports indeterminate rings when the body size is unknown", () => {
    let controls: ChatComposerSendControls | null = null;
    const onSend = rs.fn(
      (_snapshot, nextControls: ChatComposerSendControls) =>
        new Promise<void>(() => {
          controls = nextControls;
        }),
    );
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");

    fireEvent.change(fileInput, {
      target: { files: [new File(["x"], "unknown.bin", { type: "application/octet-stream" })] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    if (!controls) throw new Error("send controls not captured");

    act(() => controls?.onUploadProgress(null));
    // No percentage to claim, so the ring spins instead of lying about one.
    expect(ringFor("unknown.bin").getAttribute("aria-valuenow")).toBeNull();
  });

  it("cancels an in-flight upload, aborts the request and keeps the draft", async () => {
    let controls: ChatComposerSendControls | null = null;
    const onSend = rs.fn(
      (_snapshot, nextControls: ChatComposerSendControls) =>
        new Promise<void>((_resolve, reject) => {
          controls = nextControls;
          // Mirror the real client: aborting the signal rejects the send.
          nextControls.signal.addEventListener("abort", () =>
            reject(new DOMException("The request was aborted", "AbortError")),
          );
        }),
    );
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");

    fireEvent.change(fileInput, {
      target: { files: [new File(["big"], "huge.bin", { type: "application/octet-stream" })] },
    });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "changed my mind" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancel);

    if (!controls) throw new Error("send controls not captured");
    expect((controls as ChatComposerSendControls).signal.aborted).toBe(true);

    // Cancelling is not losing: the draft is exactly as it was, ready to resend.
    await waitFor(() =>
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false),
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("changed my mind");
    expect(screen.getByText("huge.bin")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("resends an unchanged draft under the same inputId after a cancel", async () => {
    const onSend = rs.fn(
      (_snapshot, controls: ChatComposerSendControls) =>
        new Promise<void>((_resolve, reject) => {
          controls.signal.addEventListener("abort", () =>
            reject(new DOMException("The request was aborted", "AbortError")),
          );
        }),
    );
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");
    fireEvent.change(fileInput, { target: { files: [new File(["a"], "a.txt")] } });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "first" } });

    const sendThenCancel = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeTruthy());
    };
    await sendThenCancel();
    await sendThenCancel();
    // The server may have accepted the cancelled request, so the resend
    // carries the same id and cannot record a second turn.
    const inputIds = onSend.mock.calls.map(([snapshot]) => snapshot.inputId);
    expect(inputIds[0]).toBeTruthy();
    expect(inputIds[1]).toBe(inputIds[0]);

    // An edited draft is a different turn.
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "second" } });
    await sendThenCancel();
    expect(onSend.mock.calls[2][0].inputId).not.toBe(inputIds[0]);
  });

  it("restores submitted text and attachments when an upload fails", async () => {
    let rejectSend: ((reason?: unknown) => void) | null = null;
    const sendPending = new Promise<void>((_resolve, reject) => {
      rejectSend = reject;
    });
    const onSend = rs.fn(() => sendPending);
    const { container } = renderComposer({ onSend });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");

    fireEvent.change(fileInput, {
      target: { files: [new File(["retry"], "retry.txt", { type: "text/plain" })] },
    });
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "please retry" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
    act(() => rejectSend?.(new Error("upload failed")));

    await waitFor(() =>
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("please retry"),
    );
    expect(screen.getByText("retry.txt")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe("composer scoped slash skill", () => {
  it("keeps the picker open through a scoped canonical id and submits its full name", async () => {
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    const command = "/@ray/scoped-app:identity_probe";
    fireEvent.input(textarea, { target: { value: command } });

    expect(await screen.findByText("Scoped App")).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("/identity_probe"));

    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    expect(textarea.value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({
      text: "",
      skillName: "@ray/scoped-app:identity_probe",
    });
  });

  it("leaves keys to an input method while it composes, and keeps empty-Backspace behavior", async () => {
    renderComposer({});
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "/" } });
    await screen.findByText("/identity_probe");

    // Chromium sends the Enter that confirms a pinyin candidate as
    // key "Enter" with isComposing true and keyCode 229.
    const composingArrow = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    fireEvent(textarea, composingArrow);
    expect(composingArrow.defaultPrevented).toBe(false);
    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    fireEvent(textarea, composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);
    expect(screen.queryByRole("button", { name: "Remove skill" })).toBeNull();

    fireEvent.keyDown(textarea, { key: "ArrowRight" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    expect(textarea.value).toBe("");

    fireEvent.keyDown(textarea, { key: "Backspace" });
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove skill" }));
    expect(screen.queryByRole("button", { name: "Remove skill" })).toBeNull();
  });

  it("does not open the skill picker for path-like text", async () => {
    renderComposer({});

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "/etc/hosts" } });

    await waitFor(() => expect(screen.queryByText("Pick a skill to run")).toBeNull());
  });
});

describe("composer textarea height", () => {
  // Regression: the input had an `onInput` resize handler that grew with
  // content but never shrank after a send. `setInputText("")` in `runSend`
  // clears the DOM value via React, which doesn't fire `input` — the height
  // stayed at whatever it had grown to. The fix syncs the height from a
  // useEffect on `inputText`, so the post-send reset shrinks the box.
  it("shrinks back to one line box after sending a multi-line message", () => {
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    // jsdom doesn't lay out text, so we drive scrollHeight ourselves. The
    // getter tracks the textarea's current value: tall while the user has
    // content, collapsing to one line box after the optimistic clear.
    const lineBox = 20;
    const filledHeight = 200;
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get: () => (textarea.value.length > 0 ? filledHeight : lineBox),
    });

    // Simulate the user having typed enough lines to max out the box.
    fireEvent.input(textarea, { target: { value: "line 1\nline 2\nline 3\nline 4\nline 5" } });
    expect(textarea.style.height).toBe("200px");

    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    // After the optimistic clear the value is empty. An empty textarea
    // collapses back to the min scroll height — one line box — and the
    // useEffect resyncs the box to it.
    expect(textarea.value).toBe("");
    expect(textarea.style.height).toBe(`${lineBox}px`);
    expect(textarea.style.overflowY).toBe("hidden");
  });

  // The empty composer is one line box tall, and that box belongs to the
  // `text-composer` role. A px floor here would hold the old number through a
  // retune of the role and pull the text off the composer's padding, so the
  // floor is declared in line-box units and the resize below never writes one.
  it("declares its floor in line-box units rather than pixels", () => {
    renderComposer({});

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.style.minHeight).toBe("1lh");
  });

  // `min-height` outranks an explicit `height`, so the resize handler caps and
  // lets CSS floor. Writing a floor here too would reintroduce the px the test
  // above rules out — and jsdom, which applies no `min-height`, would not
  // notice the two disagreeing.
  it("caps the height without writing a floor of its own", () => {
    renderComposer({});

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    // Shorter than any real line box: a handler that floors would round this up.
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: () => 1 });

    fireEvent.input(textarea, { target: { value: "hi" } });

    expect(textarea.style.height).toBe("1px");
  });
});

describe("programmatic draft insertion", () => {
  it("can update the draft without focus or submission while preserving default focus", async () => {
    const composerRef = createRef<ChatComposerHandle>();
    const onSend = rs.fn();
    renderComposer({ onSend }, { composerRef });
    const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    const focus = rs.spyOn(input, "focus");
    rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    act(() => composerRef.current?.insertText("Build an app", { focus: false }));
    expect(input.value).toBe("Build an app");
    expect(focus).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    act(() => composerRef.current?.insertText("Keep editing"));
    expect(focus).toHaveBeenCalled();
  });
});

describe("composer content height budget", () => {
  it("shrinks long text when the attachment tray grows and restores it when cleared", () => {
    let resizeTray: (() => void) | undefined;
    let trayHeight = 0;
    rs.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: () => void) {}
        observe(target: HTMLElement) {
          if (target.hasAttribute("data-attachment-tray")) {
            rs.spyOn(target, "getBoundingClientRect").mockImplementation(
              () => ({ height: trayHeight }) as DOMRect,
            );
            resizeTray = this.callback;
          }
        }
        unobserve() {}
        disconnect() {}
      },
    );
    renderComposer({});
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 600 });
    fireEvent.input(textarea, { target: { value: "long draft\n".repeat(60) } });
    expect(textarea.style.height).toBe("240px");
    expect(resizeTray).toBeDefined();

    trayHeight = 116;
    act(() => resizeTray?.());
    expect(textarea.style.height).toBe("124px");
    expect(textarea.style.maxHeight).toBe("124px");
    expect(textarea.style.overflowY).toBe("auto");
    expect(textarea.value).toBe("long draft\n".repeat(60));

    trayHeight = 0;
    act(() => resizeTray?.());
    expect(textarea.style.height).toBe("240px");
    expect(textarea.style.maxHeight).toBe("240px");
  });
});

// On a phone, a blurred textarea closes the soft keyboard. Sending must leave
// focus where it was so the guardian can type the next turn straight away.
describe("composer focus on send", () => {
  it("keeps focus on the textarea when Send is pressed", () => {
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ onSend });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    textarea.focus();
    fireEvent.input(textarea, { target: { value: "hello" } });
    const send = screen.getByRole("button", { name: /send/i });

    fireEvent.pointerDown(send);
    // fireEvent returns false when a handler cancelled the event.
    expect(fireEvent.mouseDown(send)).toBe(false);
    fireEvent.click(send);

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);
  });

  it("refocuses the textarea when the press blurred it anyway", () => {
    renderComposer({ onSend: rs.fn().mockResolvedValue(undefined) });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    textarea.focus();
    fireEvent.input(textarea, { target: { value: "hello" } });
    const send = screen.getByRole("button", { name: /send/i });

    fireEvent.pointerDown(send);
    textarea.blur();
    fireEvent.click(send);

    expect(document.activeElement).toBe(textarea);
  });

  it("does not pull focus into the textarea when it was not focused", () => {
    renderComposer({ onSend: rs.fn().mockResolvedValue(undefined) });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    const send = screen.getByRole("button", { name: /send/i });

    fireEvent.pointerDown(send);
    fireEvent.click(send);

    expect(document.activeElement).not.toBe(textarea);
  });
});

describe("New chat draft", () => {
  const empty: NewChatDraft = {
    version: 1,
    text: "",
    projectPath: "default",
    agentMention: null,
    skill: null,
  };
  const draft: NewChatDraft = {
    ...empty,
    text: "  中文🙂\nunsent  ",
    projectPath: "research",
    agentMention: { appId: "app", agentName: "app/agent", appLabel: "App" },
    skill: { name: "skill" },
  };
  const input = () => screen.getByRole("textbox") as HTMLTextAreaElement;

  it("synchronously restores text and context on remount, without waiting for identity or settings", async () => {
    saveNewChatDraft(draft);
    let resolveSettings!: (value: Record<string, unknown>) => void;
    const settingsPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve;
    });
    const first = renderComposer(
      { persistNewChatDraft: true, showProjectSelector: true },
      { settingsPromise },
    );
    expect(input().value).toBe(draft.text);
    expect(input().selectionStart).toBe(draft.text.length);
    fireEvent.input(input(), { target: { value: "edited before settings" } });
    await act(async () => resolveSettings({}));
    expect(loadNewChatDraft()).toEqual({ ...draft, text: "edited before settings" });
    first.unmount();
    renderComposer({ persistNewChatDraft: true });
    expect(input().value).toBe("edited before settings");
    expect(loadNewChatDraft()).toEqual({ ...draft, text: "edited before settings" });
  });

  it("restores a draft device folder and sends it with the first turn", async () => {
    const deviceFolder = {
      deviceId: "mac",
      deviceName: "macbook",
      path: "/Users/ray/code",
      home: "/Users/ray",
    };
    saveNewChatDraft({ ...empty, text: "run tests", deviceFolder });
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ persistNewChatDraft: true, showProjectSelector: true, onSend });
    expect(screen.getByRole("button", { name: "Project" }).textContent).toContain("macbook:~/code");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({ projectPath: "default", deviceFolder });
  });

  it("opens on the device folder a sidebar folder group passes in", async () => {
    saveNewChatDraft({ ...empty, text: "run tests", projectPath: "research" });
    const deviceFolder = { deviceId: "mac", deviceName: "macbook", path: "/w", home: null };
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({
      persistNewChatDraft: true,
      showProjectSelector: true,
      onSend,
      initialDeviceFolder: deviceFolder,
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({ projectPath: "default", deviceFolder });
  });

  it("reads the menu's projects and devices in one request before the menu opens", async () => {
    const { fetchSpy } = renderComposer({ showProjectSelector: true });
    const reads = () =>
      fetchSpy.mock.calls
        .map(([input]) => String(input))
        .filter((url) => /\/api\/(chat\/locations|chat\/projects|devices)/.test(url));
    await waitFor(() => expect(reads()).toEqual(["/api/chat/locations?needsUpdate=1"]));

    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    // The cached answer draws the first level at once; opening only refreshes it.
    expect(screen.getByRole("option", { name: /Rome Cloud/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /macbook/ })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    await waitFor(() =>
      expect(reads()).toEqual([
        "/api/chat/locations?needsUpdate=1",
        "/api/chat/locations?needsUpdate=1",
      ]),
    );
  });

  it("drops a saved device folder when the composer opens with a project", async () => {
    const deviceFolder = { deviceId: "mac", deviceName: "macbook", path: "/w", home: null };
    saveNewChatDraft({ ...empty, text: "run tests", deviceFolder });
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({
      persistNewChatDraft: true,
      showProjectSelector: true,
      onSend,
      initialProjectName: "research",
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0].projectPath).toBe("research");
    expect(onSend.mock.calls[0][0].deviceFolder).toBeUndefined();
  });

  it("focuses without moving the current selection after restoring the end caret", () => {
    saveNewChatDraft(draft);
    const composerRef = createRef<ChatComposerHandle>();
    renderComposer({ persistNewChatDraft: true }, { composerRef });
    expect([input().selectionStart, input().selectionEnd]).toEqual([
      draft.text.length,
      draft.text.length,
    ]);
    act(() => composerRef.current?.focus());
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([
      draft.text.length,
      draft.text.length,
    ]);
    input().setSelectionRange(2, 5);
    input().blur();
    act(() => composerRef.current?.focus());
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([2, 5]);
  });

  it("does not save an old composer's edits after another tab changes auth", () => {
    saveNewChatDraft(draft);
    const first = renderComposer({ persistNewChatDraft: true });
    expect(input().value).toBe(draft.text);
    localStorage.setItem("rome:auth-epoch", "other-tab-logout");
    fireEvent.input(input(), { target: { value: "edited old user's text" } });
    expect(sessionStorage.getItem("rome:new-chat-draft")).toBeNull();
    first.unmount();
    renderComposer({ persistNewChatDraft: true });
    expect(input().value).toBe("");
  });

  it("does not write a failed snapshot back after another tab changes auth", async () => {
    const composerRef = createRef<ChatComposerHandle>();
    let rejectSend!: (error: Error) => void;
    renderComposer(
      {
        persistNewChatDraft: true,
        onSend: () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject;
          }),
      },
      { composerRef },
    );
    act(() => composerRef.current?.addFiles([new File(["fixture"], "notes.txt")]));
    fireEvent.input(input(), { target: { value: "old user's message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    localStorage.setItem("rome:auth-epoch", "other-tab-logout");
    await act(async () => rejectSend(new Error("create failed")));
    expect(sessionStorage.getItem("rome:new-chat-draft")).toBeNull();
  });

  it("keeps deletion deleted on remount", () => {
    saveNewChatDraft({ ...empty, text: "delete me" });
    const first = renderComposer({ persistNewChatDraft: true });
    fireEvent.input(input(), { target: { value: "" } });
    expect(loadNewChatDraft()).toBeNull();
    first.unmount();
    renderComposer({ persistNewChatDraft: true });
    expect(input().value).toBe("");
  });

  it("clears text and context storage at send start", () => {
    saveNewChatDraft(draft);
    renderComposer({ persistNewChatDraft: true, onSend: () => new Promise<void>(() => {}) });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(input().value).toBe("");
    expect(loadNewChatDraft()).toBeNull();
  });

  it.each([
    false,
    true,
  ])("restores a failed send locally, but saves only before session creation (created %s)", async (created) => {
    saveNewChatDraft(draft);
    const onSend = rs.fn((_snapshot, controls: ChatComposerSendControls) => {
      if (created) controls.onSessionCreated?.();
      return Promise.reject(new Error(created ? "postTurn failed" : "createSession failed"));
    });
    renderComposer({ persistNewChatDraft: true, onSend });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(input().value).toBe(draft.text));
    expect(loadNewChatDraft()).toEqual(created ? null : draft);
  });

  it("restores storage, attachments included, after an attachment send fails before session creation", async () => {
    saveNewChatDraft(draft);
    const composerRef = createRef<ChatComposerHandle>();
    let rejectSend!: (error: Error) => void;
    const first = renderComposer(
      {
        persistNewChatDraft: true,
        onSend: () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject;
          }),
      },
      { composerRef },
    );
    act(() => composerRef.current?.addFiles([new File(["fixture"], "notes.txt")]));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(input().value).toBe(draft.text);
    expect(input().disabled).toBe(true);
    expect(loadNewChatDraft()).toBeNull();
    await act(async () => rejectSend(new Error("create failed")));
    await waitFor(() =>
      expect(loadNewChatDraft()).toEqual({
        ...draft,
        uploads: [{ id: expect.any(String), file: expect.any(File) }],
      }),
    );
    expect(input().value).toBe(draft.text);
    expect(input().disabled).toBe(false);
    first.unmount();
    renderComposer({ persistNewChatDraft: true });
    expect(input().value).toBe(draft.text);
    expect(screen.getByText("notes.txt")).toBeTruthy();
  });

  it.each([
    [false, "puts the failed message back"],
    [true, "keeps a newer draft"],
  ])("after the page is left mid-upload and the send fails, New chat %s", async (newer) => {
    saveNewChatDraft(draft);
    const composerRef = createRef<ChatComposerHandle>();
    let rejectSend!: (error: Error) => void;
    const first = renderComposer(
      {
        persistNewChatDraft: true,
        onSend: () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject;
          }),
      },
      { composerRef },
    );
    act(() => composerRef.current?.addFiles([new File(["fixture"], "notes.txt")]));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(loadNewChatDraft()).toBeNull();
    first.unmount();
    if (newer) saveNewChatDraft({ ...draft, text: "newer draft" });

    await act(async () => rejectSend(new Error("create failed")));

    expect(loadNewChatDraft()).toEqual(
      newer
        ? { ...draft, text: "newer draft" }
        : { ...draft, uploads: [{ id: expect.any(String), file: expect.any(File) }] },
    );
  });

  it.each([
    false,
    true,
  ])("clears in-flight edits on adoption only while the original composer is mounted (unmounted %s)", async (unmounted) => {
    let adopt!: () => void;
    const first = renderComposer({
      persistNewChatDraft: true,
      onSend: (_snapshot, controls) =>
        new Promise<void>((resolve) => {
          adopt = () => {
            controls.onSessionCreated?.();
            resolve();
          };
        }),
    });
    fireEvent.input(input(), { target: { value: "first send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    if (unmounted) {
      first.unmount();
      renderComposer({ persistNewChatDraft: true });
    }
    fireEvent.input(input(), { target: { value: "newer draft" } });
    expect(loadNewChatDraft()?.text).toBe("newer draft");
    await act(async () => adopt());
    expect(input().value).toBe("newer draft");
    expect(loadNewChatDraft()?.text ?? null).toBe(unmounted ? "newer draft" : null);
  });

  it("does not replace a newer draft on failure", async () => {
    let reject!: (error: Error) => void;
    renderComposer({
      persistNewChatDraft: true,
      onSend: () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    });
    fireEvent.input(input(), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.input(input(), { target: { value: "newer" } });
    await act(async () => reject(new Error("create failed")));
    expect(input().value).toBe("newer");
    expect(loadNewChatDraft()?.text).toBe("newer");
  });

  it("keeps newer text when an existing-session send fails", async () => {
    let rejectSend!: (error: Error) => void;
    renderComposer({
      persistNewChatDraft: false,
      onSend: () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    });
    fireEvent.input(input(), { target: { value: "failed message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.input(input(), { target: { value: "newer text" } });
    await act(async () => rejectSend(new Error("post failed")));
    expect(input().value).toBe("newer text");
  });

  it("restores a failed existing-session send when no newer text replaced it", async () => {
    let rejectSend!: (error: Error) => void;
    renderComposer({
      persistNewChatDraft: false,
      onSend: () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    });
    fireEvent.input(input(), { target: { value: "failed message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => rejectSend(new Error("post failed")));
    expect(input().value).toBe("failed message");
  });

  it("does not load or persist an existing-session composer's edits", () => {
    saveNewChatDraft(draft);
    renderComposer({ persistNewChatDraft: false });
    expect(input().value).toBe("");
    fireEvent.input(input(), { target: { value: "session reply" } });
    expect(loadNewChatDraft()).toEqual(draft);
  });

  it("keeps an unrelated draft and selected skill/uploads when Rome News submits its own prompt", async () => {
    saveNewChatDraft(draft);
    const composerRef = createRef<ChatComposerHandle>();
    const onSend = rs.fn((_snapshot, controls: ChatComposerSendControls) => {
      controls.onSessionCreated?.();
      return Promise.resolve();
    });
    renderComposer({ persistNewChatDraft: true, onSend }, { composerRef });
    const file = new File(["fixture"], "notes.txt");
    act(() => composerRef.current?.addFiles([file]));
    await act(async () => composerRef.current?.submit("News prompt"));
    expect(onSend.mock.calls[0][0]).toMatchObject({
      text: "News prompt",
      skillName: "skill",
      uploads: [{ file }],
    });
    expect(input().value).toBe(draft.text);
    expect(loadNewChatDraft()).toEqual(draft);
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
  });
});

describe("composer model picker in an open chat", () => {
  it("shows and changes the chat's own pick, and sends without one", async () => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    const onChange = rs.fn();
    const { fetchSpy } = renderComposer(
      {
        onSend,
        showModelSelector: true,
        chatModelSelection: { value: "openai/gpt-6-luna", onChange },
      },
      { settings: { webchatLargeModel: "claude-opus-5-5" } },
    );

    const trigger = await screen.findByRole("button", { name: "Model" });
    await waitFor(() => expect(trigger.textContent).toContain("GPT-6 Luna"));
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: /Opus 5\.6/ }));

    expect(onChange).toHaveBeenCalledWith("anthropic/claude-opus-5-6[1m]");
    // The chat stores its pick; the default for new chats is left alone.
    expect(fetchSpy.mock.calls.some(([, init]) => init?.method && init.method !== "GET")).toBe(
      false,
    );

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].largeModelSelection).toBeUndefined();
  });

  it.each([
    false,
    true,
  ])("keeps the model local to the draft (new agent draft: %s)", async (prefill) => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    const id = "opencode/google/gemini-3.8-flash";
    const { fetchSpy, rerenderWith } = renderComposer(
      { onSend, newWebChat: true, showModelSelector: true },
      { newChatModels: [id], settings: { webchatLargeModel: "openai/gpt-6-luna" } },
    );
    await user.click(await screen.findByRole("button", { name: "Model" }));
    await user.type(screen.getByPlaceholderText("Search models…"), "gemini");
    await user.click(await screen.findByRole("option", { name: /Gemini/ }));
    if (prefill) {
      rerenderWith({
        onSend,
        newWebChat: true,
        showModelSelector: true,
        initialAgentMention: { appId: "app", agentName: "app/agent", appLabel: "App" },
      });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Model" }).textContent).toContain("GPT-6 Luna"),
      );
    }
    expect(fetchSpy.mock.calls.some(([, init]) => init?.method && init.method !== "GET")).toBe(
      false,
    );
    const textarea = screen.getByRole("textbox");
    fireEvent.input(textarea, { target: { value: "@helper hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    if (prefill) {
      expect(onSend.mock.calls[0][0]).toMatchObject({
        agentMention: { agentName: "app/agent" },
      });
      // Back on the saved model, which core applies.
      expect(onSend.mock.calls[0][0].largeModelSelection).toBeUndefined();
      return;
    }
    expect(onSend.mock.calls[0][0].agentMention).toBeFalsy();
    expect(onSend.mock.calls[0][0].largeModelSelection).toBe(id);
    expect(onSend.mock.calls[0][0].reasoningEffort).toBeUndefined();
  });

  it.each([
    ["unknown", undefined],
    ["known", []],
  ])("leaves the saved model to core while the ChatGPT plan is %s, and sends one picked here", async (_plan, modelsNotInPlan) => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer(
      { onSend, showModelSelector: true },
      { settings: { webchatLargeModel: "openai/gpt-6.2-sol" }, modelsNotInPlan },
    );
    const trigger = await screen.findByRole("button", { name: "Model" });
    await waitFor(() => expect(trigger.textContent).toContain("GPT-6.2 Sol"));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].largeModelSelection).toBeUndefined();

    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: /GPT-6\.3 Astra/ }));
    fireEvent.input(textarea, { target: { value: "again" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0].largeModelSelection).toBe("openai/gpt-6.3-astra");
  });

  it("sends a model picked before the ChatGPT plan was known, whatever the plan serves", async () => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    let planRead!: (models: string[]) => void;
    renderComposer(
      { onSend, showModelSelector: true },
      { modelsNotInPlan: new Promise((resolve) => (planRead = resolve)) },
    );
    const trigger = await screen.findByRole("button", { name: "Model" });
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: /GPT-6\.3 Astra/ }));
    await act(async () => {
      planRead(["openai/gpt-6.3-astra", "openai/gpt-6.2-sol"]);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(trigger.textContent).toContain("GPT-6.3 Astra");
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].largeModelSelection).toBe("openai/gpt-6.3-astra");
  });

  it("shows the saved model as it is now, and keeps one picked here over a later settings read", async () => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    let settingsRead!: (settings: Record<string, unknown>) => void;
    const { queryClient } = renderComposer(
      { onSend, showModelSelector: true },
      { settingsPromise: new Promise((resolve) => (settingsRead = resolve)) },
    );
    const trigger = await screen.findByRole("button", { name: "Model" });
    await act(async () => settingsRead({ webchatLargeModel: "openai/gpt-6.2-sol" }));
    await waitFor(() => expect(trigger.textContent).toContain("GPT-6.2 Sol"));
    // Another tab saved a different one.
    act(() => {
      queryClient.setQueryData(["settings"], { webchatLargeModel: "openai/gpt-6-luna" });
    });
    await waitFor(() => expect(trigger.textContent).toContain("GPT-6 Luna"));

    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: /Opus 5\.6/ }));
    act(() => {
      queryClient.setQueryData(["settings"], { webchatLargeModel: "openai/gpt-6.2-sol" });
    });
    expect(trigger.textContent).toContain("Opus 5.6");
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].largeModelSelection).toBe("anthropic/claude-opus-5-6[1m]");
  });

  it("shows a draft on Auto when the ChatGPT plan does not serve the saved model", async () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    const { fetchSpy } = renderComposer(
      { onSend, showModelSelector: true },
      {
        settings: { webchatLargeModel: "openai/gpt-6.2-sol" },
        modelsNotInPlan: ["openai/gpt-6.2-sol"],
      },
    );
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    const trigger = await screen.findByRole("button", { name: "Model" });
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some(([input]) => String(input) === "/api/ai-tools/default")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(trigger.textContent).toContain("Auto"));
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].largeModelSelection).toBeUndefined();
    // The saved preference is left as it was.
    expect(fetchSpy.mock.calls.some(([, init]) => init?.method && init.method !== "GET")).toBe(
      false,
    );
  });
});

describe("composer reasoning effort", () => {
  it("leaves effort to the server until the chat's model is known", async () => {
    const composerRef = createRef<ChatComposerHandle>();
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer({ effortLocked: true, onSend }, { composerRef });
    expect(composerRef.current?.getMetadataSnapshot().reasoningEffort).toBeUndefined();
    await act(async () => composerRef.current?.submit("hello"));
    expect(onSend.mock.calls[0][0].reasoningEffort).toBeUndefined();
  });

  it("offers Balanced, saves it as the default, and sends the message at medium", async () => {
    stubCoarsePointer(false);
    const user = userEvent.setup();
    const onSend = rs.fn().mockResolvedValue(undefined);
    const { fetchSpy } = renderComposer(
      { onSend },
      { settings: { webchatReasoningEffort: "high" } },
    );

    const trigger = await screen.findByRole("button", { name: "Reasoning effort" });
    await waitFor(() => expect(trigger.textContent).toBe("Think"));
    await user.click(trigger);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Fast",
      "Balanced",
      "Think",
      "Ultrathink",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Balanced" }));

    expect(trigger.textContent).toBe("Balanced");
    const saved = fetchSpy.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(saved?.[1]?.body))).toEqual({ webchatReasoningEffort: "medium" });
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].reasoningEffort).toBe("medium");
  });

  it("shows a task chat's model and effort as a plain label, and sends its effort", async () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderComposer(
      {
        onSend,
        chatId: "task-1",
        showModelSelector: true,
        chatModelSelection: { value: "anthropic/claude-sonnet-5-5", onChange: rs.fn() },
        taskRunsAt: { effort: "medium", depth: "standard" },
      },
      { settings: { webchatReasoningEffort: "high" } },
    );

    const label = document.querySelector("[data-task-runs-at]");
    // The effort as the provider is asked for it, the depth by name in the hint.
    expect(label?.textContent).toBe("Sonnet 5.5·medium");
    expect(label?.getAttribute("title")).toBe("Standard depth. Ask the Concierge to change it.");
    // No menus to open: neither shows as a button.
    expect(screen.queryByRole("button", { name: "Reasoning effort" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][0].reasoningEffort).toBe("medium");
  });

  it("opens at a saved medium", async () => {
    stubCoarsePointer(false);
    renderComposer({}, { settings: { webchatReasoningEffort: "medium" } });
    const trigger = await screen.findByRole("button", { name: "Reasoning effort" });
    await waitFor(() => expect(trigger.textContent).toBe("Balanced"));
  });
});

describe("composer reply", () => {
  const reply: ReplyTarget = { messageId: "a1", author: "agent", preview: "Fly to Lisbon." };
  let replyDraft: ReplyDraft | null = null;
  function GrabReplyDraft() {
    replyDraft = useReplyDraft();
    return null;
  }

  function renderWithReply(onSend: ChatComposerProps["onSend"]) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) =>
      String(input) === "/api/settings"
        ? Response.json({})
        : Response.json({}, { status: 404 })) as typeof fetch);
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ReplyDraftHarness initial={reply}>
            <ChatComposer onSend={onSend} />
            <GrabReplyDraft />
          </ReplyDraftHarness>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it("shows the chip, sends the reply with the message, then clears it", async () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockResolvedValue(undefined);
    renderWithReply(onSend);
    expect(await screen.findByText("Fly to Lisbon.")).toBeTruthy();

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "and then?" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend.mock.calls[0][0]).toMatchObject({ text: "and then?", replyTo: reply });
    await waitFor(() => expect(screen.queryByText("Fly to Lisbon.")).toBeNull());
  });

  it("puts the reply back when the send fails", async () => {
    stubCoarsePointer(false);
    const onSend = rs.fn().mockRejectedValue(new Error("offline"));
    renderWithReply(onSend);
    await screen.findByText("Fly to Lisbon.");

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "and then?" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Fly to Lisbon.")).toBeTruthy();
  });

  it("leaves a reply dropped while the send was failing dropped", async () => {
    stubCoarsePointer(false);
    let fail: (error: Error) => void = () => {};
    const onSend = rs.fn(() => new Promise<void>((_, reject) => (fail = reject)));
    renderWithReply(onSend);
    await screen.findByText("Fly to Lisbon.");

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "and then?" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(screen.queryByText("Fly to Lisbon.")).toBeNull());
    act(() => replyDraft?.set({ messageId: "a2", author: "agent", preview: "Take the train." }));
    act(() => replyDraft?.dropReply());

    await act(async () => fail(new Error("offline")));

    expect(screen.queryByText("Fly to Lisbon.")).toBeNull();
    expect(screen.queryByText("Take the train.")).toBeNull();
  });

  it("drops the reply on Escape from the textarea", async () => {
    stubCoarsePointer(false);
    renderWithReply(rs.fn());
    await screen.findByText("Fly to Lisbon.");

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });

    expect(screen.queryByText("Fly to Lisbon.")).toBeNull();
  });
});

describe("ChatComposer when the chat around it renders", () => {
  it("is not drawn again for a render that hands it the same props", async () => {
    mockComposerFetch();
    const props: ChatComposerProps = { onSend: rs.fn(), isStreaming: true, onStop: rs.fn() };
    function Chat() {
      const [renders, setRenders] = useState(0);
      return (
        <>
          <button type="button" onClick={() => setRenders((count) => count + 1)}>
            {`chat render ${renders}`}
          </button>
          <ChatComposer {...props} />
        </>
      );
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <Chat />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("textbox");
    composerRenders.count = 0;

    for (let i = 0; i < 20; i++) {
      fireEvent.click(screen.getByRole("button", { name: /chat render/ }));
    }

    expect(screen.getByRole("button", { name: "chat render 20" })).toBeTruthy();
    expect(composerRenders.count).toBe(0);
  });
});
