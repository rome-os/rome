// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef, memo, useContext, useImperativeHandle, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatMessage, ChatSession } from "@/lib/chat-types";
import type { UnreadAtOpen } from "@/components/chat/concierge-unread";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import * as chatApiModule from "@/lib/chat-api" with { rstest: "importActual" };
import * as streamingSessionsModule from "@/hooks/use-streaming-sessions" with {
  rstest: "importActual",
};
import { queueSave } from "@/components/concierge/chat-settings-saves";
import { requestConciergeJump } from "@/components/concierge/concierge-jump";
import { searchJumpState } from "@/lib/chat-search-jump";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { HOLD_STICK_EVENT } from "@/hooks/use-stick-to-bottom";
import { useReplyDraft } from "@/components/chat/reply/reply-draft";
import { MessageSharingContext, ShareMessageButton } from "@/components/chat/ShareMessageButton";
import { WidgetHostContext } from "@/components/chat/entries/widget-ui/turn-fields";
import type { ConciergeActivity } from "@rome/api-types/concierge-activity";
import { taskLink } from "@rome/api-types/task-link";
import { SlotOutlet, SlotProvider, useSlotOutlet } from "@/components/slot";
import {
  CONCIERGE_LEADING_SLOT,
  CONCIERGE_TITLEBAR_SLOT,
} from "@/components/concierge/ConciergeHeaderStatus";
import {
  TaskChatInPaneContext,
  ToolTasksContext,
  type ToolTasksHost,
} from "@/pages/free/tool-tasks";
import { ThemeProvider } from "@/hooks/use-theme";
import { LARGE_MODEL_OPTIONS } from "@/lib/chat-constants";
import { Chat } from "./Chat";
import { cacheChatMessages } from "./chat-message-cache";
import enChat from "@/i18n/locales/en/chat.json";
import zhChat from "@/i18n/locales/zh-CN/chat.json";
import { LiveEventsClientContext } from "@/hooks/use-live-events";
import type { LiveEventsClient } from "@/lib/live-events";
import { useUpgradeUnderWay } from "@/lib/upgrade-under-way";
import {
  acceptLatestSocket,
  FakeWebSocket,
  fakeSocketLiveEventsClient,
} from "@/test/fake-websocket";
import { applyAgentPlacement } from "@/pages/free/use-free-cells";
import { ToolTraceContext, type ToolTraceHost } from "@/pages/free/tool-trace";
import {
  getChatSettings,
  createSession,
  deleteSession,
  interruptTurn,
  getThreadPage,
  listSessionMessagePage,
  listSessionMessages,
  listSessionTurns,
  markSessionRead,
  openTurnStream,
  pinSession,
  postSessionTurn,
  renameSession,
  updateChatSettings,
  updateSessionModel,
} from "@/lib/chat-api";

let agentRoleLabel = enChat.roles.agent;
const t = (key: string) => (key === "roles.agent" ? agentRoleLabel : key);
const mockUseSessionIdentity = rs.hoisted(() => rs.fn());
const refreshModels = rs.hoisted(() => rs.fn(async () => {}));
const appsPanel = rs.hoisted(() => ({ collapsed: true, setCollapsed: rs.fn() }));
const mockUseChatTabStatus = rs.hoisted(() => rs.fn());
const conciergeInsertText = rs.hoisted(() => rs.fn());
// What the mocked Concierge composer was handed for a voice conversation's words.
const conciergeVoice = rs.hoisted(() => ({
  heard: null as null | ((text: string) => void),
  turn: null as null | ((text: string, inputId: string) => void),
  stopped: null as null | ((reason: "chat-refused") => void),
  start: null as null | (() => void),
}));
// The chats a voice conversation started in the mocked Concierge composer talks in.
const conciergeVoiceChats = rs.hoisted(() => [] as string[]);
import { useOutputLinks } from "@/components/chat/outputs/chat-outputs";
const conciergeAddFiles = rs.hoisted(() => rs.fn());
const conciergeStopVoiceInput = rs.hoisted(() => rs.fn());
const toast = rs.hoisted(() => ({
  loading: rs.fn(() => "finding"),
  error: rs.fn(),
  dismiss: rs.fn(),
}));
rs.mock("sonner", () => ({ toast }));
// How often the chat and its composer render: the chat calls this hook once
// per render, and the composer stand-in counts its own.
const renders = rs.hoisted(() => ({ chat: 0, composer: 0 }));

rs.mock("@/hooks/use-streaming-sessions", () => ({
  ...streamingSessionsModule,
  useStreamingSessions: () => {
    renders.chat += 1;
    return streamingSessionsModule.useStreamingSessions();
  },
}));

rs.mock("@/hooks/use-tab-status", () => ({
  useChatTabStatus: mockUseChatTabStatus,
}));

// `initReactI18next` too: any module that loads the app's i18n setup passes
// it to `i18next.use()`, which throws on an undefined plugin.
rs.mock("react-i18next", () => ({
  useTranslation: () => ({ t }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({
    data: {
      kind: "visitor",
      accountId: "acct-ana",
      email: "ana@example.com",
      avatarUrl: "https://example.com/ana.png",
    },
  }),
}));

rs.mock("@/components/chat/use-session-identity", () => ({
  useSessionIdentity: (id?: string | null) => ({ refreshModels, ...mockUseSessionIdentity(id) }),
}));

// The activity and the task list are tested on their own; here only what the
// header shows of them.
const mockConciergeActivity = rs.hoisted(() => rs.fn((): ConciergeActivity => ({ kind: "idle" })));
rs.mock("@/components/concierge/use-concierge-activity", () => ({
  useConciergeActivity: mockConciergeActivity,
}));
const mockOpenTaskList = rs.hoisted(() => rs.fn());
const taskSheet = rs.hoisted(() => ({ open: false }));
rs.mock("@/components/concierge/TaskListPane", () => ({
  useTaskList: () => ({ open: mockOpenTaskList, sheet: null, sheetOpen: taskSheet.open }),
}));

rs.mock("@/pages/free/workspace-context", () => ({
  snapshotWorkspaceForSend: () => null,
  useWorkspaceContextRegistry: () => null,
}));

rs.mock("@/pages/free/workspace-event-bus", () => ({
  useWorkspaceEventBus: () => null,
}));

rs.mock("@/pages/free/use-free-cells", () => ({
  applyAgentPlacement: rs.fn(),
  useFreeCells: () => ({
    addWidget: rs.fn(),
    placements: [],
    toolView: { activeId: null, collapsed: appsPanel.collapsed, unreadIds: [] },
    setToolsCollapsed: appsPanel.setCollapsed,
  }),
}));

// Mutable so a test can put the viewport away from the tail; reset in beforeEach.
const stickToBottom = rs.hoisted(() => ({ isAtBottom: true, scrollToBottom: rs.fn() }));

rs.mock("@/hooks/use-stick-to-bottom", () => ({
  HOLD_STICK_EVENT: "rome:hold-stick",
  // Callback refs, matching the real hook. Chat composes these with its own
  // refs and CALLS them, so a ref object here would throw on mount — and a
  // rs.mock factory is not checked against the module's real shape, so nothing
  // but a test run would catch it.
  useStickToBottom: () => ({
    contentRef: rs.fn(),
    scrollRef: rs.fn(),
    isAtBottom: stickToBottom.isAtBottom,
    scrollToBottom: stickToBottom.scrollToBottom,
  }),
}));

rs.mock("@/components/agent-trace/TraceDrawer", () => ({
  TraceDrawer: ({
    target,
    outlet,
    onClose,
  }: {
    target: { kind: string } | null;
    outlet: HTMLElement | null;
    onClose: () => void;
  }) =>
    target ? (
      <button
        type="button"
        data-testid="trace-drawer"
        data-outlet={outlet ? "tab" : "pending"}
        onClick={onClose}
      >
        {target.kind}
      </button>
    ) : null,
}));

rs.mock("@/components/chat/AgentAvatar", () => ({
  AgentAvatar: ({ iconUrl }: { iconUrl?: string | null }) =>
    iconUrl ? <span data-agent-avatar={iconUrl} /> : null,
}));

rs.mock("@/components/chat/ShareBar", () => ({
  ShareBar: ({
    selectedTurnIds,
    agentName,
    onExit,
  }: {
    selectedTurnIds: string[];
    agentName?: string;
    onExit: () => void;
  }) => (
    <>
      <div data-testid="share-bar" data-agent-name={agentName}>
        {selectedTurnIds.join(",")}
      </div>
      <button type="button" data-testid="share-exit" onClick={onExit}>
        exit
      </button>
    </>
  ),
}));

rs.mock("@/pages/free/WidgetPicker", () => ({
  WidgetPicker: () => null,
}));

function ReplyJump() {
  const reply = useReplyDraft();
  return (
    <>
      <button type="button" data-testid="reply-jump" onClick={() => reply?.jump?.("a2", "m-2")}>
        jump
      </button>
      <button
        type="button"
        data-testid="pick-reply"
        onClick={() =>
          reply?.set({ messageId: "a2", author: "agent", preview: "Lisbon", quote: "Lisbon" })
        }
      >
        reply
      </button>
      {/* A click on the quote of a message, which names m-1. */}
      <button type="button" data-testid="quote-jump" onClick={() => reply?.jump?.("m-1", "m-2")}>
        quote
      </button>
      {/* An older message the timeline has not loaded. */}
      <div data-testid="older-thread-message">
        <ShareMessageButton
          messageId="u-old"
          turn={{ sessionId: "session-1", turnId: "turn-old" }}
        />
      </div>
    </>
  );
}

rs.mock("@/components/chat/MessageList", () => ({
  MessageList: ({
    live,
    rows,
    onOpenStoredTrace,
    unreadFrom,
    contentRef,
    tail,
    feedback,
  }: {
    tail?: ReactNode;
    feedback?: boolean;
    unreadFrom?: string | null;
    contentRef: (node: HTMLElement | null) => void;
    onOpenStoredTrace: (target: unknown) => void;
    live: {
      identity: { name: string };
      writing?: { writing: boolean } | null;
      snapshot: { segments: unknown[]; summary: { totalSteps: number } } | null;
    };
    rows: {
      kind: string;
      key: string;
      message?: {
        id?: string;
        content: string;
        traceArchived?: boolean;
        sender?: { name: string | null; avatarUrl?: string | null; onBehalfOf?: { kind: string } };
      };
    }[];
  }) => (
    <>
      <div
        data-testid="message-list"
        data-output-links={useOutputLinks() ? "true" : ""}
        data-unread-from={unreadFrom ?? ""}
        data-writing={live.writing?.writing ? "true" : ""}
        data-feedback={feedback ? "true" : ""}
        data-reply={useReplyDraft() ? "true" : ""}
        data-sharing={useContext(MessageSharingContext) ? "true" : ""}
        data-widgets-read-only={useContext(WidgetHostContext)?.readOnly ? "true" : ""}
      >
        {live.identity.name}
      </div>
      {live.snapshot ? (
        <div
          data-testid="live-snapshot"
          data-steps={live.snapshot.summary.totalSteps}
          data-segments={live.snapshot.segments.length}
        />
      ) : null}
      <div data-testid="agent-anchor" data-timeline-anchor="a1 a2" />
      {unreadFrom ? <div data-concierge-unread-divider /> : null}
      <div data-concierge-transcript ref={contentRef} />
      <ReplyJump />
      <button
        type="button"
        onClick={() =>
          onOpenStoredTrace({
            kind: "stored",
            messageId: "trace-1",
            sessionId: "session-1",
            turnId: "turn-1",
            summary: { distinctApps: [], totalSteps: 1, invocationCounts: {} },
          })
        }
      >
        open stored trace
      </button>
      {rows
        .filter((row) => row.kind === "user")
        .map((row) => (
          <div
            key={row.key}
            data-testid="user-row"
            data-row-key={row.key}
            data-timeline-anchor={row.message?.id}
            data-sender={row.message?.sender?.name}
            data-on-behalf={row.message?.sender?.onBehalfOf?.kind}
            data-sender-avatar={row.message?.sender?.avatarUrl}
          >
            {/* The two boxes ConciergeBubble draws around a bubble, which can
              be wider than the bubble itself. */}
            <div data-testid="bubble-part" data-concierge-bubble-part>
              <div data-testid="bubble-box" data-bubble-box>
                <span data-testid="user-text">{row.message?.content}</span>
              </div>
            </div>
            {/* A popover of the message, drawn outside the chat as the real ones are. */}
            {createPortal(<div data-testid="portal-pad" />, document.body)}
            {row.message?.id ? <ShareMessageButton messageId={row.message.id} /> : null}
          </div>
        ))}
      {tail}
      {rows
        .filter((row) => row.kind === "trace")
        .map((row) => (
          <div
            key={row.key}
            data-testid="trace-row"
            data-row-key={row.key}
            data-archived={row.message?.traceArchived}
          />
        ))}
    </>
  ),
}));

rs.mock("@/components/chat/ChatComposer", () => ({
  // Expose the streaming state + Stop wiring so tests can drive stopMessage
  // the way the real composer's Stop button does.
  // Memoized, as the real one is: it renders again only for new props.
  ChatComposer: memo(function ChatComposer(props: {
    placeholder?: string;
    isStreaming?: boolean;
    onStop?: () => void;
    onSend?: (snapshot: unknown, controls: unknown) => Promise<void>;
    streamError?: string | { message: string } | null;
    taskRunsAt?: { effort?: string };
    chatModelSelection?: { onChange: (next: string) => void };
  }) {
    renders.composer += 1;
    return (
      <div
        data-testid="chat-composer"
        data-placeholder={props.placeholder ?? ""}
        data-streaming={props.isStreaming ? "true" : "false"}
        data-chat-effort={props.taskRunsAt?.effort ?? ""}
      >
        {props.streamError ? (
          <div data-testid="stream-error">
            {typeof props.streamError === "string" ? props.streamError : props.streamError.message}
          </div>
        ) : null}
        {props.isStreaming && props.onStop ? (
          <button type="button" data-testid="stop-button" onClick={props.onStop} />
        ) : null}
        <button
          type="button"
          data-testid="pick-auto"
          onClick={() => props.chatModelSelection?.onChange("auto")}
        />
        {props.onSend ? (
          <button
            type="button"
            data-testid="send-button"
            onClick={() =>
              void props
                .onSend?.(
                  { text: "hi", uploads: [], reasoningEffort: "medium", projectPath: "" },
                  { onUploadProgress: () => {}, signal: new AbortController().signal },
                )
                .catch(() => {})
            }
          />
        ) : null}
        {props.onSend ? (
          <button
            type="button"
            data-testid="send-reply-button"
            onClick={() =>
              void props
                .onSend?.(
                  {
                    text: "and then?",
                    uploads: [],
                    reasoningEffort: "medium",
                    projectPath: "",
                    inputId: "11111111-1111-4111-8111-111111111111",
                    replyTo: {
                      messageId: "a2",
                      author: "agent",
                      quote: "Lisbon",
                      preview: "Lisbon",
                    },
                  },
                  { onUploadProgress: () => {}, signal: new AbortController().signal },
                )
                .catch(() => {})
            }
          />
        ) : null}
        {props.onSend ? (
          <button
            type="button"
            data-testid="send-upload-button"
            onClick={() =>
              void props
                .onSend?.(
                  {
                    text: "look",
                    uploads: [
                      { id: "u1", file: new File(["png"], "image.png", { type: "image/png" }) },
                    ],
                    reasoningEffort: "medium",
                    projectPath: "",
                    inputId: "22222222-2222-4222-8222-222222222222",
                  },
                  { onUploadProgress: () => {}, signal: new AbortController().signal },
                )
                .catch(() => {})
            }
          />
        ) : null}
        {props.onSend ? (
          <button
            type="button"
            data-testid="send-text-button"
            onClick={() =>
              void props
                .onSend?.(
                  {
                    text: "sent at once",
                    uploads: [],
                    reasoningEffort: "medium",
                    projectPath: "",
                    inputId: "11111111-1111-4111-8111-111111111111",
                  },
                  { onUploadProgress: () => {}, signal: new AbortController().signal },
                )
                .catch(() => {})
            }
          />
        ) : null}
      </div>
    );
  }),
}));

// Concierge's composer: records programmatic fills and sends a fixed message.
rs.mock("@/components/chat/composer/ConciergeComposer", () => ({
  ConciergeComposer: forwardRef(function ConciergeComposer(
    props: {
      onSend?: (snapshot: unknown, controls: unknown) => Promise<void>;
      isStreaming?: boolean;
      onStop?: () => void;
      chatName?: string | null;
      placeholder?: string;
      suggestion?: string | null;
      onVoiceHeard?: (text: string) => void;
      onVoiceTurn?: (text: string, inputId: string) => void;
      onVoiceStopped?: (reason: "chat-refused") => void;
      onVoiceStart?: () => void;
      startChat?: () => Promise<string>;
    },
    ref,
  ) {
    const draft = useReplyDraft();
    conciergeVoice.heard = props.onVoiceHeard ?? null;
    conciergeVoice.turn = props.onVoiceTurn ?? null;
    conciergeVoice.stopped = props.onVoiceStopped ?? null;
    conciergeVoice.start = props.onVoiceStart ?? null;
    useImperativeHandle(ref, () => ({
      insertText: conciergeInsertText,
      addFiles: conciergeAddFiles,
      focus: () => {},
      stopVoiceInput: conciergeStopVoiceInput,
    }));
    return (
      <div
        data-testid="chat-composer"
        data-streaming={props.isStreaming ? "true" : "false"}
        data-chat-name={props.chatName ?? ""}
        data-placeholder={props.placeholder ?? ""}
        data-suggestion={props.suggestion ?? ""}
      >
        <button
          type="button"
          data-testid="concierge-send-button"
          onClick={() =>
            void props
              .onSend?.(
                {
                  text: "sent at once",
                  uploads: [],
                  reasoningEffort: "medium",
                  projectPath: "",
                  inputId: "11111111-1111-4111-8111-111111111111",
                  // As the real composer does: its reply.
                  ...(draft?.target ? { replyTo: draft.target } : {}),
                },
                { onUploadProgress: () => {}, signal: new AbortController().signal },
              )
              .catch(() => {})
          }
        />
        <button
          type="button"
          data-testid="concierge-send-in-conversation"
          onClick={() =>
            void props
              .onSend?.(
                {
                  text: "typed in a call",
                  uploads: [],
                  reasoningEffort: "medium",
                  projectPath: "",
                  // As the real composer does during a voice conversation.
                  priority: "next",
                },
                { onUploadProgress: () => {}, signal: new AbortController().signal },
              )
              .catch(() => {})
          }
        />
        {props.startChat ? (
          <button
            type="button"
            data-testid="concierge-voice-start"
            onClick={() =>
              void props
                .startChat?.()
                .then((id) => conciergeVoiceChats.push(id))
                .catch(() => {})
            }
          />
        ) : null}
        {props.isStreaming && props.onStop ? (
          <button type="button" data-testid="stop-button" onClick={props.onStop} />
        ) : null}
      </div>
    );
  }),
}));

rs.mock("@/components/chat/entries", () => ({
  renderFlatEntries: () => null,
  renderSingleEntry: () => null,
}));

rs.mock("@/lib/chat-api", () => {
  const listSessionMessages = rs.fn().mockResolvedValue([]);
  return {
    ...chatApiModule,
    createSession: rs.fn(),
    deleteSession: rs.fn(),
    renameSession: rs.fn().mockResolvedValue(undefined),
    updateChatSettings: rs.fn().mockResolvedValue(undefined),
    getChatSettings: rs.fn().mockResolvedValue({ name: "Calendar", workingFolders: [] }),
    listChatLocations: rs.fn().mockResolvedValue({
      projects: { rootPath: "/projects", defaultPath: "/projects/default", projects: [] },
      devices: [],
    }),
    pinSession: rs.fn().mockResolvedValue(undefined),
    updateSessionModel: rs.fn(chatApiModule.updateSessionModel),
    interruptTurn: rs.fn(),
    listSessionMessages,
    // A server with no reply chains to open, unless a test says otherwise.
    getThreadPage: rs.fn().mockResolvedValue(null),
    // The newest page reads like the whole list unless a test says otherwise.
    listSessionMessagePage: rs.fn(async (id: string) => {
      const all = await listSessionMessages(id);
      return all === null ? null : { messages: all, nextCursor: null };
    }),
    listSessionTurns: rs.fn().mockResolvedValue([{ turnId: "turn-1", status: "running" }]),
    markSessionRead: rs.fn().mockResolvedValue({
      sessionId: "session-1",
      lastSeenActivityAt: null,
      unread: false,
    }),
    openTurnStream: rs.fn((_turnId: string, signal?: AbortSignal) => {
      const body = new ReadableStream({
        start(controller) {
          signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return Promise.resolve(new Response(body));
    }),
    postSessionTurn: rs.fn(),
    postSessionTurnJson: rs.fn(),
  };
});

// A stand-in tool pane that follows the mocked saved pane state. A test that
// supplies its own provider inside `children` overrides it.
function pane(children: ReactNode) {
  const host: ToolTraceHost = {
    outlet: null,
    actions: null,
    paneOpen: !appsPanel.collapsed,
    setPaneCollapsed: appsPanel.setCollapsed,
    reveal: rs.fn(),
    set: rs.fn(),
  };
  return <ToolTraceContext.Provider value={host}>{children}</ToolTraceContext.Provider>;
}

/** A query client as the app gives every chat: the Concierge chat reads its task list through it. */
const queries = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Wraps what a test renders, and every rerender of it, in a query client of its own. */
function withQueries() {
  const client = queries();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function renderChat(children: ReactNode, live?: LiveEventsClient) {
  const routed = <MemoryRouter>{pane(children)}</MemoryRouter>;
  return render(
    live ? (
      <LiveEventsClientContext.Provider value={live}>{routed}</LiveEventsClientContext.Provider>
    ) : (
      routed
    ),
    { wrapper: withQueries() },
  );
}

class MockEventSource {
  static instances: MockEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();
  readyState = MockEventSource.OPEN;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string | URL) {
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener as (event: MessageEvent<string>) => void);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener as (event: MessageEvent<string>) => void);
  }

  emit(type: string, data: unknown) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  emitLifecycle(type: "open" | "error", readyState: number) {
    this.readyState = readyState;
    const event = new Event(type);
    for (const listener of this.listeners.get(type) ?? []) listener(event as MessageEvent<string>);
  }

  close() {}
}

beforeEach(() => {
  mockConciergeActivity.mockReturnValue({ kind: "idle" });
  appsPanel.collapsed = true;
  stickToBottom.isAtBottom = true;
  mockUseSessionIdentity.mockReturnValue({
    sessionName: null,
    pinnedAgentMention: null,
    archivedAt: null,
  });
});

afterEach(() => {
  rs.useRealTimers();
  cleanup();
  rs.clearAllMocks();
  rs.unstubAllGlobals();
  MockEventSource.instances = [];
});

describe("a pinned chat", () => {
  it("shows a member the way back to the default", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: null,
      pinnedAgentMention: null,
      archivedAt: null,
      pinnedModel: { by: "kept", providerId: "openai", selection: null, model: "gpt-6-luna" },
    });
    renderChat(<Chat sessionId="session-1" />);
    expect(await screen.findByTestId("pinned-model-hint")).toBeTruthy();
  });
});

