// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { AppAskRome, AppPageAskRome } from "@/components/app-ask-rome";
import { IDBFactory } from "fake-indexeddb";
import {
  currentAuthEpoch,
  forgetChatDraftsForTests,
  loadChatDraft,
  loadChatDrafts,
  resetChatDraftsForTests,
  saveChatDraft,
  settleChatDraftWritesForTests,
} from "@/lib/chat-draft-storage";
import { AppWidget } from "@/pages/free/AppWidget";
import * as authState from "@/lib/auth-state" with { rstest: "importActual" };
import {
  createWorkspaceEventBus,
  WorkspaceEventBusContext,
} from "@/pages/free/workspace-event-bus";
import { ReplyBar } from "./ReplyBar";
import {
  APP_ASK_ROME_ADD,
  APP_ASK_ROME_OFF,
  APP_ASK_ROME_ON,
  APP_ASK_ROME_READY,
  appComment,
  appPageOf,
  appQuoteLabel,
} from "./app-quote";
import {
  ASK_ROME_COMMENT_EVENT,
  type AskRomeComment,
  foldSourcedComments,
} from "./comment-sources";
import { ReplyDraftProvider, type DraftComment, type ReplyDraft } from "./reply-draft";

rs.mock("@/hooks/use-apps", () => ({
  useAppsList: () => ({ apps: [{ id: "mirror", displayName: "Mirror" }] }),
}));
rs.mock("@/lib/analytics", () => ({ trackWidgetRender: rs.fn() }));
// The tab outside a signed-in shell: no app-change stream, and no query client needed.
rs.mock("@/lib/auth-state", () => ({
  ...authState,
  useAuthStateSnapshot: () => ({ ready: true, backendReachable: true, bootstrap: null }),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // jsdom lays nothing out, and its ranges have no box.
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const mirror = { appId: "mirror", name: "Mirror", page: "/apps/mirror/weekly?week=48" };

describe("a quote from an app's page", () => {
  it("names the app and the page's route, and only the app on its home page", () => {
    expect(appQuoteLabel(mirror)).toBe("Mirror · weekly");
    expect(appQuoteLabel({ ...mirror, page: "/apps/mirror" })).toBe("Mirror");
    expect(appQuoteLabel({ ...mirror, page: "/apps/mirror/?tab=1" })).toBe("Mirror");
  });

  it("takes the page from the tab's frame, without the full page's prefix", () => {
    expect(appPageOf({ pathname: "/full/apps/mirror/weekly", search: "?week=48" })).toBe(
      "/apps/mirror/weekly?week=48",
    );
  });

  it("is sent ahead of the text as a block quote that links its page, with its note", () => {
    const fromApp = {
      ...appComment({ quote: "Chats\n\n12 this week", note: "why so few?", app: mirror }),
      id: "a",
    };
    const onMessage: DraftComment = {
      id: "m",
      note: "",
      quotes: [{ messageId: "m1", author: "agent", quote: "Fly to Lisbon." }],
    };

    const sent = foldSourcedComments("and compare with last week", [fromApp, onMessage]);

    expect(sent.text).toBe(
      [
        "> Chats\n>\n> 12 this week\n> — [Mirror · weekly](</apps/mirror/weekly?week=48>)",
        "why so few?",
        "and compare with last week",
      ].join("\n\n"),
    );
    // A comment on a message still goes as a comment.
    expect(sent.comments).toEqual([onMessage]);
  });

  it("leaves a send without one as it is", () => {
    const comments: DraftComment[] = [];
    expect(foldSourcedComments("hi", comments)).toEqual({ text: "hi", comments });
  });

  it("is a chip that names the app, and its quote opens the app", () => {
    const showApp = rs.fn();
    const comment = { ...appComment({ quote: "12 this week", note: "", app: mirror }), id: "a" };
    const draft = {
      sessionId: "s1",
      target: null,
      set: rs.fn(),
      clear: rs.fn(),
      dropReply: rs.fn(),
      restore: rs.fn(),
      comments: [comment],
      removeComment: rs.fn(),
      showApp,
    } as unknown as ReplyDraft;
    const { container } = render(
      <ReplyDraftProvider value={draft}>
        <ReplyBar />
      </ReplyDraftProvider>,
    );

    expect(container.querySelector("[data-comment-chip]")?.textContent).toContain(
      "Mirror · 12 this week",
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment: 12 this week" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Mirror" }));
    expect(showApp).toHaveBeenCalledWith("mirror");
  });
});

/** An app mounted in a shadow root, as the app host mounts it. */
function App({ children }: { children?: ReactNode }) {
  return (
    <>
      <div
        data-app-id="mirror"
        ref={(host) => {
          if (!host || host.shadowRoot) return;
          host.attachShadow({ mode: "open" }).innerHTML =
            "<div><h2>Chats</h2><p>12 this week</p></div>";
        }}
      />
      {children}
    </>
  );
}

/** Selects the app's text: jsdom keeps no selection in a shadow tree, so the composed range stands in. */
function selectApp() {
  const root = document.querySelector("[data-app-id]")!.shadowRoot!;
  const [heading, line] = root.querySelectorAll("h2, p");
  const composed = new StaticRange({
    startContainer: heading!.firstChild!,
    startOffset: 0,
    endContainer: line!.firstChild!,
    endOffset: 2,
  });
  rs.spyOn(document, "getSelection").mockReturnValue({
    rangeCount: 1,
    getComposedRanges: () => [composed],
    removeAllRanges: () => {},
  } as unknown as Selection);
  fireEvent.pointerUp(document);
}

describe("Ask Rome on an app's page in the side panel", () => {
  /** The page in a frame: its parent is the frame's host window. */
  function inFrame() {
    const host = document.createElement("iframe");
    document.body.append(host);
    const parent = host.contentWindow!;
    const posted = rs.spyOn(parent, "postMessage").mockImplementation(() => {});
    Object.defineProperty(window, "parent", { value: parent, configurable: true });
    const answer = (data: unknown) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", { data, origin: window.location.origin, source: parent }),
        );
      });
    return { posted, answer };
  }

  afterEach(() => {
    Object.defineProperty(window, "parent", { value: window, configurable: true });
  });

  it("offers nothing until the tab says its chat takes comments", async () => {
    const { posted, answer } = inFrame();
    render(
      <App>
        <AppAskRome appId="mirror" />
      </App>,
    );
    expect(posted).toHaveBeenCalledWith({ type: APP_ASK_ROME_READY }, window.location.origin);

    selectApp();
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.queryByRole("button", { name: "Ask Rome" })).toBeNull();

    answer({ type: APP_ASK_ROME_ON });
    selectApp();
    expect(await screen.findByRole("button", { name: "Ask Rome" })).toBeTruthy();
  });

  it("offers itself on a picture the pointer reaches from inside the app, and goes after", async () => {
    const { answer } = inFrame();
    render(
      <App>
        <AppAskRome appId="mirror" />
      </App>,
    );
    answer({ type: APP_ASK_ROME_ON });
    const root = document.querySelector("[data-app-id]")!.shadowRoot!;
    const text = root.querySelector("p")!;
    const image = document.createElement("img");
    image.src = "/trail.jpg";
    image.getBoundingClientRect = () => new DOMRect(0, 0, 200, 200);
    root.append(image);
    // As a browser moves between two elements of one shadow root.
    const move = (to: Element, from: Element) => {
      fireEvent.pointerOver(to, { relatedTarget: from });
      fireEvent.pointerMove(to);
    };
    const button = () => document.querySelector("[data-ask-rome] button");
    move(image, text);
    await waitFor(() => expect(button()).toBeTruthy());
    move(text, image);
    await waitFor(() => expect(button()).toBeNull());
  });

  it("hands the selected text and the note to the tab", async () => {
    const { posted, answer } = inFrame();
    render(
      <App>
        <AppAskRome appId="mirror" />
      </App>,
    );
    answer({ type: APP_ASK_ROME_ON });
    selectApp();

    fireEvent.click(await screen.findByRole("button", { name: "Ask Rome" }));
    expect(document.querySelector("[data-ask-rome]")?.textContent).toContain("Chats 12");
    // jsdom lays nothing out, so the popover reads as detached from the selection.
    const note = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: " why so few? " } });
    fireEvent.keyDown(note, { key: "Enter" });

    expect(posted).toHaveBeenLastCalledWith(
      { type: APP_ASK_ROME_ADD, quote: "Chats\n12", note: "why so few?" },
      window.location.origin,
    );
    await waitFor(() => expect(document.querySelector("[data-ask-rome]")).toBeNull());
  });

  it("is passed on by the tab to the chat, named by the app and the page", () => {
    const bus = createWorkspaceEventBus();
    const heard: AskRomeComment[] = [];
    bus.on<AskRomeComment>(ASK_ROME_COMMENT_EVENT, (event) => heard.push(event));
    render(
      <WorkspaceEventBusContext.Provider value={bus}>
        <AppWidget appId="mirror" sessionId="s1" dragging={false} />
      </WorkspaceEventBusContext.Provider>,
    );
    const frame = (screen.getByTitle("Mirror") as HTMLIFrameElement).contentWindow!;
    const answered = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    const send = (data: unknown) =>
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: window.location.origin, source: frame }),
      );

    send({ type: APP_ASK_ROME_READY });
    expect(answered).toHaveBeenCalledWith({ type: APP_ASK_ROME_ON }, window.location.origin);

    send({ type: APP_ASK_ROME_ADD, quote: "12 this week", note: "why?" });
    expect(heard).toEqual([
      {
        quotes: [{ messageId: "", author: "guardian", quote: "12 this week" }],
        note: "why?",
        app: { appId: "mirror", name: "Mirror", page: appPageOf(frame.location) },
      },
    ]);

    // One on a picture carries the picture, and nothing that is no address.
    const src = "https://example.com/trail.jpg";
    send({ type: APP_ASK_ROME_ADD, quote: "Trail", note: "", picture: { src } });
    send({ type: APP_ASK_ROME_ADD, quote: "Trail", note: "", picture: { src: 1 } });
    expect(heard.slice(1).map((comment) => comment.picture)).toEqual([{ src }, undefined]);
  });

  it("tells the page when its chat takes no files, so only text offers it", () => {
    render(
      <WorkspaceEventBusContext.Provider value={createWorkspaceEventBus()}>
        <AppWidget appId="mirror" sessionId="s1" textOnly dragging={false} />
      </WorkspaceEventBusContext.Provider>,
    );
    const frame = (screen.getByTitle("Mirror") as HTMLIFrameElement).contentWindow!;
    const answered = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: APP_ASK_ROME_READY },
        origin: window.location.origin,
        source: frame,
      }),
    );
    expect(answered).toHaveBeenCalledWith(
      { type: APP_ASK_ROME_ON, textOnly: true },
      window.location.origin,
    );
  });

  it("is not offered beside a chat that takes no comments, as a chat on a connection", () => {
    const bus = createWorkspaceEventBus();
    const heard: AskRomeComment[] = [];
    bus.on<AskRomeComment>(ASK_ROME_COMMENT_EVENT, (event) => heard.push(event));
    render(
      <WorkspaceEventBusContext.Provider value={bus}>
        <AppWidget appId="mirror" sessionId="s1" takesComments={false} dragging={false} />
      </WorkspaceEventBusContext.Provider>,
    );
    const frame = (screen.getByTitle("Mirror") as HTMLIFrameElement).contentWindow!;
    const answered = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    const send = (data: unknown) =>
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: window.location.origin, source: frame }),
      );
    send({ type: APP_ASK_ROME_READY });
    send({ type: APP_ASK_ROME_ADD, quote: "12 this week", note: "" });
    expect(answered).not.toHaveBeenCalledWith({ type: APP_ASK_ROME_ON }, expect.anything());
    expect(heard).toEqual([]);
  });

  it("is offered once the chat's first message makes it, not before", () => {
    const bus = createWorkspaceEventBus();
    const heard: AskRomeComment[] = [];
    bus.on<AskRomeComment>(ASK_ROME_COMMENT_EVENT, (event) => heard.push(event));
    const tab = (sessionId?: string) => (
      <WorkspaceEventBusContext.Provider value={bus}>
        <AppWidget appId="mirror" sessionId={sessionId} dragging={false} />
      </WorkspaceEventBusContext.Provider>
    );
    const { rerender } = render(tab());
    const frame = (screen.getByTitle("Mirror") as HTMLIFrameElement).contentWindow!;
    const answered = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    const send = (data: unknown) =>
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: window.location.origin, source: frame }),
      );

    // A new chat's draft would not keep the comment, so the tab does not answer.
    send({ type: APP_ASK_ROME_READY });
    send({ type: APP_ASK_ROME_ADD, quote: "12 this week", note: "" });
    expect(answered).not.toHaveBeenCalledWith({ type: APP_ASK_ROME_ON }, expect.anything());
    expect(heard).toEqual([]);

    rerender(tab("s1"));
    expect(answered).toHaveBeenLastCalledWith({ type: APP_ASK_ROME_ON }, window.location.origin);
    rerender(tab());
    expect(answered).toHaveBeenLastCalledWith({ type: APP_ASK_ROME_OFF }, window.location.origin);
  });

  it("offers nothing again once the tab says its chat takes none", async () => {
    const { answer } = inFrame();
    render(
      <App>
        <AppAskRome appId="mirror" />
      </App>,
    );
    answer({ type: APP_ASK_ROME_ON });
    answer({ type: APP_ASK_ROME_OFF });
    selectApp();
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.queryByRole("button", { name: "Ask Rome" })).toBeNull();
  });

  it("is not answered outside a chat's workspace", () => {
    render(<AppWidget appId="mirror" sessionId="s1" dragging={false} />);
    const frame = (screen.getByTitle("Mirror") as HTMLIFrameElement).contentWindow!;
    const answered = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: APP_ASK_ROME_READY },
        origin: window.location.origin,
        source: frame,
      }),
    );
    expect(answered).not.toHaveBeenCalledWith({ type: APP_ASK_ROME_ON }, expect.anything());
  });
});

