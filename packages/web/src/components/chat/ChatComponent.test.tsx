// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { romeNewsConfig } from "@/config/quick-entries";
import { LAST_CONCIERGE_KEY, seedChatListMode } from "@/test/chat-list-mode";
import { loadNewChatDraft, saveNewChatDraft } from "@/lib/new-chat-draft-storage";
import {
  clearAllChatDrafts,
  currentAuthEpoch,
  loadChatDraft,
  NEW_TOPIC_DRAFT,
  saveChatDraft,
} from "@/lib/chat-draft-storage";
import { resetVoiceCallForTests } from "@/lib/voice-conversation/call";
import i18n from "@/i18n";
import { ChatComponent, type ChatComponentProps, GREETING_ONLY_HOME_KEY } from "./ChatComponent";
import * as chatModule from "./Chat" with { rstest: "importActual" };
import type { DashboardIdentity } from "@rome/api-types";
import type { ChatProps } from "./Chat";
import type { MessageListProps } from "./MessageList";
import { ToolTraceContext, type ToolTraceHost } from "@/pages/free/tool-trace";

rs.mock("@/components/logo", () => ({
  RomeLogo: (props: Record<string, unknown>) => <div data-testid="rome-logo" {...props} />,
}));

/** A running app with a page, as `/api/apps` lists it. */
const weatherApp = {
  id: "weather",
  version: "1.0.0",
  description: "",
  displayName: "Rain Radar",
  status: "active",
  phase: "installed",
  hasFrontend: true,
  href: "/apps/weather",
  fullHref: "/full/apps/weather",
  capabilities: [],
  capabilityDetails: { agents: [], actions: [], skills: [], hooks: [] },
  isEnabled: true,
  canToggle: true,
  canUninstall: true,
  accessMode: "private",
  isPublic: false,
  cloudAllowedEmails: [],
  isInLauncher: true,
  iconUrl: null,
};

// Host-wiring tests drive Chat's callbacks through this stub. The draft tests
// mount the real Chat, because the draft composer lives inside it.
const chatStub = rs.hoisted(() => ({ enabled: false, appChatId: undefined as string | undefined }));

function StubChat({
  sessionId,
  mainAgentDisplayName,
  onSessionNotFound,
  variant,
  conciergeName,
  connection,
}: ChatProps) {
  return (
    <>
      <div
        data-testid="session-chat"
        data-variant={variant ?? "default"}
        data-concierge-name={conciergeName}
        data-connection={connection?.platform}
      >
        {mainAgentDisplayName}
      </div>
      <button type="button" onClick={() => onSessionNotFound?.(sessionId ?? "")}>
        Missing session
      </button>
      <button type="button" onClick={() => onSessionNotFound?.("missing-other")}>
        Missing other
      </button>
    </>
  );
}

// The voice conversation: it makes the chat a draft's call talks in, as the real one does.
const voiceCall = rs.hoisted(() => ({ made: null as Promise<string> | null }));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (chat: string | (() => Promise<string>)) => {
    voiceCall.made = typeof chat === "string" ? Promise.resolve(chat) : chat();
    return { end: () => {}, setMuted: () => {} };
  },
}));

rs.mock("./Chat", () => ({
  Chat: (props: ChatProps) => {
    // The app the latest render's chat is with.
    chatStub.appChatId = props.appChatId;
    return chatStub.enabled ? <StubChat {...props} /> : <chatModule.Chat {...props} />;
  },
}));

// jsdom has no element scrolling, which the real hook drives on every send.
rs.mock("@/hooks/use-stick-to-bottom", () => ({
  useStickToBottom: () => ({
    contentRef: rs.fn(),
    scrollRef: rs.fn(),
    isAtBottom: true,
    scrollToBottom: rs.fn(),
  }),
}));

rs.mock("@/hooks/use-tab-status", () => ({
  useChatTabStatus: rs.fn(),
}));

rs.mock("@/components/agent-trace/TraceDrawer", () => ({
  TraceDrawer: () => null,
  traceDrawerContentInsetClass: () => "",
}));

rs.mock("@/components/chat/entries", () => ({
  renderFlatEntries: () => null,
  renderSingleEntry: () => null,
}));

function TranscriptProbe({ rows, variant }: MessageListProps) {
  const ids = rows.flatMap((row) => (row.kind === "user" ? [row.message.id] : []));
  return <div data-testid="message-list" data-variant={variant} data-message-ids={ids.join(",")} />;
}

rs.mock("@/components/chat/MessageList", () => ({
  MessageList: TranscriptProbe,
}));

function LocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <output data-testid="chat-location" data-state={JSON.stringify(location.state)}>
      {location.pathname}
      {location.search} {navigationType}
    </output>
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
  if (!crypto.randomUUID) {
    Object.defineProperty(crypto, "randomUUID", {
      value: () => "upload-id",
      configurable: true,
    });
  }
});

afterEach(async () => {
  cleanup();
  // The conversation belongs to the page, so it outlives a test's chat.
  resetVoiceCallForTests();
  chatStub.enabled = false;
  romeNewsConfig.enabled = false;
  localStorage.clear();
  sessionStorage.clear();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  await i18n.changeLanguage("en");
});

function stubCoarsePointer() {
  rs.stubGlobal(
    "matchMedia",
    rs.fn((query: string) => ({
      matches: query === "(hover: none) and (pointer: coarse)",
      media: query,
      addEventListener: rs.fn(),
      removeEventListener: rs.fn(),
    })),
  );
}

const testNewsFeed = {
  version: 1,
  items: [
    {
      id: "cloud-news",
      type: "link",
      title: { en: "Cloud announcement", "zh-CN": "云端公告" },
      image: "https://public-assets.romeos.cc/assets/daily-summary-2.png",
      href: "/settings",
      target: "internal",
    },
  ],
};

