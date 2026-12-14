// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { AppAskRome } from "@/components/app-ask-rome";
import { AppWidget } from "@/pages/free/AppWidget";
import {
  createWorkspaceEventBus,
  WorkspaceEventBusContext,
} from "@/pages/free/workspace-event-bus";
import { ReplyBar } from "./ReplyBar";
import {
  APP_ASK_ROME_ADD,
  APP_ASK_ROME_EVENT,
  APP_ASK_ROME_OFF,
  APP_ASK_ROME_ON,
  APP_ASK_ROME_READY,
  type AppAskRomeEvent,
  appComment,
  appPageOf,
  appQuoteLabel,
  foldAppComments,
} from "./app-quote";
import { ReplyDraftProvider, type DraftComment, type ReplyDraft } from "./reply-draft";

rs.mock("@/hooks/use-apps", () => ({
  useAppsList: () => ({ apps: [{ id: "mirror", displayName: "Mirror" }] }),
}));
rs.mock("@/lib/analytics", () => ({ trackWidgetRender: rs.fn() }));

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

    const sent = foldAppComments("and compare with last week", [fromApp, onMessage]);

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
    expect(foldAppComments("hi", comments)).toEqual({ text: "hi", comments });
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

describe("Ask Rome on an app's page in the side panel", () => {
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
    const heard: AppAskRomeEvent[] = [];
    bus.on<AppAskRomeEvent>(APP_ASK_ROME_EVENT, (event) => heard.push(event));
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
        quote: "12 this week",
        note: "why?",
        app: { appId: "mirror", name: "Mirror", page: appPageOf(frame.location) },
      },
    ]);
  });

  it("is offered once the chat's first message makes it, not before", () => {
    const bus = createWorkspaceEventBus();
    const heard: AppAskRomeEvent[] = [];
    bus.on<AppAskRomeEvent>(APP_ASK_ROME_EVENT, (event) => heard.push(event));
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
