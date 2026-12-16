import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DraftDeviceFolder } from "@/lib/device-folder";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { Chat, type SessionMessage } from "@/components/chat/Chat";
import { AppStoreSheet } from "@/components/AppStoreSheet";
import { fetchRomeNewsDefinitions, getQuickEntries, romeNewsConfig } from "@/config/quick-entries";
import type {
  ResolvedRomeNewsItem,
  RomeNewsDefinition,
} from "@rome-os/rome-web-components/news-item/schema";
import type { ChatComposerHandle } from "@/components/chat/ChatComposer";
import { ChatEmptyState, DraftGreeting } from "@/components/chat/ChatEmptyState";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { DraftWorkingFolders } from "@/components/concierge/DraftWorkingFolders";
import { DraftApp } from "@/components/concierge/DraftApp";
import { ConnectionChat } from "@/components/concierge/ConnectionChat";
import { useAppsList } from "@/hooks/use-apps";
import { appDisplayName } from "@/lib/app-display-name";
import { getSession } from "@/lib/chat-api";
import {
  clearUnchangedChatDraft,
  currentAuthEpoch,
  loadChatDraft,
  NEW_TOPIC_DRAFT,
  saveChatDraft,
} from "@/lib/chat-draft-storage";
import { useChatListLayout } from "@/hooks/use-chat-list-mode";
import { readChatListMode, readLastConciergeChatId } from "@/lib/chat-list-mode";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import type { AppChatState } from "@/lib/app-chat";
import { emitSessionsChanged } from "@/lib/session-events";
import { useSettings } from "@/hooks/use-settings";
import {
  CONCIERGE_CHAT_ID,
  ensureConciergeChat,
  refreshTopicChats,
  startConciergeTopicChat,
  useConciergeChat,
  useConciergeChats,
  useConciergeName,
} from "@/hooks/use-concierge";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import type { AgentMention } from "@/lib/chat-types";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { readStored, writeStored } from "@/lib/stored-preference";

/** A draft that picked no working folders, one array so callbacks built on it stay stable. */
const NO_FOLDERS: WorkingFolder[] = [];

export type { SessionMessage };

/**
 * The chat's read mark before the chat marks itself read. The chat's identity
 * asks for the same session at the same moment, and in-flight reads are shared,
 * so this adds no request. It never rejects: a chat with no mark has no divider.
 */
async function loadReadMark(chatId: string): Promise<string | null> {
  try {
    return (await getSession(chatId))?.lastSeenActivityAt ?? null;
  } catch {
    return null;
  }
}

// The home's last known layout, so a reload starts where the previous visit
// ended instead of moving the composer once its sessions arrive.
export const GREETING_ONLY_HOME_KEY = "rome.chat.greeting-only-home";

function readGreetingOnlyHome(): boolean {
  return readStored(GREETING_ONLY_HOME_KEY) !== "false";
}

export interface ChatComponentProps {
  sessionId?: string | null;
  onSessionCreated: (id: string) => void;
  onSessionNotFound?: () => void;
  onSessionMessage?: (message: SessionMessage) => void;
  onSessionLayout?: (sessionId: string, layout: unknown[] | null) => void;
  initialProjectName?: string;
  initialDeviceFolder?: DraftDeviceFolder;
  initialAgentMention?: AgentMention | null;
  // Pre-fills the draft composer without sending — task text seeded
  // via navigateRome chat/new draft.
  initialDraftText?: string;
  // Pre-pins a skill chip on the draft composer without sending —
  // the structured counterpart of initialDraftText, seeded by the Skills app.
  initialSkillName?: string;
  /** Passed to `Chat`: the slot to draw the chat's bar into. */
  navbarSlot?: string;
}