describe("a chat with its own effort", () => {
  it("hands the composer the effort the chat stores, once it is read", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Lisbon flights",
      pinnedAgentMention: null,
      archivedAt: null,
      savedReasoningEffort: "medium",
    });
    renderChat(<Chat sessionId="task-1" />);
    const composer = await screen.findByTestId("chat-composer");
    await waitFor(() => expect(composer.dataset.chatEffort).toBe("medium"));
  });
});

describe("the sibling composer floor's wheel path", () => {
  it("scrolls the list for a wheel over the floor but leaves zoom and horizontal gestures alone", async () => {
    renderChat(<Chat sessionId="session-1" />);
    const floor = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-chat-floor]");
      expect(el).not.toBeNull();
      return el!;
    });
    const scroller = document.querySelector<HTMLElement>("[data-chat-scroller]")!;
    const scrollBy = rs.fn();
    scroller.scrollBy = scrollBy;
    expect(fireEvent.wheel(floor, { deltaY: -120, cancelable: true })).toBe(false);
    expect(scrollBy).toHaveBeenCalledWith({ top: -120 });
    scrollBy.mockClear();
    expect(fireEvent.wheel(floor, { deltaY: -120, ctrlKey: true, cancelable: true })).toBe(true);
    expect(fireEvent.wheel(floor, { deltaY: 1, deltaX: 120, cancelable: true })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("lets a scrollable input consume its wheel, then scrolls the list at the input's edge", async () => {
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(document.querySelector("[data-chat-floor]")).not.toBeNull());
    const floor = document.querySelector<HTMLElement>("[data-chat-floor]")!;
    const scroller = document.querySelector<HTMLElement>("[data-chat-scroller]")!;
    const scrollBy = rs.fn();
    scroller.scrollBy = scrollBy;
    const input = document.createElement("textarea");
    input.style.overflowY = "auto";
    Object.defineProperties(input, { scrollHeight: { value: 200 }, clientHeight: { value: 30 } });
    floor.append(input);
    input.scrollTop = 50;
    expect(fireEvent.wheel(input, { deltaY: 40, cancelable: true })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
    input.scrollTop = 170;
    expect(fireEvent.wheel(input, { deltaY: 40, cancelable: true })).toBe(false);
    expect(scrollBy).toHaveBeenCalledWith({ top: 40 });
  });
});

describe("Chat missing-session detection", () => {
  it("reports a confirmed missing session", async () => {
    rs.mocked(listSessionMessages).mockResolvedValueOnce(null);
    const onSessionNotFound = rs.fn();
    renderChat(<Chat sessionId="missing" onSessionNotFound={onSessionNotFound} />);

    await waitFor(() => expect(onSessionNotFound).toHaveBeenCalledWith("missing"));
  });

  it("does not report a temporary fetch failure as a missing session", async () => {
    rs.mocked(listSessionMessages).mockRejectedValueOnce(new Error("Service unavailable"));
    const onSessionNotFound = rs.fn();
    await act(async () => {
      renderChat(<Chat sessionId="session-1" onSessionNotFound={onSessionNotFound} />);
    });

    expect(listSessionMessages).toHaveBeenCalledWith("session-1");
    expect(onSessionNotFound).not.toHaveBeenCalled();
  });

  it("ignores a late missing-session response after leaving the chat", async () => {
    let resolveMessages!: (value: null) => void;
    rs.mocked(listSessionMessages).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMessages = resolve;
        }),
    );
    const onSessionNotFound = rs.fn();
    const { unmount } = renderChat(
      <Chat sessionId="missing" onSessionNotFound={onSessionNotFound} />,
    );
    unmount();

    await act(async () => resolveMessages(null));

    expect(onSessionNotFound).not.toHaveBeenCalled();
  });
});

describe("Chat trace in the tool pane", () => {
  function host(outlet: HTMLElement | null = null) {
    return {
      outlet,
      actions: null,
      paneOpen: true,
      setPaneCollapsed: rs.fn(),
      reveal: rs.fn(),
      set: rs.fn(),
    } satisfies ToolTraceHost;
  }
  const withHost = (toolTrace: ToolTraceHost, element: ReactNode) => (
    <ToolTraceContext.Provider value={toolTrace}>{element}</ToolTraceContext.Provider>
  );

  it("reveals the Trace tab and registers the open trace with the pane", async () => {
    const user = userEvent.setup();
    const toolTrace = host();
    renderChat(withHost(toolTrace, <Chat sessionId="session-1" />));
    expect(toolTrace.set).toHaveBeenLastCalledWith(expect.any(String), null);
    expect(toolTrace.reveal).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "open stored trace" }));
    expect(toolTrace.reveal).toHaveBeenCalledTimes(1);
    expect(toolTrace.set).toHaveBeenLastCalledWith(expect.any(String), {
      streaming: false,
      onClose: expect.any(Function),
    });
    // The pane draws the trace, so the chat no longer reserves room for a drawer.
    expect(screen.getByTestId("trace-drawer").getAttribute("data-outlet")).toBe("pending");
  });

  it("shows the expand control from the pane's open state, which counts a trace-held pane", async () => {
    const user = userEvent.setup();
    const toolTrace = { ...host(), paneOpen: false };
    const { rerender } = renderChat(withHost(toolTrace, <Chat sessionId="session-1" />));
    await user.click(screen.getByRole("button", { name: "chat.expandTools" }));
    expect(toolTrace.setPaneCollapsed).toHaveBeenCalledWith(false);

    rerender(
      <MemoryRouter>
        {withHost({ ...toolTrace, paneOpen: true }, <Chat sessionId="session-1" />)}
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button", { name: "chat.expandTools" })).toBeNull();
  });

  it("hands the pane's outlet to the drawer", async () => {
    const user = userEvent.setup();
    const outlet = document.createElement("div");
    renderChat(withHost(host(outlet), <Chat sessionId="session-1" />));
    await user.click(screen.getByRole("button", { name: "open stored trace" }));
    expect(screen.getByTestId("trace-drawer").getAttribute("data-outlet")).toBe("tab");
  });

  it("closes the trace when the pane's tab asks to close", async () => {
    const user = userEvent.setup();
    const toolTrace = host();
    renderChat(withHost(toolTrace, <Chat sessionId="session-1" />));
    await user.click(screen.getByRole("button", { name: "open stored trace" }));
    const tab = toolTrace.set.mock.calls.at(-1)?.[1] as { onClose: () => void };
    act(() => tab.onClose());

    expect(screen.queryByTestId("trace-drawer")).toBeNull();
    expect(toolTrace.set).toHaveBeenLastCalledWith(expect.any(String), null);
  });

  it("removes the tab when the chat goes away", async () => {
    const user = userEvent.setup();
    const toolTrace = host();
    const { unmount } = renderChat(withHost(toolTrace, <Chat sessionId="session-1" />));
    await user.click(screen.getByRole("button", { name: "open stored trace" }));
    unmount();
    expect(toolTrace.set).toHaveBeenLastCalledWith(expect.any(String), null);
  });
});

describe("Chat read marking", () => {
  it("reads a chat on a connection again every 15 s, and marks it read only when a message came", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { listSessionMessages, markSessionRead } = await import("@/lib/chat-api");
    const said = (id: string, at: string) =>
      ({
        id,
        sessionId: "channel-1",
        role: "user",
        content: JSON.stringify([{ type: "text", content: id }]),
        createdAt: at,
      }) as ChatMessage;
    const first = said("m1", "2026-12-17T10:00:00.000Z");
    rs.mocked(listSessionMessages).mockResolvedValue([first]);
    renderChat(
      <Chat
        sessionId="channel-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        connection={{ platform: "discord", place: "plans", reachable: true }}
      />,
    );
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("channel-1"));
    const reads = () => rs.mocked(listSessionMessages).mock.calls.length;
    const marks = () => rs.mocked(markSessionRead).mock.calls.length;
    const models = refreshModels.mock.calls.length;
    const before = { reads: reads(), marks: marks(), models };
    expect(await screen.findByText("chatSettings.addFolder")).toBeTruthy();
    // The Concierge added a working folder in a turn on the platform.
    rs.mocked(getChatSettings).mockResolvedValueOnce({
      name: "plans",
      workingFolders: [{ kind: "project", path: "garden" }],
    } as never);
    // Nothing new was said: it reads, and sends no read.
    await act(async () => {
      rs.advanceTimersByTime(15_000);
    });
    await waitFor(() => expect(reads()).toBe(before.reads + 1));
    expect(marks()).toBe(before.marks);
    expect(await screen.findByText("garden")).toBeTruthy();
    // Its model too: anyone on the team may have changed it.
    expect(refreshModels).toHaveBeenCalledTimes(before.models + 1);
    // Someone said something on the platform: it is read.
    rs.mocked(listSessionMessages).mockResolvedValue([
      first,
      said("m2", "2026-12-17T10:01:00.000Z"),
    ]);
    await act(async () => {
      rs.advanceTimersByTime(15_000);
    });
    await waitFor(() => expect(marks()).toBe(before.marks + 1));
  });

  it("clears the chat's unread mark in the cached lists, and refetches none of them for a pinned chat", async () => {
    const { markSessionRead } = await import("@/lib/chat-api");
    const client = queries();
    const row = (id: string) => ({ id, unread: true }) as unknown as ChatSession;
    client.setQueryData(["chat-sessions", "active", "all"], [row("session-1"), row("session-2")]);
    client.setQueryData(["chat-sessions", "all", "all"], [row("session-1")]);
    client.setQueryData(["concierge-chats"], {
      chats: [
        // A pinned chat never goes into Older, so a read leaves it where it is.
        { id: "session-1", unread: 3, pinnedAt: "2026-12-01T00:00:00.000Z" },
        { id: "session-2", unread: 1 },
      ],
    });
    const invalidate = rs.spyOn(client, "invalidateQueries");
    const onSessionsChanged = rs.fn();
    render(
      <MemoryRouter>
        {pane(<Chat sessionId="session-1" onSessionsChanged={onSessionsChanged} />)}
      </MemoryRouter>,
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("session-1"));
    await waitFor(() =>
      expect(
        client
          .getQueryData<ChatSession[]>(["chat-sessions", "active", "all"])
          ?.map((s) => s.unread),
      ).toEqual([false, true]),
    );
    expect(client.getQueryData<ChatSession[]>(["chat-sessions", "all", "all"])?.[0]?.unread).toBe(
      false,
    );
    expect(
      client
        .getQueryData<{ chats: { unread: number }[] }>(["concierge-chats"])
        ?.chats.map((c) => c.unread),
    ).toEqual([0, 1]);
    expect(onSessionsChanged).not.toHaveBeenCalled();
    expect(
      invalidate.mock.calls.filter(([filters]) =>
        ["chat-sessions", "concierge-chats", "concierge-session"].includes(
          String(filters?.queryKey?.[0]),
        ),
      ),
    ).toEqual([]);
  });

  it("leaves a chat unread while its tab is hidden, then marks it on return", async () => {
    const { markSessionRead } = await import("@/lib/chat-api");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      renderChat(<Chat sessionId="session-1" />);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(markSessionRead).not.toHaveBeenCalled();

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("session-1"));
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });
});

/** The chat's own event stream: a Concierge chat also listens to its task list. */
const chatEvents = () =>
  MockEventSource.instances.find((source) => String(source.url).includes("/chat/sessions/"));

describe("Chat unread divider", () => {
  const agentMessage = (id: string, minute: number) => ({
    id,
    sessionId: "concierge",
    turnId: `turn-${id}`,
    role: "assistant" as const,
    content: JSON.stringify([{ type: "text", content: id }]),
    createdAt: `2026-10-27T12:0${minute}:00.000Z`,
  });
  const transcript = [
    agentMessage("a1", 0),
    agentMessage("a2", 1),
    agentMessage("a3", 2),
    agentMessage("a4", 3),
  ];
  // a3 and a4 are unread.
  const UNREAD = { count: 2, firstId: "a3" };
  const NONE = { count: 0, firstId: null };
  const unreadFrom = () => screen.getByTestId("message-list").getAttribute("data-unread-from");
  const idle = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** What was unread at open, answered when the test chooses. */
  function deferredUnread() {
    let resolve!: (unread: UnreadAtOpen | null) => void;
    const loadUnreadAtOpen = rs.fn(() => new Promise<UnreadAtOpen | null>((r) => (resolve = r)));
    return {
      loadUnreadAtOpen,
      answer: (unread: UnreadAtOpen | null) => act(async () => resolve(unread)),
    };
  }
  beforeEach(() => {
    rs.mocked(listSessionTurns).mockResolvedValue([]);
    rs.mocked(markSessionRead).mockClear();
    rs.mocked(listSessionMessages).mockResolvedValue(transcript);
  });
  afterEach(() => {
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    rs.mocked(listSessionMessages).mockResolvedValue([]);
  });

  it("marks the chat read only after the unread count is in, and divides at the first unread message", async () => {
    const { loadUnreadAtOpen, answer } = deferredUnread();
    renderChat(
      <Chat sessionId="concierge" variant="concierge" loadUnreadAtOpen={loadUnreadAtOpen} />,
    );
    await screen.findByTestId("message-list");
    await act(idle);
    expect(loadUnreadAtOpen).toHaveBeenCalledWith("concierge");
    expect(markSessionRead).not.toHaveBeenCalled();
    expect(unreadFrom()).toBe("");

    await answer(UNREAD);
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("concierge"));
    expect(unreadFrom()).toBe("a3");
  });

  it("places the divider by the unread count when a message arrives while the mark is pending", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const { loadUnreadAtOpen, answer } = deferredUnread();
    renderChat(
      <Chat sessionId="concierge" variant="concierge" loadUnreadAtOpen={loadUnreadAtOpen} />,
    );
    await screen.findByTestId("message-list");
    await waitFor(() => expect(chatEvents()).toBeTruthy());

    act(() => {
      chatEvents()?.emit("message_insert", agentMessage("a5", 4));
    });
    await answer(UNREAD);
    await waitFor(() => expect(unreadFrom()).toBe("a3"));
  });

  it("gives no divider to a message that arrives while the chat is open", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        loadUnreadAtOpen={() => Promise.resolve(NONE)}
      />,
    );
    await waitFor(() => expect(markSessionRead).toHaveBeenCalled());
    await waitFor(() => expect(chatEvents()).toBeTruthy());
    expect(unreadFrom()).toBe("");

    act(() => {
      chatEvents()?.emit("message_insert", agentMessage("a5", 4));
    });
    await act(idle);
    expect(unreadFrom()).toBe("");
  });

  it("keeps the divider after the chat is read, and when a message arrives", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        loadUnreadAtOpen={() => Promise.resolve(UNREAD)}
      />,
    );
    await waitFor(() => expect(unreadFrom()).toBe("a3"));
    await waitFor(() => expect(markSessionRead).toHaveBeenCalled());
    await waitFor(() => expect(chatEvents()).toBeTruthy());

    act(() => {
      chatEvents()?.emit("message_insert", agentMessage("a5", 4));
    });
    await act(idle);
    expect(unreadFrom()).toBe("a3");
  });

  it("gives no divider to a live reply to a turn that an older page then loads", async () => {
    const observers: Array<() => void> = [];
    class FakeObserver {
      constructor(callback: IntersectionObserverCallback) {
        observers.push(() =>
          callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never),
        );
      }
      observe() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      disconnect() {}
    }
    rs.stubGlobal("IntersectionObserver", FakeObserver);
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const inTurn = (id: string, minute: number, turnId: string) => ({
      ...agentMessage(id, minute),
      turnId,
    });
    // Everything is read at open. Turn A is on an older page and is still running.
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({
        messages: [inTurn("b1", 5, "turn-b"), inTurn("c1", 6, "turn-c")],
        nextCursor: "c1",
      })
      .mockResolvedValueOnce({
        messages: [inTurn("a1", 0, "turn-a"), inTurn("a2", 9, "turn-a")],
        nextCursor: null,
      });
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        loadUnreadAtOpen={() => Promise.resolve(NONE)}
      />,
    );
    await waitFor(() => expect(markSessionRead).toHaveBeenCalled());
    await waitFor(() => expect(chatEvents()).toBeTruthy());

    act(() => {
      chatEvents()?.emit("message_insert", inTurn("a2", 9, "turn-a"));
    });
    await act(async () => observers.at(-1)?.());
    await waitFor(() => expect(listSessionMessagePage).toHaveBeenCalledTimes(2));
    await act(idle);
    expect(unreadFrom()).toBe("");
  });

  it("does not mark the chat read when it closes while the unread count is pending", async () => {
    const { loadUnreadAtOpen, answer } = deferredUnread();
    const { unmount } = renderChat(
      <Chat sessionId="concierge" variant="concierge" loadUnreadAtOpen={loadUnreadAtOpen} />,
    );
    await screen.findByTestId("message-list");
    await act(idle);
    unmount();

    await answer(UNREAD);
    await act(idle);
    expect(markSessionRead).not.toHaveBeenCalled();
  });

  it("offers no jump until the newest page is in, though the unread count came first", async () => {
    let page!: (value: { messages: typeof transcript; nextCursor: string }) => void;
    rs.mocked(listSessionMessagePage).mockReturnValueOnce(
      new Promise((resolve) => {
        page = resolve;
      }) as never,
    );
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        loadUnreadAtOpen={() => Promise.resolve(UNREAD)}
      />,
    );
    const pill = () => screen.queryByRole("button", { name: "concierge.newMessagesPill" });
    await act(idle);
    expect(pill()).toBeNull();

    // In, with the first unread reply on an older page: the pill offers the jump.
    await act(async () => page({ messages: transcript.slice(3), nextCursor: "a4" }));
    await waitFor(() => expect(pill()).not.toBeNull());

    // A tap reads the history down to the first unread reply in one page.
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: transcript.slice(0, 3),
      nextCursor: null,
    });
    // jsdom has no layout, so Element has no scrollTo to call.
    const scrollTo = rs.fn();
    const original = Element.prototype.scrollTo;
    Element.prototype.scrollTo = scrollTo as typeof Element.prototype.scrollTo;
    try {
      await act(async () => pill()?.click());
      await waitFor(() =>
        expect(listSessionMessagePage).toHaveBeenLastCalledWith(
          "concierge",
          expect.objectContaining({ before: "a4", through: "a3" }),
        ),
      );
      await waitFor(() => expect(unreadFrom()).toBe("a3"));
      await waitFor(() => expect(scrollTo).toHaveBeenCalled());
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollTo = original;
    }
  });

  it("does no pre-read work, and waits for nothing, without loadUnreadAtOpen", async () => {
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("session-1"));
    expect(unreadFrom()).toBe("");
  });

  it("draws no divider when the server sends no unread count", async () => {
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        loadUnreadAtOpen={() => Promise.resolve(null)}
      />,
    );
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("concierge"));
    expect(unreadFrom()).toBe("");
  });

  it("asks for nothing for a draft that a first send turns into a chat", async () => {
    const loadUnreadAtOpen = rs.fn(() => Promise.resolve(UNREAD));
    const { rerender } = renderChat(
      <Chat variant="concierge" loadUnreadAtOpen={loadUnreadAtOpen} />,
    );
    rerender(
      <MemoryRouter>
        {pane(
          <Chat sessionId="concierge" variant="concierge" loadUnreadAtOpen={loadUnreadAtOpen} />,
        )}
      </MemoryRouter>,
    );
    await act(idle);
    expect(loadUnreadAtOpen).not.toHaveBeenCalled();
  });
});