// Passes a created session back as `sessionId`, as FreeGrid does.
function ChatHost({
  sessionId: initialSessionId,
  onSessionCreated,
  newTopicButton = false,
  ...props
}: Partial<ChatComponentProps> & { newTopicButton?: boolean }) {
  const [sessionId, setSessionId] = useState(initialSessionId);
  const { state } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      {newTopicButton ? (
        // As the Concierge entry's plus opens a new topic chat.
        <button
          type="button"
          onClick={() => {
            setSessionId(undefined);
            navigate("/chat", { state: { conciergeTopic: true } });
          }}
        >
          Start a new topic
        </button>
      ) : null}
      <ChatComponent
        initialDraftText={state?.draft}
        initialSkillName={state?.skill}
        initialProjectName={state?.projectPath}
        initialAgentMention={state?.agentMention}
        {...props}
        sessionId={sessionId}
        onSessionCreated={(id) => {
          setSessionId(id);
          onSessionCreated?.(id);
        }}
      />
    </>
  );
}

// The chat always sits in a tool workspace; this one has a collapsed pane.
const toolPane: ToolTraceHost = {
  outlet: null,
  actions: null,
  paneOpen: false,
  setPaneCollapsed: () => {},
  reveal: () => {},
  set: () => {},
};

function renderChatComponent(
  props: Partial<ChatComponentProps> & { newTopicButton?: boolean } = {},
  homeData?: {
    sessions: Array<Record<string, unknown>>;
    projects: Array<Record<string, unknown>>;
    newsFeed?: unknown;
    createSession?: () => Response | Promise<Response>;
    postTurn?: () => Response;
    // Holds the Rome News feed back until it resolves.
    newsGate?: Promise<void>;
    settings?: Record<string, unknown>;
    identity?: DashboardIdentity;
    // Answers `/api/concierge/session` once it resolves; a chat's messages 404 until then.
    conciergeCreated?: Promise<void>;
    // The settings are not read yet when the chat opens; the shell has read them otherwise.
    settingsUnread?: boolean;
    // The Concierge chats after the main chat and Calendar.
    conciergeChats?: Array<Record<string, unknown>>;
    // The installed apps `/api/apps` lists.
    apps?: Array<Record<string, unknown>>;
    // What `GET /api/chat/sessions/:id` answers for a chat; any other is not found.
    sessionReads?: Record<string, Record<string, unknown>>;
    // Voice conversations are offered.
    voiceConversation?: boolean;
  },
  initialEntry: string | { pathname: string; state: Record<string, unknown> } = "/chat",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  const settings = {
    guardianName: "Ada",
    agentName: "Atlas",
    chatListLayout: "chat_and_agent",
    ...homeData?.settings,
  };
  if (!homeData?.settingsUnread) queryClient.setQueryData(["settings"], settings);

  let conciergeExists = !homeData?.conciergeCreated;
  const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url === "/api/settings") {
      return Response.json(settings);
    }
    if (url === "/api/auth/me") {
      return Response.json(
        homeData?.identity ?? {
          kind: "guardian",
          userId: "u1",
          displayName: "Ada",
          avatarUrl: null,
        },
      );
    }
    if (url === "/api/concierge/chats?includeChannelChats=1") {
      return Response.json({
        chats: [
          { id: "concierge", name: "Concierge", main: true, unread: 0 },
          { id: "topic-1", name: "Calendar", main: false, unread: 0 },
          ...(homeData?.conciergeChats ?? []),
        ],
      });
    }
    if (url === "/api/voice-conversation" && homeData?.voiceConversation) {
      return Response.json({ available: true });
    }
    if (url === "/api/apps") {
      return Response.json({ apps: homeData?.apps ?? [] });
    }
    if (url === "/api/concierge/session") {
      await homeData?.conciergeCreated;
      conciergeExists = true;
      return Response.json({ id: "concierge", unread: 0 });
    }
    if (url === "/api/chat/sessions" && init?.method === "POST") {
      return homeData?.createSession?.() ?? Response.json({ id: "new-session" });
    }
    if (url === "/api/chat/sessions") {
      return Response.json(homeData?.sessions ?? []);
    }
    const read = url.match(/^\/api\/chat\/sessions\/([^/?]+)$/)?.[1];
    if (read && homeData?.sessionReads?.[decodeURIComponent(read)]) {
      return Response.json(homeData.sessionReads[decodeURIComponent(read)]);
    }
    if (/\/api\/chat\/sessions\/[^/]+\/messages(\?.*)?$/.test(url)) {
      if (url.includes("/concierge/messages") && !conciergeExists) {
        return Response.json({ error: "Session not found" }, { status: 404 });
      }
      return url.includes("limit=")
        ? Response.json({ messages: [], nextCursor: null })
        : Response.json([]);
    }
    if (/\/api\/chat\/sessions\/[^/]+\/turns$/.test(url)) {
      return init?.method === "POST"
        ? (homeData?.postTurn?.() ?? Response.json({ turnId: "turn-1" }))
        : Response.json([]);
    }
    if (url === "/api/chat/locations?needsUpdate=1") {
      return Response.json({
        projects: {
          rootPath: "/projects",
          defaultPath: "/projects/default",
          projects: homeData?.projects ?? [],
        },
        devices: null,
      });
    }
    if (url.endsWith("/api/rome-news")) {
      await homeData?.newsGate;
      return homeData?.newsFeed === undefined
        ? Response.json({}, { status: 404 })
        : Response.json(homeData.newsFeed);
    }
    if (/\/api\/chat\/sessions\/[^/]+\/pin$/.test(url) && init?.method === "PATCH") {
      const id = url.match(/\/api\/chat\/sessions\/([^/]+)\/pin$/)?.[1];
      const target = homeData?.sessions.find((session) => session.id === id);
      if (target) target.pinnedAt = null;
      return Response.json(target ?? {});
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch);

  const result = render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={queryClient}>
        <ToolTraceContext.Provider value={toolPane}>
          <ChatHost {...props} />
        </ToolTraceContext.Provider>
        <LocationProbe />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...result, fetchSpy };
}

