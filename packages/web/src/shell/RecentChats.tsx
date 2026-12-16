import { useUiScale } from "@rome-os/ui/ui-scale";
import {
  Archive,
  ArchiveRestore,
  Check,
  Ellipsis,
  Folder,
  Cloud,
  FolderOpen,
  Laptop,
  MessageCircle,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { z } from "zod";
import { RomeLogo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Kbd } from "@/components/ui/kbd";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { deleteSession, getSession, renameSession, type SessionScope } from "@/lib/chat-api";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import type { ChatSession } from "@/lib/chat-types";
import { deviceFolderName, pathSegments } from "@/lib/device-folder";
import {
  activeSessionFromPath,
  chatKind,
  isProjectChat,
  chatPath,
  MAIN_CHAT_PATH,
  sessionActivityTime,
} from "@/lib/chat-session";
import {
  type ChatListMode,
  chatListModeOf,
  newChatShortcutForPlatform,
  railChatHref,
  writeChatListMode,
} from "@/lib/chat-list-mode";
import {
  useLastConciergeChatId,
  useLastOrdinaryChatId,
  useChatListLayout,
  useStoredChatListMode,
} from "@/hooks/use-chat-list-mode";
import {
  findCachedChatSession,
  refreshChatSessionRow,
  useChatSessionMayExist,
  useChatSessions,
} from "@/hooks/use-chat-sessions";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import {
  CONCIERGE_CHATS_QUERY_KEY,
  conciergeChatsQueryKey,
  useConciergeChat,
  useConciergeChats,
  useTopicChats,
  useConciergeName,
  useRefreshTopicChats,
} from "@/hooks/use-concierge";
import { useDesktop } from "@/hooks/use-desktop";
import { chatSessionTopic, chatStatusTopic, useLiveEvents } from "@/hooks/use-live-events";
import { AgentOnlyPrompt } from "./AgentOnlyPrompt";
import { ConciergeChats } from "./ConciergeEntry";
import { emitSessionsChanged, useArchiveSession, useSessionsChanged } from "@/lib/session-events";
import { ACTIVE_CLASS, IDLE_CLASS, LINK_CLASS } from "./sidebar-shared";
import { useRenameInPlace } from "@/hooks/use-rename-in-place";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "@/lib/stored-preference";

/** What a chat row's mark says. Waiting, running and failed describe the chat,
 *  so they show even while it is open; done means unseen replies, so the open
 *  chat never shows it. */
export type ChatRowStatus = "waiting" | "running" | "failed" | "done";

export function chatRowStatus(
  session: Pick<ChatSession, "running" | "lastTurnFailed" | "awaitingGuardian" | "unread">,
  isActive: boolean,
): ChatRowStatus | null {
  // The list hides lastTurnFailed and awaitingGuardian while a turn runs, and
  // a live start clears them, so neither outranks a running turn.
  if (session.awaitingGuardian) return "waiting";
  if (session.lastTurnFailed) return "failed";
  if (session.running) return "running";
  if (session.unread && !isActive) return "done";
  return null;
}

function withLiveRunning<
  T extends Pick<ChatSession, "id" | "running" | "lastTurnFailed" | "awaitingGuardian">,
>(session: T, live: ReadonlyMap<string, boolean>): T {
  const running = live.get(session.id);
  if (running === undefined) return session;
  if (!running) return { ...session, running };
  return { ...session, running, lastTurnFailed: false, awaitingGuardian: false };
}

const sessionRunningSchema = z.object({ sessionId: z.string(), running: z.boolean() });

// Same shapes as the browser tab badge: an open ring (spinning here), an
// exclamation mark, a cross and a check mark.
function ChatStatusGlyph({ status }: { status: ChatRowStatus }) {
  if (status === "running") {
    return (
      <span className="rome-status-spin flex h-4 w-4">
        <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4 text-running" aria-hidden>
          <circle
            cx="8"
            cy="8"
            r="5.5"
            stroke="currentColor"
            strokeOpacity="0.2"
            strokeWidth="1.75"
          />
          <path
            d="M8 2.5A5.5 5.5 0 1 1 2.5 8"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4 text-destructive" aria-hidden>
        <path
          d="M4.5 4.5l7 7M11.5 4.5l-7 7"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (status === "waiting") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4 text-warning" aria-hidden>
        <line
          x1="8"
          y1="3"
          x2="8"
          y2="7.75"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <circle cx="8" cy="12.5" r="1.55" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4 text-success" aria-hidden>
      <polyline
        points="3.5,8.5 6.75,11.5 12.5,4.75"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type LoadPhase = "loading" | "ready" | "error";
type StatusFilter = "all" | "active" | "archived";

interface SessionGroup {
  key: string;
  label: string;
  items: ChatSession[];
  latest: number;
  projectPath: string;
  /** Set for a group of chats that work in one folder on a device. */
  deviceFolder?: NonNullable<ChatSession["deviceFolder"]>;
}

const SCOPE_STORAGE_KEY = "rome-recent-chats-scope";
const STATUS_FILTER_STORAGE_KEY = "rome-recent-chats-status-filter";
const COLLAPSED_GROUPS_STORAGE_KEY = "rome-recent-chats-collapsed-groups";

function readScope(): SessionScope {
  return readStored(SCOPE_STORAGE_KEY) === "all" ? "all" : "mine";
}

function readStatusFilter(): StatusFilter {
  const raw = readStored(STATUS_FILTER_STORAGE_KEY);
  return raw === "all" || raw === "archived" ? raw : "active";
}

function readStringSetFromStorage(storageKey: string): Set<string> {
  const parsed = readStoredJson(storageKey);
  if (!Array.isArray(parsed)) return new Set();
  return new Set(parsed.filter((x): x is string => typeof x === "string"));
}

function projectNameFromPath(projectPath: string): string {
  return projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath;
}

function isDefaultProjectChat(session: ChatSession): boolean {
  return (
    session.projectPath === DEFAULT_PROJECT_NAME ||
    session.projectName === DEFAULT_PROJECT_NAME ||
    (!session.projectPath && !session.projectName)
  );
}

/** The group key of a device-folder group. The `device:` prefix and the device id keep it apart from project paths. */
function deviceFolderKey(folder: NonNullable<ChatSession["deviceFolder"]>): string {
  return `device:${folder.deviceId}:${folder.path}`;
}

/** A device-folder chat belongs to no project: its group is its folder. */
function projectPathForSession(session: ChatSession): string {
  if (session.deviceFolder) return "";
  return isDefaultProjectChat(session) ? DEFAULT_PROJECT_NAME : session.projectPath || "";
}

const PROJECT_DEFAULT_VISIBLE = 4;
const PROJECT_LOAD_MORE_COUNT = 10;
// Keep in sync with the server-side cap in webchat.ts (PATCH /chat/sessions/:id/name).
const SESSION_NAME_MAX_LENGTH = 50;

/**
 * The chat's name, linking to the chat. Its tooltip shows the full name while
 * the sidebar is too narrow to show it whole.
 */
function ChatRowLink({ id, name, nested }: { id: string; name: string; nested: boolean }) {
  // Whether the one-line name is actually clipped ("Rewrite the sessi…").
  // Measured lazily right before the tooltip could open (pointerenter /
  // focus) rather than with a ResizeObserver: the answer only matters at that
  // moment, and hover-time measurement stays correct across sidebar resizes
  // and rename edits for free.
  const [nameClipped, setNameClipped] = useState(false);
  const nameRef = useRef<HTMLSpanElement>(null);

  const syncNameClipped = () => {
    const el = nameRef.current;
    setNameClipped(el !== null && el.scrollWidth > el.clientWidth);
  };

  return (
    // The bubble mounts only while the name is actually clipped, so a short
    // name never grows one that just repeats what the row already shows.
    // Hoverable content is off: it is pure text, and Radix's grace area would
    // otherwise keep the previous row's name floating while the pointer runs
    // down the list.
    <Tooltip disableHoverableContent>
      <TooltipTrigger asChild>
        <Link
          to={`/chat/${id}`}
          onPointerEnter={syncNameClipped}
          onFocus={syncNameClipped}
          className={`flex h-full min-w-0 flex-1 items-center rounded-12 border border-transparent pr-1 outline-none outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50 ${
            nested ? "pl-[var(--row-child-pl)]" : "pl-2"
          }`}
        >
          <span ref={nameRef} className="truncate">
            {name}
          </span>
        </Link>
      </TooltipTrigger>
      {/* Right of the row, so the bubble reaches into the page rather than
          covering the neighbouring chats it was opened to compare against. */}
      {nameClipped ? <TooltipContent side="right">{name}</TooltipContent> : null}
    </Tooltip>
  );
}

/** A dot on a segment's corner that says the other mode needs a look. */
function ModeDot({ label, className }: { label: string; className: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={`absolute right-0.5 top-0.5 size-1.5 rounded-full ${className}`}
    />
  );
}

/**
 * Switches the list between ordinary chats and the Concierge's. A dot on the
 * segment of the mode that is not showing says something there wants a look:
 * unread Concierge messages, or an ordinary chat replying.
 */
function ChatModeSwitch({
  mode,
  onChange,
  conciergeUnread,
  chatReplying,
}: {
  mode: ChatListMode;
  onChange: (mode: ChatListMode) => void;
  conciergeUnread: boolean;
  chatReplying: boolean;
}) {
  const { t } = useTranslation("common");
  const chatName = t("recentChats.modeChat");
  const conciergeName = t("recentChats.modeConcierge");
  return (
    <SegmentedControl<ChatListMode>
      size="sm"
      aria-label={t("recentChats.modeSwitch")}
      value={mode}
      onValueChange={onChange}
      // The kit's selected pill is the canvas colour, which on a dark track is
      // barely lighter than the track. Dark lifts it with the foreground.
      className="shrink-0 dark:[&_[aria-checked=true]]:bg-foreground/20"
      options={[
        {
          value: "chat",
          title: chatName,
          icon: <MessageCircle aria-hidden />,
          label: (
            <>
              <span className="sr-only">{chatName}</span>
              {mode === "concierge" && chatReplying ? (
                <ModeDot label={t("recentChats.modeChatReplying")} className="bg-primary" />
              ) : null}
            </>
          ),
        },
        {
          value: "concierge",
          title: conciergeName,
          icon: <RomeLogo aria-hidden />,
          label: (
            <>
              <span className="sr-only">{conciergeName}</span>
              {mode === "chat" && conciergeUnread ? (
                <ModeDot label={t("recentChats.modeConciergeUnread")} className="bg-destructive" />
              ) : null}
            </>
          ),
        },
      ]}
    />
  );
}

/** The list's top row: opens a blank chat, an ordinary one or a topic chat. */
function NewChatRow({
  kind,
  label,
  shortcut,
}: {
  kind: "chat" | "topic";
  label: string;
  /** Shown beside the label where a keyboard has it. */
  shortcut: string | null;
}) {
  return (
    <Link
      to="/chat"
      state={kind === "topic" ? { conciergeTopic: true } : undefined}
      data-new-chat-row={kind}
      className={`${LINK_CLASS} ${IDLE_CLASS} mb-[var(--row-gap)]`}
    >
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center text-subtle-foreground"
        aria-hidden
      >
        <Plus className="size-4 shrink-0" />
      </span>
      <span className="flex-1 truncate">{label}</span>
      {shortcut ? <Kbd>{shortcut}</Kbd> : null}
    </Link>
  );
}

export interface RecentChatsProps {
  /** Extra buttons after the list's own, such as the shell's collapse control. */
  headerControls?: ReactNode;
  /** A control before the title, such as the phone drawer's way back to the rail. */
  headerLeading?: ReactNode;
  /** Sit closer to the top, where a title bar above already holds the window's edge. */
  belowTitlebar?: boolean;
}

// The sidebar's second column: the header stays put while the list scrolls.
export function RecentChats({
  headerControls,
  headerLeading,
  belowTitlebar = false,
}: RecentChatsProps) {
  const { t } = useTranslation("common");
  const navigate = useNavigate();
  const location = useLocation();
  // The New chat row shows its keyboard shortcut only where there is a keyboard.
  const wideWindow = useDesktop();
  const coarsePointer = useCoarsePointer();
  // The header's rows shrink to 28px only where its buttons are 28px too: at
  // the large scale they are 44px, and keep the 40px rows they always had.
  const uiScale = useUiScale();
  const compactHeader = !belowTitlebar && uiScale !== "large";
  const [scope, setScope] = useState<SessionScope>(() => readScope());
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => readStatusFilter());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() =>
    readStringSetFromStorage(COLLAPSED_GROUPS_STORAGE_KEY),
  );
  const [visibleGroupCounts, setVisibleGroupCounts] = useState<Record<string, number>>({});
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const {
    sessions: cachedSessions,
    isError,
    refetch,
    update: updateSessions,
    // Its status stream runs only while it shows, so coming back to Chat reads
    // the list again. A chat switch keeps it mounted.
  } = useChatSessions(statusFilter, scope, { refetchOnShow: true });
  // Cached rows show at once and a failed refetch keeps them, so the skeleton
  // is only for a list that has never loaded.
  const phase: LoadPhase = isError ? "error" : cachedSessions ? "ready" : "loading";

  // The newest running state the status stream has reported per chat, applied
  // over every list response: one can be older than an event that arrived
  // while it was in flight. Per mount, since events stop while unmounted; the
  // remount's refetch reconciles whatever was missed.
  const liveRunning = useRef(new Map<string, boolean>());
  const sessions = useMemo(
    () =>
      (cachedSessions ?? [])
        // Concierge chats have their own rows above; every other chat,
        // task chats included, sits under its project.
        .filter((s) => chatKind(s) !== "topic")
        .map((s) => withLiveRunning(s, liveRunning.current)),
    [cachedSessions],
  );
  const { chatId: conciergeChatId, loading: conciergeLoading } = useConciergeChat();
  const conciergeChats = useConciergeChats();
  // Without a Concierge there is nothing to switch to: the list is the
  // ordinary chats alone.
  const hasConcierge = conciergeChatId !== null;
  // Refetches the chat list and the Concierge's list together.
  const refreshTopicChats = useRefreshTopicChats();
  // The chat list's topic chats, archived ones included, for whether a
  // remembered Concierge chat still exists.
  const conciergeTopicSessions = useMemo(
    () => (cachedSessions ?? []).filter((s) => chatKind(s, conciergeChatId) === "topic"),
    [cachedSessions, conciergeChatId],
  );
  const routeSessionId = activeSessionFromPath(location.pathname, conciergeChatId);
  const storedMode = useStoredChatListMode();
  const lastOrdinaryChatId = useLastOrdinaryChatId();
  const lastOrdinaryChatExists = useChatSessionMayExist(lastOrdinaryChatId);
  const lastConciergeChatId = useLastConciergeChatId();
  // The switch opens a chat of the mode it picks, and the open chat sets the
  // mode: the last Concierge chat opened, else the main chat; the last ordinary
  // chat, else a blank one. Choosing the mode already showing does nothing.
  // The remembered Concierge chat is only a hint: one no list holds any more
  // (deleted elsewhere) opens the main chat. On a phone the list is a screen
  // over the chat, so the switch only changes the list there.
  const switchMode = (next: ChatListMode) => {
    if (next === mode) return;
    writeChatListMode(next);
    if (!wideWindow) return;
    const rememberedExists =
      lastConciergeChatId !== null &&
      (conciergeChats.some((chat) => chat.id === lastConciergeChatId) ||
        sessions.some((session) => session.id === lastConciergeChatId) ||
        conciergeTopicSessions.some((session) => session.id === lastConciergeChatId));
    navigate(
      next === "concierge"
        ? rememberedExists
          ? chatPath(lastConciergeChatId, conciergeChatId)
          : MAIN_CHAT_PATH
        : railChatHref("chat", lastOrdinaryChatId, lastOrdinaryChatExists),
    );
  };
  // While the Concierge is still being asked, the list shows as if it is
  // there: it is open to everyone, so no chat is the rare answer. The switch
  // shows only on a Rome whose layout offers both modes, so it waits for the
  // layout rather than flashing on a Rome that has Agent only.
  const layout = useChatListLayout();
  const conciergeAvailable = hasConcierge || conciergeLoading;
  const showSwitcher = conciergeAvailable && layout === "chat_and_agent";
  const mode = chatListModeOf({ layout, conciergeAvailable, stored: storedMode });
  // The title stands in for the switch: "Chats" without a Concierge, and the
  // agent's name on a Rome with Agent only, whose one list is the agent's.
  const conciergeName = useConciergeName();
  const title = !conciergeAvailable
    ? t("recentChats.title")
    : layout === "agent_only"
      ? conciergeName
      : null;
  // The router renders a navigation as a transition, so the location stays
  // on the old chat until the new one has rendered, which takes a moment
  // when the old one is long. The row a click opens is marked at once, as an
  // urgent update, and gives way when the location arrives.
  const [openingSessionId, setOpeningSessionId] = useState<string | null>(null);
  useEffect(() => setOpeningSessionId(null), [routeSessionId]);
  const activeSessionId = openingSessionId ?? routeSessionId;
  // The Concierge entry recounts unread on a new main chat message while it
  // shows. In Chat mode it does not, and the switch's dot needs the same count
  // from the Concierge's chats alone.
  const queryClient = useQueryClient();
  const topicStatus = mode === "concierge" ? statusFilter : "active";
  const topicScope = mode === "concierge" ? scope : "mine";
  const scopedTopics = useTopicChats(topicStatus, topicScope);
  const recountConciergeChats = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
  }, [queryClient]);
  // A read in the open Concierge chat recounts here too. In Concierge mode the
  // section's own listener does.
  useSessionsChanged(() => {
    if (hasConcierge && mode === "chat") recountConciergeChats();
  });
  useLiveEvents(
    chatSessionTopic(conciergeChatId ?? ""),
    { message_insert: { schema: z.unknown(), fn: recountConciergeChats } },
    { enabled: hasConcierge && mode === "chat", onReconnect: recountConciergeChats },
  );
  // The chat on screen reads what arrives, so its unread count is stale. A task
  // chat is Concierge's too, and one that waits for the guardian needs a look.
  const conciergeUnread =
    conciergeChats.some((chat) => chat.unread > 0 && chat.id !== activeSessionId) ||
    sessions.some(
      (s) =>
        chatKind(s, conciergeChatId) === "task" &&
        chatRowStatus(s, s.id === activeSessionId) === "waiting",
    );
  const chatReplying = sessions.some(
    (s) => s.running && isProjectChat(chatKind(s, conciergeChatId)),
  );
  const markOpening = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const link = (event.target as Element).closest("a[href]");
      if (!link || link.getAttribute("target")) return;
      const opened = activeSessionFromPath(
        new URL(link.getAttribute("href") ?? "", window.location.origin).pathname,
        conciergeChatId,
      );
      // A click back on the chat already open cancels a mark still waiting.
      if (opened) setOpeningSessionId(opened === routeSessionId ? null : opened);
    },
    [conciergeChatId, routeSessionId],
  );

  // A chat that starts running before the list has it, such as a task chat
  // Concierge just started, would show only when its first turn ends. The
  // list is asked again once per such chat. A chat that is still not in it
  // after that, such as one on another filter or page, is remembered, so its
  // running state never asks again.
  const listedIds = useRef(new Set<string>());
  listedIds.current = new Set([
    ...(cachedSessions ?? []).map((s) => s.id),
    ...scopedTopics.map((chat) => chat.id),
  ]);
  const refetchedFor = useRef(new Set<string>());
  const absentAfterRefetch = useRef(new Set<string>());
  const refetchForUnknown = (sessionId: string) => {
    if (
      listedIds.current.has(sessionId) ||
      refetchedFor.current.has(sessionId) ||
      absentAfterRefetch.current.has(sessionId)
    ) {
      return;
    }
    refetchedFor.current.add(sessionId);
    const scopedRefresh =
      mode === "concierge" && scope === "all"
        ? queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY })
        : Promise.resolve();
    void Promise.all([refetch(), scopedRefresh])
      .then(([result]) => {
        const scoped = queryClient.getQueryData<{ chats: Array<{ id: string }> }>(
          conciergeChatsQueryKey(topicStatus, topicScope),
        );
        if (
          !result.data?.some((s) => s.id === sessionId) &&
          !scoped?.chats.some((chat) => chat.id === sessionId)
        ) {
          absentAfterRefetch.current.add(sessionId);
        }
      })
      .finally(() => refetchedFor.current.delete(sessionId));
  };

  // A turn's end changes its chat's row only: unread, lastTurnFailed and the
  // rest are read for that chat alone. A topic chat's end also recounts the
  // Concierge's list, which holds its unread count and name. So does the main
  // chat's in Concierge mode, where a topic chat it started or renamed shows
  // only from that list; Chat mode recounts on its messages. No other chat is
  // in that list. A chat no list holds yet may be a topic chat, so it reads
  // both lists, unless a refetch already showed this tab's lists do not hold it.
  const settleChat = (sessionId: string) => {
    const held = findCachedChatSession(queryClient, sessionId);
    if (!held && !listedIds.current.has(sessionId) && absentAfterRefetch.current.has(sessionId))
      return;
    const kind = held
      ? chatKind(held, conciergeChatId)
      : conciergeChats.some((chat) => chat.id === sessionId && chat.main)
        ? "main"
        : "topic";
    if (kind === "topic" || (kind === "main" && mode === "concierge")) recountConciergeChats();
    void refreshChatSessionRow(queryClient, sessionId);
  };

  // Live running state. A stop reads its chat's row again, and a reconnect
  // refetches whatever changed meanwhile.
  useLiveEvents(
    chatStatusTopic,
    {
      session_running: {
        schema: sessionRunningSchema,
        fn: ({ sessionId, running }) => {
          liveRunning.current.set(sessionId, running);
          updateSessions((prev) =>
            prev.map((s) => (s.id === sessionId ? withLiveRunning(s, liveRunning.current) : s)),
          );
          if (!running) settleChat(sessionId);
          else refetchForUnknown(sessionId);
        },
      },
    },
    {
      // Events missed while disconnected are gone, so start over from the list
      // and the snapshot the new connection sends.
      onReconnect: () => {
        liveRunning.current.clear();
        refreshTopicChats();
      },
    },
  );

  useEffect(() => {
    writeStored(STATUS_FILTER_STORAGE_KEY, statusFilter);
  }, [statusFilter]);

  useEffect(() => {
    writeStoredJson(COLLAPSED_GROUPS_STORAGE_KEY, Array.from(collapsedGroups));
  }, [collapsedGroups]);

  useEffect(() => {
    writeStored(SCOPE_STORAGE_KEY, scope);
  }, [scope]);

  // Projects mark their location only once some chat lives on a device;
  // until then the list stays as it was.
  const hasDeviceFolders = useMemo(
    () => sessions.some((session) => Boolean(session.deviceFolder)),
    [sessions],
  );

  const sortedSessions = useMemo(
    () => [...sessions].sort((a, b) => sessionActivityTime(b) - sessionActivityTime(a)),
    [sessions],
  );

  // Task chats are no chat of the list: they open from the Tasks view and from
  // the links in a Concierge chat. With no Concierge they stay under their
  // project, as before.
  const projectSessions = useMemo(
    () =>
      hasConcierge
        ? sortedSessions.filter((s) => chatKind(s, conciergeChatId) !== "task")
        : sortedSessions,
    [hasConcierge, sortedSessions, conciergeChatId],
  );
  // An open task chat marks the Concierge chat it reports to, which holds it.
  const openTaskChatId = sessions.some(
    (s) => s.id === activeSessionId && chatKind(s, conciergeChatId) === "task",
  )
    ? activeSessionId
    : null;
  const { data: openTaskChat } = useQuery({
    queryKey: ["task-chat-reports-to", openTaskChatId],
    enabled: openTaskChatId !== null && hasConcierge,
    queryFn: () => getSession(openTaskChatId ?? ""),
    staleTime: 60_000,
  });
  const markedConciergeChatId = openTaskChat?.taskOf?.conciergeChatId ?? activeSessionId;

  const projectGroups = useMemo<SessionGroup[]>(() => {
    const buckets = new Map<
      string,
      {
        label: string;
        items: ChatSession[];
        projectPath: string;
        deviceFolder?: SessionGroup["deviceFolder"];
      }
    >();
    for (const session of projectSessions) {
      const folder = session.deviceFolder;
      if (folder) {
        const rawKey = deviceFolderKey(folder);
        const bucket = buckets.get(rawKey) ?? {
          label: deviceFolderName(folder.path),
          items: [],
          projectPath: "",
          deviceFolder: folder,
        };
        bucket.items.push(session);
        buckets.set(rawKey, bucket);
        continue;
      }
      const projectPath = projectPathForSession(session);
      const rawKey = projectPath || session.projectName || "";
      if (!rawKey) continue;
      const label = session.projectName || projectNameFromPath(projectPath);
      const bucket = buckets.get(rawKey) ?? {
        label,
        items: [],
        projectPath,
      };
      bucket.items.push(session);
      buckets.set(rawKey, bucket);
    }
    // The default project always has a row, chats or not, since its plus is
    // where a common chat usually starts.
    if (!buckets.has(DEFAULT_PROJECT_NAME)) {
      buckets.set(DEFAULT_PROJECT_NAME, {
        label: DEFAULT_PROJECT_NAME,
        items: [],
        projectPath: DEFAULT_PROJECT_NAME,
      });
    }
    return (
      Array.from(buckets.entries())
        .map(([rawKey, { label, items, projectPath, deviceFolder }]) => ({
          key: `project:${rawKey}`,
          label,
          items,
          latest: items[0] ? sessionActivityTime(items[0]) : 0,
          projectPath,
          deviceFolder,
        }))
        // The default project leads, whatever moved last.
        .sort(
          (a, b) =>
            Number(b.projectPath === DEFAULT_PROJECT_NAME) -
              Number(a.projectPath === DEFAULT_PROJECT_NAME) || b.latest - a.latest,
        )
    );
  }, [projectSessions]);

  const toggleGroup = useCallback((key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const loadMore = useCallback((key: string) => {
    setVisibleGroupCounts((prev) => ({
      ...prev,
      [key]: (prev[key] ?? PROJECT_DEFAULT_VISIBLE) + PROJECT_LOAD_MORE_COUNT,
    }));
  }, []);

  const archiveMutation = useArchiveSession();
  const setArchived = useCallback(
    async (id: string, archived: boolean) => {
      try {
        // PATCH + broadcast the sessions-changed event; the listener above
        // refetches so every view reconciles to server truth.
        await archiveMutation(id, archived);
      } catch {
        // Server unchanged — leave the list as-is and skip the optimistic flip.
        return;
      }
      updateSessions((prev) => {
        // Drop the row when it no longer matches the active filter (archiving
        // under "active", unarchiving under "archived"); otherwise reflect the
        // new flag in place (the "all" view). Archiving never forces navigation.
        if ((statusFilter === "active" && archived) || (statusFilter === "archived" && !archived)) {
          return prev.filter((s) => s.id !== id);
        }
        return prev.map((s) =>
          s.id === id ? { ...s, archivedAt: archived ? new Date().toISOString() : null } : s,
        );
      });
    },
    [archiveMutation, statusFilter, updateSessions],
  );

  const handleUnarchive = useCallback(
    async (id: string) => {
      await setArchived(id, false);
    },
    [setArchived],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      // An ordinary chat's row stays in Chat mode: the main chat's page would
      // switch the list to Concierge.
      const deleted = sessions.find((s) => s.id === id);
      const ordinary = deleted ? isProjectChat(chatKind(deleted, conciergeChatId)) : false;
      try {
        await deleteSession(id);
      } catch {
        // ignore — refetch anyway
      }
      updateSessions((prev) => prev.filter((s) => s.id !== id));
      emitSessionsChanged();
      if (activeSessionId === id) {
        navigate(ordinary ? "/chat" : MAIN_CHAT_PATH);
      }
    },
    [activeSessionId, conciergeChatId, navigate, sessions, updateSessions],
  );

  const rename = useRenameInPlace({
    onCommit: (id, name) => {
      updateSessions((prev) => prev.map((s) => (s.id === id ? { ...s, name } : s)));
      void renameSession(id, name)
        .catch(() => {
          // Server rejected/unchanged — the refetch below reconciles either way.
        })
        .then(emitSessionsChanged);
    },
  });

  const renderChatRow = (session: ChatSession, nested = false) => {
    const isActive = activeSessionId === session.id;
    // A chat under a project folder.
    const inGroup = nested;
    const status = chatRowStatus(session, isActive);
    const statusLabel = status ? t(`recentChats.rowStatus.${status}`) : null;
    const isEditing = rename.editingId === session.id;
    const beginRename = () => rename.start(session.id, session.name);
    const toggleArchive = session.archivedAt
      ? () => void handleUnarchive(session.id)
      : () => void setArchived(session.id, true);
    const shortcuts: Record<string, () => void> = {
      r: beginRename,
      a: toggleArchive,
    };
    return (
      <div
        key={session.id}
        data-chat-row
        className={`group relative flex h-[var(--row-h)] ${
          inGroup ? "ml-[var(--row-child-ml)]" : ""
        } items-center gap-1 rounded-12 text-ui font-normal transition min-h-[var(--control-min-h)] ${session.archivedAt ? "text-subtle-foreground" : "text-foreground"} ${
          isActive ? ACTIVE_CLASS : "hover:bg-surface-hover dark:hover:bg-surface"
        }`}
      >
        {/* The selected child's mark on the folder's guide line. */}
        {inGroup && isActive ? (
          <span
            aria-hidden
            data-tree-indicator
            className="pointer-events-none absolute inset-y-[var(--row-indicator-inset)] right-full mr-[var(--row-indicator-mr)] w-[3px] rounded-full bg-muted-foreground"
          />
        ) : null}
        {isEditing ? (
          <input
            {...rename.inputProps}
            type="text"
            maxLength={SESSION_NAME_MAX_LENGTH}
            aria-label={t("recentChats.renameLabel")}
            className={`my-1 h-[var(--control-h-sm)] min-w-0 flex-1 rounded-4 border border-foreground/20 bg-background px-1 py-1 text-ui text-foreground outline-none outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50 ${
              nested ? "ml-[var(--row-child-rename-ml)]" : "ml-2"
            }`}
          />
        ) : (
          <ChatRowLink id={session.id} name={session.name} nested={nested} />
        )}
        <span
          className={`relative ${inGroup ? "mr-[var(--row-px)]" : "mr-2"} flex h-4 w-4 shrink-0 items-center justify-center ${
            isEditing ? "hidden" : ""
          }`}
        >
          {status ? (
            <span
              className="flex transition-opacity group-hover:opacity-0"
              role="img"
              aria-label={statusLabel ?? undefined}
            >
              <ChatStatusGlyph status={status} />
            </span>
          ) : null}
          <DropdownMenu
            open={openMenuId === session.id}
            onOpenChange={(open) => setOpenMenuId(open ? session.id : null)}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("recentChats.chatActions")}
                title={t("recentChats.chatActions")}
                className="absolute inset-0 flex items-center justify-center rounded-4 p-1 text-subtle-foreground opacity-0 transition-opacity hover:text-foreground focus:outline-none focus-visible:opacity-100 group-hover:opacity-100"
              >
                <Ellipsis className="h-3 w-3" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="bottom"
              align="end"
              {...rename.menuContentProps}
              onKeyDown={(event) => {
                // Radix composes this ahead of its own typeahead and drops that
                // handler once the event is defaulted. Without the preventDefault
                // a bare letter only moves focus to the item it spells.
                if (event.ctrlKey || event.altKey || event.metaKey) return;
                const run = shortcuts[event.key.toLowerCase()];
                if (!run) return;
                event.preventDefault();
                run();
                setOpenMenuId(null);
              }}
            >
              <DropdownMenuItem aria-keyshortcuts="R" onSelect={beginRename}>
                <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.rename")}
                <DropdownMenuShortcut aria-hidden>R</DropdownMenuShortcut>
              </DropdownMenuItem>
              {session.archivedAt ? (
                <DropdownMenuItem aria-keyshortcuts="A" onSelect={toggleArchive}>
                  <ArchiveRestore className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {t("recentChats.unarchive")}
                  <DropdownMenuShortcut aria-hidden>A</DropdownMenuShortcut>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem aria-keyshortcuts="A" onSelect={toggleArchive}>
                  <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {t("recentChats.archive")}
                  <DropdownMenuShortcut aria-hidden>A</DropdownMenuShortcut>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setPendingDeleteId(session.id)}
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.delete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
    );
  };

  const renderProjectGroup = ({ key, label, items, projectPath, deviceFolder }: SessionGroup) => {
    // An empty group is just its row: nothing to expand or collapse.
    const empty = items.length === 0;
    const collapsed = empty || collapsedGroups.has(key);
    const visibleCount = visibleGroupCounts[key] ?? PROJECT_DEFAULT_VISIBLE;
    const visibleItems = items.slice(0, visibleCount);
    const remainingCount = Math.max(items.length - visibleCount, 0);
    const projectLabel = (
      <>
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-subtle-foreground"
          aria-hidden
        >
          {collapsed ? (
            <Folder className="size-4 shrink-0" />
          ) : (
            <FolderOpen className="size-4 shrink-0" />
          )}
        </span>
        <span className="truncate">{label}</span>
        {/* Where the group works: another computer, or Rome Cloud once any
            chat lives on a device. Only the icon opens the tooltip: on the
            whole row it would cover the row's new chat button. */}
        {deviceFolder ? (
          <Tooltip disableHoverableContent>
            <TooltipTrigger asChild>
              <span
                data-location-icon="device"
                className="-ml-1 flex shrink-0 text-subtle-foreground"
              >
                <Laptop className="h-3.5 w-3.5" aria-hidden />
              </span>
            </TooltipTrigger>
            <TooltipContent side="right">
              <span className="flex flex-col">
                <span className="whitespace-nowrap">{deviceFolder.deviceName}</span>
                <span className="text-background/70">
                  {/* A long path wraps only between its segments. */}
                  {pathSegments(deviceFolder.path).map((segment) => (
                    <span key={segment.key}>
                      {segment.text}
                      <wbr />
                    </span>
                  ))}
                </span>
              </span>
            </TooltipContent>
          </Tooltip>
        ) : hasDeviceFolders ? (
          <Tooltip disableHoverableContent>
            <TooltipTrigger asChild>
              <span
                data-location-icon="rome"
                className="-ml-1 flex shrink-0 text-subtle-foreground"
              >
                <Cloud className="h-3.5 w-3.5" aria-hidden />
              </span>
            </TooltipTrigger>
            <TooltipContent side="right">{t("recentChats.romeCloud")}</TooltipContent>
          </Tooltip>
        ) : null}
      </>
    );
    const groupButton = (
      <button
        type="button"
        onClick={empty ? undefined : () => toggleGroup(key)}
        aria-expanded={empty ? undefined : !collapsed}
        aria-label={
          deviceFolder
            ? t("recentChats.folderOnDevice", { folder: label, device: deviceFolder.deviceName })
            : undefined
        }
        title={deviceFolder ? undefined : label}
        className="flex h-full min-w-0 flex-1 items-center gap-[var(--row-icon-gap)] rounded-12 border border-transparent pl-[var(--row-link-px)] pr-1 text-left outline-none outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50"
      >
        {projectLabel}
      </button>
    );
    return (
      <div key={key} data-project-group={key}>
        <div className="group/project flex h-[var(--row-h)] items-center min-h-[var(--control-min-h)] gap-1 rounded-12 text-ui font-normal text-foreground transition hover:bg-surface-hover dark:hover:bg-surface">
          {groupButton}
          {deviceFolder ? (
            <button
              type="button"
              onClick={() =>
                navigate("/chat", {
                  state: {
                    deviceFolder: {
                      deviceId: deviceFolder.deviceId,
                      deviceName: deviceFolder.deviceName,
                      path: deviceFolder.path,
                      home: null,
                    },
                  },
                })
              }
              aria-label={t("recentChats.newChatInFolder")}
              title={t("recentChats.newChatInFolder")}
              className="touch-show mr-[var(--row-trail-mr)] shrink-0 rounded-4 p-1 text-subtle-foreground opacity-0 transition-opacity hover:text-foreground focus:outline-none focus-visible:opacity-100 group-hover/project:opacity-100"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
            </button>
          ) : null}
          {projectPath ? (
            <button
              type="button"
              onClick={() =>
                navigate("/chat", {
                  state: { projectPath },
                })
              }
              aria-label={t("recentChats.newChatInProject")}
              title={t("recentChats.newChatInProject")}
              className="touch-show mr-[var(--row-trail-mr)] shrink-0 rounded-4 p-1 text-subtle-foreground opacity-0 transition-opacity hover:text-foreground focus:outline-none focus-visible:opacity-100 group-hover/project:opacity-100"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
        {collapsed ? null : (
          <>
            {/* A guide line down the folder icon's centre ties the chats to it. */}
            <div className="relative mt-[var(--row-gap)] flex flex-col gap-[var(--row-gap)]">
              <span
                aria-hidden
                data-tree-guide
                className="pointer-events-none absolute inset-y-0 left-[calc(var(--row-px)+0.5rem)] w-px bg-border"
              />
              {visibleItems.map((session) => renderChatRow(session, true))}
            </div>
            {remainingCount > 0 ? (
              <button
                type="button"
                onClick={() => loadMore(key)}
                className="ml-[var(--row-load-ml)] rounded-4 border border-transparent py-1 pr-1 text-left text-aux min-h-[var(--control-min-h)] text-subtle-foreground transition outline-none hover:text-foreground outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50"
              >
                {t("recentChats.loadMore", { count: remainingCount })}
              </button>
            ) : null}
          </>
        )}
      </div>
    );
  };

  return (
    // skipDelayDuration 0 makes every row wait out the delay on its own:
    // Radix's default grace window would otherwise pop each name instantly
    // once one has opened, strobing the list as the pointer runs down it.
    <TooltipProvider delayDuration={300} skipDelayDuration={0}>
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Centred 28px from the top, the line the rail's logo and a chat's
            header sit on too. A compact header's 28px rows end 6px above
            New topic: the list moves up under the header's empty foot. */}
        <div
          className={`flex shrink-0 items-center justify-between pl-[var(--row-px-sm)] pr-3 ${belowTitlebar ? "pt-2 pb-3" : compactHeader ? "-mb-2 h-14" : "h-14"}`}
        >
          <div className={`flex min-w-0 items-center gap-1 ${compactHeader ? "h-7" : "h-10"}`}>
            {headerLeading}
            {showSwitcher ? (
              <ChatModeSwitch
                mode={mode}
                onChange={switchMode}
                conciergeUnread={conciergeUnread}
                chatReplying={chatReplying}
              />
            ) : title ? (
              // Indented like a row's icon, so the title lines up with the
              // icons below it.
              <span
                className={`truncate text-section text-foreground ${headerLeading ? "" : "pl-3"}`}
              >
                {title}
              </span>
            ) : null}
          </div>
          <div className={`flex shrink-0 items-center gap-1 ${compactHeader ? "h-7" : "h-10"}`}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  size="sm"
                  label={t("recentChats.settings")}
                  icon={<Ellipsis aria-hidden />}
                  className="text-subtle-foreground hover:text-foreground"
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="bottom" align="end" className="min-w-[180px]">
                {[
                  { value: "all" as const, label: t("recentChats.allChats") },
                  { value: "mine" as const, label: t("recentChats.myChats") },
                ].map(({ value, label }) => (
                  <DropdownMenuItem
                    key={value}
                    onSelect={() => setScope(value)}
                    className={
                      scope === value ? "text-ui text-foreground" : "text-ui text-foreground/85"
                    }
                  >
                    <span>{label}</span>
                    {scope === value ? (
                      <Check className="ml-auto h-3.5 w-3.5 text-subtle-foreground" aria-hidden />
                    ) : null}
                  </DropdownMenuItem>
                ))}
                <div className="px-2 pb-1 pt-2 text-aux text-subtle-foreground">
                  {t("recentChats.status")}
                </div>
                {[
                  { value: "all" as const, label: t("recentChats.statusAll") },
                  { value: "active" as const, label: t("recentChats.statusActive") },
                  { value: "archived" as const, label: t("recentChats.statusArchived") },
                ].map(({ value, label }) => {
                  const selected = statusFilter === value;
                  return (
                    <DropdownMenuItem
                      key={value}
                      onSelect={() => setStatusFilter(value)}
                      className={
                        selected ? "text-ui text-foreground" : "text-ui text-foreground/85"
                      }
                    >
                      <span>{label}</span>
                      {selected ? (
                        <Check className="ml-auto h-3.5 w-3.5 text-subtle-foreground" aria-hidden />
                      ) : null}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            {headerControls}
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          <ScrollArea
            className="min-h-0 flex-1"
            viewportClassName={`px-2 pb-3 ${compactHeader ? "pt-0" : "pt-2"}`}
            viewportProps={{ onClickCapture: markOpening }}
          >
            <NewChatRow
              kind={mode === "concierge" ? "topic" : "chat"}
              label={t(mode === "concierge" ? "recentChats.newTopic" : "recentChats.newChat")}
              shortcut={wideWindow && !coarsePointer ? newChatShortcutForPlatform() : null}
            />
            {mode === "concierge" ? (
              // Nothing until the chat's id arrives, rather than the project list flashing.
              conciergeChatId ? (
                <ConciergeChats
                  mainChatId={conciergeChatId}
                  activeSessionId={markedConciergeChatId}
                  statusFilter={statusFilter}
                  scope={scope}
                />
              ) : null
            ) : (
              <section aria-labelledby="recent-chats-projects-heading" data-projects-section>
                <h2
                  id="recent-chats-projects-heading"
                  className="mb-[var(--row-gap)] flex h-[var(--row-h)] items-end px-[var(--row-px)] pb-1 text-aux text-subtle-foreground"
                >
                  {t("recentChats.sectionProjects")}
                </h2>
                {phase === "loading" ? (
                  <div className="space-y-1 px-2 py-2" aria-hidden>
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-4/5" />
                    <Skeleton className="h-8 w-3/5" />
                  </div>
                ) : (
                  <div className="flex flex-col gap-[var(--row-gap)]">
                    {projectGroups.map(renderProjectGroup)}
                    {/* Only with nothing to show: a refetch that fails while the
                    list already has rows keeps the rows rather than blanking them. */}
                    {phase === "error" && sessions.length === 0 ? (
                      <div className="px-3 py-8 text-center" role="alert">
                        <p className="text-aux text-subtle-foreground">
                          {t("recentChats.searchLoadError")}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="mt-3"
                          onClick={() => void refetch()}
                        >
                          {t("recentChats.searchRetry")}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            )}
          </ScrollArea>
          {/* Only on a Rome that has a Concierge to switch to. Upgrading moves
          the list to Agent, as the switch does. */}
          {hasConcierge && layout === "chat_and_agent" ? (
            <AgentOnlyPrompt onUpgraded={() => switchMode("concierge")} />
          ) : null}
        </div>
        <RomeConfirmDialog
          open={pendingDeleteId !== null}
          destructive
          title={t("recentChats.delete")}
          description={t("recentChats.deleteConfirm")}
          confirmLabel={t("recentChats.delete")}
          onCancel={() => setPendingDeleteId(null)}
          onConfirm={() => {
            const id = pendingDeleteId;
            setPendingDeleteId(null);
            if (id) void handleDelete(id);
          }}
        />
      </div>
    </TooltipProvider>
  );
}