describe("Chat agent identity", () => {
  it("binds generic canvas consumers to the chat canvas", () => {
    const { container } = renderChat(<Chat sessionId="session-1" />);
    const chatRoot = container.querySelector('[class~="bg-chat-canvas"]');

    expect(chatRoot?.classList.contains("[--background:var(--chat-canvas)]")).toBe(true);
  });

  it("shows the expand control only while the apps panel is collapsed", async () => {
    const user = userEvent.setup();
    const { rerender } = renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "chat.expandTools" }));
    expect(appsPanel.setCollapsed).toHaveBeenCalledWith(false);
    appsPanel.collapsed = false;
    rerender(<MemoryRouter>{pane(<Chat sessionId="session-1" />)}</MemoryRouter>);
    expect(screen.queryByRole("button", { name: "chat.expandTools" })).toBeNull();
    appsPanel.collapsed = true;
    rerender(<MemoryRouter>{pane(<Chat sessionId="session-1" />)}</MemoryRouter>);
    expect(screen.getByRole("button", { name: "chat.expandTools" })).toBeTruthy();
  });

  it("names the model the chat's next turn runs at the foot of the header's menu", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "A conversation",
      // The last turn ran Sonnet; the next runs Opus, as the model menu's Auto names it.
      model: "claude-sonnet-5-5",
      nextModel: "claude-opus-5-5[1m]",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    const caption = document.querySelector("[data-chat-header-menu-caption]");
    expect(caption?.textContent).toBe("Opus 5.5");
    // An ordinary chat: Outputs, then what is done to the chat; no Tasks.
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.outputs",
      "recentChats.rename",
      "chatHeader.share",
      "navbar.archive",
      "navbar.delete",
    ]);
  });

  it.each([
    [null, "navbar.archive"],
    ["2026-12-29T00:00:00.000Z", "navbar.unarchive"],
  ])("offers no Delete for an app main chat (archived at %s)", async (archivedAt, action) => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Weather",
      pinnedAgentMention: null,
      archivedAt,
    });
    renderChat(
      <Chat sessionId="concierge-app-1" variant="concierge" appChatId="weather" appMainChat />,
    );
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items.at(-1)).toBe(action);
    expect(items).not.toContain("navbar.delete");
    expect(items).not.toContain("recentChats.rename");
  });

  it("shows no model in the menu when Rome cannot name the next one", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "A conversation",
      model: "claude-sonnet-5-5",
      nextModel: null,
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    expect(document.querySelector("[data-chat-header-menu-caption]")).toBeNull();
  });

  it("opens a message's link to one of its files in Outputs, in an ordinary chat too", () => {
    renderChat(<Chat sessionId="session-1" />);
    expect(screen.getByTestId("message-list").dataset.outputLinks).toBe("true");
  });

  it("offers the chat's project in its menu only when one was chosen", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "A conversation",
      projectPath: "rome-releases",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const view = renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    const opens = () =>
      [...document.querySelectorAll("[data-chat-header-menu-section]")][0]!.textContent;
    expect(opens()).toBe("concierge.menu.outputschatHeader.project");
    view.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "A conversation",
      projectPath: "default",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    expect(opens()).toBe("concierge.menu.outputs");
  });

  it("shows no name, not New Chat, while an existing session loads", () => {
    mockUseSessionIdentity.mockReturnValue({
      loading: true,
      sessionName: null,
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    // The name tag waits for the name rather than saying New Chat first.
    expect(document.querySelector("[data-concierge-header-name]")?.textContent).toBe("");
    expect(screen.queryByText("sidebar.newChat")).toBeNull();
  });

  it("shows no loading title for a draft chat without a session", () => {
    renderChat(<Chat />);
    expect(screen.queryByRole("status", { name: "sidebar.loading" })).toBeNull();
    expect(screen.queryByText("sidebar.loading")).toBeNull();
  });

  it("shows the session name once loaded, and New Chat for a loaded unnamed session", () => {
    mockUseSessionIdentity.mockReturnValue({
      loading: false,
      sessionName: "A conversation",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const { unmount } = renderChat(<Chat sessionId="session-1" />);
    expect(screen.getByText("A conversation")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "sidebar.loading" })).toBeNull();
    unmount();

    mockUseSessionIdentity.mockReturnValue({
      loading: false,
      sessionName: "  ",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    expect(screen.getByText("sidebar.newChat")).toBeTruthy();
  });

  it("does not invent a model for a session without a pin", () => {
    renderChat(<Chat sessionId="session-1" />);
    expect(screen.queryByLabelText("navbar.sessionModel")).toBeNull();
  });

  it.each([
    ["en", enChat.roles.agent],
    ["zh-CN", zhChat.roles.agent],
  ])("names an unnamed main agent Rome in %s ordinary replies", (_locale, label) => {
    agentRoleLabel = label;
    try {
      renderChat(<Chat sessionId="session-1" mainAgentDisplayName="  " />);
      expect(screen.getByTestId("message-list").textContent).toBe("Rome");
    } finally {
      agentRoleLabel = enChat.roles.agent;
    }
  });

  it("uses the guardian-chosen name for the default main agent", () => {
    renderChat(<Chat sessionId="session-1" mainAgentDisplayName="  Atlas  " />);

    expect(screen.getByTestId("message-list").textContent).toBe("Atlas");
  });

  it("shows a chat's app agent in the header's badge, and the mascot otherwise", () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Plan the flow",
      pinnedAgentMention: {
        appId: "workflow-studio",
        appLabel: "Workflow Studio",
        agentName: "workflow-planner",
        iconUrl: "/api/apps/workflow-studio/icon",
      },
      archivedAt: null,
    });
    const view = renderChat(<Chat sessionId="session-1" />);
    const badge = document.querySelector("[data-concierge-header-badge]")!;
    expect(badge.querySelector("[data-agent-avatar]")?.getAttribute("data-agent-avatar")).toBe(
      "/api/apps/workflow-studio/icon",
    );
    expect(badge.querySelector(".rome-mascot")).toBeNull();
    view.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Plan the flow",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    const plain = document.querySelector("[data-concierge-header-badge]")!;
    expect(plain.querySelector("[data-agent-avatar]")).toBeNull();
    expect(plain.querySelector(".rome-mascot")).not.toBeNull();
  });

  it("keeps a session-pinned app agent ahead of the main agent display name", () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: null,
      pinnedAgentMention: {
        appId: "workflow-studio",
        appLabel: "Workflow Studio",
        agentName: "workflow-planner",
        iconUrl: null,
      },
      archivedAt: null,
    });

    renderChat(<Chat sessionId="session-1" mainAgentDisplayName="Atlas" />);

    expect(screen.getByTestId("message-list").textContent).toBe("Workflow Planner");
  });
});

describe("Chat session events", () => {
  const archivedTrace = {
    id: "old-trace",
    sessionId: "session-1",
    turnId: "old-turn",
    role: "trace" as const,
    content: "[]",
    createdAt: "2026-09-24T12:00:00Z",
    traceArchived: true,
  };
  const restoredTrace = {
    ...archivedTrace,
    traceArchived: undefined,
    traceSummary: { distinctApps: [], totalSteps: 1, invocationCounts: {} },
  };

  it.each([
    "user",
    "assistant",
    "trace",
    "notification",
  ])("reloads archived turns immediately when a %s message arrives", async (role) => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    rs.mocked(listSessionMessages)
      .mockResolvedValueOnce([archivedTrace])
      .mockResolvedValueOnce([restoredTrace]);
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() =>
      expect(screen.getByTestId("trace-row").getAttribute("data-archived")).toBe("true"),
    );
    act(() =>
      MockEventSource.instances[0]?.emit("message_insert", {
        id: "new-message",
        sessionId: "session-1",
        turnId: "new-turn",
        role,
        content: "[]",
        createdAt: "2026-10-24T12:00:00Z",
      }),
    );
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getAllByTestId("trace-row")[0]?.getAttribute("data-archived")).toBeNull(),
    );
  });

  it("reloads archived turns on send acceptance without waiting for a message event or completed turn", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    rs.mocked(listSessionMessages)
      .mockResolvedValueOnce([archivedTrace])
      .mockResolvedValueOnce([restoredTrace]);
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: true, data: { turnId: "turn-1" } });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() =>
      expect(screen.getByTestId("trace-row").getAttribute("data-archived")).toBe("true"),
    );
    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("trace-row").getAttribute("data-archived")).toBeNull(),
    );
  });

  it("delivers a validated inserted message to the active session", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const onSessionMessage = rs.fn();
    renderChat(<Chat sessionId="session-1" onSessionMessage={onSessionMessage} />);

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]?.emit("message_insert", {
        id: "message-1",
        sessionId: "session-1",
        turnId: "turn-2",
        role: "assistant",
        content: "[]",
        createdAt: "2026-07-18T00:00:00.000Z",
      });
    });

    expect(onSessionMessage).toHaveBeenCalledWith({ sessionId: "session-1", turnId: "turn-2" });
  });

  it("refreshes the session list when a generated name arrives", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const onSessionsChanged = rs.fn();
    renderChat(<Chat sessionId="session-1" onSessionsChanged={onSessionsChanged} />);

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    onSessionsChanged.mockClear();
    act(() => {
      MockEventSource.instances[0]?.emit("session_name", {
        sessionId: "session-1",
        name: "Q4 Launch Plan",
      });
    });

    expect(onSessionsChanged).toHaveBeenCalledOnce();
  });

  it("resyncs messages after reconnect and when the session event stream closes", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    renderChat(<Chat sessionId="session-1" />);

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalled());
    rs.mocked(listSessionMessages).mockClear();
    const source = MockEventSource.instances[0]!;

    act(() => {
      source.emitLifecycle("open", MockEventSource.OPEN);
      source.emitLifecycle("error", MockEventSource.CONNECTING);
    });
    expect(listSessionMessages).not.toHaveBeenCalled();

    expect(refreshModels).not.toHaveBeenCalled();

    act(() => source.emitLifecycle("open", MockEventSource.OPEN));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledOnce());
    // A turn missed meanwhile may have changed what Auto runs, but none is
    // known to have ended, so the tab says nothing is done.
    await waitFor(() => expect(refreshModels).toHaveBeenCalledOnce());
    expect(mockUseChatTabStatus.mock.lastCall?.[3]).toBe(0);

    rs.mocked(listSessionMessages).mockClear();
    act(() => source.emitLifecycle("error", MockEventSource.CLOSED));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledOnce());
  });

  it("hands the composer the suggested next message until it no longer holds", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    // No turn runs: a suggestion waits for the reply to end.
    rs.mocked(listSessionTurns).mockResolvedValueOnce([]);
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(chatEvents()).toBeTruthy());
    const source = chatEvents()!;
    const offered = () => screen.getByTestId("chat-composer").getAttribute("data-suggestion");
    const tell = (text: string | null) =>
      act(() => source.emit("prompt_suggestion", { sessionId: "concierge", text }));
    tell("run the tests");
    await waitFor(() => expect(offered()).toBe("run the tests"));
    const card = { kind: "question", id: "q1", messageId: "m1", render: null, since: 0 };
    act(() =>
      source.emit("message_insert", {
        id: "waits",
        sessionId: "concierge",
        turnId: null,
        role: "assistant",
        content: JSON.stringify([
          { type: "task_chat", chatId: "t1", title: "Trip", card: { ...card, expired: false } },
        ]),
        createdAt: "2026-10-27T12:00:00.000Z",
      }),
    );
    await waitFor(() => expect(offered()).toBe(""));
    act(() =>
      source.emit("chat_card_settled", {
        sessionId: "concierge",
        card: { ...card, expired: true },
      }),
    );
    await waitFor(() => expect(offered()).toBe("run the tests"));
    tell(null);
    await waitFor(() => expect(offered()).toBe(""));
    // A send ends it before the server has answered.
    tell("merge it");
    await waitFor(() => expect(offered()).toBe("merge it"));
    rs.mocked(postSessionTurn).mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByTestId("concierge-send-button"));
    await waitFor(() => expect(postSessionTurn).toHaveBeenCalled());
    expect(offered()).toBe("");
  });

  it("drops the typing word it held when the session event stream reconnects", async () => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    // A chat with a message, so it shows its transcript, not its empty state.
    rs.mocked(listSessionMessages).mockResolvedValue([
      {
        id: "a1",
        sessionId: "concierge",
        turnId: "turn-0",
        role: "assistant",
        content: JSON.stringify([{ type: "text", content: "hello" }]),
        createdAt: "2026-10-27T12:00:00.000Z",
      },
    ]);
    const writing = () => screen.getByTestId("message-list").getAttribute("data-writing");
    try {
      renderChat(<Chat sessionId="concierge" variant="concierge" />);
      await screen.findByTestId("message-list");
      await waitFor(() => expect(chatEvents()).toBeTruthy());
      const source = chatEvents()!;
      act(() => source.emitLifecycle("open", MockEventSource.OPEN));

      act(() => {
        source.emit("message_writing", {
          sessionId: "concierge",
          turnId: "turn-1",
          mode: "exact",
          writing: true,
        });
      });
      await waitFor(() => expect(writing()).toBe("true"));

      act(() => {
        source.emitLifecycle("error", MockEventSource.CONNECTING);
        source.emitLifecycle("open", MockEventSource.OPEN);
      });
      await waitFor(() => expect(writing()).toBe(""));
    } finally {
      rs.mocked(listSessionMessages).mockResolvedValue([]);
    }
  });
});

describe("Chat history paging", () => {
  const userMessage = (n: number) => ({
    id: `user-${n}`,
    sessionId: "session-1",
    turnId: `turn-${n}`,
    role: "user" as const,
    content: `question ${n}`,
    createdAt: new Date(Date.UTC(2026, 9, 27, 12, n)).toISOString(),
  });
  const shownKeys = () => screen.getAllByTestId("user-row").map((row) => row.dataset.rowKey);
  let observers: Array<{ report: () => void; disconnected: boolean }> = [];

  class FakeIntersectionObserver {
    entry = { disconnected: false, report: () => {} };
    constructor(callback: IntersectionObserverCallback) {
      this.entry.report = () =>
        callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never);
      observers.push(this.entry);
    }
    observe() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
    disconnect() {
      this.entry.disconnected = true;
    }
  }
  const reachTop = () =>
    act(async () =>
      observers
        .filter((o) => !o.disconnected)
        .at(-1)
        ?.report(),
    );

  beforeEach(() => {
    observers = [];
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    rs.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  });

  /** Renders `chat` again in the same router, pane and query client: a chat switch. */
  const switchTo = (view: ReturnType<typeof renderChat>, chat: ReactNode) =>
    view.rerender(<MemoryRouter>{pane(chat)}</MemoryRouter>);

  it("draws a chat's messages at once when it opens again, then merges the newest page", async () => {
    let answerReopen!: (page: {
      messages: ReturnType<typeof userMessage>[];
      nextCursor: null;
    }) => void;
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(1), userMessage(2)], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [{ ...userMessage(9), sessionId: "session-2" }],
        nextCursor: null,
      })
      .mockImplementationOnce(() => new Promise((resolve) => (answerReopen = resolve)));
    const view = renderChat(<Chat key="first" sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-1", "user-2"]));
    switchTo(view, <Chat key="other" sessionId="session-2" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-9"]));

    switchTo(view, <Chat key="again" sessionId="session-1" />);

    // Before the newest page answers, the chat already shows what it had.
    expect(shownKeys()).toEqual(["user-1", "user-2"]);
    expect(listSessionMessagePage).toHaveBeenCalledTimes(3);
    // The newest page no longer holds user-2 and adds user-3.
    await act(async () =>
      answerReopen({ messages: [userMessage(1), userMessage(3)], nextCursor: null }),
    );
    await waitFor(() => expect(shownKeys()).toEqual(["user-1", "user-3"]));
  });

  it("draws the pinned hint with the messages when a pinned chat opens again", async () => {
    const identity = { sessionName: null, pinnedAgentMention: null, archivedAt: null };
    const pinnedModel = {
      by: "owner",
      providerId: "anthropic",
      selection: null,
      model: "claude-opus-5-6",
    };
    let session1: Record<string, unknown> = { ...identity, pinnedModel };
    mockUseSessionIdentity.mockImplementation((id: string) =>
      id === "session-1" ? session1 : identity,
    );
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(1)], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [{ ...userMessage(9), sessionId: "session-2" }],
        nextCursor: null,
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    const view = renderChat(<Chat key="first" sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-1"]));
    switchTo(view, <Chat key="other" sessionId="session-2" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-9"]));
    expect(screen.queryByTestId("pinned-model-hint")).toBeNull();

    // The chat's own read has not answered yet.
    session1 = { ...identity, loading: true, pinnedModel: null };
    switchTo(view, <Chat key="again" sessionId="session-1" />);
    expect(shownKeys()).toEqual(["user-1"]);
    expect(screen.getByTestId("pinned-model-hint")).toBeTruthy();
    const back = () =>
      within(screen.getByTestId("pinned-model-hint")).getByRole<HTMLButtonElement>("button");
    // The answer on its way would undo the change on screen.
    expect(back().disabled).toBe(true);
    session1 = { ...identity, loading: false, pinnedModel };
    switchTo(view, <Chat key="again" sessionId="session-1" />);
    expect(back().disabled).toBe(false);

    // It follows the default by now: what the server says wins.
    session1 = { ...identity, loading: false, pinnedModel: null };
    switchTo(view, <Chat key="again" sessionId="session-1" />);
    expect(screen.queryByTestId("pinned-model-hint")).toBeNull();
  });

  it("shows a first opening's messages together with the pinned hint, once the chat is read", async () => {
    const identity = { sessionName: null, pinnedAgentMention: null, archivedAt: null };
    mockUseSessionIdentity.mockReturnValue({ ...identity, loading: true, pinnedModel: null });
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: [userMessage(1), userMessage(2)],
      nextCursor: "c1",
    });
    const view = renderChat(<Chat key="first" sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-1", "user-2"]));
    const visibility = () => getComputedStyle(screen.getAllByTestId("user-row")[0]!).visibility;
    expect(visibility()).toBe("hidden");
    // The page is merged already, so a live message lands after it.
    act(() => {
      for (const source of MockEventSource.instances) source.emit("message_insert", userMessage(3));
    });
    expect(shownKeys()).toEqual(["user-1", "user-2", "user-3"]);
    // No one has seen it yet.
    expect(markSessionRead).not.toHaveBeenCalled();

    mockUseSessionIdentity.mockReturnValue({
      ...identity,
      loading: false,
      pinnedModel: { by: "kept", providerId: "openai", selection: null, model: "gpt-6-luna" },
    });
    switchTo(view, <Chat key="first" sessionId="session-1" />);
    expect(visibility()).toBe("visible");
    await waitFor(() => expect(markSessionRead).toHaveBeenCalledWith("session-1"));
    expect(screen.getByTestId("pinned-model-hint")).toBeTruthy();
  });

  it("replaces the cached messages, older pages too, with the newest page and its cursor", async () => {
    let answerReopen!: (page: {
      messages: ReturnType<typeof userMessage>[];
      nextCursor: string;
    }) => void;
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(3), userMessage(4)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [userMessage(1), userMessage(2)], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [{ ...userMessage(9), sessionId: "session-2" }],
        nextCursor: null,
      })
      .mockImplementationOnce(() => new Promise((resolve) => (answerReopen = resolve)))
      .mockResolvedValueOnce({ messages: [userMessage(3)], nextCursor: null });
    const view = renderChat(<Chat key="first" sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4"]));
    await reachTop();
    await waitFor(() => expect(shownKeys()).toHaveLength(4));
    switchTo(view, <Chat key="other" sessionId="session-2" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-9"]));

    switchTo(view, <Chat key="again" sessionId="session-1" />);
    expect(shownKeys()).toEqual(["user-1", "user-2", "user-3", "user-4"]);
    await act(async () =>
      answerReopen({ messages: [userMessage(4), userMessage(5)], nextCursor: "c3" }),
    );

    // As on a first opening: only the newest page, older history read again on the way up.
    await waitFor(() => expect(shownKeys()).toEqual(["user-4", "user-5"]));
    await reachTop();
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4", "user-5"]));
    expect(rs.mocked(listSessionMessagePage).mock.calls[4]?.[1]).toMatchObject({ before: "c3" });
  });

  it("pages on from the newest page when it reaches none of the cached messages", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [{ ...userMessage(9), sessionId: "session-2" }],
        nextCursor: null,
      })
      .mockResolvedValueOnce({ messages: [userMessage(5), userMessage(6)], nextCursor: "c4" })
      .mockResolvedValueOnce({ messages: [userMessage(4)], nextCursor: null });
    const view = renderChat(<Chat key="first" sessionId="session-1" />);
    await waitFor(() => expect(listSessionMessagePage).toHaveBeenCalledTimes(1));
    switchTo(view, <Chat key="other" sessionId="session-2" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-9"]));

    switchTo(view, <Chat key="again" sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-5", "user-6"]));
    await reachTop();

    await waitFor(() => expect(shownKeys()).toEqual(["user-4", "user-5", "user-6"]));
    expect(rs.mocked(listSessionMessagePage).mock.calls[3]?.[1]).toMatchObject({ before: "c4" });
  });

  it("opens on the newest page and pages older turns in above it", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(3), userMessage(4)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [userMessage(1), userMessage(2)], nextCursor: null });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4"]));

    await reachTop();

    await waitFor(() => expect(shownKeys()).toEqual(["user-1", "user-2", "user-3", "user-4"]));
    expect(rs.mocked(listSessionMessagePage).mock.calls[1]).toEqual([
      "session-1",
      { limit: expect.any(Number), before: "c1" },
    ]);
  });

  it("keeps the older pages when a reconnect refetches the newest one", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(3), userMessage(4)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [userMessage(1), userMessage(2)], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [userMessage(3), userMessage(4), userMessage(5)],
        nextCursor: "c1",
      });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4"]));
    await reachTop();
    await waitFor(() => expect(shownKeys()).toHaveLength(4));
    const source = MockEventSource.instances[0]!;

    act(() => source.emitLifecycle("error", MockEventSource.CLOSED));

    await waitFor(() =>
      expect(shownKeys()).toEqual(["user-1", "user-2", "user-3", "user-4", "user-5"]),
    );
    expect(rs.mocked(listSessionMessagePage).mock.calls[2]).toEqual([
      "session-1",
      { limit: expect.any(Number) },
    ]);
  });

  it("starts over from the newest page when a reconnect finds a gap behind it", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [userMessage(3), userMessage(4)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [userMessage(8), userMessage(9)], nextCursor: "c9" })
      .mockResolvedValueOnce({ messages: [userMessage(6), userMessage(7)], nextCursor: null });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4"]));
    const source = MockEventSource.instances[0]!;

    act(() => source.emitLifecycle("error", MockEventSource.CLOSED));
    await waitFor(() => expect(shownKeys()).toEqual(["user-8", "user-9"]));
    await reachTop();

    await waitFor(() => expect(shownKeys()).toEqual(["user-6", "user-7", "user-8", "user-9"]));
    expect(rs.mocked(listSessionMessagePage).mock.calls[2]?.[1]).toMatchObject({ before: "c9" });
  });

  it("hands the first page's layout to the host once, not an older page's or a refetch's", async () => {
    const layout = [{ id: "files", type: "projects", order: 0 }];
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({
        messages: [userMessage(3), userMessage(4)],
        nextCursor: "c1",
        layout,
      })
      .mockResolvedValueOnce({ messages: [userMessage(1), userMessage(2)], nextCursor: null })
      .mockResolvedValueOnce({
        messages: [userMessage(3), userMessage(4)],
        nextCursor: "c1",
        layout: [],
      });
    const onSessionLayout = rs.fn();
    renderChat(<Chat sessionId="session-1" onSessionLayout={onSessionLayout} />);
    await waitFor(() => expect(shownKeys()).toEqual(["user-3", "user-4"]));
    expect(onSessionLayout).toHaveBeenCalledWith("session-1", layout);

    await reachTop();
    await waitFor(() => expect(shownKeys()).toHaveLength(4));
    act(() => MockEventSource.instances[0]!.emitLifecycle("error", MockEventSource.CLOSED));
    await waitFor(() => expect(listSessionMessagePage).toHaveBeenCalledTimes(3));

    expect(onSessionLayout).toHaveBeenCalledTimes(1);
  });
});