describe("ChatComponent draft file drops", () => {
  it("shows no Send until there is something to send, then an icon-only one", () => {
    renderChatComponent();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    const sendButton = screen.getByRole("button", { name: "Send" });

    expect(sendButton.textContent).toBe("");
  });

  it("adds dropped files to the no-session draft composer", async () => {
    const { container } = renderChatComponent();
    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const dataTransfer = {
      types: ["Files"],
      files: [file],
      items: [{ kind: "file", getAsFile: () => file }],
      dropEffect: "none",
    };

    fireEvent.dragEnter(container.firstElementChild as Element, { dataTransfer });
    expect(screen.getByText("Drop files to upload")).toBeTruthy();

    fireEvent.drop(container.firstElementChild as Element, { dataTransfer });

    expect(await screen.findByText("note.txt")).toBeTruthy();
  });
});

describe("ChatComponent Concierge chats", () => {
  beforeEach(() => {
    chatStub.enabled = true;
  });

  it("shows a topic chat as a Concierge chat, and an ordinary chat as one of its own", async () => {
    renderChatComponent({ sessionId: "topic-1" }, { sessions: [], projects: [] }, "/chat/topic-1");
    await waitFor(() =>
      expect(screen.getByTestId("session-chat").getAttribute("data-variant")).toBe("concierge"),
    );
    cleanup();
    renderChatComponent(
      { sessionId: "session-1" },
      { sessions: [], projects: [] },
      "/chat/session-1",
    );
    await act(async () => {});
    expect(screen.getByTestId("session-chat").getAttribute("data-variant")).toBe("default");
  });

  it("shows another owner's topic chat and an archived topic chat as Concierge chats", async () => {
    // Neither is in the signed-in person's list: the chat's own read says what it is.
    const reads = [
      { id: "other-topic", name: "Heyu", kind: "topic" },
      {
        id: "archived-topic",
        name: "Trips",
        kind: "topic",
        archivedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    for (const read of reads) {
      renderChatComponent(
        { sessionId: read.id },
        { sessions: [], projects: [], sessionReads: { [read.id]: read } },
        `/chat/${read.id}`,
      );
      await waitFor(() =>
        expect(screen.getByTestId("session-chat").getAttribute("data-variant")).toBe("concierge"),
      );
      cleanup();
    }
  });

  it("opens a chat on a connection as a topic chat, with where it is", async () => {
    const chatId = "channel:discord_app:301";
    renderChatComponent(
      { sessionId: chatId },
      {
        sessions: [],
        projects: [],
        conciergeChats: [
          {
            id: chatId,
            name: "plans",
            main: false,
            unread: 0,
            connection: { platform: "discord", place: "plans", reachable: true },
          },
        ],
      },
      `/chat/${chatId}`,
    );
    await waitFor(() =>
      expect(screen.getByTestId("session-chat").getAttribute("data-variant")).toBe("concierge"),
    );
    expect(screen.getByTestId("session-chat").getAttribute("data-connection")).toBe("discord");
  });
});

describe("ChatComponent Concierge name", () => {
  beforeEach(() => {
    chatStub.enabled = true;
  });

  it.each([
    ["the agent name the guardian chose", " Milo ", "Milo"],
    ["Rome when the agent name is blank", "  ", "Rome"],
  ])("hands Chat %s", async (_label, agentName, expected) => {
    renderChatComponent(
      { sessionId: "concierge" },
      { sessions: [], projects: [], settings: { agentName } },
      "/chat/concierge",
    );
    await waitFor(() =>
      expect(screen.getByTestId("session-chat").getAttribute("data-concierge-name")).toBe(expected),
    );
  });
});

describe("ChatComponent topic chat draft", () => {
  beforeEach(() => {
    chatStub.enabled = false;
  });

  it("opens blank with the Concierge layout, and its first send creates a topic chat", async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated },
      { sessions: [], projects: [] },
      { pathname: "/chat", state: { conciergeTopic: true } },
    );
    const original = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        init?.method === "POST" &&
        (url === "/api/concierge/chats" || url === "/api/chat/sessions")
      ) {
        posted.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ id: "topic-9", name: "New Chat", main: false, unread: 0 });
      }
      return original(input, init);
    }) as typeof fetch);
    // The Concierge's empty state, not the home greeting: New chat's greeting,
    // centered with the composer, until the first send.
    expect(await screen.findByRole("heading", { name: "What's this topic about?" })).toBeTruthy();
    expect(screen.queryByText("What's on your mind?")).toBeNull();
    expect(document.querySelector("[data-draft-center-spacer]")).toBeTruthy();
    const badge = document.querySelector("[data-concierge-header-badge]");
    expect(badge).not.toBeNull();
    const composer = await screen.findByRole("textbox");
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(posted).toEqual([]);
    await userEvent.setup().keyboard("Plan my week{Enter}");
    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith("topic-9"));
    // The same header carries on into the chat the send made: its badge is
    // the very one the blank chat drew, not a fresh copy.
    expect(document.querySelector("[data-concierge-header-badge]")).toBe(badge);
    // An untitled topic chat, which its first message names.
    expect(posted).toEqual([{ url: "/api/concierge/chats", body: {} }]);
    expect(screen.queryByRole("heading", { name: "What's this topic about?" })).toBeNull();
    expect(document.querySelector("[data-draft-center-spacer]")).toBeNull();
    const turnPost = fetchSpy.mock.calls.find(
      ([url, init]) =>
        String(url) === "/api/chat/sessions/topic-9/turns" && init?.method === "POST",
    );
    expect((turnPost?.[1]?.body as FormData | undefined)?.get("text")).toBe("Plan my week");
  });
});