export function ChatComponent({
  sessionId,
  onSessionCreated,
  onSessionNotFound,
  onSessionMessage,
  onSessionLayout,
  initialProjectName,
  initialDeviceFolder,
  initialAgentMention,
  initialDraftText,
  initialSkillName,
  navbarSlot,
}: ChatComponentProps) {
  const { t, i18n } = useTranslation("chat");

  const { data: settings } = useSettings();
  const concierge = useConciergeChat();
  const conciergeChats = useConciergeChats();
  const conciergeName = useConciergeName();
  const isListedConcierge =
    sessionId === concierge.chatId ||
    // The guardian's main chat, opened by its fixed id before it is loaded.
    (concierge.chatId === null && sessionId === CONCIERGE_CHAT_ID) ||
    conciergeChats.some((chat) => chat.id === sessionId);
  const isMainConcierge =
    sessionId != null && sessionId === (concierge.chatId ?? CONCIERGE_CHAT_ID);
  const coarsePointer = useCoarsePointer();
  const { data: identity } = useDashboardIdentity();
  const signedInName =
    (identity?.kind === "guardian" || identity?.kind === "visitor" ? identity.displayName : null) ??
    "";
  const mainAgentDisplayName =
    typeof settings?.agentName === "string" ? settings.agentName : undefined;

  const notifySessionsChanged = useCallback(() => {
    emitSessionsChanged();
  }, []);

  // One <Chat> spans a draft and the session its first send creates, so the
  // focused composer stays mounted through the navigation that send triggers
  // and a phone keeps its soft keyboard open. Any other session gets its own
  // instance, and so does every return to the draft.
  const [createdSessionId, setCreatedSessionId] = useState<string | null>(null);
  // The app of the app chat this surface's draft created, until the chat list has it.
  const [createdAppId, setCreatedAppId] = useState<string | undefined>(undefined);
  const [draftKey, setDraftKey] = useState(0);
  const [previousSessionId, setPreviousSessionId] = useState(sessionId);
  if (sessionId !== previousSessionId) {
    setPreviousSessionId(sessionId);
    if (!sessionId && previousSessionId) {
      setDraftKey((key) => key + 1);
      setCreatedSessionId(null);
      // A new draft is with no app until its own history state names one.
      setCreatedAppId(undefined);
    }
  }
  // A draft opened from the Concierge entry's plus is a topic chat until its
  // first send creates one. Moving between it and an ordinary draft mounts a
  // fresh surface, as any return to a draft does.
  const location = useLocation();
  const navigate = useNavigate();
  // On a Rome with Agent only every blank chat is a topic chat, since that
  // chat list shows no common chat, unless it names an agent to talk to. A
  // blank chat waits for the layout to know which it is.
  const layout = useChatListLayout();
  const blankState = location.state as {
    conciergeTopic?: unknown;
    agentMention?: unknown;
    agentName?: unknown;
    agentChat?: unknown;
  } | null;
  const namesAgent = Boolean(
    blankState?.agentMention || blankState?.agentName || blankState?.agentChat === true,
  );
  const wantsTopicDraft =
    !sessionId && (blankState?.conciergeTopic === true || (layout === "agent_only" && !namesAgent));
  const layoutPending = !sessionId && layout === null;
  const [topicDraftKey, setTopicDraftKey] = useState<number | null>(null);
  if (!sessionId && wantsTopicDraft !== (topicDraftKey === draftKey)) {
    setDraftKey(draftKey + 1);
    setTopicDraftKey(wantsTopicDraft ? draftKey + 1 : null);
  }
  const topicDraft = topicDraftKey === draftKey && (!sessionId || sessionId === createdSessionId);
  // The working folders a topic chat draft picked, which its first send
  // starts the chat with. They are part of the new topic's draft, so a new
  // draft starts with the ones picked last.
  const [picked, setPicked] = useState<{ draftKey: number; folders: WorkingFolder[] }>({
    draftKey,
    folders: [],
  });
  const draftFolders =
    picked.draftKey === draftKey
      ? picked.folders
      : (loadChatDraft(NEW_TOPIC_DRAFT)?.workingFolders ?? NO_FOLDERS);
  const pickFolders = useCallback(
    (folders: WorkingFolder[]) => {
      setPicked({ draftKey, folders });
      saveChatDraft(NEW_TOPIC_DRAFT, { workingFolders: folders }, currentAuthEpoch());
    },
    [draftKey],
  );
  // While the first send starts the chat, the folders it sends are fixed.
  const [startingTopic, setStartingTopic] = useState(false);
  // An app chat (docs/domains/chats.md#app-chat): a listed chat with an app,
  // or a blank topic chat opened for one or with one picked, which its first
  // send creates with that app. The app rides the draft's history state, so
  // picking one keeps what is typed.
  const draftAppId = wantsTopicDraft
    ? (location.state as AppChatState | null)?.appChat || undefined
    : undefined;
  const listedChat = conciergeChats.find((chat) => chat.id === sessionId);
  // A chat on a connection is read here and never spoken in
  // (docs/domains/chats.md#chat-on-a-connection): one the list holds says so,
  // and one opened by its link says so in its own read.
  const unlistedId =
    sessionId && !listedChat && sessionId !== concierge.chatId && sessionId !== CONCIERGE_CHAT_ID
      ? sessionId
      : null;
  const unlistedRead = useQuery({
    queryKey: ["chat-connection-of", unlistedId],
    queryFn: () => getSession(unlistedId as string),
    enabled: unlistedId !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const onConnection = listedChat?.connection ?? unlistedRead.data?.connection;
  const appId = listedChat?.appId ?? (topicDraft ? (draftAppId ?? createdAppId) : undefined);
  const pickDraftApp = useCallback(
    (picked: string | null) => {
      const { appChat: _app, ...rest } = (location.state ?? {}) as AppChatState &
        Record<string, unknown>;
      navigate(location.pathname + location.search, {
        replace: true,
        // The picked app opens beside the draft.
        state: picked
          ? { ...rest, appChat: picked, widgets: [{ type: "app", appId: picked }] }
          : rest,
      });
    },
    [navigate, location.pathname, location.search, location.state],
  );
  const { apps: installedApps } = useAppsList({ enabled: appId !== undefined });
  const appName = appId ? appDisplayName(appId, installedApps, listedChat?.name || appId) : "";
  const appIcon = appId ? installedApps?.find((app) => app.id === appId)?.iconUrl : undefined;
  const surfaceKey = !sessionId || sessionId === createdSessionId ? `draft-${draftKey}` : sessionId;
  // Queued before the host's own update, so the render that receives the new
  // sessionId already knows this surface created it and keeps the key.
  const handleSessionCreated = useCallback(
    (id: string) => {
      setCreatedSessionId(id);
      onSessionCreated(id);
    },
    [onSessionCreated],
  );

  const composerRef = useRef<ChatComposerHandle>(null);
  useEffect(() => {
    if (!sessionId && !layoutPending && !coarsePointer) composerRef.current?.focus();
  }, [sessionId, layoutPending, coarsePointer, topicDraft]);

  useEffect(() => {
    if (sessionId || layoutPending) return;
    const hasTextOrSkill = initialDraftText !== undefined || initialSkillName !== undefined;
    if (hasTextOrSkill) {
      // A skill-only entry (the Skills app with a blank task) keeps the unsent text.
      if (initialDraftText !== undefined)
        composerRef.current?.insertText(initialDraftText, { focus: !coarsePointer });
      composerRef.current?.setSkillSelection(initialSkillName ? { name: initialSkillName } : null);
    }
    const state = { ...location.state };
    // A topic chat takes a folder it was opened for as its working folder.
    if (wantsTopicDraft && typeof state.projectPath === "string" && state.projectPath) {
      pickFolders([{ kind: "project", path: state.projectPath }]);
    }
    // FreeGrid's effect consumes this render's widgets even after history state is stripped.
    const prefillKeys = [
      "draft",
      "skill",
      "projectPath",
      "deviceFolder",
      "agentMention",
      "agentName",
      "widgets",
    ];
    if (!prefillKeys.some((key) => key in state)) return;
    for (const key of prefillKeys) delete state[key];
    // On a Rome with Agent only the agent it names goes with the prefill, and
    // the draft stays a chat with that agent rather than turning into a topic.
    if (namesAgent && layout === "agent_only") state.agentChat = true;
    navigate(location.pathname + location.search, {
      replace: true,
      state: Object.keys(state).length ? state : null,
    });
  }, [
    sessionId,
    layoutPending,
    wantsTopicDraft,
    namesAgent,
    layout,
    pickFolders,
    initialDraftText,
    initialSkillName,
    initialProjectName,
    initialAgentMention,
    coarsePointer,
    navigate,
    location.pathname,
    location.search,
    location.state,
  ]);

  const hideSidebar = new URLSearchParams(location.search).get("hideSidebar") === "1";
  const handleSessionNotFound = useCallback(
    (missingSessionId: string) => {
      if (missingSessionId !== sessionId) return;
      if (onSessionNotFound) {
        onSessionNotFound();
        return;
      }
      // In Agent mode, or for the Concierge chat last opened, a missing chat
      // lands on the main chat, so the list stays in Agent mode; in Chat mode
      // it lands on a blank chat.
      const concierge =
        readChatListMode() === "concierge" || readLastConciergeChatId() === missingSessionId;
      const home = concierge ? MAIN_CHAT_PATH : "/chat";
      navigate(hideSidebar ? `${home}?hideSidebar=1` : home, { replace: true });
    },
    [sessionId, onSessionNotFound, navigate, hideSidebar],
  );
  const [cloudQuickEntryDefinitions, setCloudQuickEntryDefinitions] = useState<
    RomeNewsDefinition[]
  >([]);
  const quickEntries = useMemo(
    () => getQuickEntries(cloudQuickEntryDefinitions, i18n.language),
    [cloudQuickEntryDefinitions, i18n.language],
  );
  const [newsSettled, setNewsSettled] = useState(!romeNewsConfig.enabled);

  useEffect(() => {
    if (sessionId || !romeNewsConfig.enabled) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 3_000);

    void fetchRomeNewsDefinitions(controller.signal)
      .then((definitions) => setCloudQuickEntryDefinitions(definitions))
      .catch(() => {
        // Rome News content is Cloud-owned. Keep the section hidden when the
        // feed is unavailable or invalid instead of carrying a second copy.
      })
      .finally(() => {
        window.clearTimeout(timeout);
        setNewsSettled(true);
      });

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [sessionId]);

  // Center the greeting with the composer when the home has nothing else to
  // show. Until Rome News settles, keep the last known layout.
  const loadedGreetingOnly = quickEntries.length === 0;
  const [rememberedGreetingOnly] = useState(readGreetingOnlyHome);
  const greetingOnlyHome = newsSettled ? loadedGreetingOnly : rememberedGreetingOnly;
  useEffect(() => {
    if (!newsSettled) return;
    // When storage is unavailable, the layout just starts centered.
    writeStored(GREETING_ONLY_HOME_KEY, String(loadedGreetingOnly));
  }, [newsSettled, loadedGreetingOnly]);

  // Full URL the App Store sheet embeds when an app-store quick entry is picked;
  // null keeps the sheet closed.
  const [appStoreSrc, setAppStoreSrc] = useState<string | null>(null);

  const handleActivateQuickEntry = useCallback(
    (entry: ResolvedRomeNewsItem) => {
      switch (entry.type) {
        case "chat": {
          composerRef.current?.setSkillSelection(
            entry.skillName ? { name: entry.skillName } : null,
          );
          if (entry.mode === "start") {
            // Send immediately, carrying the composer's current selections.
            composerRef.current?.submit(entry.prompt, { skillName: entry.skillName });
          } else {
            composerRef.current?.insertText(entry.prompt);
          }
          return;
        }
        case "app-store":
          setAppStoreSrc(entry.url);
          return;
        case "link":
          if (entry.target === "external") {
            window.open(entry.href, "_blank", "noopener,noreferrer");
          } else {
            navigate(entry.href);
          }
          return;
      }
    },
    [navigate],
  );

  // The main Concierge chat's id is fixed, so its messages load alongside the request
  // that creates it. The first load of a new instance can reach the server
  // first and 404; the chat waits for the creation and asks again.
  const queryClient = useQueryClient();
  const isConcierge = isListedConcierge || topicDraft;
  // A Concierge topic chat opened from a cold start is not in the list yet, so
  // until the list loads any chat might be one. A loaded list rules every
  // other chat out, and those do no pre-read work.
  const mayBeConcierge = isConcierge || conciergeChats.length === 0;
  const startTopicChat = useCallback(async () => {
    setStartingTopic(true);
    const handed = loadChatDraft(NEW_TOPIC_DRAFT);
    try {
      const chat = await startConciergeTopicChat(
        draftFolders.map((folder) =>
          folder.kind === "project"
            ? { kind: "project", path: folder.path }
            : { kind: "device", deviceId: folder.deviceId, path: folder.path },
        ),
        draftAppId,
      );
      // The history state that named the app is gone once the chat's address
      // replaces the draft's, so the new chat keeps it until the list has it.
      setCreatedAppId(draftAppId);
      // The chat holds what the draft held. A part changed while the chat was
      // made, as by a newer topic draft, stays.
      if (handed) clearUnchangedChatDraft(NEW_TOPIC_DRAFT, handed);
      void refreshTopicChats(queryClient);
      return chat.id;
    } finally {
      setStartingTopic(false);
    }
  }, [queryClient, draftFolders, draftAppId]);

  const recoverMissingSession = useCallback(
    async (missingSessionId: string) => {
      try {
        // Only the caller's own main chat is made on demand.
        return (await ensureConciergeChat(queryClient)) === missingSessionId;
      } catch {
        return false;
      }
    },
    [queryClient],
  );

  // Nothing to draw until the layout says what kind of chat a blank one is.
  if (layoutPending) return null;

  if (sessionId && onConnection) {
    return (
      <ConnectionChat
        key={sessionId}
        chatId={sessionId}
        connection={onConnection}
        navbarSlot={navbarSlot}
      />
    );
  }

  return (
    <>
      <Chat
        key={surfaceKey}
        sessionId={sessionId}
        mainAgentDisplayName={mainAgentDisplayName}
        onSessionsChanged={notifySessionsChanged}
        onSessionNotFound={handleSessionNotFound}
        onSessionMessage={onSessionMessage}
        onSessionLayout={onSessionLayout}
        onSessionCreated={handleSessionCreated}
        initialProjectName={initialProjectName}
        initialDeviceFolder={initialDeviceFolder}
        initialAgentMention={initialAgentMention}
        composerRef={composerRef}
        navbarSlot={navbarSlot}
        recoverMissingSession={isConcierge ? recoverMissingSession : undefined}
        loadReadMark={mayBeConcierge ? loadReadMark : undefined}
        variant={isConcierge ? "concierge" : "default"}
        conciergeMainChatId={concierge.chatId ?? CONCIERGE_CHAT_ID}
        conciergeName={conciergeName}
        appChatId={isConcierge ? appId : undefined}
        appMainChat={isConcierge && listedChat?.appMain === true}
        startSession={topicDraft ? startTopicChat : undefined}
        draftFolders={
          topicDraft ? (
            <div className="flex flex-wrap items-center gap-2">
              <DraftWorkingFolders
                folders={draftFolders}
                disabled={startingTopic}
                onChange={pickFolders}
              />
              <DraftApp
                appId={draftAppId ?? null}
                disabled={startingTopic}
                onChange={pickDraftApp}
              />
            </div>
          ) : undefined
        }
        // The main chat and a topic chat open on the same blank page; only
        // the headline, and a new topic chat's folders, tell them apart.
        // An app main chat's names its app, and shows the app's icon.
        blankGreeting={
          isConcierge ? (
            <DraftGreeting
              name={signedInName}
              headline={
                listedChat?.appMain
                  ? t("empty.appMainHeadline", { name: appName })
                  : t(isMainConcierge ? "empty.mainHeadline" : "empty.topicHeadline")
              }
              {...(listedChat?.appMain ? { iconUrl: appIcon ?? null } : {})}
            />
          ) : undefined
        }
        centerDraftComposer={isConcierge || greetingOnlyHome}
        emptyState={
          <ChatEmptyState
            name={signedInName}
            quickEntries={quickEntries}
            onActivateQuickEntry={handleActivateQuickEntry}
            hugComposer={greetingOnlyHome}
          />
        }
      />
      <AppStoreSheet
        open={appStoreSrc !== null}
        src={appStoreSrc ?? undefined}
        onClose={() => setAppStoreSrc(null)}
        // No app list to refresh from the chat empty state; closing the sheet
        // after install is enough.
        onInstalled={() => setAppStoreSrc(null)}
      />
    </>
  );
}