describe("Chat session recovery", () => {
  it("asks the host to recover a missing session and loads it again", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ messages: [], nextCursor: null });
    const recoverMissingSession = rs.fn().mockResolvedValue(true);
    const onSessionNotFound = rs.fn();

    renderChat(
      <Chat
        sessionId="concierge"
        recoverMissingSession={recoverMissingSession}
        onSessionNotFound={onSessionNotFound}
      />,
    );

    await waitFor(() => expect(listSessionMessagePage).toHaveBeenCalledTimes(2));
    expect(recoverMissingSession).toHaveBeenCalledWith("concierge");
    expect(onSessionNotFound).not.toHaveBeenCalled();
  });

  it("reads the working folders again once the missing main chat is made", async () => {
    let made = false;
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce(null);
    rs.mocked(getChatSettings).mockImplementation(async () => {
      if (!made) throw new Error("Not found");
      return { name: "Main chat", workingFolders: [] } as never;
    });
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        conciergeMainChatId="concierge"
        recoverMissingSession={async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return (made = true);
        }}
      />,
    );
    expect(await screen.findByText("chatSettings.addFolder")).toBeTruthy();
  });

  it("reports the session missing when it cannot be recovered", async () => {
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce(null);
    const onSessionNotFound = rs.fn();

    renderChat(
      <Chat
        sessionId="concierge"
        recoverMissingSession={rs.fn().mockResolvedValue(false)}
        onSessionNotFound={onSessionNotFound}
      />,
    );

    await waitFor(() => expect(onSessionNotFound).toHaveBeenCalledWith("concierge"));
    expect(listSessionMessagePage).toHaveBeenCalledTimes(1);
  });
});

describe("Chat session events over the live-events socket", () => {
  const sessionTopic = "chat.session:session-1";
  const sessionEvent = (socket: FakeWebSocket, event: string, data: unknown) =>
    act(() => socket.receive({ type: "event", topic: sessionTopic, event, data }));
  const accept = () => {
    let socket!: FakeWebSocket;
    act(() => {
      socket = acceptLatestSocket();
    });
    return socket;
  };

  beforeEach(() => {
    FakeWebSocket.instances = [];
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
  });

  it("subscribes to the session topic and delivers inserted messages and names, with no EventSource", async () => {
    const onSessionMessage = rs.fn();
    const onSessionsChanged = rs.fn();
    renderChat(
      <Chat
        sessionId="session-1"
        onSessionMessage={onSessionMessage}
        onSessionsChanged={onSessionsChanged}
      />,
      fakeSocketLiveEventsClient(),
    );
    const socket = accept();
    expect(socket.sent).toEqual([{ type: "subscribe", topic: sessionTopic }]);

    sessionEvent(socket, "message_insert", {
      id: "message-1",
      sessionId: "session-1",
      turnId: "turn-2",
      role: "assistant",
      content: "[]",
      createdAt: "2026-07-18T00:00:00.000Z",
    });
    expect(onSessionMessage).toHaveBeenCalledWith({ sessionId: "session-1", turnId: "turn-2" });

    onSessionsChanged.mockClear();
    sessionEvent(socket, "session_name", { sessionId: "session-1", name: "Q4 Launch Plan" });
    expect(onSessionsChanged).toHaveBeenCalledOnce();
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("resyncs messages once resubscribed after a drop, and when the server refuses the topic", async () => {
    renderChat(<Chat sessionId="session-1" />, fakeSocketLiveEventsClient());
    const first = accept();
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalled());
    rs.mocked(listSessionMessages).mockClear();

    act(() => first.close());
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const second = FakeWebSocket.latest();
    act(() => second.open());
    expect(listSessionMessages).not.toHaveBeenCalled();
    act(() => second.receive({ type: "subscribed", topic: sessionTopic }));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledOnce());

    rs.mocked(listSessionMessages).mockClear();
    act(() => second.receive({ type: "error", topic: sessionTopic, message: "Not found" }));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledOnce());
  });
});

describe("Chat turn poll", () => {
  const sessionTopic = "chat.session:session-1";
  const flush = (ms = 0) =>
    act(async () => {
      await rs.advanceTimersByTimeAsync(ms);
    });
  const turnLookups = () => rs.mocked(listSessionTurns).mock.calls.length;
  const renderIdle = async () => {
    renderChat(<Chat sessionId="session-1" />, fakeSocketLiveEventsClient());
    let socket!: FakeWebSocket;
    act(() => {
      socket = acceptLatestSocket();
    });
    await flush();
    return socket;
  };

  beforeEach(() => {
    FakeWebSocket.instances = [];
    rs.mocked(listSessionTurns).mockResolvedValue([]);
    rs.useFakeTimers();
  });

  afterEach(() => {
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    rs.mocked(listSessionMessages).mockResolvedValue([]);
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it("asks an idle chat for its turns twice a minute, not every 2 s", async () => {
    await renderIdle();
    expect(turnLookups()).toBe(1);
    await flush(60_000);
    expect(turnLookups()).toBe(3);
  });

  it("stops asking while the tab is hidden and asks again as it is shown", async () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await renderIdle();
    await flush(120_000);
    expect(turnLookups()).toBe(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(turnLookups()).toBe(2);
  });

  it("follows a turn as soon as the chat's topic says one is running", async () => {
    const socket = await renderIdle();
    const event = (data: unknown) =>
      act(() =>
        socket.receive({ type: "event", topic: sessionTopic, event: "session_running", data }),
      );
    event({ sessionId: "session-1", running: false });
    await flush();
    expect(turnLookups()).toBe(1);

    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-9", status: "running" }]);
    event({ sessionId: "session-1", running: true });
    await flush();
    expect(turnLookups()).toBe(2);
    expect(rs.mocked(openTurnStream).mock.calls.map(([turnId]) => turnId)).toEqual(["turn-9"]);
    expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
  });

  it("reads the chat again when its topic says it stopped running", async () => {
    const socket = await renderIdle();
    const reads = rs.mocked(listSessionMessages).mock.calls.length;
    act(() =>
      socket.receive({
        type: "event",
        topic: sessionTopic,
        event: "session_running",
        data: { sessionId: "session-1", running: false },
      }),
    );
    await flush();
    expect(rs.mocked(listSessionMessages).mock.calls.length).toBe(reads + 1);
    // Its models too: a turn that ended may have changed what Auto runs. But a
    // task's change of state sends this as well, so the tab says nothing is done.
    expect(refreshModels).toHaveBeenCalledTimes(1);
    expect(mockUseChatTabStatus.mock.lastCall?.[3]).toBe(0);
  });

  it.each([
    false,
    true,
  ])("loads a remote automated input before its reply ends, on behalf: %s", async (onBehalf) => {
    const socket = await renderIdle();
    let loaded!: (messages: import("@/lib/chat-types").ChatMessage[]) => void;
    rs.mocked(listSessionMessages).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          loaded = resolve;
        }),
    );
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "remote-turn", status: "running" }]);
    rs.mocked(openTurnStream).mockImplementationOnce(
      async (_id, signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'event: input_status\ndata: {"type":"input_status","inputId":"remote-input","turnId":"remote-turn","state":"accepted"}\n\n',
                ),
              );
              signal?.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
        ),
    );
    act(() =>
      socket.receive({
        type: "event",
        topic: sessionTopic,
        event: "session_running",
        data: { sessionId: "session-1", running: true },
      }),
    );
    await flush();
    expect(listSessionMessages).toHaveBeenCalledTimes(2);
    // While the read is pending, no sender-less own-message placeholder is painted.
    expect(screen.queryByTestId("user-row")).toBeNull();
    await act(async () =>
      loaded([
        {
          id: "remote-input",
          sessionId: "session-1",
          turnId: "remote-turn",
          role: "user",
          createdAt: "2026-10-24T12:00:00Z",
          content: "Remote input",
          sender: {
            kind: "automated",
            sourceType: "app",
            name: "Daily Report",
            iconUrl: null,
            ...(onBehalf ? { onBehalfOf: { kind: "guardian", name: "Ray", avatarUrl: null } } : {}),
          },
        },
      ]),
    );
    await flush();
    expect(screen.getByTestId("user-row").getAttribute("data-sender")).toBe("Daily Report");
    expect(screen.getByTestId("user-row").getAttribute("data-on-behalf")).toBe(
      onBehalf ? "guardian" : null,
    );
    expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
  });

  it("keeps the saved trace summary on the live entry while reattaching, then lets the replay update it", async () => {
    // The turn's saved trace is already in the transcript when the poll reattaches.
    rs.mocked(listSessionMessages).mockResolvedValue([
      {
        id: "trace-1",
        sessionId: "session-1",
        turnId: "turn-1",
        role: "trace",
        createdAt: "2026-10-24T12:00:00Z",
        content: "",
        traceSummary: { distinctApps: [], totalSteps: 3, invocationCounts: {} },
      },
    ]);
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    rs.mocked(openTurnStream).mockImplementationOnce(
      async (_id, signal) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              signal?.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
        ),
    );
    await renderIdle();
    await flush();

    // Reattached, nothing replayed yet: the live entry carries the saved summary
    // rather than an empty snapshot, so the bubble never flashes "0 steps".
    const snapshot = () => screen.getByTestId("live-snapshot");
    expect(snapshot().getAttribute("data-steps")).toBe("3");
    expect(snapshot().getAttribute("data-segments")).toBe("0");

    // A replayed segment lands before any summary_update: the summary stays put.
    const send = (chunk: string) =>
      act(async () => stream.enqueue(new TextEncoder().encode(chunk)));
    await send(
      'event: segment_upsert\ndata: {"id":"seg-1","ordinal":0,"kind":"block","block":{"type":"thinking","content":"x"}}\n\n',
    );
    await flush();
    expect(snapshot().getAttribute("data-steps")).toBe("3");
    expect(snapshot().getAttribute("data-segments")).toBe("1");

    // The replayed summary replaces the saved one.
    await send(
      'event: summary_update\ndata: {"distinctApps":[],"totalSteps":4,"invocationCounts":{}}\n\n',
    );
    await flush();
    expect(snapshot().getAttribute("data-steps")).toBe("4");
  });

  it("asks for the turns again once the socket comes back", async () => {
    const socket = await renderIdle();
    act(() => socket.close());
    await flush(100);
    act(() => {
      acceptLatestSocket();
    });
    await flush();
    expect(turnLookups()).toBe(2);
  });
});