describe("ChatComponent new topic draft hand-off", () => {
  beforeEach(() => {
    chatStub.enabled = false;
  });

  it("hands its working folders to the chat its first send makes", async () => {
    saveChatDraft(
      NEW_TOPIC_DRAFT,
      { workingFolders: [{ kind: "project", path: "website" }] },
      currentAuthEpoch(),
    );
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated },
      { sessions: [], projects: [] },
      { pathname: "/chat", state: { conciergeTopic: true } },
    );
    const original = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/concierge/chats")
        return Response.json({ id: "topic-9", name: "New Chat", main: false, unread: 0 });
      return original(input, init);
    }) as typeof fetch);
    await screen.findByRole("textbox");
    await userEvent.setup().keyboard("Plan my week{Enter}");

    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith("topic-9"));
    expect(loadChatDraft(NEW_TOPIC_DRAFT)).toBeNull();
  });

  it("makes an app chat with the app its draft names, and the next new topic is with none", async () => {
    const posted: unknown[] = [];
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated, newTopicButton: true },
      { sessions: [], projects: [] },
      { pathname: "/chat", state: { conciergeTopic: true, appChat: "weather" } },
    );
    const original = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/concierge/chats") {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({
          id: "topic-9",
          name: "New Chat",
          main: false,
          unread: 0,
          appId: "weather",
        });
      }
      return original(input, init);
    }) as typeof fetch);
    await screen.findByRole("textbox");
    expect(chatStub.appChatId).toBe("weather");
    await userEvent.setup().keyboard("Rain tomorrow?{Enter}");
    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith("topic-9"));
    expect(posted).toEqual([{ appId: "weather" }]);
    // The chat list does not have it yet; the chat stays with its app.
    expect(chatStub.appChatId).toBe("weather");

    await userEvent.setup().click(screen.getByRole("button", { name: "Start a new topic" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "What's this topic about?" })).toBeTruthy(),
    );
    expect(chatStub.appChatId).toBeUndefined();
  });

  it("picks an app on a new topic's blank page, keeps what is typed, and makes an app chat with it", async () => {
    const posted: unknown[] = [];
    const onSessionCreated = rs.fn();
    const user = userEvent.setup();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated },
      { sessions: [], projects: [], apps: [weatherApp] },
      { pathname: "/chat", state: { conciergeTopic: true } },
    );
    const original = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/concierge/chats") {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({ id: "topic-9", name: "", main: false, unread: 0, appId: "weather" });
      }
      return original(input, init);
    }) as typeof fetch);
    const composer = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    await user.type(composer, "Rain tomorrow?");
    await user.click(screen.getByRole("button", { name: "Choose app" }));
    await user.click(await screen.findByRole("option", { name: "Rain Radar" }));
    // The picked app is a chip, whose × makes the draft a plain topic again.
    await screen.findByRole("button", { name: "Remove Rain Radar" });
    expect(screen.queryByRole("button", { name: "Choose app" })).toBeNull();
    expect(chatStub.appChatId).toBe("weather");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Rain tomorrow?");
    await user.click(screen.getByRole("textbox"));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith("topic-9"));
    expect(posted).toEqual([{ appId: "weather" }]);
  });

  it("makes a plain topic chat once the picked app is removed", async () => {
    const user = userEvent.setup();
    renderChatComponent(
      {},
      { sessions: [], projects: [], apps: [weatherApp] },
      { pathname: "/chat", state: { conciergeTopic: true, appChat: "weather" } },
    );
    await user.click(await screen.findByRole("button", { name: "Remove Rain Radar" }));
    await screen.findByRole("button", { name: "Choose app" });
    expect(chatStub.appChatId).toBeUndefined();
  });

  it("leaves a newer topic draft alone when the first send's chat is made late", async () => {
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated },
      { sessions: [], projects: [] },
      { pathname: "/chat", state: { conciergeTopic: true } },
    );
    let made: () => void = () => {};
    const original = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/concierge/chats") {
        await new Promise<void>((resolve) => {
          made = resolve;
        });
        return Response.json({ id: "topic-9", name: "New Chat", main: false, unread: 0 });
      }
      return original(input, init);
    }) as typeof fetch);
    await screen.findByRole("textbox");
    await userEvent.setup().keyboard("Plan my week{Enter}");
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some(([url]) => String(url) === "/api/concierge/chats")).toBe(
        true,
      ),
    );
    // Another new topic draft, started while the chat is made.
    saveChatDraft(NEW_TOPIC_DRAFT, { text: "another idea" }, currentAuthEpoch());
    await act(async () => made());

    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith("topic-9"));
    expect(loadChatDraft(NEW_TOPIC_DRAFT)?.text).toBe("another idea");
  });
});