describe("Ask Rome on an app's own page", () => {
  const chat = {
    id: "concierge-app-1",
    name: "Mirror",
    main: false,
    appId: "mirror",
    appMain: true,
    unread: 0,
  };

  beforeEach(async () => {
    await resetChatDraftsForTests();
  });

  function LocationProbe() {
    const location = useLocation();
    return (
      <div data-testid="location">
        {JSON.stringify({ pathname: location.pathname, state: location.state })}
      </div>
    );
  }

  /** The app's own page at `/apps/mirror/weekly?week=48`, and what the chat button's open posts. */
  function renderPage(open: () => Response) {
    const posted: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/concierge/chats" && init?.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return open();
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/apps/mirror/weekly?week=48"]}>
          <App>
            <AppPageAskRome appId="mirror" appName="Mirror" />
          </App>
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return posted;
  }

  async function addNote(text: string) {
    selectApp();
    fireEvent.click(await screen.findByRole("button", { name: "Ask Rome" }));
    const note = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: text } });
    fireEvent.keyDown(note, { key: "Enter" });
  }

  it("opens the app main chat beside the app at this page, with the comment in its draft", async () => {
    const posted = renderPage(() => Response.json(chat));

    await addNote(" why so few? ");

    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("location").textContent!)).toEqual({
        pathname: "/chat/concierge-app-1",
        state: {
          widgets: [{ type: "app", appId: "mirror", route: "weekly", params: { week: "48" } }],
        },
      }),
    );
    expect(posted).toEqual([{ appId: "mirror", main: true }]);
    // Put in the composer, not sent: the owner sends it.
    expect(loadChatDraft("concierge-app-1")?.comments).toEqual([
      {
        id: expect.any(String),
        quotes: [{ messageId: "", author: "guardian", quote: "Chats\n12" }],
        note: "why so few?",
        app: { appId: "mirror", name: "Mirror", page: "/apps/mirror/weekly?week=48" },
      },
    ]);
    expect(document.querySelector("[data-ask-rome]")).toBeNull();
  });

  it("joins the comments the chat's draft already holds", async () => {
    saveChatDraft(
      "concierge-app-1",
      {
        comments: [
          { id: "old", note: "", quotes: [{ messageId: "m1", author: "agent", quote: "Hi" }] },
        ],
      },
      currentAuthEpoch(),
    );
    renderPage(() => Response.json(chat));

    await addNote("");

    await waitFor(() => expect(loadChatDraft("concierge-app-1")?.comments).toHaveLength(2));
    expect(loadChatDraft("concierge-app-1")?.comments[0]?.id).toBe("old");
  });

  it("waits for the stored drafts on a first read slower than a second, and keeps their comments", async () => {
    const factory = new IDBFactory();
    rs.stubGlobal("indexedDB", factory);
    try {
      await resetChatDraftsForTests();
      await loadChatDrafts();
      const old = {
        id: "old",
        note: "",
        quotes: [{ messageId: "m1", author: "agent" as const, quote: "Hi" }],
      };
      saveChatDraft("concierge-app-1", { comments: [old] }, currentAuthEpoch());
      await settleChatDraftWritesForTests();
      // A new page whose first read of the drafts outlasts its one-second wait.
      forgetChatDraftsForTests();
      rs.stubGlobal("indexedDB", {
        open: (name: string, version?: number) => {
          const slow = {} as { result?: IDBDatabase; onsuccess?: () => void; onerror?: () => void };
          setTimeout(() => {
            const req = factory.open(name, version);
            req.onsuccess = () => {
              slow.result = req.result;
              slow.onsuccess?.();
            };
            req.onerror = () => slow.onerror?.();
          }, 2_500);
          return slow;
        },
      });
      await loadChatDrafts();
      expect(loadChatDraft("concierge-app-1")).toBeNull();
      renderPage(() => Response.json(chat));

      await addNote("why so few?");

      await waitFor(
        () =>
          expect(JSON.parse(screen.getByTestId("location").textContent!).pathname).toBe(
            "/chat/concierge-app-1",
          ),
        { timeout: 4_000 },
      );
      // Once the read lands, it must not put back a draft without the new comment.
      await act(() => new Promise((resolve) => setTimeout(resolve, 1_500)));
      expect(loadChatDraft("concierge-app-1")?.comments.map((c) => c.id ?? "")).toEqual([
        "old",
        expect.any(String),
      ]);
      expect(loadChatDraft("concierge-app-1")?.comments[1]?.note).toBe("why so few?");
    } finally {
      rs.unstubAllGlobals();
      await resetChatDraftsForTests();
    }
  }, 10_000);

  it("asks the server for the chat, which unarchives it, only once the drafts are read", async () => {
    forgetChatDraftsForTests();
    // A read that never ends.
    rs.stubGlobal("indexedDB", { open: () => ({}) });
    try {
      const posted = renderPage(() => Response.json(chat));
      await addNote("why so few?");
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(posted).toEqual([]);
      expect(JSON.parse(screen.getByTestId("location").textContent!).pathname).toBe(
        "/apps/mirror/weekly",
      );
    } finally {
      rs.unstubAllGlobals();
      forgetChatDraftsForTests();
      await resetChatDraftsForTests();
    }
  });

  it("keeps the card and its note when the chat cannot be opened", async () => {
    renderPage(() => Response.json({ error: "down" }, { status: 503 }));

    await addNote("why so few?");

    const add = document.querySelector<HTMLButtonElement>("[data-ask-rome] button[type=submit]")!;
    await waitFor(() => expect(add.disabled).toBe(false));
    expect((document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement).value).toBe(
      "why so few?",
    );
    expect(JSON.parse(screen.getByTestId("location").textContent!).pathname).toBe(
      "/apps/mirror/weekly",
    );
    expect(loadChatDraft("concierge-app-1")).toBeNull();
  });
});