describe("Chat turn stream lifecycle", () => {
  it("deletes a chat only after the app confirmation dialog is confirmed", async () => {
    const user = userEvent.setup();
    renderChat(<Chat sessionId="session-1" />);

    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.delete" }));

    const dialog = screen.getByRole("dialog", { name: "navbar.delete" });
    expect(deleteSession).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "navbar.delete" }));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("session-1"));
  });

  describe("after deleting the open chat", () => {
    const whereTo = async (identity: { forkable?: boolean }) => {
      mockUseSessionIdentity.mockReturnValue({
        sessionName: null,
        pinnedAgentMention: null,
        archivedAt: null,
        ...identity,
      });
      function Where() {
        return <output data-testid="where">{useLocation().pathname}</output>;
      }
      const user = userEvent.setup();
      renderChat(
        <>
          <Chat sessionId="session-1" />
          <Where />
        </>,
      );
      await user.click(screen.getByRole("button", { name: "navbar.more" }));
      await user.click(screen.getByRole("menuitem", { name: "navbar.delete" }));
      const dialog = screen.getByRole("dialog", { name: "navbar.delete" });
      await user.click(within(dialog).getByRole("button", { name: "navbar.delete" }));
      await waitFor(() => expect(screen.getByTestId("where").textContent).not.toBe("/"));
      return screen.getByTestId("where").textContent;
    };

    it("opens a new chat when it was an ordinary chat, so the chat list stays in Chat mode", async () => {
      expect(await whereTo({ forkable: true })).toBe("/chat");
    });

    it("opens the main chat when it was not an ordinary chat", async () => {
      expect(await whereTo({ forkable: false })).toBe("/message");
    });
  });

  it("aborts an attached turn stream when the chat unmounts", async () => {
    const { unmount } = renderChat(<Chat sessionId="session-1" />);

    await waitFor(() => expect(openTurnStream).toHaveBeenCalledWith("turn-1", expect.any(Object)));
    const signal = rs.mocked(openTurnStream).mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);

    unmount();

    expect(signal?.aborted).toBe(true);
  });

  // Regression: a dropped turn SSE (mobile background, network swap) is not a
  // turn outcome. The chat must stay live and reopen the same turn's stream
  // instead of flashing Send until the next reattach poll.
  describe("when the turn stream drops mid-turn", () => {
    const encoder = new TextEncoder();
    const doneStream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: done\ndata: {"success":true}\n\n'));
            controller.close();
          },
        }),
      );
    it("reads the chat's models again after a turn, once a pick under way is stored", async () => {
      mockUseSessionIdentity.mockReturnValue({
        sessionName: null,
        pinnedAgentMention: null,
        archivedAt: null,
        applySession: rs.fn(),
      });
      let answerPick!: () => void;
      let endTurn!: () => void;
      const fetched = rs.spyOn(globalThis, "fetch").mockImplementation((async (
        _url: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        if (init?.method !== "PATCH") throw new TypeError("not served here");
        await new Promise<void>((resolve) => {
          answerPick = resolve;
        });
        return Response.json({ id: "session-1" });
      }) as typeof fetch);
      rs.mocked(openTurnStream).mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          endTurn = resolve;
        });
        return doneStream();
      });
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() => expect(endTurn).toBeDefined());
      fireEvent.click(screen.getByTestId("pick-auto"));
      await waitFor(() => expect(answerPick).toBeDefined());
      await act(async () => endTurn());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(refreshModels).not.toHaveBeenCalled();
      await act(async () => answerPick());
      await waitFor(() => expect(refreshModels).toHaveBeenCalledTimes(1));
      fetched.mockRestore();
    });

    const droppingStreams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const droppingStream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            droppingStreams.push(controller);
          },
        }),
      );

    const defaultOpenTurnStream = rs.mocked(openTurnStream).getMockImplementation();
    beforeEach(() => {
      droppingStreams.length = 0;
      rs.mocked(listSessionTurns)
        .mockResolvedValueOnce([{ turnId: "turn-1", status: "running" }])
        .mockResolvedValue([]);
    });
    afterEach(() => {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpenTurnStream!);
    });

    it.each([
      ["replays done", () => Promise.resolve(doneStream())],
      ["404s", () => Promise.resolve(new Response(null, { status: 404 }))],
    ])("stays live, then settles once the resumed stream %s", async (_label, resume) => {
      rs.mocked(openTurnStream)
        .mockImplementationOnce(() => Promise.resolve(droppingStream()))
        .mockImplementationOnce(resume);
      renderChat(<Chat sessionId="session-1" />);
      const composer = () => screen.getByTestId("chat-composer").getAttribute("data-streaming");

      await waitFor(() => expect(composer()).toBe("true"));
      const reloadsBeforeDrop = rs.mocked(listSessionMessages).mock.calls.length;
      await act(async () => {
        droppingStreams[0]!.error(new TypeError("network connection was lost"));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      // Still live: the drop alone neither ends the turn nor reloads.
      expect(composer()).toBe("true");
      expect(rs.mocked(listSessionMessages).mock.calls.length).toBe(reloadsBeforeDrop);

      await waitFor(() => expect(composer()).toBe("false"), { timeout: 3_000 });
      expect(rs.mocked(openTurnStream).mock.calls.map(([turnId]) => turnId)).toEqual([
        "turn-1",
        "turn-1",
      ]);
      expect(rs.mocked(listSessionMessages).mock.calls.length).toBeGreaterThan(reloadsBeforeDrop);
      // The turn may have changed what Auto runs, however its end was learned.
      expect(refreshModels).toHaveBeenCalledTimes(1);
    });

    it("passes each widget placement's id through, so the layout can skip a replay", async () => {
      const placement = (data: Record<string, unknown>) =>
        `event: widget_placement\ndata: ${JSON.stringify(data)}\n\n`;
      rs.mocked(openTurnStream)
        .mockImplementationOnce(() =>
          Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  droppingStreams.push(controller);
                  controller.enqueue(
                    encoder.encode(
                      placement({ placementId: "place-live", appId: "notes", route: "list" }),
                    ),
                  );
                },
              }),
            ),
          ),
        )
        .mockImplementationOnce(() =>
          Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    encoder.encode(
                      // The replay of the placement already mounted, then a
                      // fresh placement of the same route, then one from a
                      // server that sends no id.
                      placement({ placementId: "place-live", appId: "notes", route: "list" }) +
                        placement({ placementId: "place-again", appId: "notes", route: "list" }) +
                        placement({ appId: "notes", route: "legacy" }) +
                        'event: done\ndata: {"success":true}\n\n',
                    ),
                  );
                  controller.close();
                },
              }),
            ),
          ),
        );
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() => expect(applyAgentPlacement).toHaveBeenCalledTimes(1));

      await act(async () => {
        droppingStreams[0]!.error(new TypeError("network connection was lost"));
      });
      await waitFor(() => expect(openTurnStream).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      await waitFor(() =>
        expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("false"),
      );
      expect(rs.mocked(applyAgentPlacement).mock.calls).toEqual([
        ["place-live", "notes", "list", undefined],
        ["place-live", "notes", "list", undefined],
        ["place-again", "notes", "list", undefined],
        [undefined, "notes", "legacy", undefined],
      ]);
    });
  });

  it("does not start a second follower when a send lands during a reattach lookup", async () => {
    let resolveLookup!: (turns: { turnId: string; status: "running" }[]) => void;
    rs.mocked(listSessionTurns)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveLookup = resolve)))
      .mockResolvedValue([]);
    rs.mocked(postSessionTurn).mockResolvedValue({ ok: true, data: { turnId: "turn-1" } });
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() => expect(listSessionTurns).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByTestId("send-button"));
      await waitFor(() => expect(openTurnStream).toHaveBeenCalledTimes(1));
      await act(async () => {
        resolveLookup([{ turnId: "turn-1", status: "running" }]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(openTurnStream).toHaveBeenCalledTimes(1);
      expect(rs.mocked(openTurnStream).mock.calls[0]?.[1]?.aborted).toBe(false);
    } finally {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    }
  });

  it("keeps a message sent while a turn's closing refetch is on the way", async () => {
    // The first turn ends at once, so its follower refetches the chat and
    // drops the local rows that page stands in for.
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: true, data: { turnId: "turn-1" } });
    rs.mocked(openTurnStream).mockImplementationOnce(
      async () => new Response(null, { status: 404 }),
    );
    let resolveRefetch!: (messages: import("@/lib/chat-types").ChatMessage[]) => void;
    rs.mocked(listSessionMessages)
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise((resolve) => (resolveRefetch = resolve)));
    // The second send stays unaccepted, so only its local row shows it.
    rs.mocked(postSessionTurn).mockImplementationOnce(() => new Promise(() => {}));
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(2));
    // Sent while that page is on the way, which was read before it existed.
    fireEvent.click(screen.getByTestId("send-text-button"));
    await screen.findByText("sent at once", { exact: false });
    await act(async () => {
      resolveRefetch([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const rows = screen.getAllByTestId("user-row").map((row) => row.dataset.rowKey);
    expect(rows).toContain("11111111-1111-4111-8111-111111111111");
  });

  it("shows a text-only send before the server accepts it, under the same id", async () => {
    let resolvePost!: (result: Awaited<ReturnType<typeof postSessionTurn>>) => void;
    rs.mocked(postSessionTurn).mockImplementationOnce(
      () => new Promise((resolve) => (resolvePost = resolve)),
    );
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-text-button"));
    const bubble = await screen.findByTestId("user-row");
    expect(bubble.dataset.rowKey).toBe("11111111-1111-4111-8111-111111111111");
    expect(bubble.textContent).toContain("sent at once");
    expect(postSessionTurn).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePost({
        ok: true,
        data: {
          turnId: "turn-1",
          inputId: "11111111-1111-4111-8111-111111111111",
          inputState: "submitted",
        },
      });
    });

    expect(screen.getAllByTestId("user-row")).toHaveLength(1);
    expect(screen.getByTestId("user-row")).toBe(bubble);
  });

  it("shows an upload's sent row as the server stored it, without a refetch", async () => {
    const stored = JSON.stringify([
      {
        type: "text",
        content: `look\n\n- File 1: [image.png](</api/assets/${"a".repeat(32)}.png>)`,
      },
    ]);
    rs.mocked(postSessionTurn).mockResolvedValueOnce({
      ok: true,
      data: {
        turnId: "turn-1",
        inputId: "22222222-2222-4222-8222-222222222222",
        inputState: "submitted",
        content: stored,
      },
    });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("send-upload-button"));

    const row = await screen.findByTestId("user-row");
    expect(row.dataset.rowKey).toBe("22222222-2222-4222-8222-222222222222");
    expect(row.textContent).toBe(stored);
    // The row came from the POST's answer: the chat was not read again for it.
    expect(listSessionMessages).toHaveBeenCalledTimes(1);
  });

  it("keeps the text it built for an upload when the answer carries no content", async () => {
    rs.mocked(postSessionTurn).mockResolvedValueOnce({
      ok: true,
      data: { turnId: "turn-1", inputId: "22222222-2222-4222-8222-222222222222" },
    });
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-upload-button"));

    const row = await screen.findByTestId("user-row");
    expect(JSON.parse(row.textContent ?? "[]")).toEqual([
      { type: "text", content: "look\n\n- File 1: image\\.png" },
    ]);
  });

  it("posts the reply and its quote, and shows the quote in the early bubble", async () => {
    rs.mocked(postSessionTurn).mockImplementationOnce(() => new Promise(() => {}));
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-reply-button"));

    const early = await screen.findByTestId("user-row");
    expect(JSON.parse(early.textContent ?? "[]")).toEqual([
      { type: "reply_to", messageId: "a2", author: "agent", text: "Lisbon" },
      { type: "text", content: "and then?" },
    ]);
    const form = rs.mocked(postSessionTurn).mock.calls[0][1] as FormData;
    expect(form.get("replyToMessageId")).toBe("a2");
    expect(form.get("replyQuote")).toBe("Lisbon");
  });

  it("jumps to an agent turn by any of its message ids and tints it", async () => {
    // jsdom has no layout, so Element has no scrollTo to call.
    const scrollTo = rs.fn();
    const original = Element.prototype.scrollTo;
    Element.prototype.scrollTo = scrollTo as typeof Element.prototype.scrollTo;
    try {
      renderChat(<Chat sessionId="session-1" />);

      fireEvent.click(screen.getByTestId("reply-jump"));

      expect(scrollTo).toHaveBeenCalledOnce();
      expect(screen.getByTestId("agent-anchor").hasAttribute("data-timeline-landed")).toBe(true);
    } finally {
      Element.prototype.scrollTo = original;
    }
  });

  it("shows the signed-in person as the sender of a message they send", async () => {
    let resolvePost!: (result: Awaited<ReturnType<typeof postSessionTurn>>) => void;
    rs.mocked(postSessionTurn).mockImplementationOnce(
      () => new Promise((resolve) => (resolvePost = resolve)),
    );
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-text-button"));
    const early = await screen.findByTestId("user-row");
    expect(early.dataset.sender).toBe("ana@example.com");
    expect(early.dataset.senderAvatar).toBe("https://example.com/ana.png");

    await act(async () => {
      resolvePost({
        ok: true,
        data: {
          turnId: "turn-1",
          inputId: "11111111-1111-4111-8111-111111111111",
          inputState: "submitted",
        },
      });
    });
    expect(screen.getByTestId("user-row").dataset.sender).toBe("ana@example.com");
  });

  it("takes the early bubble back down when the send is refused", async () => {
    let resolvePost!: (result: Awaited<ReturnType<typeof postSessionTurn>>) => void;
    rs.mocked(postSessionTurn).mockImplementationOnce(
      () => new Promise((resolve) => (resolvePost = resolve)),
    );
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-text-button"));
    await screen.findByTestId("user-row");

    await act(async () => {
      resolvePost({ ok: false, status: 500, message: "boom" });
    });

    await waitFor(() => expect(screen.queryByTestId("user-row")).toBeNull());
  });

  it("says Rome may be restarting when its proxy answers a send in its place", async () => {
    // A proxy's HTML error page reads as no message (see plainErrorText).
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: false, status: 502, message: "" });
    renderChat(<Chat sessionId="session-1" />);

    fireEvent.click(screen.getByTestId("send-text-button"));

    await waitFor(() =>
      expect(screen.getByTestId("stream-error").textContent).toBe("stream.errors.unreachable"),
    );
  });

  it("says Rome is updating when its proxy answers a send while this page knows of an upgrade", async () => {
    function UpgradeUnderWay() {
      useUpgradeUnderWay(true);
      return null;
    }
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: false, status: 502, message: "" });
    renderChat(
      <>
        <UpgradeUnderWay />
        <Chat sessionId="session-1" />
      </>,
    );

    fireEvent.click(screen.getByTestId("send-text-button"));

    await waitFor(() =>
      expect(screen.getByTestId("stream-error").textContent).toBe("stream.errors.updating"),
    );
  });

  it("says it is reconnecting when the turn's stream meets Rome's proxy", async () => {
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    rs.mocked(listSessionTurns)
      .mockResolvedValueOnce([{ turnId: "turn-1", status: "running" }])
      .mockResolvedValue([]);
    rs.mocked(openTurnStream).mockImplementationOnce(() =>
      Promise.resolve(new Response("<!DOCTYPE html><html></html>", { status: 522 })),
    );
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() =>
        expect(screen.getByTestId("stream-error").textContent).toBe("stream.errors.reconnecting"),
      );
    } finally {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  it("keeps backing off when resumed streams keep closing right away", async () => {
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    rs.mocked(listSessionTurns)
      .mockResolvedValueOnce([{ turnId: "turn-1", status: "running" }])
      .mockResolvedValue([]);
    // HTTP 200 that ends at EOF without a terminal event, every time.
    rs.mocked(openTurnStream).mockImplementation(() =>
      Promise.resolve(new Response(new ReadableStream({ start: (c) => c.close() }))),
    );
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() => expect(openTurnStream).toHaveBeenCalledTimes(1));
      // Retries at +1 s and +3 s (1 s, then 2 s), not every second.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_500));
      });
      expect(openTurnStream).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
    } finally {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  it.each([
    ["while the stream hangs", false],
    ["during the retry backoff after a drop", true],
  ])("follows a turn sent right after Stop releases a dead stream %s", async (_label, drop) => {
    const dropping: ReadableStreamDefaultController<Uint8Array>[] = [];
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    if (drop) {
      rs.mocked(openTurnStream).mockImplementationOnce(() =>
        Promise.resolve(
          new Response(new ReadableStream<Uint8Array>({ start: (c) => void dropping.push(c) })),
        ),
      );
    }
    rs.mocked(listSessionTurns).mockResolvedValue([]);
    rs.mocked(interruptTurn).mockResolvedValue(new Response(null, { status: 404 }));
    rs.mocked(postSessionTurn)
      .mockResolvedValueOnce({ ok: true, data: { turnId: "turn-1" } })
      .mockResolvedValueOnce({ ok: true, data: { turnId: "turn-2" } });
    try {
      renderChat(<Chat sessionId="session-1" />);
      const composer = () => screen.getByTestId("chat-composer").getAttribute("data-streaming");

      fireEvent.click(screen.getByTestId("send-button"));
      await waitFor(() => expect(composer()).toBe("true"));
      if (drop) {
        await act(async () => {
          dropping[0]!.error(new TypeError("network connection was lost"));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      }
      fireEvent.click(screen.getByTestId("stop-button"));
      await waitFor(() => expect(composer()).toBe("false"));

      fireEvent.click(screen.getByTestId("send-button"));
      // Well inside the 1 s resume backoff: the new turn gets its own follower.
      await waitFor(
        () => expect(openTurnStream).toHaveBeenCalledWith("turn-2", expect.any(Object)),
        { timeout: 500 },
      );
      expect(composer()).toBe("true");
    } finally {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  it("hides a backend turn's saved trace behind its live row once the stream names the turn", async () => {
    // A defer wake-up streams under a synthetic `backend:` key but saves its
    // trace under the agent's own turn id.
    const encoder = new TextEncoder();
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    const traceMessage = (id: string, turnId: string) => ({
      id,
      sessionId: "session-1",
      turnId,
      role: "trace" as const,
      content: "[]",
      createdAt: "2026-10-22T00:00:00.000Z",
      traceSummary: { distinctApps: [], totalSteps: 1, invocationCounts: {} },
    });
    rs.mocked(listSessionMessages).mockResolvedValue([
      traceMessage("trace-old", "turn-old"),
      traceMessage("trace-real", "turn-real"),
    ]);
    rs.mocked(listSessionTurns).mockResolvedValue([
      { turnId: "backend:wake", streamId: "stream-wake", startedAt: "", status: "running" },
    ]);
    rs.mocked(openTurnStream).mockImplementation((_turnId, signal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: turn_id\ndata: {"turnId":"turn-real"}\n\n'));
          signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return Promise.resolve(new Response(body));
    });
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() =>
        expect(openTurnStream).toHaveBeenCalledWith("backend:wake", expect.any(Object)),
      );
      // The earlier reply-less turn still stands alone. The running turn's
      // saved trace is carried by the live row only.
      await waitFor(() =>
        expect(screen.getAllByTestId("trace-row").map((row) => row.dataset.rowKey)).toEqual([
          "trace-old",
        ]),
      );
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");

      // Stop still names the `turnId` the stream was opened under, which the
      // listing keeps reporting, so the accepted interrupt does not
      // force-release the running turn.
      rs.mocked(interruptTurn).mockResolvedValue(new Response(null, { status: 202 }));
      rs.useFakeTimers();
      fireEvent.click(screen.getByTestId("stop-button"));
      await act(async () => {
        await rs.advanceTimersByTimeAsync(2_500);
      });
      expect(interruptTurn).toHaveBeenCalledWith("backend:wake");
      expect(rs.mocked(openTurnStream).mock.calls[0]?.[1]?.aborted).toBe(false);
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
    } finally {
      rs.mocked(listSessionMessages).mockResolvedValue([]);
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  it("hides a backend turn's saved trace on reattach when the listing names the turn", async () => {
    // A reload mid-turn finds the turn in the listing, which already carries the
    // agent's turn id. The stream sends nothing here, so only the listing can
    // name the turn.
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    const traceMessage = (id: string, turnId: string) => ({
      id,
      sessionId: "session-1",
      turnId,
      role: "trace" as const,
      content: "[]",
      createdAt: "2026-10-22T00:00:00.000Z",
      traceSummary: { distinctApps: [], totalSteps: 1, invocationCounts: {} },
    });
    rs.mocked(listSessionMessages).mockResolvedValue([
      traceMessage("trace-old", "turn-old"),
      traceMessage("trace-real", "turn-real"),
    ]);
    rs.mocked(listSessionTurns).mockResolvedValue([
      {
        turnId: "backend:wake",
        agentTurnId: "turn-real",
        streamId: "stream-wake",
        startedAt: "",
        status: "running",
      },
    ]);
    rs.mocked(openTurnStream).mockImplementation((_turnId, signal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return Promise.resolve(new Response(body));
    });
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() =>
        expect(openTurnStream).toHaveBeenCalledWith("backend:wake", expect.any(Object)),
      );
      await waitFor(() =>
        expect(screen.getAllByTestId("trace-row").map((row) => row.dataset.rowKey)).toEqual([
          "trace-old",
        ]),
      );
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
    } finally {
      rs.mocked(listSessionMessages).mockResolvedValue([]);
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  it.each([
    ["done", '{"success":false,"error":"turn boom"}'],
    ["stream_error", '{"error":"turn boom"}'],
  ])("shows the turn's own %s failure on the composer", async (event, data) => {
    const encoder = new TextEncoder();
    const defaultOpen = rs.mocked(openTurnStream).getMockImplementation();
    rs.mocked(listSessionTurns)
      .mockResolvedValueOnce([{ turnId: "turn-1", status: "running" }])
      .mockResolvedValue([]);
    rs.mocked(openTurnStream).mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
              c.close();
            },
          }),
        ),
      ),
    );
    try {
      renderChat(<Chat sessionId="session-1" />);
      await waitFor(() => expect(screen.getByTestId("stream-error").textContent).toBe("turn boom"));
    } finally {
      rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
      rs.mocked(openTurnStream).mockReset().mockImplementation(defaultOpen!);
    }
  });

  // Regression: on mobile, a backgrounded/locked page silently kills the turn
  // SSE — the streaming entry then outlives the turn, and tapping Stop hit a
  // finished turn (interrupt → 404) that used to be swallowed with no effect
  // until the next message send resynced. Stop must release the stale entry
  // and reload the transcript on the tap itself.
  it.each([
    "default",
    "concierge",
  ] as const)("releases a stale streaming entry when interrupt reports the turn is gone (%s)", async (variant) => {
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    renderChat(<Chat sessionId="session-1" variant={variant} />);

    // The reattach poll installs the streaming entry for turn-1; the mocked
    // stream never emits, mirroring a dead connection.
    await waitFor(() => expect(screen.getByTestId("stop-button")).toBeTruthy());
    const signal = rs.mocked(openTurnStream).mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);

    // The turn is over server-side: interrupt 404s and the turn list is empty
    // (so the reattach poll can't resurrect the entry).
    rs.mocked(interruptTurn).mockResolvedValue(new Response(null, { status: 404 }));
    rs.mocked(listSessionTurns).mockResolvedValue([]);
    const reloadsBeforeStop = rs.mocked(listSessionMessages).mock.calls.length;

    fireEvent.click(screen.getByTestId("stop-button"));

    await waitFor(() => expect(interruptTurn).toHaveBeenCalledWith("turn-1"));
    // The stale entry is force-released: streaming flips off, the dead
    // stream's controller is aborted, and the transcript reloads to show the
    // turn's real terminal state.
    await waitFor(() =>
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("false"),
    );
    expect(signal?.aborted).toBe(true);
    await waitFor(() =>
      expect(rs.mocked(listSessionMessages).mock.calls.length).toBeGreaterThan(reloadsBeforeStop),
    );
  });

  it.each([
    "default",
    "concierge",
  ] as const)("keeps Stop available while the server still reports the turn running (%s)", async (variant) => {
    rs.mocked(interruptTurn).mockResolvedValue(new Response(null, { status: 202 }));
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    renderChat(<Chat sessionId="session-1" variant={variant} />);
    await waitFor(() => expect(screen.getByTestId("stop-button")).toBeTruthy());
    const signal = rs.mocked(openTurnStream).mock.calls[0]?.[1];

    rs.useFakeTimers();
    fireEvent.click(screen.getByTestId("stop-button"));
    await act(async () => {
      await rs.advanceTimersByTimeAsync(2_500);
    });
    expect(signal?.aborted).toBe(false);
    expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");

    // Retry is real, and a missed done can still be recovered once confirmed.
    rs.mocked(listSessionTurns).mockResolvedValue([]);
    fireEvent.click(screen.getByTestId("stop-button"));
    await act(async () => {
      await rs.advanceTimersByTimeAsync(2_500);
    });
    expect(interruptTurn).toHaveBeenCalledTimes(2);
    expect(signal?.aborted).toBe(true);
    expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("false");
  });

  it.each([
    "default",
    "concierge",
  ] as const)("does not let a delayed force-release abort a fresh stream for the same turn (%s)", async (variant) => {
    const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
    rs.mocked(openTurnStream).mockImplementation((_turnId: string, signal?: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller);
          signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return Promise.resolve(new Response(body));
    });
    rs.mocked(interruptTurn).mockResolvedValue(new Response(null, { status: 200 }));
    renderChat(<Chat sessionId="session-1" variant={variant} />);

    await waitFor(() => expect(openTurnStream).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("stop-button")).toBeTruthy());
    const originalSignal = rs.mocked(openTurnStream).mock.calls[0]?.[1];
    expect(originalSignal?.aborted).toBe(false);

    rs.useFakeTimers();
    fireEvent.click(screen.getByTestId("stop-button"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(interruptTurn).toHaveBeenCalledWith("turn-1");

    // The original stream dies while the force-release grace period is
    // pending. The reconnect poll attaches a new controller to the same turn.
    await act(async () => {
      streamControllers[0]!.error(new Error("connection lost"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await rs.advanceTimersByTimeAsync(2_000);
    });
    expect(openTurnStream).toHaveBeenCalledTimes(2);
    const replacementSignal = rs.mocked(openTurnStream).mock.calls[1]?.[1];
    expect(replacementSignal?.aborted).toBe(false);

    // The old Stop timer fires at 2.5s. It must recognize that the controller
    // changed instead of aborting the healthy replacement.
    await act(async () => {
      await rs.advanceTimersByTimeAsync(500);
    });
    expect(replacementSignal?.aborted).toBe(false);
    expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true");
  });
});

describe("Chat while a turn streams text", () => {
  it("renders neither the chat nor its composer for each delivery of text", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    rs.mocked(openTurnStream).mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              controller = c;
            },
          }),
        ),
      ),
    );
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() =>
      expect(screen.getByTestId("chat-composer").getAttribute("data-streaming")).toBe("true"),
    );
    const deliver = (text: string, blockIx = 0) =>
      act(async () => {
        controller.enqueue(
          encoder.encode(`event: assistant_text\ndata: ${JSON.stringify({ blockIx, text })}\n\n`),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    // The first delivery of a block is the one the chat may draw for.
    await deliver("first");
    renders.chat = 0;
    renders.composer = 0;

    let text = "first";
    for (let i = 0; i < 100; i++) {
      text += " word";
      await deliver(text);
    }

    expect(renders.chat).toBeLessThanOrEqual(2);
    expect(renders.composer).toBe(0);
  });
});

describe("Chat jump to latest", () => {
  it("hides the control while the viewport is already at the tail", () => {
    renderChat(<Chat sessionId="session-1" />);
    expect(screen.getByLabelText("jumpToLatest").className).toContain("invisible");
  });

  it("jumps instantly once the viewport has left the tail", async () => {
    stickToBottom.isAtBottom = false;
    renderChat(<Chat sessionId="session-1" />);
    // Chat's session-switch effect has already logged its own scrollToBottom
    // ("auto") by now, which would satisfy the assertion below on its own —
    // leaving the click free to pass anything. Only the click's call may count.
    stickToBottom.scrollToBottom.mockClear();

    const control = screen.getByLabelText("jumpToLatest");
    expect(control.className).not.toContain("invisible");
    await userEvent.click(control);

    // "auto", not "smooth": a smooth animation's first scroll event lands inside
    // the hook's user-gesture window while still short of the bottom, and is read
    // as the user scrolling away — releasing the pin this click just re-engaged.
    expect(stickToBottom.scrollToBottom).toHaveBeenCalledWith("auto");
  });
});

describe("Chat draft", () => {
  it("creates its session on the first send and follows that turn without a reattach", async () => {
    rs.mocked(createSession).mockResolvedValueOnce({ id: "created-1" } as Awaited<
      ReturnType<typeof createSession>
    >);
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: true, data: { turnId: "turn-1" } });
    const onSessionCreated = rs.fn();
    renderChat(<Chat emptyState={<p>Empty home</p>} onSessionCreated={onSessionCreated} />);
    expect(screen.getByText("Empty home")).toBeTruthy();
    expect(screen.queryByTestId("message-list")).toBeNull();
    expect(screen.queryByRole("button", { name: "navbar.more" })).toBeNull();
    const composer = screen.getByTestId("chat-composer");

    fireEvent.click(screen.getByTestId("send-button"));

    await waitFor(() => expect(openTurnStream).toHaveBeenCalledTimes(1));
    expect(onSessionCreated).toHaveBeenCalledWith("created-1");
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ name: "sidebar.newChat", reasoningEffort: "medium" }),
    );
    expect(postSessionTurn).toHaveBeenCalledWith(
      "created-1",
      expect.any(FormData),
      expect.anything(),
    );
    expect(screen.queryByText("Empty home")).toBeNull();
    expect(screen.getByTestId("message-list")).toBeTruthy();
    expect(screen.getByTestId("chat-composer")).toBe(composer);
    // The send registered its local follow before the render that adopted the
    // session, so the reattach poll never looks the turn up.
    expect(listSessionTurns).not.toHaveBeenCalled();
  });
});