describe("ChatComponent new topic draft called from", () => {
  beforeEach(() => {
    clearAllChatDrafts();
    chatStub.enabled = false;
  });

  /** Writes and attaches a file in a new topic, then calls. `made` answers the request that makes its chat. */
  async function callFromDraft() {
    const user = userEvent.setup();
    saveChatDraft(
      NEW_TOPIC_DRAFT,
      { workingFolders: [{ kind: "project", path: "website" }] },
      currentAuthEpoch(),
    );
    const view = renderChatComponent(
      {},
      { sessions: [], projects: [], voiceConversation: true },
      { pathname: "/chat", state: { conciergeTopic: true } },
    );
    let made: () => void = () => {};
    const original = view.fetchSpy.getMockImplementation()!;
    view.fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/concierge/chats") {
        await new Promise<void>((resolve) => {
          made = resolve;
        });
        return Response.json({ id: "topic-9", name: "New Chat", main: false, unread: 0 });
      }
      return original(input, init);
    }) as typeof fetch);
    await user.type(await screen.findByRole("textbox"), "Plan my week");
    await user.upload(
      document.querySelector<HTMLInputElement>('form input[type="file"]')!,
      new File(["x"], "notes.txt"),
    );
    await user.click(await screen.findByRole("button", { name: "Voice conversation" }));
    return {
      ...view,
      user,
      made: () =>
        act(async () => {
          made();
          await voiceCall.made;
        }),
    };
  }
  const kept = (key: string) => {
    const draft = loadChatDraft(key);
    return draft && { text: draft.text, files: draft.uploads.map(({ file }) => file.name) };
  };

  it("keeps what was typed and attached in the new chat when left before the chat is made", async () => {
    const call = await callFromDraft();
    cleanup();
    await call.made();

    expect(kept("topic-9")).toEqual({ text: "Plan my week", files: ["notes.txt"] });
    // The chat was made with the folders, so its draft holds none.
    expect(loadChatDraft("topic-9")?.workingFolders).toEqual([]);
    expect(loadChatDraft(NEW_TOPIC_DRAFT)).toBeNull();
  });

  it("keeps what was typed and attached in the field while the new chat is open", async () => {
    const call = await callFromDraft();
    await call.made();

    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Plan my week");
    expect(kept("topic-9")).toEqual({ text: "Plan my week", files: ["notes.txt"] });
    expect(loadChatDraft(NEW_TOPIC_DRAFT)).toBeNull();
  });

  it("leaves nothing behind of a message sent while the chat is made", async () => {
    const upload = rs.spyOn(XMLHttpRequest.prototype, "open");
    rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
    const call = await callFromDraft();
    await call.user.click(screen.getByRole("button", { name: "Send" }));
    cleanup();
    await call.made();

    await waitFor(() =>
      expect(upload).toHaveBeenCalledWith("POST", "/api/chat/sessions/topic-9/turns"),
    );
    expect(loadChatDraft(NEW_TOPIC_DRAFT)).toBeNull();
    expect(loadChatDraft("topic-9")).toBeNull();
  });
});

describe("ChatComponent agent identity", () => {
  beforeEach(() => {
    chatStub.enabled = true;
  });

  it("passes the onboarding agent name from settings into an existing chat", async () => {
    renderChatComponent({ sessionId: "session-1" });

    await waitFor(() => expect(screen.getByTestId("session-chat").textContent).toBe("Atlas"));
  });
});

describe("ChatComponent blank chats on a Rome with Agent only", () => {
  beforeEach(() => {
    chatStub.enabled = true;
  });
  const agentOnly = { sessions: [], projects: [], settings: { chatListLayout: "agent_only" } };
  const variant = async () =>
    (await screen.findByTestId("session-chat")).getAttribute("data-variant");

  it("opens a blank chat as a topic chat", async () => {
    renderChatComponent({ initialDraftText: "Create a new app that " }, agentOnly, {
      pathname: "/chat",
      state: { draft: "Create a new app that " },
    });
    expect(await variant()).toBe("concierge");
  });

  it("keeps a blank chat that names an agent a common chat", async () => {
    renderChatComponent({}, agentOnly, {
      pathname: "/chat",
      state: { agentMention: { appId: "a", appLabel: "A", agentName: "a:b" } },
    });
    expect(await variant()).toBe("default");
  });

  it("keeps a blank chat a common chat with Chat and Agent", async () => {
    renderChatComponent({}, undefined, "/chat");
    expect(await variant()).toBe("default");
  });

  it("gives the topic chat the folder it was opened for", async () => {
    renderChatComponent({ initialProjectName: "demo" }, agentOnly, {
      pathname: "/chat",
      state: { projectPath: "demo" },
    });
    expect(await variant()).toBe("concierge");
    await waitFor(() =>
      expect(loadChatDraft(NEW_TOPIC_DRAFT)?.workingFolders).toEqual([
        { kind: "project", path: "demo" },
      ]),
    );
  });

  it("draws nothing until the layout is read", async () => {
    renderChatComponent({}, { ...agentOnly, settingsUnread: true }, "/chat");
    expect(screen.queryByTestId("session-chat")).toBeNull();
    expect(await variant()).toBe("concierge");
  });
});

describe("ChatComponent missing sessions", () => {
  beforeEach(() => {
    chatStub.enabled = true;
  });

  it.each(["", "?hideSidebar=1"])("replaces a missing chat URL with home%s", async (search) => {
    renderChatComponent({ sessionId: "session-1" }, undefined, `/chat/session-1${search}`);

    fireEvent.click(screen.getByRole("button", { name: "Missing session" }));

    await waitFor(() =>
      expect(screen.getByTestId("chat-location").textContent).toBe(`/chat${search} REPLACE`),
    );
  });

  it("lands a missing Concierge chat on the main chat, so Agent mode stays", async () => {
    seedChatListMode({ mode: "concierge", lastConcierge: "session-1" });
    renderChatComponent({ sessionId: "session-1" }, undefined, "/chat/session-1");

    fireEvent.click(screen.getByRole("button", { name: "Missing session" }));

    await waitFor(() =>
      expect(screen.getByTestId("chat-location").textContent).toBe("/message REPLACE"),
    );
    expect(localStorage.getItem(LAST_CONCIERGE_KEY)).toBe("session-1");
  });

  it("keeps the chat open when another session is missing", () => {
    const onSessionNotFound = rs.fn();
    renderChatComponent(
      { sessionId: "session-1", onSessionNotFound },
      undefined,
      "/chat/session-1",
    );

    fireEvent.click(screen.getByRole("button", { name: "Missing other" }));

    expect(onSessionNotFound).not.toHaveBeenCalled();
    expect(screen.getByTestId("chat-location").textContent).toBe("/chat/session-1 POP");
  });

  it("lets a pinned chat remove its card without leaving the current page", () => {
    const onSessionNotFound = rs.fn();
    renderChatComponent(
      { sessionId: "pinned-session", onSessionNotFound },
      undefined,
      "/chat/main",
    );

    fireEvent.click(screen.getByRole("button", { name: "Missing session" }));

    expect(onSessionNotFound).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("chat-location").textContent).toBe("/chat/main POP");
  });
});