describe("Chat voice conversation words", () => {
  it("sends a Concierge message to supersede the running turn, but to join it during a voice conversation", async () => {
    rs.mocked(postSessionTurn).mockResolvedValue({ ok: false, error: "intercepted" });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    fireEvent.click(await screen.findByTestId("concierge-send-button"));
    await waitFor(() => expect(postSessionTurn).toHaveBeenCalledTimes(1));
    expect((rs.mocked(postSessionTurn).mock.calls[0][1] as FormData).get("priority")).toBe("now");

    fireEvent.click(screen.getByTestId("concierge-send-in-conversation"));
    await waitFor(() => expect(postSessionTurn).toHaveBeenCalledTimes(2));
    expect((rs.mocked(postSessionTurn).mock.calls[1][1] as FormData).get("priority")).toBe("next");
  });

  it("sends a message once the working folder changed just before it is stored, and not when that failed", async () => {
    rs.mocked(postSessionTurn).mockResolvedValue({ ok: false, error: "intercepted" });
    let settle = (_stored: boolean) => {};
    const change = () =>
      queueSave("concierge", "folders", () => new Promise<boolean>((done) => (settle = done)));
    change();
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    fireEvent.click(await screen.findByTestId("concierge-send-button"));
    // The message shows at once, and goes out after the save.
    await waitFor(() => expect(screen.getAllByTestId("user-row")).toHaveLength(1));
    expect(postSessionTurn).not.toHaveBeenCalled();
    settle(true);
    await waitFor(() => expect(postSessionTurn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryAllByTestId("user-row")).toHaveLength(0));

    change();
    // A later edit that is stored does not make up for the one that failed.
    queueSave("concierge", "folders", async () => true);
    fireEvent.click(screen.getByTestId("concierge-send-button"));
    await waitFor(() => expect(screen.getAllByTestId("user-row")).toHaveLength(1));
    settle(false);
    await waitFor(() => expect(screen.queryAllByTestId("user-row")).toHaveLength(0));
    expect(postSessionTurn).toHaveBeenCalledTimes(1);
  });

  it("brings the newest message into view when a conversation starts in a chat scrolled up", async () => {
    stickToBottom.isAtBottom = false;
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(conciergeVoice.start).not.toBeNull());
    stickToBottom.scrollToBottom.mockClear();

    act(() => conciergeVoice.start?.());
    await waitFor(() => expect(stickToBottom.scrollToBottom).toHaveBeenCalledWith("auto"));
  });

  it("grows the guardian's unsent words at the end, then shows the sent message in their place", async () => {
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(conciergeVoice.heard).not.toBeNull());
    const growing = () => document.querySelector("[data-voice-heard]");

    act(() => conciergeVoice.heard?.("Book a"));
    expect(growing()?.textContent).toBe("Book a");
    act(() => conciergeVoice.heard?.("Book a table for four"));
    expect(growing()?.textContent).toBe("Book a table for four");

    // Sent: the bubble becomes the message it was sent as, once, with no gap between.
    act(() => conciergeVoice.turn?.("Book a table for four", "spoken-1"));
    expect(growing()).toBeNull();
    const rows = screen.getAllByTestId("user-row");
    expect(rows.map((row) => row.getAttribute("data-timeline-anchor"))).toEqual(["spoken-1"]);
    expect(screen.getByTestId("user-text").textContent).toContain("Book a table for four");
  });

  it("loads the chat again without a turn the chat refused, as it was never stored", async () => {
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(conciergeVoice.turn).not.toBeNull());
    act(() => conciergeVoice.turn?.("Book a table", "spoken-1"));
    expect(screen.getAllByTestId("user-row")).toHaveLength(1);

    act(() => conciergeVoice.stopped?.("chat-refused"));
    await waitFor(() => expect(screen.queryAllByTestId("user-row")).toHaveLength(0));
  });
});

describe("Chat topic draft with a voice conversation", () => {
  afterEach(() => {
    conciergeVoiceChats.length = 0;
  });

  /** A topic draft whose chat creation waits for the test. */
  function renderTopicDraft(onSessionCreated = rs.fn()) {
    const created: Array<(id: string) => void> = [];
    const startSession = rs.fn(() => new Promise<string>((resolve) => created.push(resolve)));
    const view = renderChat(
      <Chat
        variant="concierge"
        startSession={startSession}
        onSessionCreated={onSessionCreated}
        emptyState={<p>Empty topic</p>}
      />,
    );
    return { view, startSession, created, onSessionCreated };
  }

  it("creates one chat for a voice start, a restart and a send while it is being made", async () => {
    rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: true, data: { turnId: "turn-1" } });
    const { startSession, created, onSessionCreated } = renderTopicDraft();

    fireEvent.click(screen.getByTestId("concierge-voice-start"));
    fireEvent.click(screen.getByTestId("concierge-voice-start"));
    fireEvent.click(screen.getByTestId("concierge-send-button"));
    expect(startSession).toHaveBeenCalledTimes(1);

    await act(async () => created[0]?.("topic-1"));
    await waitFor(() =>
      expect(postSessionTurn).toHaveBeenCalledWith(
        "topic-1",
        expect.any(FormData),
        expect.anything(),
      ),
    );
    expect(conciergeVoiceChats).toEqual(["topic-1", "topic-1"]);
    expect(onSessionCreated).toHaveBeenCalledTimes(1);
    expect(onSessionCreated).toHaveBeenCalledWith("topic-1");
  });

  it("moves nowhere when the draft is left before its chat is made", async () => {
    const { view, created, onSessionCreated } = renderTopicDraft();
    fireEvent.click(screen.getByTestId("concierge-voice-start"));
    view.unmount();

    await act(async () => created[0]?.("topic-1"));
    expect(onSessionCreated).not.toHaveBeenCalled();
  });
});

describe("Chat Concierge empty state", () => {
  const greeting = <p>What should we get done?</p>;
  const guidance = () => screen.queryByText("What should we get done?");
  // The file's default listing reports a running turn, which would reattach
  // and stream; these chats start idle.
  beforeEach(() => {
    rs.mocked(listSessionTurns).mockResolvedValue([]);
  });
  afterEach(() => {
    rs.mocked(listSessionTurns).mockResolvedValue([{ turnId: "turn-1", status: "running" }]);
  });

  it("opens a blank main chat on the page a new topic chat has: its greeting and a centred composer, with no suggestions", async () => {
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        conciergeMainChatId="concierge"
        blankGreeting={greeting}
        centerDraftComposer
      />,
    );

    expect(await screen.findByText("What should we get done?")).toBeTruthy();
    expect(screen.queryByTestId("message-list")).toBeNull();
    expect(screen.queryAllByRole("button", { name: /starters/ })).toHaveLength(0);
    // Laid out as a draft is: the floor in the flow, with the spacer that centres it.
    expect(document.querySelector("[data-chat-floor]")!.className).toContain("sticky");
    expect(document.querySelector("[data-draft-center-spacer]")).not.toBeNull();
  });

  it("waits for the history, so a chat with messages never shows it", async () => {
    let resolveMessages!: (messages: Awaited<ReturnType<typeof listSessionMessages>>) => void;
    rs.mocked(listSessionMessages).mockImplementationOnce(
      () => new Promise((resolve) => (resolveMessages = resolve)),
    );
    renderChat(<Chat sessionId="concierge" variant="concierge" blankGreeting={greeting} />);
    expect(guidance()).toBeNull();

    await act(async () => {
      resolveMessages([
        {
          id: "m-1",
          sessionId: "concierge",
          role: "user" as const,
          content: "hello",
          createdAt: "2026-10-26T00:00:00.000Z",
        },
      ]);
    });
    expect(await screen.findByTestId("user-row")).toBeTruthy();
    expect(guidance()).toBeNull();
  });

  it("goes away as soon as the first message is sent", async () => {
    rs.mocked(postSessionTurn).mockImplementationOnce(() => new Promise(() => {}));
    renderChat(<Chat sessionId="concierge" variant="concierge" blankGreeting={greeting} />);
    await screen.findByText("What should we get done?");

    fireEvent.click(screen.getByTestId("concierge-send-button"));

    expect(await screen.findByTestId("user-row")).toBeTruthy();
    expect(guidance()).toBeNull();
  });

  it("gives the phone shell its bar back while the tool pane covers a Concierge chat", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const seen: { outlet: boolean } = { outlet: false };
    function ShellProbe() {
      seen.outlet = useSlotOutlet(CONCIERGE_LEADING_SLOT);
      return null;
    }
    const tasksHost = (compact: boolean): ToolTasksHost => ({
      active: false,
      compact,
      show: rs.fn(),
      hide: rs.fn(),
    });
    const at = (compact: boolean, paneOpen: boolean) => (
      <SlotProvider>
        <ShellProbe />
        <ToolTasksContext.Provider value={tasksHost(compact)}>
          <ToolTraceContext.Provider
            value={{
              outlet: null,
              actions: null,
              paneOpen,
              setPaneCollapsed: rs.fn(),
              reveal: rs.fn(),
              set: rs.fn(),
            }}
          >
            <Chat sessionId="concierge" variant="concierge" />
          </ToolTraceContext.Provider>
        </ToolTasksContext.Provider>
      </SlotProvider>
    );
    const view = render(<MemoryRouter>{at(true, false)}</MemoryRouter>, { wrapper: withQueries() });
    // Chat on screen: its floating header takes the shell's buttons.
    await waitFor(() => expect(seen.outlet).toBe(true));

    // The pane fills a narrow screen in place of the chat: the shell's bar is the way back.
    view.rerender(<MemoryRouter>{at(true, true)}</MemoryRouter>);
    await waitFor(() => expect(seen.outlet).toBe(false));

    // Beside the chat on a wide screen, the pane hides nothing.
    view.rerender(<MemoryRouter>{at(false, true)}</MemoryRouter>);
    await waitFor(() => expect(seen.outlet).toBe(true));
  });

  it("gives a blank main chat the header a blank topic chat has", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(
      <Chat
        sessionId="concierge"
        variant="concierge"
        conciergeMainChatId="concierge"
        blankGreeting={greeting}
      />,
    );
    await screen.findByText("What should we get done?");
    const header = document.querySelector<HTMLElement>("[data-concierge-header]")!;
    expect(header.querySelector("[data-concierge-header-badge]")).not.toBeNull();
    const name = header.querySelector<HTMLElement>("[data-concierge-header-name]")!;
    expect(name.className).toContain("row-start-2");
    expect(within(name).getByText("Rome")).toBeTruthy();
    // The greeting says it already: the idle capsule is read, not drawn.
    const capsule = header.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(capsule.className).toContain("sr-only");
    expect(within(header).getByRole("button", { name: "navbar.more" })).toBeTruthy();
  });

  it("shows the mascot and the name in a blank topic chat's header, and no welcome in its capsule", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const view = renderChat(
      <Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    const header = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-concierge-header]");
      if (!found) throw new Error("no header");
      return found;
    });
    await waitFor(() => expect(rs.mocked(listSessionMessages)).toHaveBeenCalled());
    // The header a chat with messages has: the badge, then the name tag under it.
    await waitFor(() =>
      expect(header.querySelector("[data-concierge-header-badge]")).not.toBeNull(),
    );
    const name = header.querySelector<HTMLElement>("[data-concierge-header-name]")!;
    expect(name.className).toContain("row-start-2");
    expect(within(name).getByText("Rome")).toBeTruthy();
    // Idle, the capsule is read but not drawn: the greeting is the welcome.
    const capsule = header.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(capsule.className).toContain("sr-only");
    // No task list yet: no Tasks in the menu.
    const user = userEvent.setup();
    await user.click(within(header).getByRole("button", { name: "navbar.more" }));
    expect(screen.queryByRole("menuitem", { name: "concierge.menu.tasks" })).toBeNull();
    view.unmount();

    rs.mocked(listSessionMessages).mockResolvedValueOnce([
      {
        id: "m-1",
        sessionId: "topic-1",
        role: "user" as const,
        content: "hello",
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ]);
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await screen.findByTestId("user-row");
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    expect(await screen.findByRole("menuitem", { name: "concierge.menu.tasks" })).toBeTruthy();
    // Idle with a message, the capsule is read but not drawn, as in any chat.
    const idle = document.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(idle.className).toContain("sr-only");
    expect(idle.textContent).toBe("concierge.activity.idle");
  });

  it("floats the Concierge's header over its messages: the mascot's badge, a name tag, a status capsule and round buttons", async () => {
    mockConciergeActivity.mockReturnValue({ kind: "tasks", title: "Book the flight", more: 0 });
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    rs.mocked(listSessionMessages).mockResolvedValueOnce([
      {
        id: "m-1",
        sessionId: "concierge",
        role: "user" as const,
        content: "hello",
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ]);
    const view = renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await screen.findByTestId("user-row");
    const header = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-concierge-header]");
      if (!found) throw new Error("no header");
      return found;
    });
    // No bar: it sits over the messages, which start below it.
    expect(header.className).toContain("absolute");
    expect(header.className).not.toMatch(/\bbg-|\bborder-b\b/);
    const scroller = header.parentElement!.querySelector<HTMLElement>("[data-chat-scroller]")!;
    expect(scroller.className).toContain("concierge-header-clear");
    const badge = header.querySelector<HTMLElement>("[data-concierge-header-badge]")!;
    expect(badge.querySelector(".rome-mascot")).not.toBeNull();
    expect(badge.className).toContain("rounded-full");
    expect(
      within(header.querySelector<HTMLElement>("[data-concierge-header-name]")!).getByText("Rome"),
    ).toBeTruthy();
    expect(
      within(header.querySelector<HTMLElement>("[data-concierge-header-activity]")!).getByText(
        "concierge.activity.tasks",
      ),
    ).toBeTruthy();
    expect(
      header.querySelector("[data-concierge-header-status]")!.getAttribute("data-activity"),
    ).toBe("tasks");
    const more = within(header).getByRole("button", { name: "navbar.more" });
    expect(more.className).toContain("rounded-full");
    // The buttons share the badge's row, so they centre on the mascot.
    expect(badge.className).toContain("row-start-1");
    expect(more.closest<HTMLElement>(".col-start-3")!.className).toContain("row-start-1");
    expect(document.querySelector("[data-concierge-tasks-pill]")).toBeNull();
    view.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Plan the launch",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    // An ordinary chat floats the same header, with its title in the tag.
    const name = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-concierge-header-name]");
      if (!found?.textContent) throw new Error("no name");
      return found;
    });
    expect(name.textContent).toBe("Plan the launch");
    // The same mascot as the Concierge's, and no status capsule under the name.
    expect(document.querySelector("[data-concierge-header-badge] .rome-mascot")).not.toBeNull();
    expect(document.querySelector("[data-concierge-header-activity]")).toBeNull();
    expect(screen.getByRole("button", { name: "navbar.more" }).className).toContain("rounded-full");
  });

  it("hangs the Concierge's mascot from the Mac app's title bar and puts its buttons in the bar", async () => {
    mockConciergeActivity.mockReturnValue({ kind: "tasks", title: "Book the flight", more: 0 });
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const tasksHost = (compact: boolean): ToolTasksHost => ({
      active: false,
      compact,
      show: rs.fn(),
      hide: rs.fn(),
    });
    const at = (compact: boolean, paneOpen: boolean) => (
      <MemoryRouter>
        <SlotProvider>
          <div data-testid="bar">
            <SlotOutlet name="titlebar" />
          </div>
          <div data-testid="hang">
            <SlotOutlet name={CONCIERGE_TITLEBAR_SLOT} />
          </div>
          <ToolTasksContext.Provider value={tasksHost(compact)}>
            <ToolTraceContext.Provider
              value={{
                outlet: null,
                actions: null,
                paneOpen,
                setPaneCollapsed: rs.fn(),
                reveal: rs.fn(),
                set: rs.fn(),
              }}
            >
              <Chat sessionId="concierge" variant="concierge" navbarSlot="titlebar" />
            </ToolTraceContext.Provider>
          </ToolTasksContext.Provider>
        </SlotProvider>
      </MemoryRouter>
    );
    const view = render(at(false, false), { wrapper: withQueries() });
    const hang = screen.getByTestId("hang");
    const bar = screen.getByTestId("bar");
    // The same badge, name tag and status as the floating header.
    const badge = await waitFor(() => {
      const found = hang.querySelector<HTMLElement>("[data-concierge-header-badge]");
      if (!found) throw new Error("no badge");
      return found;
    });
    expect(badge.querySelector(".rome-mascot")).not.toBeNull();
    expect(
      within(hang.querySelector<HTMLElement>("[data-concierge-header-name]")!).getByText("Rome"),
    ).toBeTruthy();
    expect(
      within(hang.querySelector<HTMLElement>("[data-concierge-header-activity]")!).getByText(
        "concierge.activity.tasks",
      ),
    ).toBeTruthy();
    expect(document.querySelector("[data-concierge-header]")).toBeNull();
    // The buttons are in the bar, on the same badges as the floating header's.
    const more = within(bar).getByRole("button", { name: "navbar.more" });
    expect(more.className).toContain("rounded-full");
    expect(bar.querySelector("[data-chat-header-actions]")!.className).toContain("rounded-full");
    expect(within(bar).getByRole("button", { name: "chat.expandTools" }).className).toContain(
      "rounded-full",
    );
    expect(
      document.querySelector(".concierge-header-clear")!.hasAttribute("data-chat-scroller"),
    ).toBe(true);

    // The pane fills a narrow window in place of the chat: no mascot over it.
    view.rerender(at(true, true));
    await waitFor(() => expect(hang.querySelector("[data-concierge-header-badge]")).toBeNull());
    expect(within(bar).getByRole("button", { name: "navbar.more" })).toBeTruthy();
  });

  it("says what the Concierge is doing under its name", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    mockConciergeActivity.mockReturnValue({ kind: "tool", tool: "startingTask" });
    const view = renderChat(<Chat sessionId="concierge" variant="concierge" />);
    expect(await screen.findByText("concierge.activity.tool.startingTask")).toBeTruthy();
    view.unmount();

    mockConciergeActivity.mockReturnValue({ kind: "needsYou" });
    const waiting = renderChat(<Chat sessionId="concierge" variant="concierge" />);
    expect((await screen.findByText("concierge.activity.needsYou")).className).toContain(
      "text-muted-foreground",
    );
    waiting.unmount();

    // Idle with a message, the line is there for a screen reader only.
    mockConciergeActivity.mockReturnValue({ kind: "idle" });
    rs.mocked(listSessionMessages).mockResolvedValueOnce([
      {
        id: "m-1",
        sessionId: "concierge",
        role: "user" as const,
        content: "hello",
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ]);
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    expect(
      (await screen.findByText("concierge.activity.idle")).closest("[aria-live]")!.className,
    ).toContain("sr-only");
  });

  it("opens Tasks from the header's ⋯ menu, above Outputs, not from the agent's logo", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    rs.mocked(listSessionMessages).mockResolvedValueOnce([
      {
        id: "m-1",
        sessionId: "topic-1",
        role: "user" as const,
        content: "hello",
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ]);
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    // The header settles once the chat loads.
    await screen.findByTestId("user-row");
    const header = document.querySelector<HTMLElement>("[data-concierge-header]")!;
    expect(within(header).queryByRole("button", { name: /concierge\.menu\.tasks/ })).toBeNull();
    // The logo opens nothing.
    expect(document.querySelector("[data-concierge-header-badge]")?.tagName).toBe("DIV");
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.tasks",
      "concierge.menu.outputs",
      "recentChats.pin",
      "recentChats.rename",
      "chatHeader.share",
      "navbar.archive",
      "navbar.delete",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "concierge.menu.tasks" }));
    expect(mockOpenTaskList).toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens a chat on a connection as a topic chat, read only, with only Pin", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "plans",
      pinnedAgentMention: null,
      archivedAt: null,
      canChangeSettings: true,
    });
    renderChat(
      <Chat
        sessionId="channel-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        connection={{ platform: "discord", place: "plans", reachable: true }}
      />,
    );
    // The transcript, its jump to latest and the header are a topic chat's.
    const list = await screen.findByTestId("message-list");
    // Nothing in it writes to the chat.
    expect(list.getAttribute("data-feedback")).toBe("");
    expect(list.getAttribute("data-reply")).toBe("");
    expect(list.getAttribute("data-sharing")).toBe("");
    expect(list.getAttribute("data-widgets-read-only")).toBe("true");
    expect(screen.getByRole("button", { name: "jumpToLatest" })).toBeTruthy();
    // Its people speak on their platform: a line stands where the composer would be.
    expect(document.querySelector("[data-connection-chat-note]")?.textContent).toBe(
      "connectionChat.readOnly",
    );
    expect(screen.queryByTestId("chat-composer")).toBeNull();
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.outputs",
      "recentChats.pin",
    ]);
  });

  it("offers a chat on a connection's pin only to the owner who keeps it", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "plans",
      pinnedAgentMention: null,
      archivedAt: null,
      canChangeSettings: false,
    });
    renderChat(
      <Chat
        sessionId="channel-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        connection={{ platform: "discord", place: "plans", reachable: false }}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.outputs",
    ]);
    expect(document.querySelector("[data-connection-chat-note]")?.textContent).toBe(
      "connectionChat.readOnlyUnreachable",
    );
  });

  it("offers Share but no Archive or Delete for the main chat, and all of them for a topic chat", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const main = renderChat(
      <Chat sessionId="concierge" variant="concierge" conciergeMainChatId="concierge" />,
    );
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    // The main chat is only shared: no Rename, Archive or Delete.
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.outputs",
      "chatHeader.share",
    ]);
    await user.keyboard("{Escape}");
    main.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    expect(screen.getByRole("menuitem", { name: "navbar.archive" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "navbar.delete" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "chatHeader.share" })).toBeTruthy();
  });

  it("renames an ordinary chat from the header's ⋯ menu", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Trips",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "recentChats.rename" }));
    const field = await screen.findByRole("textbox", { name: "recentChats.renameLabel" });
    expect((field as HTMLInputElement).value).toBe("Trips");
    await user.clear(field);
    await user.type(field, "Trip plans{Enter}");
    await waitFor(() =>
      expect(rs.mocked(renameSession)).toHaveBeenCalledWith("session-1", "Trip plans"),
    );
  });

  it("renames a topic chat, refreshes a closed chat list, and says when it fails", async () => {
    const user = userEvent.setup();
    toast.error.mockClear();
    const invalidate = rs.spyOn(QueryClient.prototype, "invalidateQueries");
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Trips",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    const renameTo = async (name: string) => {
      await user.click(await screen.findByRole("button", { name: "navbar.more" }));
      await user.click(screen.getByRole("menuitem", { name: "recentChats.rename" }));
      const field = await screen.findByRole("textbox", { name: "recentChats.renameLabel" });
      await user.clear(field);
      await user.type(field, `${name}{Enter}`);
    };
    invalidate.mockClear();
    await renameTo("Trip plans");
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: CONCIERGE_CHATS_QUERY_KEY }),
    );
    expect(rs.mocked(updateChatSettings)).toHaveBeenCalledWith("topic-1", { name: "Trip plans" });
    expect(toast.error).not.toHaveBeenCalled();
    invalidate.mockRestore();

    rs.mocked(updateChatSettings).mockRejectedValueOnce(new Error("offline"));
    await renameTo("Kyoto");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("recentChats.renameFailed"));
  });

  it("names a Concierge chat's model in its quick bar alone, off the default too", async () => {
    const user = userEvent.setup();
    const identity = {
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
      nextModel: "claude-opus-5-5[1m]",
      pinnedModel: { by: "kept", providerId: "openai", selection: null, model: null },
    };
    const dot = () => document.querySelector("[data-quick-model-dot]");
    const caption = () => document.querySelector("[data-chat-header-menu-caption]");
    mockUseSessionIdentity.mockReturnValue(identity);
    const topic = renderChat(
      <Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    expect(dot()).toBeTruthy();
    expect(caption()).toBeNull();
    expect(screen.queryByTestId("pinned-model-hint")).toBeNull();
    topic.unmount();

    // A fork's bar has no model entry, so the last row keeps the way back.
    mockUseSessionIdentity.mockReturnValue({ ...identity, isForkChat: true });
    const fork = renderChat(
      <Chat sessionId="fork-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    expect(await screen.findByTestId("pinned-model-hint")).toBeTruthy();
    expect(dot()).toBeNull();
    fork.unmount();

    // A platform thread has its channel's chat as its parent, and is no fork.
    mockUseSessionIdentity.mockReturnValue({ ...identity, isForkChat: true });
    renderChat(
      <Chat
        sessionId="channel-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        connection={{ platform: "discord", place: "plans", reachable: true }}
      />,
    );
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(document.querySelector("[data-quick-tasks-dot]")).toBeNull();
  });

  it("says a failed pick in a chat on a connection, and shows where it is kept again", async () => {
    const user = userEvent.setup();
    // Rome chose a ChatGPT model, and the chat is held on Claude: it runs none of the rows.
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "plans",
      pinnedAgentMention: null,
      archivedAt: null,
      largeModelSelection: LARGE_MODEL_OPTIONS.find((option) => option.id.startsWith("openai/"))!
        .id,
      pinnedModel: { by: "kept", providerId: "anthropic", selection: null, model: null },
      refreshModels,
    });
    let fail!: () => void;
    rs.mocked(updateSessionModel).mockReturnValueOnce(
      new Promise((_, reject) => (fail = () => reject(new Error("offline")))),
    );
    renderChat(
      <Chat
        sessionId="channel-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        connection={{ platform: "discord", place: "plans", reachable: true }}
      />,
    );
    const dot = () => document.querySelector("[data-quick-model-dot]");
    await user.click(await screen.findByText("pinnedHint.kept"));
    const auto = await screen.findByRole("option", { name: /modelSelector.options.auto/ });
    expect(document.querySelector("[role=option] .lucide-check")).toBeNull();
    // Opened, the picker reads the chat's model again: another tab may have changed it.
    expect(refreshModels).toHaveBeenCalledTimes(1);
    await user.click(auto);
    expect(updateSessionModel).toHaveBeenCalledWith("channel-1", "auto");
    await waitFor(() => expect(dot()).toBeNull());
    await act(async () => fail());
    expect(screen.getByText("pinnedHint.kept")).toBeTruthy();
    expect(dot()).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith("modelSelector.saveFailed");
    expect(refreshModels).toHaveBeenCalledTimes(2);
  });

  it("pins and unpins a topic chat from the header's ⋯ menu, and offers no pin in the main chat", async () => {
    const user = userEvent.setup();
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
      pinnedAt: null,
    });
    const topic = renderChat(
      <Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "recentChats.pin" }));
    await waitFor(() => expect(rs.mocked(pinSession)).toHaveBeenCalledWith("topic-1", true));
    topic.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
      pinnedAt: "2026-11-20T10:00:00.000Z",
    });
    const pinned = renderChat(
      <Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "recentChats.unpin" }));
    await waitFor(() => expect(rs.mocked(pinSession)).toHaveBeenCalledWith("topic-1", false));
    pinned.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
      pinnedAt: null,
    });
    renderChat(<Chat sessionId="concierge" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    expect(screen.queryByRole("menuitem", { name: "recentChats.pin" })).toBeNull();
  });

  it("offers Share in a common chat too", async () => {
    const user = userEvent.setup();
    renderChat(<Chat sessionId="session-1" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    expect(screen.getByRole("menuitem", { name: "chatHeader.share" })).toBeTruthy();
  });

  const twoTurns = () =>
    rs.mocked(listSessionMessages).mockResolvedValueOnce(
      [
        ["u-1", "turn-a", "First"],
        ["u-2", "turn-b", "Second"],
      ].map(([id, turnId, text]) => ({
        id: id!,
        sessionId: "session-1",
        turnId: turnId!,
        role: "user",
        content: JSON.stringify([{ type: "text", content: text }]),
        createdAt: "2026-11-10T10:00:00Z",
      })),
    );
  const shareFrom = async (text: string) => {
    const row = (await screen.findAllByTestId("user-row")).find((r) =>
      r.textContent?.includes(text),
    );
    await userEvent.click(within(row!).getByRole("button", { name: "message.share" }));
  };

  it("opens share mode from a message's Share, with only that message's turn selected", async () => {
    twoTurns();
    renderChat(<Chat sessionId="session-1" />);
    await screen.findAllByTestId("user-row");
    expect(screen.queryByTestId("share-bar")).toBeNull();
    await shareFrom("Second");
    expect((await screen.findByTestId("share-bar")).textContent).toBe("turn-b");
  });

  it("picks every turn for Share in a common chat, and none in a Concierge chat", async () => {
    const user = userEvent.setup();
    twoTurns();
    const common = renderChat(<Chat sessionId="session-1" />);
    await screen.findAllByTestId("user-row");
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "chatHeader.share" }));
    expect((await screen.findByTestId("share-bar")).textContent).toBe("turn-a,turn-b");
    common.unmount();

    twoTurns();
    renderChat(<Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />);
    await screen.findAllByTestId("user-row");
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "chatHeader.share" }));
    expect((await screen.findByTestId("share-bar")).textContent).toBe("");
  });

  it("picks an older thread message's own turn, which the timeline has not loaded", async () => {
    twoTurns();
    renderChat(<Chat sessionId="session-1" />);
    await screen.findAllByTestId("user-row");
    fireEvent.click(
      within(screen.getByTestId("older-thread-message")).getByRole("button", {
        name: "message.share",
      }),
    );
    expect((await screen.findByTestId("share-bar")).textContent).toBe("turn-old");
  });

  it("refuses a file dropped in share mode, and takes one again after it", async () => {
    const user = userEvent.setup();
    twoTurns();
    renderChat(<Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />);
    await screen.findAllByTestId("user-row");
    const drop = () => {
      const file = new File(["x"], "plan.txt", { type: "text/plain" });
      fireEvent.drop(screen.getByTestId("message-list").closest(".\\@container\\/chat")!, {
        dataTransfer: { types: ["Files"], files: [file], items: [] },
      });
    };
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "chatHeader.share" }));
    await screen.findByTestId("share-bar");
    drop();
    expect(conciergeAddFiles).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("share-exit"));
    await waitFor(() => expect(screen.queryByTestId("share-bar")).toBeNull());
    drop();
    expect(conciergeAddFiles).toHaveBeenCalledOnce();
  });

  it("stops listening when share mode hides the composer", async () => {
    const user = userEvent.setup();
    twoTurns();
    renderChat(<Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />);
    await screen.findAllByTestId("user-row");
    conciergeStopVoiceInput.mockClear();
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "chatHeader.share" }));
    await screen.findByTestId("share-bar");
    expect(conciergeStopVoiceInput).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("share-exit"));
    await waitFor(() => expect(screen.queryByTestId("share-bar")).toBeNull());
    expect(conciergeStopVoiceInput).toHaveBeenCalledOnce();
  });

  it("stops listening when the tool pane covers a narrow chat", async () => {
    const tasksHost = (compact: boolean): ToolTasksHost => ({
      active: false,
      compact,
      show: rs.fn(),
      hide: rs.fn(),
    });
    const at = (compact: boolean, paneOpen: boolean) => (
      <MemoryRouter>
        <ToolTasksContext.Provider value={tasksHost(compact)}>
          <ToolTraceContext.Provider
            value={{
              outlet: null,
              actions: null,
              paneOpen,
              setPaneCollapsed: rs.fn(),
              reveal: rs.fn(),
              set: rs.fn(),
            }}
          >
            <Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />
          </ToolTraceContext.Provider>
        </ToolTasksContext.Provider>
      </MemoryRouter>
    );
    twoTurns();
    const view = render(at(true, false), { wrapper: withQueries() });
    await screen.findAllByTestId("user-row");
    conciergeStopVoiceInput.mockClear();

    // Beside the chat on a wide screen, the pane hides nothing.
    view.rerender(at(false, true));
    expect(conciergeStopVoiceInput).not.toHaveBeenCalled();

    // On a narrow screen the pane shows in place of the chat.
    view.rerender(at(true, true));
    await waitFor(() => expect(conciergeStopVoiceInput).toHaveBeenCalledOnce());
  });

  it("stops listening when its tab in the side pane's Tasks tab is hidden", async () => {
    const at = (active: boolean) => (
      <MemoryRouter>
        {pane(
          <TaskChatInPaneContext.Provider value={{ active, onClose: rs.fn(), actions: null }}>
            <Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />
          </TaskChatInPaneContext.Provider>,
        )}
      </MemoryRouter>
    );
    twoTurns();
    const view = render(at(true), { wrapper: withQueries() });
    await screen.findAllByTestId("user-row");
    conciergeStopVoiceInput.mockClear();
    view.rerender(at(true));
    expect(conciergeStopVoiceInput).not.toHaveBeenCalled();
    view.rerender(at(false));
    await waitFor(() => expect(conciergeStopVoiceInput).toHaveBeenCalledOnce());
  });

  it("draws no header in the side pane's tab, and puts its ⋯ in the tab row while it shows", async () => {
    const actions = document.createElement("div");
    document.body.append(actions);
    const at = (shown: boolean) => (
      <MemoryRouter>
        {pane(
          <TaskChatInPaneContext.Provider
            value={{ active: shown, onClose: rs.fn(), actions: shown ? actions : null }}
          >
            <Chat sessionId="session-1" />
          </TaskChatInPaneContext.Provider>,
        )}
      </MemoryRouter>
    );
    twoTurns();
    const view = render(at(true), { wrapper: withQueries() });
    await screen.findAllByTestId("user-row");
    // The tab names the chat: no badge, no name tag, no header to clear.
    expect(document.querySelector("[data-concierge-header]")).toBeNull();
    expect(actions.querySelector("[data-chat-header-actions]")).not.toBeNull();
    view.rerender(at(false));
    expect(actions.querySelector("[data-chat-header-actions]")).toBeNull();
    actions.remove();
  });

  it("stops listening when the task list's sheet covers the composer", async () => {
    const at = () => (
      <MemoryRouter>
        {pane(<Chat sessionId="session-1" variant="concierge" conciergeMainChatId="session-1" />)}
      </MemoryRouter>
    );
    twoTurns();
    taskSheet.open = false;
    const view = render(at(), { wrapper: withQueries() });
    await screen.findAllByTestId("user-row");
    conciergeStopVoiceInput.mockClear();

    try {
      taskSheet.open = true;
      view.rerender(at());
      await waitFor(() => expect(conciergeStopVoiceInput).toHaveBeenCalledOnce());
    } finally {
      taskSheet.open = false;
    }
  });

  it("keeps the composer, and its draft, through share mode", async () => {
    twoTurns();
    renderChat(<Chat sessionId="session-1" />);
    await screen.findAllByTestId("user-row");
    const composer = screen.getByTestId("chat-composer");
    await shareFrom("Second");
    await screen.findByTestId("share-bar");
    // Hidden, not unmounted: the same composer, with whatever it holds.
    expect(composer.isConnected).toBe(true);
    expect(composer.parentElement?.className).toContain("hidden");
    fireEvent.click(screen.getByTestId("share-exit"));
    await waitFor(() => expect(screen.queryByTestId("share-bar")).toBeNull());
    expect(screen.getByTestId("chat-composer")).toBe(composer);
    expect(composer.parentElement?.className).not.toContain("hidden");
  });

  it("labels a Concierge share's agent by the name its header shows", async () => {
    twoTurns();
    renderChat(
      <Chat
        sessionId="session-1"
        variant="concierge"
        conciergeMainChatId="session-1"
        conciergeName="Flint"
      />,
    );
    await shareFrom("Second");
    expect((await screen.findByTestId("share-bar")).dataset.agentName).toBe("Flint");
  });

  it("heads the main chat and a topic chat alike, with the agent's chosen name", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const main = renderChat(
      <Chat sessionId="concierge" variant="concierge" conciergeName="Milo" />,
    );
    expect(await screen.findByText("Milo")).toBeTruthy();
    expect(screen.queryByText("Concierge")).toBeNull();
    main.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    renderChat(
      <Chat
        sessionId="topic-1"
        variant="concierge"
        conciergeMainChatId="concierge"
        conciergeName="Milo"
      />,
    );
    expect(await screen.findByText("Milo")).toBeTruthy();
    // The header still goes by the Concierge's name, not the topic's.
    expect(screen.queryByText("Calendar")).toBeNull();
  });

  it("names an open topic chat in its message box, which follows a rename, and not the main chat", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Main chat",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const main = renderChat(
      <Chat sessionId="concierge" variant="concierge" conciergeMainChatId="concierge" />,
    );
    expect((await screen.findByTestId("chat-composer")).getAttribute("data-chat-name")).toBe("");
    main.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Trip to Lisbon",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    const view = renderChat(
      <Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />,
    );
    expect((await screen.findByTestId("chat-composer")).getAttribute("data-chat-name")).toBe(
      "Trip to Lisbon",
    );

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Lisbon flights",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    view.rerender(
      <MemoryRouter>
        {pane(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />)}
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("chat-composer").getAttribute("data-chat-name")).toBe(
        "Lisbon flights",
      ),
    );

    // A topic chat with no name yet keeps the plain box.
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "  ",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    view.rerender(
      <MemoryRouter>
        {pane(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />)}
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("chat-composer").getAttribute("data-chat-name")).toBe(""),
    );
  });

  it("names neither the Concierge's app nor an ordinary chat's, whose tag shows its title", async () => {
    // Core agents all report "Rome" as their app, so the Concierge's label never varies.
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Concierge",
      pinnedAgentMention: {
        appId: "core",
        appLabel: "Rome",
        agentName: "core:concierge",
        iconUrl: null,
      },
      archivedAt: null,
    });
    const view = renderChat(
      <Chat sessionId="concierge" variant="concierge" conciergeName="Flint" />,
    );
    await screen.findByText("Flint");
    expect(screen.queryByText("Rome")).toBeNull();
    view.unmount();

    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Plan the launch",
      pinnedAgentMention: {
        appId: "workflow-studio",
        appLabel: "Workflow Studio",
        agentName: "workflow-planner",
        iconUrl: null,
      },
      archivedAt: null,
    });
    renderChat(<Chat sessionId="session-1" />);
    // The tag names the chat; the app is the badge's avatar.
    expect(await screen.findByText("Plan the launch")).toBeTruthy();
    expect(screen.queryByText("Workflow Studio")).toBeNull();
  });

  it("is only for Concierge: an empty normal chat keeps its message list", async () => {
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalled());
    expect(screen.getByTestId("message-list")).toBeTruthy();
    expect(guidance()).toBeNull();
  });
});

describe("Chat Concierge jump to a message", () => {
  const message = (n: number) => ({
    id: `m-${n}`,
    sessionId: "concierge",
    turnId: `turn-${n}`,
    role: "user" as const,
    content: `question ${n}`,
    createdAt: new Date(Date.UTC(2026, 9, 27, 12, 0, n)).toISOString(),
  });
  const anchor = (id: string) => document.querySelector(`[data-timeline-anchor="${id}"]`);
  const rows = () => screen.queryAllByTestId("user-row").length;
  const originalScrollTo = Element.prototype.scrollTo;
  const scrollTo = rs.fn();

  beforeEach(() => {
    rs.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    Element.prototype.scrollTo = scrollTo as typeof Element.prototype.scrollTo;
    scrollTo.mockClear();
    toast.loading.mockClear();
    toast.error.mockClear();
    toast.dismiss.mockClear();
  });
  afterEach(() => {
    Element.prototype.scrollTo = originalScrollTo;
  });

  it("scrolls to a message that is on screen and tints it, with no waiting", async () => {
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: [message(1), message(2)],
      nextCursor: null,
    });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(2));

    act(() => void requestConciergeJump("m-2"));

    expect(scrollTo).toHaveBeenCalledOnce();
    expect(anchor("m-2")?.hasAttribute("data-timeline-landed")).toBe(true);
    expect(toast.loading).not.toHaveBeenCalled();
    expect(listSessionMessagePage).toHaveBeenCalledTimes(1);
  });

  it("lands a jumped-to message below the floating header, not under it", async () => {
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: [message(1), message(2)],
      nextCursor: null,
    });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(2));
    const scroller = document.querySelector<HTMLElement>(".concierge-header-clear")!;
    // jsdom applies no stylesheet: stand in for the header's scroll padding.
    scroller.style.scrollPaddingTop = "112px";
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    Object.defineProperty(scroller, "scrollTop", { value: 1000, configurable: true });
    anchor("m-2")!.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;

    act(() => void requestConciergeJump("m-2"));

    expect(scrollTo).toHaveBeenCalledWith({ top: 1000 + 500 - 112 - 24, behavior: "auto" });
  });

  it("reads from the oldest loaded turn through the message in one page, says so meanwhile, then jumps", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [message(5), message(6)], nextCursor: "c1" })
      .mockResolvedValueOnce({
        messages: [message(1), message(2), message(3), message(4)],
        nextCursor: null,
      });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(2));

    act(() => void requestConciergeJump("m-1"));

    await waitFor(() => expect(anchor("m-1")?.hasAttribute("data-timeline-landed")).toBe(true));
    expect(toast.loading).toHaveBeenCalledWith("concierge.tasks.findingMessage");
    expect(toast.dismiss).toHaveBeenCalledWith("finding");
    expect(toast.error).not.toHaveBeenCalled();
    expect(rs.mocked(listSessionMessagePage).mock.calls.map((call) => call[1])).toEqual([
      { limit: expect.any(Number) },
      { limit: expect.any(Number), before: "c1", through: "m-1" },
    ]);
    expect(scrollTo).toHaveBeenCalledOnce();
  });

  it("holds a pinned view still while it scrolls, so the jump is not read as drift", async () => {
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: [message(1), message(2)],
      nextCursor: null,
    });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(2));
    const order: string[] = [];
    anchor("m-1")!.addEventListener(HOLD_STICK_EVENT, () => order.push("hold"));
    scrollTo.mockImplementation(() => order.push("scroll"));

    act(() => void requestConciergeJump("m-1"));

    expect(order).toEqual(["hold", "scroll"]);
  });

  it("says it can't find a message the one read does not bring", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [message(9)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [message(8)], nextCursor: "c2" });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(1));

    act(() => void requestConciergeJump("m-missing"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("concierge.tasks.sourceMissing"));
    // The newest page, then one read through the message.
    expect(listSessionMessagePage).toHaveBeenCalledTimes(2);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledWith("finding");
  });

  it("says it can't find a message when all the history is loaded and it is not there", async () => {
    rs.mocked(listSessionMessagePage)
      .mockResolvedValueOnce({ messages: [message(3), message(4)], nextCursor: "c1" })
      .mockResolvedValueOnce({ messages: [message(1), message(2)], nextCursor: null });
    renderChat(<Chat sessionId="concierge" variant="concierge" />);
    await waitFor(() => expect(rows()).toBe(2));

    act(() => void requestConciergeJump("m-gone"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("concierge.tasks.sourceMissing"));
    expect(listSessionMessagePage).toHaveBeenCalledTimes(2);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  describe("a search result's message", () => {
    function renderJumped(state: unknown, onSessionLayout?: () => void) {
      function HistoryState() {
        return <output data-testid="history-state">{JSON.stringify(useLocation().state)}</output>;
      }
      return render(
        <MemoryRouter initialEntries={[{ pathname: "/chat/concierge", state }]}>
          {pane(
            <Chat sessionId="concierge" variant="concierge" onSessionLayout={onSessionLayout} />,
          )}
          <HistoryState />
        </MemoryRouter>,
        { wrapper: withQueries() },
      );
    }

    it("opens the chat on the message it matched, read down to in one page, then forgets it", async () => {
      rs.mocked(listSessionMessagePage)
        .mockResolvedValueOnce({ messages: [message(5), message(6)], nextCursor: "c1" })
        .mockResolvedValueOnce({
          messages: [message(1), message(2), message(3), message(4)],
          nextCursor: null,
        });
      renderJumped(searchJumpState("concierge", "m-1"));

      await waitFor(() => expect(anchor("m-1")?.hasAttribute("data-timeline-landed")).toBe(true));
      expect(rs.mocked(listSessionMessagePage).mock.calls.map((call) => call[1])).toEqual([
        { limit: expect.any(Number) },
        { limit: expect.any(Number), before: "c1", through: "m-1" },
      ]);
      // A reload or Back opens the chat as usual.
      await waitFor(() => expect(screen.getByTestId("history-state").textContent).toBe("null"));
    });

    it("reads older history to the message in the workspace, which draws the first page with the layout", async () => {
      rs.mocked(listSessionMessagePage)
        .mockResolvedValueOnce({ messages: [message(5), message(6)], nextCursor: "c1" })
        .mockResolvedValueOnce({
          messages: [message(1), message(2), message(3), message(4)],
          nextCursor: null,
        });
      renderJumped(searchJumpState("concierge", "m-1"), rs.fn());

      await waitFor(() => expect(anchor("m-1")?.hasAttribute("data-timeline-landed")).toBe(true));
      expect(toast.error).not.toHaveBeenCalled();
      expect(listSessionMessagePage).toHaveBeenCalledTimes(2);
    });

    it("waits for the newest page when the chat opens on cached messages without the match", async () => {
      const client = queries();
      cacheChatMessages(client, "concierge", {
        messages: [message(1), message(2)],
        pinnedModel: null,
      });
      let answer!: (page: { messages: ReturnType<typeof message>[]; nextCursor: null }) => void;
      rs.mocked(listSessionMessagePage).mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      );
      render(
        <MemoryRouter
          initialEntries={[
            { pathname: "/chat/concierge", state: searchJumpState("concierge", "m-3") },
          ]}
        >
          {pane(<Chat sessionId="concierge" variant="concierge" />)}
        </MemoryRouter>,
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          ),
        },
      );
      await waitFor(() => expect(anchor("m-1")).not.toBeNull());

      await act(async () => answer({ messages: [message(2), message(3)], nextCursor: null }));

      await waitFor(() => expect(anchor("m-3")?.hasAttribute("data-timeline-landed")).toBe(true));
      expect(toast.error).not.toHaveBeenCalled();
      expect(listSessionMessagePage).toHaveBeenCalledTimes(1);
    });

    it("says so when the chat no longer has the message", async () => {
      rs.mocked(listSessionMessagePage)
        .mockResolvedValueOnce({ messages: [message(3), message(4)], nextCursor: "c1" })
        .mockResolvedValueOnce({ messages: [message(1), message(2)], nextCursor: null });
      renderJumped(searchJumpState("concierge", "m-gone"));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("searchJump.missing"));
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it("closes a reply chain in focus before it lands, in the chat already open", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      function SearchResult() {
        const navigate = useNavigate();
        return (
          <button
            type="button"
            onClick={() =>
              navigate("/chat/concierge", { state: searchJumpState("concierge", "m-3") })
            }
          >
            Open the match
          </button>
        );
      }
      render(
        <MemoryRouter initialEntries={["/chat/concierge"]}>
          <ThemeProvider>{pane(<Chat sessionId="concierge" variant="concierge" />)}</ThemeProvider>
          <SearchResult />
        </MemoryRouter>,
        { wrapper: withQueries() },
      );
      await waitFor(() => expect(rows()).toBe(3));
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());

      fireEvent.click(screen.getByText("Open the match"));

      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
      await waitFor(() => expect(anchor("m-3")?.hasAttribute("data-timeline-landed")).toBe(true));
    });

    it("leaves a jump meant for another chat alone", async () => {
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: "c1",
      });
      renderJumped(searchJumpState("other-chat", "m-1"));
      await waitFor(() => expect(rows()).toBe(2));

      expect(listSessionMessagePage).toHaveBeenCalledTimes(1);
      expect(anchor("m-1")?.hasAttribute("data-timeline-landed")).toBe(false);
    });
  });

  describe("a click on a quote", () => {
    it("opens the reply's chain in place when the server has it, and a click on blank space closes it", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));

      fireEvent.click(screen.getByTestId("quote-jump"));

      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      expect(getThreadPage).toHaveBeenCalledWith("concierge", "m-2", { limit: 10 });
      expect(scrollTo).not.toHaveBeenCalled();
      fireEvent.click(document.querySelector("[data-chain-scroller]")!);
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
    });

    it("keeps task links live in the chain, as they are in the chat", async () => {
      const result = {
        id: "m-5",
        sessionId: "concierge",
        turnId: "turn-5",
        role: "assistant" as const,
        content: JSON.stringify([
          { type: "text", content: `Done: ${taskLink("Book Lisbon", "task-9")}` },
        ]),
        createdAt: new Date(Date.UTC(2026, 9, 27, 12, 0, 5)).toISOString(),
      };
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2), result],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() =>
        expect(
          document.querySelector("[data-chain-layer] [data-task-link='task-9']"),
        ).not.toBeNull(),
      );
    });

    it("closes the chain when sharing starts, so the turns are picked on the chat", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      const row = document.querySelector<HTMLElement>(
        '[data-testid="user-row"][data-timeline-anchor="m-2"]',
      )!;
      // The chat's own Share, which stays mounted under the chain.
      fireEvent.click(row.querySelector('button[aria-label="message.share"]')!);
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
      expect((await screen.findByTestId("share-bar")).textContent).toBe("turn-2");
    });

    it("closes the chain when a voice conversation starts, so the words grow in sight", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());

      act(() => conciergeVoice.start?.());
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
    });

    it("sends implicitly in the chain and restores the placeholder on close", async () => {
      const messages = [message(1), message(2), { ...message(3), content: " " }];
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages,
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: null,
      });
      rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: false, error: "intercepted" });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await screen.findByTestId("quote-jump");
      const composer = screen.getByTestId("chat-composer");
      expect(composer.dataset.placeholder).toBe("");
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      expect(screen.getByTestId("chat-composer")).toBe(composer);
      expect(composer.dataset.placeholder).toBe("composer.placeholderInThread");
      fireEvent.click(screen.getByTestId("concierge-send-button"));
      await waitFor(() => expect(postSessionTurn).toHaveBeenCalledTimes(1));
      const form = rs.mocked(postSessionTurn).mock.calls[0][1] as FormData;
      expect(form.get("replyToMessageId")).toBe("m-2");
      expect(form.get("replyQuote")).toBeNull();
      expect(document.querySelector("[data-reply-bar]")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "reply.closeChain" }));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
      expect(composer.dataset.placeholder).toBe("");
      expect(screen.getByTestId("chat-composer")).toBe(composer);
    });

    it("takes the implicit target from a live chain update without picking a reply draft", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: null,
      });
      rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: false, error: "intercepted" });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      fireEvent.click(await screen.findByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      await waitFor(() => expect(chatEvents()).toBeTruthy());
      act(() => chatEvents()!.emit("message_insert", { ...message(4), chatThreadId: "m-2" }));
      fireEvent.click(screen.getByTestId("concierge-send-button"));
      await waitFor(() => expect(postSessionTurn).toHaveBeenCalledOnce());
      expect(
        (rs.mocked(postSessionTurn).mock.calls[0][1] as FormData).get("replyToMessageId"),
      ).toBe("m-4");
      expect(document.querySelector("[data-reply-bar]")).toBeNull();
    });

    it("keeps an explicitly selected reply ahead of the chain's implicit target", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: null,
      });
      rs.mocked(postSessionTurn).mockResolvedValueOnce({ ok: false, error: "intercepted" });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      fireEvent.click(await screen.findByTestId("pick-reply"));
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      fireEvent.click(screen.getByTestId("concierge-send-button"));
      await waitFor(() => expect(postSessionTurn).toHaveBeenCalledTimes(1));
      const form = rs.mocked(postSessionTurn).mock.calls[0][1] as FormData;
      expect(form.get("replyToMessageId")).toBe("a2");
      expect(form.get("replyQuote")).toBe("Lisbon");
    });

    it("routes a floor wheel to the focused chain, not the hidden main scroller", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      fireEvent.click(await screen.findByTestId("quote-jump"));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).not.toBeNull());
      const main = document.querySelector<HTMLElement>("[data-chat-scroller]")!;
      const layer = document.querySelector<HTMLElement>("[data-chain-scroller]")!;
      const mainScroll = rs.fn(),
        layerScroll = rs.fn();
      main.scrollBy = mainScroll;
      layer.scrollBy = layerScroll;
      const floor = document.querySelector<HTMLElement>("[data-chat-floor]")!;
      fireEvent.wheel(floor, { deltaY: -80, cancelable: true });
      expect(layerScroll).toHaveBeenCalledWith({ top: -80 });
      expect(mainScroll).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "reply.closeChain" }));
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
      fireEvent.wheel(floor, { deltaY: -80, cancelable: true });
      expect(mainScroll).toHaveBeenCalledWith({ top: -80 });
    });

    it("uses one round back arrow in the header's leading column, keeping the phone outlet registered", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      const seen = { outlet: false };
      function Probe() {
        seen.outlet = useSlotOutlet(CONCIERGE_LEADING_SLOT);
        return null;
      }
      renderChat(
        <ThemeProvider>
          <SlotProvider>
            <Probe />
            <Chat sessionId="concierge" variant="concierge" />
          </SlotProvider>
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));
      expect(seen.outlet).toBe(true);
      fireEvent.click(screen.getByTestId("quote-jump"));
      const back = await screen.findByRole("button", { name: "reply.closeChain" });
      const header = document.querySelector<HTMLElement>("[data-concierge-header]")!;
      expect(within(header).getByRole("button", { name: "reply.closeChain" })).toBe(back);
      expect(back.querySelector(".lucide-arrow-left")).not.toBeNull();
      expect(back.textContent).toBe("");
      expect(back.className).toContain("rounded-full");
      expect(back.parentElement!.className).toContain("col-start-1 row-start-1");
      expect(screen.getAllByRole("button", { name: "reply.closeChain" })).toHaveLength(1);
      expect(seen.outlet).toBe(true);
      expect(header.querySelector(".invisible.pointer-events-none")).not.toBeNull();
      expect(
        document.querySelector("[data-chain-layer] button[aria-label='reply.closeChain']"),
      ).toBeNull();
      fireEvent.click(back);
      await waitFor(() => expect(document.querySelector("[data-chain-layer]")).toBeNull());
      expect(seen.outlet).toBe(true);
    });

    it("keeps one persistent message-list scope without capturing or remounting its header or shared composer", async () => {
      rs.mocked(getThreadPage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        hasOlder: false,
        hasNewer: false,
      });
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2), message(3)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(3));
      const scope = document.querySelector("[data-message-list]")!;
      const header = document.querySelector("[data-concierge-header]")!;
      const composer = screen.getByTestId("chat-composer");
      const floor = composer.closest("[data-chat-floor]");
      expect(scope.contains(header)).toBe(false);
      expect(scope.contains(composer)).toBe(false);
      expect(scope.querySelector("[data-chat-floor-space]")).not.toBeNull();
      fireEvent.click(screen.getByTestId("quote-jump"));
      await waitFor(() => expect(scope.querySelector("[data-chain-layer]")).not.toBeNull());
      expect(document.querySelector("[data-message-list]")).toBe(scope);
      expect(screen.getByTestId("chat-composer")).toBe(composer);
      expect(composer.closest("[data-chat-floor]")).toBe(floor);
      expect(header.isConnected).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "reply.closeChain" }));
      await waitFor(() => expect(scope.querySelector("[data-chain-layer]")).toBeNull());
      expect(document.querySelector("[data-message-list]")).toBe(scope);
      expect(screen.getByTestId("chat-composer")).toBe(composer);
    });

    // A message of the guardian's that replies to m-1.
    const reply = (n: number) => ({
      ...message(n),
      content: JSON.stringify([
        { type: "reply_to", messageId: "m-1", author: "guardian", text: "question 1" },
        { type: "text", content: `answer ${n}` },
      ]),
    });
    const quoteAnchor = () => screen.getByTestId("quote-jump");

    it("goes to the original and tints it when it is loaded, with no toast, where the server has no chain to open", async () => {
      rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
        messages: [message(1), message(2)],
        nextCursor: null,
      });
      renderChat(
        <ThemeProvider>
          <Chat sessionId="concierge" variant="concierge" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(rows()).toBe(2));

      fireEvent.click(quoteAnchor());

      await waitFor(() => expect(scrollTo).toHaveBeenCalledOnce());
      expect(toast.loading).not.toHaveBeenCalled();
    });

    it("loads older pages until the original is in, then goes to it, in silence", async () => {
      rs.mocked(listSessionMessagePage)
        .mockResolvedValueOnce({ messages: [reply(6)], nextCursor: "c1" })
        .mockResolvedValueOnce({ messages: [message(4), message(5)], nextCursor: "c2" })
        .mockResolvedValueOnce({ messages: [message(1), message(2)], nextCursor: null });
      renderChat(<Chat sessionId="concierge" variant="concierge" />);
      await waitFor(() => expect(rows()).toBe(1));

      fireEvent.click(quoteAnchor());

      await waitFor(() => expect(anchor("m-1")?.hasAttribute("data-timeline-landed")).toBe(true));
      expect(listSessionMessagePage).toHaveBeenCalledTimes(3);
      expect(toast.loading).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("gives up after 10 older pages without a word when the original never comes", async () => {
      // The newest page, then more pages than the search reads, none with the original.
      const pages = Array.from({ length: 12 }, (_, n) => ({
        messages: [message(100 + n)],
        nextCursor: `c${n}`,
      }));
      const read = rs.mocked(listSessionMessagePage);
      for (const page of pages.slice(0, 11)) read.mockResolvedValueOnce(page);
      renderChat(<Chat sessionId="concierge" variant="concierge" />);
      await waitFor(() => expect(rows()).toBe(1));

      fireEvent.click(quoteAnchor());

      await waitFor(() => expect(listSessionMessagePage).toHaveBeenCalledTimes(11));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(listSessionMessagePage).toHaveBeenCalledTimes(11);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it("is for the Concierge chat only", async () => {
    rs.mocked(listSessionMessagePage).mockResolvedValueOnce({
      messages: [{ ...message(2), sessionId: "session-1" }],
      nextCursor: "c1",
    });
    renderChat(<Chat sessionId="session-1" />);
    await waitFor(() => expect(rows()).toBe(1));

    act(() => void requestConciergeJump("m-2"));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(scrollTo).not.toHaveBeenCalled();
    expect(listSessionMessagePage).toHaveBeenCalledTimes(1);
  });
});

// The header's "⋯" delete of a topic chat asks what the sidebar's delete asks.
describe("Chat header delete of a Concierge topic chat", () => {
  // What `follows-and-tasks` answers for topic-1.
  const work = {
    answer: { follows: [], openTasks: [] } as {
      follows: { source: string; label: string; target: string }[];
      openTasks: { id: string; title: string }[];
    },
  };
  const workReads: string[] = [];

  beforeEach(() => {
    work.answer = { follows: [], openTasks: [] };
    workReads.length = 0;
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: null,
    });
    rs.stubGlobal(
      "fetch",
      rs.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/concierge/chats/topic-1/follows-and-tasks") {
          workReads.push(url);
          return Response.json(work.answer);
        }
        return new Response("not found", { status: 404 });
      }),
    );
  });

  const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.delete" }));
    return screen.findByRole("dialog", { name: "recentChats.topicChatDeleteTitle" });
  };

  it("lists the follows and open tasks and moves them by default", async () => {
    work.answer = {
      follows: [{ source: "github", label: "GitHub", target: "rome-os/rome" }],
      openTasks: [{ id: "t-1", title: "Fix login redirect" }],
    };
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await within(dialog).findByText("recentChats.topicChatDeleteWithWork");
    expect(within(dialog).getByText("recentChats.topicChatDeleteFollow")).toBeTruthy();
    expect(within(dialog).getByText("recentChats.topicChatDeleteTask")).toBeTruthy();
    const move = within(dialog).getByRole("radio", { name: /topicChatDeleteMove/ });
    const stop = within(dialog).getByRole("radio", { name: /topicChatDeleteStop/ });
    expect(move.getAttribute("aria-checked")).toBe("true");
    expect(stop.getAttribute("aria-checked")).toBe("false");
    expect(deleteSession).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "recentChats.delete" }));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("topic-1"));
    expect(rs.mocked(deleteSession).mock.calls).toEqual([["topic-1"]]);
  });

  it("stops the follows and open tasks when asked", async () => {
    work.answer = { follows: [], openTasks: [{ id: "t-1", title: "Fix login redirect" }] };
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await user.click(await within(dialog).findByRole("radio", { name: /topicChatDeleteStop/ }));
    await user.click(within(dialog).getByRole("button", { name: "recentChats.delete" }));

    await waitFor(() =>
      expect(deleteSession).toHaveBeenCalledWith("topic-1", { followsAndTasks: "stop" }),
    );
  });

  it("deletes a topic chat with no follows or open tasks without a choice", async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await within(dialog).findByText("recentChats.topicChatDeleteEmpty");
    expect(within(dialog).queryByRole("radio")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "recentChats.delete" }));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("topic-1"));
    expect(rs.mocked(deleteSession).mock.calls).toEqual([["topic-1"]]);
  });

  it("does not read an archived topic chat's follows and tasks, which moved when it was archived", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    expect(within(dialog).getByText("recentChats.topicChatDeleteMoves")).toBeTruthy();
    expect(workReads).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "recentChats.delete" }));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("topic-1"));
  });

  it("keeps the plain confirmation for a chat that is not a Concierge topic chat", async () => {
    const user = userEvent.setup();
    renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.delete" }));

    expect(screen.getByRole("dialog", { name: "navbar.delete" })).toBeTruthy();
    expect(workReads).toEqual([]);
  });
});