describe("ChatComponent Concierge", () => {
  const messageFetches = (spy: ReturnType<typeof renderChatComponent>["fetchSpy"]) =>
    spy.mock.calls.filter(([input]) =>
      String(input).includes("/api/chat/sessions/concierge/messages"),
    );

  it("loads the messages while the chat is still being created", async () => {
    let created!: () => void;
    const conciergeCreated = new Promise<void>((resolve) => {
      created = resolve;
    });
    const { fetchSpy } = renderChatComponent(
      { sessionId: "concierge" },
      { sessions: [], projects: [], conciergeCreated },
      "/chat/concierge",
    );

    await waitFor(() => expect(messageFetches(fetchSpy).length).toBeGreaterThan(0));
    expect(fetchSpy.mock.calls.some(([input]) => String(input) === "/api/concierge/session")).toBe(
      true,
    );
    created();
  });

  it("waits for the chat to be created and asks again when the first load finds none", async () => {
    let created!: () => void;
    const conciergeCreated = new Promise<void>((resolve) => {
      created = resolve;
    });
    const { fetchSpy } = renderChatComponent(
      { sessionId: "concierge" },
      { sessions: [], projects: [], conciergeCreated },
      "/chat/concierge",
    );
    await waitFor(() => expect(messageFetches(fetchSpy)).toHaveLength(1));

    await act(async () => created());

    await waitFor(() => expect(messageFetches(fetchSpy)).toHaveLength(2));
    expect(screen.getByTestId("chat-location").textContent).toBe("/chat/concierge POP");
  });

  it("opens a blank main chat on a new topic chat's page, with its own greeting and no folders or suggestions", async () => {
    renderChatComponent(
      { sessionId: "concierge" },
      { sessions: [], projects: [] },
      "/chat/concierge",
    );
    expect(await screen.findByRole("heading", { name: "What should we get done?" })).toBeTruthy();
    expect(document.querySelector("[data-draft-center-spacer]")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Suggestions" })).toBeNull();
    expect(screen.queryByText("What's on your mind?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add working folder" })).toBeNull();
  });

  it("greets another person's blank main chat as a main chat, by the kind its read says", async () => {
    const id = "concierge-v-ann";
    renderChatComponent(
      { sessionId: id },
      {
        sessions: [],
        projects: [],
        sessionReads: { [id]: { id, name: "Main chat", kind: "main" } },
      },
      `/chat/${id}`,
    );
    expect(await screen.findByRole("heading", { name: "What should we get done?" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "What's this topic about?" })).toBeNull();
  });
});