// The header's archive and unarchive of a topic chat ask what the sidebar's ask.
describe("Chat header archive of a Concierge topic chat", () => {
  // What `follows-and-tasks` answers for topic-1.
  const work = {
    answer: { follows: [], openTasks: [] } as {
      follows: { source: string; label: string; target: string }[];
      openTasks: { id: string; title: string }[];
      movedFollows?: { source: string; label: string; target: string }[];
    },
  };
  const workReads: string[] = [];
  const patches: Array<{ url: string; body: unknown }> = [];

  const identity = (archivedAt: string | null) =>
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt,
    });

  beforeEach(() => {
    work.answer = { follows: [], openTasks: [] };
    workReads.length = 0;
    patches.length = 0;
    identity(null);
    rs.stubGlobal(
      "fetch",
      rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/concierge/chats/topic-1/follows-and-tasks") {
          workReads.push(url);
          return Response.json(work.answer);
        }
        if (init?.method === "PATCH") {
          patches.push({ url, body: JSON.parse(String(init.body)) });
          return Response.json({ id: "topic-1" });
        }
        return new Response("not found", { status: 404 });
      }),
    );
  });

  it("asks before archiving a topic chat with follows or open tasks, and stops them when asked", async () => {
    work.answer = {
      follows: [{ source: "github", label: "GitHub", target: "rome-os/rome" }],
      openTasks: [{ id: "t-1", title: "Fix login redirect" }],
    };
    const user = userEvent.setup();
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.archive" }));
    const dialog = await screen.findByRole("dialog", {
      name: "recentChats.topicChatArchiveTitle",
    });
    expect(within(dialog).getByText("recentChats.topicChatDeleteFollow")).toBeTruthy();
    expect(within(dialog).getByText("recentChats.topicChatDeleteTask")).toBeTruthy();
    expect(patches).toEqual([]);
    await user.click(within(dialog).getByRole("radio", { name: /topicChatDeleteStop/ }));
    await user.click(within(dialog).getByRole("button", { name: "recentChats.archive" }));

    await waitFor(() =>
      expect(patches).toEqual([
        {
          url: "/api/chat/sessions/topic-1/archive",
          body: { archived: true, followsAndTasks: "stop" },
        },
      ]),
    );
  });

  it("asks before unarchiving a topic chat whose archive moved follows, and moves them back by default", async () => {
    identity("2026-11-01T00:00:00.000Z");
    work.answer = {
      follows: [],
      openTasks: [],
      movedFollows: [{ source: "gmail", label: "Gmail", target: "me@example.com" }],
    };
    const user = userEvent.setup();
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "archived.unarchive" }));
    const dialog = await screen.findByRole("dialog", {
      name: "recentChats.topicChatUnarchiveTitle",
    });
    expect(within(dialog).getByText("recentChats.topicChatDeleteFollow")).toBeTruthy();
    expect(
      within(dialog)
        .getByRole("radio", { name: /topicChatUnarchiveMoveBack/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "recentChats.unarchive" }));

    await waitFor(() =>
      expect(patches).toEqual([
        {
          url: "/api/chat/sessions/topic-1/archive",
          body: { archived: false, follows: "moveBack" },
        },
      ]),
    );
  });

  it("offers no Settings, Pin or Rename in an archived topic chat's menu", async () => {
    identity("2026-11-01T00:00:00.000Z");
    const user = userEvent.setup();
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "navbar.more" }));
    // An archived topic chat's settings and pin change once it is unarchived.
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "concierge.menu.tasks",
      "concierge.menu.outputs",
      "chatHeader.share",
      "navbar.unarchive",
      "navbar.delete",
    ]);
  });

  it("asks before unarchiving an archived topic chat", async () => {
    // An archived topic chat is still a topic chat, so the chat page opens it
    // as a Concierge chat.
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Calendar",
      pinnedAgentMention: null,
      archivedAt: "2026-11-01T00:00:00.000Z",
      kind: "topic",
    });
    work.answer = {
      follows: [],
      openTasks: [],
      movedFollows: [{ source: "gmail", label: "Gmail", target: "me@example.com" }],
    };
    const user = userEvent.setup();
    renderChat(<Chat sessionId="topic-1" variant="concierge" conciergeMainChatId="concierge" />);
    await user.click(await screen.findByRole("button", { name: "archived.unarchive" }));
    const dialog = await screen.findByRole("dialog", {
      name: "recentChats.topicChatUnarchiveTitle",
    });
    await user.click(within(dialog).getByRole("button", { name: "recentChats.unarchive" }));

    await waitFor(() =>
      expect(patches).toEqual([
        {
          url: "/api/chat/sessions/topic-1/archive",
          body: { archived: false, follows: "moveBack" },
        },
      ]),
    );
    expect(workReads).toEqual(["/api/concierge/chats/topic-1/follows-and-tasks"]);
  });

  it("never treats the main chat as a topic chat, even read from its session", async () => {
    mockUseSessionIdentity.mockReturnValue({
      sessionName: "Main chat",
      pinnedAgentMention: null,
      archivedAt: null,
      kind: "main",
    });
    const user = userEvent.setup();
    renderChat(<Chat sessionId="concierge" conciergeMainChatId="concierge" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.archive" }));

    await waitFor(() =>
      expect(patches).toEqual([
        { url: "/api/chat/sessions/concierge/archive", body: { archived: true } },
      ]),
    );
    expect(workReads).toEqual([]);
  });

  it("archives a chat that is not a topic chat without reading anything", async () => {
    const user = userEvent.setup();
    renderChat(<Chat sessionId="session-1" />);
    await user.click(screen.getByRole("button", { name: "navbar.more" }));
    await user.click(screen.getByRole("menuitem", { name: "navbar.archive" }));

    await waitFor(() =>
      expect(patches).toEqual([
        { url: "/api/chat/sessions/session-1/archive", body: { archived: true } },
      ]),
    );
    expect(workReads).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