describe("ChatComponent empty home", () => {
  const pinnedSession = {
    id: "session-pinned",
    name: "Pinned planning chat",
    projectName: "",
    projectPath: "",
    agentName: null,
    archivedAt: null,
    pinnedAt: "2026-07-24T12:00:00.000Z",
    createdAt: "2026-07-24T10:00:00.000Z",
    activityAt: "2026-07-24T12:00:00.000Z",
    lastSeenActivityAt: null,
    unread: false,
    messageCount: 2,
  };
  it("focuses the draft composer so typing works without a click", async () => {
    const user = userEvent.setup();
    renderChatComponent();

    const composer = screen.getByRole("textbox");
    expect(document.activeElement).toBe(composer);

    await user.keyboard("Hello Rome");
    expect((composer as HTMLTextAreaElement).value).toBe("Hello Rome");
  });

  it("focuses the draft composer once the settings arrive after the page opens", async () => {
    renderChatComponent({}, { sessions: [], projects: [], settingsUnread: true });

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));
  });

  it("opens an app main chat on a blank page that names its app", async () => {
    renderChatComponent(
      { sessionId: "concierge-app-1" },
      {
        sessions: [],
        projects: [],
        conciergeChats: [
          {
            id: "concierge-app-1",
            name: "Weather",
            main: false,
            appId: "weather",
            appMain: true,
            unread: 0,
          },
        ],
        apps: [weatherApp],
      },
      "/chat/concierge-app-1",
    );
    // The app's name as the app list has it now, not the stored one.
    await screen.findByRole("heading", { name: "What should we do with Rain Radar?" });
    expect(chatStub.appChatId).toBe("weather");
  });

  it("does not autofocus the draft composer on touch devices", () => {
    stubCoarsePointer();
    renderChatComponent();

    expect(document.activeElement).not.toBe(screen.getByRole("textbox"));
  });

  it("prefills a draft without focusing the composer on touch devices", () => {
    stubCoarsePointer();
    renderChatComponent({ initialDraftText: "Plan a trip" });

    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(composer.value).toBe("Plan a trip");
    expect(document.activeElement).not.toBe(composer);
  });

  it("greets a signed-in member by their own name, not the guardian's", async () => {
    renderChatComponent(
      {},
      {
        sessions: [],
        projects: [],
        identity: {
          kind: "visitor",
          accountId: "acc-1",
          email: "grace@example.com",
          displayName: "Grace Hopper",
          avatarUrl: null,
        },
      },
    );

    expect(await screen.findByText("Hi Grace,")).toBeTruthy();
    expect(screen.queryByText("Hi Ada,")).toBeNull();
  });

  it("shows Rome News but not pinned chats, which live in the sidebar", async () => {
    romeNewsConfig.enabled = true;
    renderChatComponent({}, { sessions: [pinnedSession], projects: [], newsFeed: testNewsFeed });

    expect(await screen.findByText("Hi Ada,")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Rome News" })).toBeTruthy();
    expect(screen.queryByText("Pinned planning chat")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Pinned chats" })).toBeNull();
  });

  it("uses the complete Rome Cloud feed and resolves locale in the browser", async () => {
    romeNewsConfig.enabled = true;
    const { fetchSpy } = renderChatComponent(
      {},
      {
        sessions: [],
        projects: [],
        newsFeed: {
          version: 1,
          items: [
            {
              id: "cloud-news",
              type: "link",
              title: { en: "Cloud announcement", "zh-CN": "云端公告" },
              subtitle: {
                en: "One payload for every locale",
                "zh-CN": "一份数据包含所有语言",
              },
              image: "https://public-assets.romeos.cc/assets/daily-summary-2.png",
              href: "/settings",
              target: "internal",
            },
          ],
        },
      },
    );

    expect(await screen.findByText("Cloud announcement")).toBeTruthy();

    await act(async () => {
      await i18n.changeLanguage("zh-CN");
    });
    expect(await screen.findByText("云端公告")).toBeTruthy();

    const newsRequests = fetchSpy.mock.calls.filter(([input]) =>
      String(input).endsWith("/api/rome-news"),
    );
    expect(newsRequests).toHaveLength(1);
    expect(String(newsRequests[0][0])).not.toContain("locale=");
  });

  it("does not fetch or show Rome News while it is disabled", async () => {
    const { fetchSpy } = renderChatComponent(
      {},
      { sessions: [], projects: [], newsFeed: testNewsFeed },
    );

    expect(await screen.findByText("Hi Ada,")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Rome News" })).toBeNull();
    expect(fetchSpy.mock.calls.some(([input]) => String(input).endsWith("/api/rome-news"))).toBe(
      false,
    );
  });

  const centerSpacer = () => document.querySelector("[data-draft-center-spacer]");

  it("centers the composer with a greeting-only home and remembers it", async () => {
    renderChatComponent({}, { sessions: [], projects: [] });

    expect(await screen.findByText("Hi Ada,")).toBeTruthy();
    expect(centerSpacer()).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(GREETING_ONLY_HOME_KEY)).toBe("true"));
  });

  it("keeps the composer centered with only pinned chats, and remembers it", async () => {
    renderChatComponent({}, { sessions: [pinnedSession], projects: [] });

    expect(await screen.findByText("Hi Ada,")).toBeTruthy();
    expect(centerSpacer()).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(GREETING_ONLY_HOME_KEY)).toBe("true"));
  });

  it("docks the composer beside Rome News and remembers it", async () => {
    romeNewsConfig.enabled = true;
    renderChatComponent({}, { sessions: [], projects: [], newsFeed: testNewsFeed });

    expect(await screen.findByText("Cloud announcement")).toBeTruthy();
    expect(centerSpacer()).toBeNull();
    await waitFor(() => expect(localStorage.getItem(GREETING_ONLY_HOME_KEY)).toBe("false"));
  });

  it("keeps the remembered docked layout while Rome News loads", async () => {
    romeNewsConfig.enabled = true;
    localStorage.setItem(GREETING_ONLY_HOME_KEY, "false");
    let releaseNews = () => {};
    const newsGate = new Promise<void>((resolve) => {
      releaseNews = resolve;
    });
    renderChatComponent({}, { sessions: [], projects: [], newsFeed: testNewsFeed, newsGate });

    expect(await screen.findByText("Hi Ada,")).toBeTruthy();
    expect(centerSpacer()).toBeNull();

    releaseNews();
    expect(await screen.findByText("Cloud announcement")).toBeTruthy();
    expect(centerSpacer()).toBeNull();
  });

  it("hides Rome News when Rome Cloud publishes an empty feed", async () => {
    romeNewsConfig.enabled = true;
    renderChatComponent(
      {},
      {
        sessions: [],
        projects: [],
        newsFeed: { version: 1, items: [] },
      },
    );

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Rome News" })).toBeNull());
  });

  it("executes chat, App Store, and link actions from Cloud definitions", async () => {
    romeNewsConfig.enabled = true;
    const user = userEvent.setup();
    const openSpy = rs.spyOn(window, "open").mockImplementation(() => null);
    const image = "https://public-assets.romeos.cc/assets/daily-summary-2.png";
    renderChatComponent(
      {},
      {
        sessions: [],
        projects: [],
        newsFeed: {
          version: 1,
          items: [
            {
              id: "cloud-chat",
              type: "chat",
              title: { en: "Cloud chat", "zh-CN": "云端聊天" },
              image,
              prompt: { en: "Draft from Cloud", "zh-CN": "从云端起草" },
              mode: "draft",
            },
            {
              id: "cloud-store",
              type: "app-store",
              title: { en: "Cloud App Store", "zh-CN": "云端应用商店" },
              image,
              url: "https://romeos.cc/store/rome/example",
            },
            {
              id: "cloud-link",
              type: "link",
              title: { en: "Cloud link", "zh-CN": "云端链接" },
              image,
              href: "https://romeos.cc/blog",
              target: "external",
            },
          ],
        },
      },
    );

    await user.click(await screen.findByRole("button", { name: "Cloud chat" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Draft from Cloud");

    await user.click(screen.getByRole("button", { name: "Cloud App Store" }));
    expect(screen.getByTitle("App Store").getAttribute("src")).toBe(
      "https://romeos.cc/store/rome/example",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Cloud link" }));
    expect(openSpy).toHaveBeenCalledWith("https://romeos.cc/blog", "_blank", "noopener,noreferrer");
  });
});

describe("ChatComponent first send", () => {
  it("keeps the focused composer through the session the first send creates", async () => {
    const user = userEvent.setup();
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent({ onSessionCreated });
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(composer);

    await user.keyboard("Hello Rome{Enter}");

    expect(await screen.findByTestId("message-list")).toBeTruthy();
    expect(onSessionCreated).toHaveBeenCalledWith("new-session");
    const turnPost = fetchSpy.mock.calls.find(
      ([url, init]) =>
        String(url) === "/api/chat/sessions/new-session/turns" && init?.method === "POST",
    );
    expect((turnPost?.[1]?.body as FormData | undefined)?.get("text")).toBe("Hello Rome");
    expect(screen.getByRole("textbox")).toBe(composer);
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("");
  });

  it("keeps the draft and restores the input when the session cannot be created", async () => {
    const user = userEvent.setup();
    const onSessionCreated = rs.fn();
    const { fetchSpy } = renderChatComponent(
      { onSessionCreated },
      {
        sessions: [],
        projects: [],
        createSession: () => Response.json({ error: "Chat limit reached" }, { status: 500 }),
      },
    );
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;

    await user.keyboard("Hello Rome{Enter}");

    expect(await screen.findByText("Chat limit reached")).toBeTruthy();
    expect(composer.value).toBe("Hello Rome");
    expect(loadNewChatDraft()?.text).toBe("Hello Rome");
    expect(screen.getByRole("textbox")).toBe(composer);
    expect(screen.queryByTestId("message-list")).toBeNull();
    expect(onSessionCreated).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/turns"))).toBe(false);
  });
});

describe("New chat draft boundaries", () => {
  it("replaces explicit prefill fields and consumes history state", async () => {
    saveNewChatDraft({
      version: 1,
      text: "saved",
      projectPath: "old-project",
      agentMention: null,
      skill: { name: "old-skill" },
    });
    const agentMention = { appId: "app", agentName: "agent", appLabel: "App" };
    renderChatComponent({}, undefined, {
      pathname: "/chat",
      state: { draft: "explicit", skill: "new-skill", projectPath: "new-project", agentMention },
    });
    await waitFor(() =>
      expect(loadNewChatDraft()).toMatchObject({
        text: "explicit",
        projectPath: "new-project",
        skill: { name: "new-skill" },
        agentMention,
      }),
    );
    expect(screen.getByTestId("chat-location").getAttribute("data-state")).toBe("null");
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "edited" } });
    expect(loadNewChatDraft()?.text).toBe("edited");
  });

  it("consumes prefill and widget keys while preserving other history state", async () => {
    const otherState = { futureKey: { keep: true } };
    renderChatComponent({}, undefined, {
      pathname: "/chat",
      state: {
        ...otherState,
        widgets: [{ type: "app", appId: "app" }],
        draft: "explicit",
        skill: "skill",
        projectPath: "project",
        agentMention: { appId: "app", agentName: "agent", appLabel: "App" },
        agentName: "agent",
      },
    });
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("chat-location").getAttribute("data-state")!)).toEqual(
        otherState,
      ),
    );
    expect(loadNewChatDraft()?.text).toBe("explicit");
  });

  it("text-only prefill removes the saved skill", async () => {
    saveNewChatDraft({
      version: 1,
      text: "saved",
      projectPath: "default",
      agentMention: null,
      skill: { name: "old-skill" },
    });
    renderChatComponent({}, undefined, { pathname: "/chat", state: { draft: "explicit" } });
    await waitFor(() =>
      expect(loadNewChatDraft()).toMatchObject({ text: "explicit", skill: null }),
    );
    expect(screen.queryByRole("button", { name: "Remove skill" })).toBeNull();
  });

  it("skill-only prefill keeps the saved text", async () => {
    saveNewChatDraft({
      version: 1,
      text: "unsent task",
      projectPath: "default",
      agentMention: null,
      skill: null,
    });
    renderChatComponent({}, undefined, { pathname: "/chat", state: { skill: "new-skill" } });
    await waitFor(() =>
      expect(loadNewChatDraft()).toMatchObject({
        text: "unsent task",
        skill: { name: "new-skill" },
      }),
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("unsent task");
  });

  it("does not resurrect a failed first turn after the session exists and a retry succeeds", async () => {
    let attempts = 0;
    renderChatComponent(
      {},
      {
        sessions: [],
        projects: [],
        postTurn: () =>
          ++attempts === 1
            ? Response.json({ error: "try again" }, { status: 500 })
            : Response.json({ turnId: "turn-1" }),
      },
    );
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "retry me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("retry me"),
    );
    expect(loadNewChatDraft()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(attempts).toBe(2));
    expect(loadNewChatDraft()).toBeNull();
  });

  it("posts the first turn even if navigation unmounts the composer during creation", async () => {
    let resolveCreate!: (response: Response) => void;
    const creation = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });
    const { unmount, fetchSpy } = renderChatComponent(
      {},
      { sessions: [], projects: [], createSession: () => creation },
    );
    fireEvent.input(screen.getByRole("textbox"), { target: { value: "complete this send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    unmount();
    await act(async () => resolveCreate(Response.json({ id: "created-after-leaving" })));
    await waitFor(() =>
      expect(
        fetchSpy.mock.calls.some(
          ([url, init]) =>
            String(url) === "/api/chat/sessions/created-after-leaving/turns" &&
            init?.method === "POST",
        ),
      ).toBe(true),
    );
    expect(loadNewChatDraft()).toBeNull();
  });
});
