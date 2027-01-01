import { openCodeCandidate } from "@rome/api-types/models";
import { MAX_MESSAGE_UPLOAD_BYTES } from "@rome/api-types/uploads";
import { useQueryClient } from "@tanstack/react-query";
import type { ConciergeChatConnection } from "@rome/api-types/concierge";
import { ServiceMark } from "@/components/brand-icons/connector-icon";
import { ConnectionChatContext, platformName } from "@/lib/connection-chat";
import { markChatSessionReadInCache } from "@/hooks/use-chat-sessions";
import {
  CONCIERGE_CHAT_ID,
  markConciergeChatReadInCache,
  refreshTopicChats,
} from "@/hooks/use-concierge";
import {
  cardKey,
  chatCardSettledSchema,
  type LiveTaskCards,
  LiveTaskCardsProvider,
} from "./entries/live-task-cards";
import type { DraftDeviceFolder } from "@/lib/device-folder";
import { createPortal, flushSync } from "react-dom";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useLocation, useNavigate } from "react-router-dom";
import {
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  Cpu,
  Files,
  FolderOpen,
  ListChecks,
  MessagesSquare,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Share2,
  Trash2,
} from "lucide-react";
import { z } from "zod";
import type { MessageWritingEvent, PromptSuggestionEvent } from "@rome/api-types/concierge";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { SlotContent, SlotOutlet } from "@/components/slot";
import "react-medium-image-zoom/dist/styles.css";
import { cn } from "@/lib/utils";
import { FetchJsonError } from "@/lib/fetch-json";
import { allowsVerticalScroll } from "@/lib/scroll-container";
import { usePresentationMode } from "@/lib/presentation-mode";
import { extractFilesFromDataTransfer } from "@/lib/clipboard-files";
import { useFileDropArea } from "@/hooks/use-file-drop-area";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { TraceDrawer, type TraceDrawerTarget } from "@/components/agent-trace/TraceDrawer";
import { modelDisplayName } from "@/lib/model-display";
import { senderFromIdentity } from "@/components/chat/SenderAvatar";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { PinnedModelHint, pinnedHintText } from "@/components/chat/PinnedModelHint";
import { useSessionIdentity } from "@/components/chat/use-session-identity";
import { TaskChatContext } from "@/components/chat/task-chat";
import { TaskLinksScope } from "@/components/chat/task-link/task-links";
import {
  prettyAgentName,
  mainAgentDisplayName as resolveMainAgentDisplayName,
} from "@/lib/agent-name";
import { artifactLocalName } from "@/lib/artifact-name";
import {
  buildChatView,
  buildRows,
  currentReplyMessages,
  isAwaitingApproval,
  isAwaitingGuardian,
  isLockedByCard,
  isLastTurnFailed,
  type AgentIdentity,
} from "@/components/chat/chat-view";
import { ShareBar } from "@/components/chat/ShareBar";
import { ChatEdgeBlur } from "@/components/chat/ChatEdgeBlur";
import { ChatFloorCover } from "@/components/chat/ChatFloorCover";
import {
  MessageSharingContext,
  type SharedMessageTurn,
} from "@/components/chat/ShareMessageButton";
import { useWorkspaceEventBus } from "@/pages/free/workspace-event-bus";
import { useFreeCells } from "@/pages/free/use-free-cells";
import { useToolTrace } from "@/pages/free/tool-trace";
import type {
  TraceSegment,
  TraceSnapshot,
  TraceSubagentSummary,
  TraceSummary,
} from "@rome/api-types/trace-segments";
import { useStableMap } from "@/hooks/use-stable-map";
import { HOLD_STICK_EVENT, useStickToBottom } from "@/hooks/use-stick-to-bottom";
import { waitingTaskCardMessages } from "@/components/chat/waiting-task-cards";
import { ChatPendingCardJump, ConciergeCardJump } from "@/components/chat/ChatPendingCardJump";
import {
  CHAT_PAGE_SIZE,
  CONCIERGE_PAGE_SIZE,
  useOlderMessages,
} from "@/components/chat/use-older-messages";
import {
  cacheChatMessages,
  forgetCachedChatMessages,
  readCachedChatMessages,
} from "@/components/chat/chat-message-cache";
import { ChatTimelineRail } from "@/components/chat/ChatTimelineRail";
import {
  ReplyDraftProvider,
  commentFormField,
  commentParts,
  replyFormFields,
  useReplyDraftState,
} from "@/components/chat/reply/reply-draft";
import { ChainFocusLayer } from "@/components/chat/reply/ChainFocusLayer";
import { AskRomeSelection } from "@/components/chat/reply/AskRomeSelection";
import { uploadsTooLarge } from "@/components/chat/composer/use-pending-attachments";
import { attachPictures } from "@/components/chat/reply/picture-quote";
import { FileAskRomeContext, type FileAskRomeTarget } from "@/components/file-ask-rome";
import {
  ASK_ROME_COMMENT_EVENT,
  type AskRomeComment,
  foldSourcedComments,
} from "@/components/chat/reply/comment-sources";
import { useChainFocus } from "@/components/chat/reply/use-chain-focus";
import { findMessageAnchor, lastTextMessage, targetOf } from "@/components/chat/reply/reply-source";
import { searchJumpOf, withoutSearchJump } from "@/lib/chat-search-jump";
import { PinnedMessageTab } from "@/components/chat/pin/PinnedMessageTab";
import {
  PinnedMessagesProvider,
  usePinnedMessagesState,
} from "@/components/chat/pin/pinned-messages";
import { LANDING_MS, playLanding } from "@/components/chat/reply/thread-anchor";
import { buildTimelineQuestions } from "@/components/chat/chat-timeline";
import { runningTurnIdOf, useStreamingSessions } from "@/hooks/use-streaming-sessions";
import { useChatTabStatus } from "@/hooks/use-tab-status";
import {
  type WidgetHost,
  READ_ONLY_WIDGET_HOST,
  WidgetHostContext,
} from "@/components/chat/entries/widget-ui/turn-fields";
import { chatSessionTopic, useLiveEvents } from "@/hooks/use-live-events";
import { renderFlatEntries, renderSingleEntry } from "@/components/chat/entries";
import { loadWidgetCards } from "@/components/chat/entries/widget-ui/WidgetCard";
import { MessageList, type BlockActions, type ChatVariant } from "@/components/chat/MessageList";
import {
  ChatComposer,
  type ChatComposerHandle,
  type ChatComposerSendControls,
  type ChatComposerSnapshot,
} from "@/components/chat/ChatComposer";
import { ConciergeComposer } from "@/components/chat/composer/ConciergeComposer";
import { VoiceHeardBubble } from "@/components/chat/VoiceHeardBubble";
import { VoiceSpokenBubble } from "@/components/chat/VoiceSpokenBubble";
import { useSpokenReply } from "@/components/chat/use-spoken-reply";
import { endCall, useVoiceCallSelect } from "@/lib/voice-conversation/call";
import { useVoiceConversationOffered } from "@/components/chat/composer/use-voice-conversation";
import type { ConversationStopReason } from "@/lib/voice-conversation/conversation";
import {
  type LiveMessageStatuses,
  LiveMessageStatusesProvider,
  type LiveReactions,
  LiveReactionsProvider,
  messageReactionSchema,
  messageStatusSchema,
} from "@/components/chat/reaction";
import { ConciergeUnreadPill } from "@/components/chat/ConciergeUnreadPill";
import {
  summarizeUnread,
  type UnreadAtOpen,
  useUnreadAtOpen,
} from "@/components/chat/concierge-unread";
import { ConciergeEmptyState } from "@/components/chat/ConciergeEmptyState";
import { onConciergeJump } from "@/components/concierge/concierge-jump";
import {
  CONCIERGE_LEADING_SLOT,
  CONCIERGE_TITLEBAR_SLOT,
  BackToConciergeChat,
  ConciergeHeaderStatus,
  FLOATING_SURFACE,
} from "@/components/concierge/ConciergeHeaderStatus";
import {
  ChatHeaderActions,
  type HeaderMenu,
  type HeaderMenuItem,
} from "@/components/concierge/ChatHeaderActions";
import { useAppsList } from "@/hooks/use-apps";
import { appDisplayName } from "@/lib/app-display-name";
import { RomeInputDialog } from "@/components/rome-input-dialog";
import { WorkspaceStoreContext } from "@/pages/free/workspace-store";
import { useChatTaskList } from "@/components/concierge/TaskList";
import { useTaskList } from "@/components/concierge/TaskListPane";
import { useOutputsPane } from "./outputs/OutputsPane";
import {
  chatOutputsKey,
  chatOutputsQuery,
  OutputLinksContext,
  type OutputLinks,
  outputOfLink,
} from "./outputs/chat-outputs";
import { useTopicChatArchive } from "@/components/concierge/TopicChatArchiveDialog";
import { TopicChatDeleteDialog } from "@/components/concierge/TopicChatDeleteDialog";
import { foldersStored, queueSave } from "@/components/concierge/chat-settings-saves";
import { ConciergeQuickBar } from "@/components/concierge/quick-bar/ConciergeQuickBar";
import { refreshChatSettings } from "@/components/concierge/quick-bar/use-working-folders";
import { useTaskChatInPane, useToolTasks } from "@/pages/free/tool-tasks";
import { useConciergeActivity } from "@/components/concierge/use-concierge-activity";
import { type TurnPollOutcome, useTurnPoll } from "@/components/chat/use-turn-poll";
import type {
  AgentMention,
  ChatErrorCode,
  ChatErrorNotice,
  ChatErrorProvider,
  ChatErrorReason,
  ChatMessage,
  ChatSession,
  CreateTurnResponse,
  DoneEventData,
} from "@/lib/chat-types";
import { buildOptimisticUserText, isReasoningEffort } from "@/lib/chat-helpers";
import { isUpgradeUnderWay } from "@/lib/upgrade-under-way";
import {
  parseSSEEvents,
  STREAM_STALL_TIMEOUT_MS,
  TURN_RESUME_BASE_DELAY_MS,
  TURN_RESUME_MAX_DELAY_MS,
} from "@/lib/chat-sse";
import {
  mergeChatMessage,
  mergeLiveMessage,
  mergeLatestMessagePage,
  startsNewHistory,
} from "@/lib/chat-message-merge";
import {
  ChatApiError,
  createSession,
  deleteSession,
  interruptTurn,
  isUnreachableStatus,
  listChatAgents,
  listSessionMessagePage,
  listSessionTurns,
  markSessionRead as apiMarkSessionRead,
  openTurnStream,
  plainErrorText,
  postSessionTurn,
  postSessionTurnJson,
  type PostTurnResult,
  pinSession,
  renameSession,
  updateChatSettings,
  updateSessionModel,
} from "@/lib/chat-api";
import { emitChatReconnected, emitSessionsChanged, useArchiveSession } from "@/lib/session-events";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import {
  snapshotWorkspaceForSend,
  type WorkspaceContextSnapshot,
  useWorkspaceContextRegistry,
} from "@/pages/free/workspace-context";
import { applyAgentPlacement, showAppIfSessionActive } from "@/pages/free/use-free-cells";
import { randomUUID } from "@/lib/random-uuid";
import { DEFAULT_LARGE_MODEL_SELECTION, DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";

// Leave a jumped-to question clear of the top edge — flush against it reads
// as cut off.
const TIMELINE_JUMP_OFFSET_PX = 24;
/** How many older pages a jump to a Concierge message loads before it gives up. */
const MAX_JUMP_PAGES = 20;
/** How many older pages a click on a quote loads before it gives up. */
const QUOTE_JUMP_PAGES = 10;

// Chat Component

// After an interrupt is accepted, a healthy stream delivers `done` almost
// immediately. If the local streaming entry survives this grace period the
// stream is dead — force-release it so Stop visibly takes effect on the tap
// that requested it instead of after the next message send.
const STOP_FORCE_RELEASE_GRACE_MS = 2_500;

const agentPlanSchema = z.object({
  explanation: z.string().optional(),
  steps: z.array(
    z.object({
      id: z.string().optional(),
      text: z.string(),
      activeText: z.string().optional(),
      status: z.enum(["pending", "in_progress", "completed"]),
    }),
  ),
});

const traceSummarySchema: z.ZodType<TraceSummary> = z.lazy(() =>
  z.object({
    distinctApps: z.array(z.object({ id: z.string(), name: z.string(), iconUrl: z.string() })),
    totalSteps: z.number(),
    subagents: z
      .array(
        z.object({
          toolUseId: z.string(),
          agentName: z.string(),
          sessionId: z.string(),
          turnId: z.string(),
          status: z.enum(["running", "completed", "failed", "cancelled"]),
          traceSummary: traceSummarySchema.optional(),
        }),
      )
      .optional(),
    totalDurationMs: z.number().optional(),
    turnStatus: z.enum(["completed", "interrupted", "error"]).optional(),
    invocationCounts: z.record(z.string(), z.number()),
    stoppedByUser: z.boolean().optional(),
    terminalError: z.string().optional(),
    // Any string, so a code a newer server adds still parses and reads as raw text.
    terminalErrorCode: z.custom<ChatErrorCode>((value) => typeof value === "string").optional(),
    terminalErrorProvider: z
      .custom<ChatErrorProvider>((value) => typeof value === "string")
      .optional(),
    terminalErrorReason: z.custom<ChatErrorReason>((value) => typeof value === "string").optional(),
    plan: agentPlanSchema.optional(),
    model: z.string().optional(),
  }),
);

const chatMessageSchema: z.ZodType<ChatMessage> = z.object({
  id: z.string(),
  sessionId: z.string(),
  turnId: z.string().nullable().optional(),
  role: z.enum(["user", "assistant", "trace", "notification"]),
  content: z.string(),
  createdAt: z.string(),
  traceSummary: traceSummarySchema.nullable().optional(),
  chatThreadId: z.string().nullable().optional(),
});

/** `message_insert`: a message, and whether the server rewrote it in place. */
const liveMessageSchema = chatMessageSchema.and(z.object({ rewritten: z.boolean().optional() }));

const sessionNameSchema = z.object({
  sessionId: z.string(),
  name: z.string(),
});

const sessionRunningSchema = z.object({ sessionId: z.string(), running: z.boolean() });

/** How the running turn shows the typing dots (`message_writing`). */
const messageWritingSchema: z.ZodType<MessageWritingEvent> = z.object({
  sessionId: z.string(),
  turnId: z.string(),
  mode: z.enum(["exact", "simulated"]),
  writing: z.boolean(),
});

/** What the user may well write next (`prompt_suggestion`). */
const promptSuggestionSchema: z.ZodType<PromptSuggestionEvent> = z.object({
  sessionId: z.string(),
  text: z.string().nullable(),
});

interface ChatSessionEventsProps {
  sessionId: string;
  /** A live message; `rewritten` when the server rewrote one in place. */
  onMessageInsert: (sessionId: string, message: ChatMessage, rewritten: boolean) => void;
  /** The Concierge changed the reaction on a guardian message of its chat. */
  onMessageReaction?: (event: z.infer<typeof messageReactionSchema>) => void;
  /** Rome changed the status on a guardian message of a Concierge chat. */
  onMessageStatus?: (event: z.infer<typeof messageStatusSchema>) => void;
  /** A question or approval a task card shows settled. */
  onChatCardSettled?: (event: z.infer<typeof chatCardSettledSchema>) => void;
  onSessionName: (sessionId: string, event: z.infer<typeof sessionNameSchema>) => void;
  onSessionRunning: (event: z.infer<typeof sessionRunningSchema>) => void;
  /** How the running turn shows the typing dots changed. */
  onMessageWriting?: (event: MessageWritingEvent) => void;
  onPromptSuggestion?: (event: PromptSuggestionEvent) => void;
  onReconnect: (sessionId: string) => void;
}

function ChatSessionEvents({
  sessionId,
  onMessageInsert,
  onMessageReaction,
  onMessageStatus,
  onChatCardSettled,
  onSessionName,
  onSessionRunning,
  onMessageWriting,
  onPromptSuggestion,
  onReconnect,
}: ChatSessionEventsProps) {
  useLiveEvents(
    chatSessionTopic(sessionId),
    {
      message_insert: {
        schema: liveMessageSchema,
        fn: ({ rewritten, ...message }) => onMessageInsert(sessionId, message, rewritten === true),
      },
      session_name: {
        schema: sessionNameSchema,
        fn: (event) => onSessionName(sessionId, event),
      },
      message_reaction: {
        schema: messageReactionSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onMessageReaction?.(event);
        },
      },
      message_status: {
        schema: messageStatusSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onMessageStatus?.(event);
        },
      },
      chat_card_settled: {
        schema: chatCardSettledSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onChatCardSettled?.(event);
        },
      },
      session_running: {
        schema: sessionRunningSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onSessionRunning(event);
        },
      },
      message_writing: {
        schema: messageWritingSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onMessageWriting?.(event);
        },
      },
      prompt_suggestion: {
        schema: promptSuggestionSchema,
        fn: (event) => {
          if (event.sessionId === sessionId) onPromptSuggestion?.(event);
        },
      },
    },
    {
      onReconnect: () => onReconnect(sessionId),
      onError: ({ readyState }) => {
        if (readyState === EventSource.CLOSED) onReconnect(sessionId);
      },
    },
  );
  return null;
}

function isModelResolutionErrorCode(code: DoneEventData["code"]): boolean {
  return (
    code === "model_provider_unavailable" ||
    code === "model_unavailable" ||
    code === "no_model_provider_available"
  );
}

export interface SessionMessage {
  sessionId: string;
  turnId: string | null;
  segment?: TraceSegment;
}

export interface ChatProps {
  /**
   * The session to open. Without one the chat is a draft: it shows
   * `emptyState`, and its first send creates a session that the same instance
   * then keeps, so the composer never remounts.
   */
  sessionId?: string | null;
  /** Guardian-chosen display name for the default main agent. */
  mainAgentDisplayName?: string;
  onSessionsChanged?: () => void;
  onSessionNotFound?: (sessionId: string) => void;
  /**
   * Asked before a missing session is reported to `onSessionNotFound`: resolve
   * true if the session exists now (it was being created), and the load tries
   * once more.
   */
  recoverMissingSession?: (sessionId: string) => Promise<boolean>;
  /**
   * Resolves with what the chat had unread, as the server counts it before
   * this chat marks itself read, or null when it has no read mark. Only a
   * Concierge chat needs it: the chat waits for the answer before its read
   * mark, and draws a divider where the unread messages start. Without it the
   * chat does neither.
   */
  loadUnreadAtOpen?: (chatId: string) => Promise<UnreadAtOpen | null>;
  onSessionMessage?: (message: SessionMessage) => void;
  /**
   * Called with a session's saved workspace layout (`null` when none) when its
   * first messages page arrives, in the same render as that page's messages.
   */
  onSessionLayout?: (sessionId: string, layout: unknown[] | null) => void;
  /**
   * Called once with the id of the session a draft's first send created,
   * before that turn is posted. A host that navigates to the session must keep
   * this instance mounted for it.
   */
  onSessionCreated?: (sessionId: string) => void;
  /**
   * Creates the session a draft's first send goes to, in place of an ordinary
   * dashboard chat, as a Concierge topic chat does. A voice conversation
   * started in the draft creates it too. Answers its id. `sending` says
   * whether a message of the draft is on its way to it.
   */
  startSession?: (sending: () => boolean) => Promise<string>;
  /** A topic chat draft's working folders, shown with its suggestions until its first send. */
  draftFolders?: ReactNode;
  /**
   * A Concierge chat's greeting, shown above its working folders until its
   * first message. With it, a blank chat that has a session lays out as a
   * draft does, so the main chat and a new topic chat open alike.
   */
  blankGreeting?: ReactNode;
  /** Rendered in place of the transcript while the chat has no session. */
  emptyState?: ReactNode;
  /**
   * Centers the draft's empty state and composer as one group from `md` up,
   * instead of docking the composer at the bottom. For an empty state that is
   * only a short greeting, which would otherwise float far above the composer.
   */
  centerDraftComposer?: boolean;
  /** Draft seeds for the composer, read when it mounts. */
  initialProjectName?: string;
  initialDeviceFolder?: DraftDeviceFolder;
  initialAgentMention?: AgentMention | null;
  /** Receives the composer's handle, for a host that seeds or focuses the draft. */
  composerRef?: RefObject<ChatComposerHandle | null>;
  /**
   * A slot to draw the chat's bar into instead of a row above the transcript.
   * The Mac app passes its title bar's, so the window has one row on top.
   */
  navbarSlot?: string;
  /**
   * `concierge` makes this the texting-style Concierge chat: a new message
   * interrupts the running turn, and the transcript and composer drop the
   * trace, turn summary, pickers, and Stop.
   */
  variant?: ChatVariant;
  /** The signed-in person's main Concierge chat, which shows the starters a topic chat does not. The guardian's by default. */
  conciergeMainChatId?: string;
  /** The Concierge's name, which every Concierge chat's header shows in place of the chat's own name. */
  conciergeName?: string;
  /**
   * The app this Concierge chat is with, when it is an app chat
   * (docs/domains/chats.md#app-chat): its messages name the app's page beside
   * it, and its header starts another chat with the app.
   */
  appChatId?: string;
  /**
   * Whether this app chat is its app's app main chat
   * (docs/domains/chats.md#app-main-chat): its header shows the app, and it
   * is never deleted.
   */
  appMainChat?: boolean;
  /**
   * Where this topic chat is when it is a chat on a connection
   * (docs/domains/chats.md#chat-on-a-connection): it opens as any topic chat,
   * with its platform's mark and name in its header, Settings and Pin in its
   * menu, and a line in place of the composer, since its people speak on
   * their platform.
   */
  connection?: ConciergeChatConnection;
}

/**
 * How often an open chat on a connection reads itself again: what is said in
 * it, by its people on their platform and by the Concierge there, reaches no
 * live topic of the dashboard's. The iOS app reads it again as often.
 */
const CONNECTION_CHAT_REREAD_MS = 15_000;

const NO_OP = () => {};

/** `snapshot` with only app `appId`'s tab, as an app chat's message sends it; null without that tab. */
function appTabOnly(
  snapshot: WorkspaceContextSnapshot | null,
  appId: string,
): WorkspaceContextSnapshot | null {
  const apps = snapshot?.apps.filter((app) => app.appId === appId) ?? [];
  return apps.length > 0 ? { builtins: [], apps } : null;
}

// The summary persisted for a turn's trace, once the turn has one.
function savedTraceSummary(
  messages: readonly ChatMessage[] | undefined,
  turnId: string | null,
): TraceSummary | null {
  if (!turnId) return null;
  return (
    messages?.find((m) => m.role === "trace" && m.turnId === turnId && m.traceSummary)
      ?.traceSummary ?? null
  );
}

export function Chat({
  sessionId,
  mainAgentDisplayName,
  onSessionsChanged,
  onSessionNotFound,
  recoverMissingSession,
  loadUnreadAtOpen,
  onSessionMessage,
  onSessionLayout,
  onSessionCreated,
  startSession,
  draftFolders,
  blankGreeting,
  emptyState,
  centerDraftComposer = false,
  initialProjectName,
  initialDeviceFolder,
  initialAgentMention,
  composerRef: hostComposerRef,
  navbarSlot,
  variant = "default",
  conciergeMainChatId = CONCIERGE_CHAT_ID,
  conciergeName,
  appChatId,
  appMainChat = false,
  connection,
}: ChatProps) {
  const concierge = variant === "concierge";
  // A chat on a connection is read here, never spoken in: nothing in it
  // writes to the chat, so it offers no reply, comment, share, rating,
  // dropped file or card answer.
  const onConnection = connection !== undefined;
  const pageSize = concierge ? CONCIERGE_PAGE_SIZE : CHAT_PAGE_SIZE;
  const { t } = useTranslation("chat");
  const { apps: installedApps } = useAppsList({ enabled: appChatId !== undefined });
  const appChatName = appDisplayName(appChatId, installedApps, appChatId ?? "");
  const appChatIcon = appChatId
    ? installedApps?.find((app) => app.id === appChatId)?.iconUrl
    : undefined;
  const navigate = useNavigate();
  const presentationMode = usePresentationMode();
  // `null` outside the workspace shell; sends simply skip injection.
  const workspaceContextRegistry = useWorkspaceContextRegistry();
  const { toolView } = useFreeCells();
  // The tool pane: its Trace tab shows this chat's trace, and its open state
  // includes a pane a trace holds open.
  const toolTrace = useToolTrace();
  // Pick the session id deliberately:
  //   • mainSessionId  — the session THIS <Chat> owns: the prop, or the one its
  //     draft created, and null while a draft has none.
  //   • a block's own message.sessionId — for inline-component submit/dismiss.
  // Never key shared interaction state by a bare toolUseId — provider ids recycle
  // per turn AND across sessions, so namespace by session (interactionResultKey).
  //
  // The host remounts <Chat> with a new key for every other session, so the
  // main session changes at most once: from null to the one the draft created.
  const [createdSessionId, setCreatedSessionId] = useState<string | null>(null);
  const mainSessionId = sessionId || createdSessionId;
  const mainSessionIdRef = useRef(mainSessionId);
  const queryClient = useQueryClient();
  // What this chat drew when it was last closed. It draws at once, and what is
  // read on open takes its place.
  const [cachedAtOpen] = useState(() =>
    sessionId ? readCachedChatMessages(queryClient, sessionId) : undefined,
  );
  const [messages, setMessages] = useState<Map<string, ChatMessage[]>>(() =>
    sessionId && cachedAtOpen ? new Map([[sessionId, cachedAtOpen.messages]]) : new Map(),
  );
  // Whether the newest page has come from the server, rather than only the
  // cached messages drawn while it was on its way.
  const [newestPageLoaded, setNewestPageLoaded] = useState(false);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const traceArchivedSessionsRef = useRef(new Set<string>());
  // Cards draw with the A2UI renderer, a chunk of its own. It loads while the
  // messages do, so the cards draw in the same frame as the rest of the chat.
  // A failed load is tried again by the first card.
  useEffect(() => {
    loadWidgetCards().catch(() => {});
  }, []);
  const [subagentIconByName, setSubagentIconByName] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );

  useEffect(() => {
    let cancelled = false;
    void listChatAgents()
      .then((groups) => {
        if (cancelled) return;
        const icons = new Map<string, string | null>();
        for (const group of groups) {
          for (const agent of group.agents) icons.set(agent.name, group.iconUrl);
        }
        setSubagentIconByName(icons);
      })
      .catch(() => {
        if (!cancelled) setSubagentIconByName(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const {
    streams: streamingSessions,
    streamsRef: streamingSessionsRef,
    liveText: liveTextOf,
    start: startSessionStream,
    update: updateSessionSnapshot,
    updateText: updateSessionAssistantText,
    adoptAgentTurn: adoptSessionAgentTurn,
    end: endSessionStream,
  } = useStreamingSessions();
  const [streamError, setStreamError] = useState<string | ChatErrorNotice | null>(null);
  // Turns in this chat the server reported finished (a terminal stream event,
  // or a 404 for a stream it no longer keeps).
  // A dropped connection ends the local stream but not the turn, so it never
  // counts here.
  const [turnEnds, setTurnEnds] = useState(0);
  const [streamReconnectRevision, setStreamReconnectRevision] = useState(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [traceDrawerTarget, setTraceDrawerTarget] = useState<TraceDrawerTarget | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  // The header's Rename asks for the new name in a dialog.
  const [renameOpen, setRenameOpen] = useState(false);
  // Reactions live events changed since the messages loaded. A
  // reconnect reloads the messages, which then say how each stands.
  const [liveReactions, setLiveReactions] = useState<LiveReactions>(new Map());
  const handleMessageReaction = useCallback(
    ({ messageId, reaction }: z.infer<typeof messageReactionSchema>) =>
      setLiveReactions((prev) => new Map(prev).set(messageId, reaction)),
    [],
  );
  // Statuses live events changed since the messages loaded, likewise.
  const [liveStatuses, setLiveStatuses] = useState<LiveMessageStatuses>(new Map());
  const handleMessageStatus = useCallback(
    ({ messageId, status }: z.infer<typeof messageStatusSchema>) =>
      setLiveStatuses((prev) => new Map(prev).set(messageId, status)),
    [],
  );
  // How each chat's running turn shows the typing dots, its latest word.
  const [liveWriting, setLiveWriting] = useState<ReadonlyMap<string, MessageWritingEvent>>(
    new Map(),
  );
  const handleMessageWriting = useCallback(
    (event: MessageWritingEvent) =>
      setLiveWriting((prev) => new Map(prev).set(event.sessionId, event)),
    [],
  );
  const [promptSuggestion, setPromptSuggestion] = useState<PromptSuggestionEvent | null>(null);
  // Task cards' questions and approvals live events settled since the
  // messages loaded. A reconnect reloads the messages, which carry them.
  const [liveCards, setLiveCards] = useState<LiveTaskCards>(new Map());
  const handleChatCardSettled = useCallback(
    ({ card }: z.infer<typeof chatCardSettledSchema>) =>
      setLiveCards((prev) => new Map(prev).set(cardKey(card), card)),
    [],
  );
  // Inline share flow: pick turns directly on the transcript.
  const [shareMode, setShareMode] = useState(false);
  const [selectedShareTurns, setSelectedShareTurns] = useState<Set<string>>(new Set());
  const workspaceEventBus = useWorkspaceEventBus();
  // The session's bound agent (`null` ⇒ default "main") and display name. The
  // composer renders the agent as a non-removable chip and the navbar shows the
  // name as the title; the mobile header bar (FreeGrid) reuses the same hook.
  const {
    loading: sessionLoading,
    sessionName,
    largeModelSelection: storedModelSelection,
    nextModel,
    autoModel,
    isForkChat,
    pinnedAgentMention: identityAgentMention,
    archivedAt,
    pinnedAt,
    forkable,
    isTaskChat,
    taskOf,
    projectPath,
    kind: sessionKind,
    pinnedModel,
    canChangeSettings,
    applySession,
    refreshModels,
    savedReasoningEffort,
    taskDepth,
  } = useSessionIdentity(mainSessionId);
  // A main chat, the signed-in person's or another owner's, is never archived
  // or deleted, so its menu offers neither.
  const isMainChat = concierge && (mainSessionId === conciergeMainChatId || sessionKind === "main");
  // The open chat's model pick, shown as soon as the guardian makes it. It is
  // stored on the chat and the next turn runs on it.
  const [pickedModel, setPickedModel] = useState<{ sessionId: string; value: string } | null>(null);
  const chatModelValue =
    (pickedModel && pickedModel.sessionId === mainSessionId ? pickedModel.value : null) ??
    storedModelSelection ??
    DEFAULT_LARGE_MODEL_SELECTION;
  // Counts model picks, so an answer to one a newer pick replaced is ignored.
  const pickGeneration = useRef(0);
  // Settles once the latest pick has been answered and applied.
  const pickSettled = useRef<Promise<void>>(Promise.resolve());
  const pickChatModel = useCallback(
    (next: string) => {
      if (!mainSessionId) return;
      const sessionId = mainSessionId;
      setPickedModel({ sessionId, value: next });
      // The saved chat says whether the pick pinned it, or Auto let it follow.
      // Once it is applied, the pick stops overriding it, so a later change,
      // such as a failure card's switch, shows; a newer pick stays.
      // Only the latest pick's answer counts: an earlier pick's that lands
      // last would put back what the server has since replaced.
      const pick = ++pickGeneration.current;
      pickSettled.current = updateSessionModel(sessionId, next).then(
        (saved) => {
          if (pick !== pickGeneration.current) return;
          applySession(saved);
          setPickedModel((current) =>
            current?.sessionId === sessionId && current.value === next ? null : current,
          );
        },
        () => {
          if (pick !== pickGeneration.current) return;
          // What the chat stores shows again, a provider it is kept on too. It is
          // read once more, as an earlier pick may be stored and its answer ignored.
          setPickedModel((current) => (current?.sessionId === sessionId ? null : current));
          void refreshModels();
          // A chat on a connection has no composer to show the error in.
          if (onConnection) toast.error(t("modelSelector.saveFailed"));
          else setStreamError(t("modelSelector.saveFailed"));
        },
      );
    },
    [mainSessionId, onConnection, t, applySession, refreshModels],
  );
  // The open chat's own effort, when it stores one, as a task chat stores its
  // depth's: every turn runs at it, so the menu shows it and takes no pick.
  // The guardian asks the Concierge for another depth instead.
  const chatEffort = isReasoningEffort(savedReasoningEffort) ? savedReasoningEffort : undefined;
  // "Back to default": the chat follows the default again, so the model
  // selector reads Auto and the hint goes.
  const followedDefault = useCallback(
    (session: ChatSession) => {
      applySession(session);
      setPickedModel(null);
    },
    [applySession],
  );
  // The agent a draft's first send picked stands in until the new session's
  // identity loads, so its chip does not drop out when the composer locks.
  const [createdAgentMention, setCreatedAgentMention] = useState<AgentMention | null>(null);
  const pinnedAgentMention = identityAgentMention ?? createdAgentMention;
  // Local override so archive/unarchive from the navbar flips the read-only
  // composer immediately; `undefined` defers to the session read (`archivedAt`).
  const [archivedOverride, setArchivedOverride] = useState<boolean | undefined>(undefined);
  const isArchived = archivedOverride ?? archivedAt != null;
  const setArchived = useArchiveSession();
  // The override is only a momentary optimistic flip for the navbar handlers.
  // Once the session read reflects the server's archived state (including an
  // archive/unarchive triggered from the sidebar, which refetches via the
  // sessions-changed event), drop the override so server truth wins and a stale
  // override can't keep the composer editable/read-only incorrectly.
  useEffect(() => {
    setArchivedOverride(undefined);
  }, [archivedAt]);

  const ownComposerRef = useRef<ChatComposerHandle>(null);
  const composerRef = hostComposerRef ?? ownComposerRef;
  const creatingSessionRef = useRef(false);
  const loadedSessionsRef = useRef<Set<string>>(new Set());
  const localOptimisticMessageIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const locallyStreamingSessionIdsRef = useRef<Set<string>>(new Set());
  const turnStreamControllersRef = useRef<Map<string, AbortController>>(new Map());
  // Per-session FIFO queue of in-flight turnIds; the session's
  // streaming entry is only removed when this set drains.
  const inflightTurnsRef = useRef<Map<string, Set<string>>>(new Map());

  const chainFocusedRef = useRef(false);

  // Auto stick-to-bottom against the message scroller — a bounded
  // `overflow-y-auto` node, NOT the document. The chat shell is now
  // viewport-fixed, so message reflow (mermaid, late media) stays contained and
  // never moves the sidebar/composer. `overscroll-contain` + momentum scrolling
  // on that node preserve the iPad touch feel that an unstyled nested scroller
  // regressed before. The hook re-pins on content resize; we hand it the
  // scroller explicitly via `scrollRef` so it skips ancestor detection.
  //
  // A draft's empty state reads from the top, so only a session starts pinned.
  // The first send pins the draft through runTurnLifecycle's scrollToBottom.
  const {
    contentRef: stickContentRef,
    scrollRef: stickScrollRef,
    spacerRef: stickSpacerRef,
    isAtBottom,
    scrollToBottom,
  } = useStickToBottom({ initialStuck: Boolean(sessionId), paused: chainFocusedRef });

  const [floorEl, setFloorEl] = useState<HTMLDivElement | null>(null);
  const [floorHeight, setFloorHeight] = useState(0);
  useLayoutEffect(() => {
    if (!floorEl) return;
    const measure = () => setFloorHeight(floorEl.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(floorEl);
    return () => observer.disconnect();
  }, [floorEl]);

  // The timeline rail measures against these two nodes, so they are held as
  // state rather than refs: its effect has to re-run once they mount. Both
  // callbacks forward to the stick-to-bottom hook, which owns them first. Its
  // refs are stable (useCallback with no deps), so these are too and React
  // never re-invokes them; the cost is one extra render on mount.
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLElement | null>(null);
  const attachScroller = useCallback(
    (node: HTMLDivElement | null) => {
      setScrollerEl(node);
      stickScrollRef(node);
    },
    [stickScrollRef],
  );
  const attachContent = useCallback(
    (node: HTMLElement | null) => {
      setContentEl(node);
      stickContentRef(node);
    },
    [stickContentRef],
  );

  // What was unread when this Concierge chat opened. It stays put while the
  // chat is open, so the divider outlives the read mark and ignores arrivals.
  const { unread: unreadAtOpen, pendingMark } = useUnreadAtOpen({
    chatId: sessionId,
    loadUnreadAtOpen,
  });

  // The main session loads its newest messages first and pages older ones in as
  // the transcript scrolls toward the top.
  const {
    setCursor: setOlderCursor,
    hasOlder,
    sentinelRef: olderSentinelRef,
    loadOlder,
  } = useOlderMessages(mainSessionId || null, {
    pageSize,
    scroller: scrollerEl,
    pinned: isAtBottom,
    setMessages,
  });
  // The pin the transcript's last row names. An archived chat names none.
  // Until the chat is read it is the one the row named at the last close, so
  // the row draws with the cached messages instead of after them.
  const shownPin = sessionLoading
    ? (cachedAtOpen?.pinnedModel ?? null)
    : isArchived
      ? null
      : (pinnedModel ?? null);
  const shownPinRef = useRef(shownPin);
  shownPinRef.current = shownPin;
  // A first opening has no pin to draw yet, so its transcript stays out of
  // sight until the chat is read, and the row shows with the messages. A read
  // that fails settles too. A chat its draft created is on screen already.
  const [openedUncached] = useState(Boolean(sessionId) && !cachedAtOpen);
  const transcriptWaits = openedUncached && sessionLoading;
  const transcriptWaitsRef = useRef(transcriptWaits);
  transcriptWaitsRef.current = transcriptWaits;
  // On close, the chat keeps what it draws for its next opening. One that
  // never showed its transcript keeps nothing, since its pin is not known.
  useEffect(
    () => () => {
      const id = mainSessionIdRef.current;
      if (!id || !loadedSessionsRef.current.has(id) || transcriptWaitsRef.current) return;
      cacheChatMessages(queryClient, id, {
        messages: messagesRef.current.get(id) ?? [],
        pinnedModel: shownPinRef.current,
      });
    },
    [queryClient],
  );

  // The view derivation lives in the pure `buildChatView`; here we just memoize
  // it on the message map, so a streaming turn (which never touches
  // `messages`) never recomputes.
  const mainIdentity = useMemo<AgentIdentity>(
    () => ({
      name: pinnedAgentMention
        ? prettyAgentName(pinnedAgentMention.agentName)
        : resolveMainAgentDisplayName(mainAgentDisplayName, t("roles.agent")),
      iconUrl: pinnedAgentMention?.iconUrl ?? null,
    }),
    [mainAgentDisplayName, pinnedAgentMention, t],
  );
  // A draft builds from the empty id: the view is empty and `activeSessionId`
  // is falsy, which every session-keyed effect below already skips.
  const view = useMemo(
    () => buildChatView(messages, mainSessionId ?? "", mainIdentity),
    [messages, mainSessionId, mainIdentity],
  );
  const { displayMessages, identityBySession, interactionResults } = view;
  const olderRemains = mainSessionId ? hasOlder(mainSessionId) : false;
  // Placed once the newest page is in: before it, a first reply not yet
  // loaded would read as one on an older page.
  const unread = useMemo(
    () =>
      unreadAtOpen && newestPageLoaded
        ? summarizeUnread(displayMessages, unreadAtOpen, olderRemains)
        : null,
    [displayMessages, unreadAtOpen, newestPageLoaded, olderRemains],
  );
  // The main session's id, empty while a draft has none. Keys the running turn
  // and live stream (send, stop, reattach, live trace, onSessionMessage).
  const activeSessionId = mainSessionId ?? "";
  // A fork chat promoted to a chat still runs on its branch (#1384), whose
  // model the picker does not hold. Until the chat's first read settles, it
  // is not known to be one, so the picker waits. A platform thread's chat has
  // its channel's as its parent and is no fork.
  const chatModelPickable =
    !!mainSessionId &&
    !sessionLoading &&
    (!isForkChat || onConnection) &&
    !openCodeCandidate(storedModelSelection);

  // Until the chat loads, it may be one on OpenCode, which takes no files.
  const textOnlyChat = sessionLoading || !!openCodeCandidate(storedModelSelection);

  // Ordered, unique turn ids of the main session — the selectable share unit.
  const mainTurnIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const m of displayMessages) {
      if (m.sessionId !== mainSessionId || !m.turnId || seen.has(m.turnId)) continue;
      seen.add(m.turnId);
      ids.push(m.turnId);
    }
    return ids;
  }, [displayMessages, mainSessionId]);

  // The timeline rail's data source. Memoized on displayMessages, which a
  // streaming turn never touches, so this identity is stable across stream
  // ticks and the rail's effect does not tear down and re-observe every frame.
  const timelineQuestions = useMemo(
    () => buildTimelineQuestions(displayMessages),
    [displayMessages],
  );

  const landingTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(landingTimerRef.current), []);
  // Tints a message's row for a moment, so the eye finds it.
  const landOn = useCallback((scroller: HTMLElement, anchor: HTMLElement) => {
    window.clearTimeout(landingTimerRef.current);
    for (const el of scroller.querySelectorAll("[data-timeline-landed]")) {
      if (el !== anchor) el.removeAttribute("data-timeline-landed");
    }
    playLanding(anchor);
    landingTimerRef.current = window.setTimeout(() => {
      anchor.removeAttribute("data-timeline-landed");
    }, LANDING_MS);
  }, []);

  // Scrolls `anchor` to the top of the transcript.
  const scrollToAnchor = useCallback((scroller: HTMLElement, anchor: HTMLElement) => {
    const top =
      anchor.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    // A jump that follows loading older pages comes long after the click, so
    // the pin would read it as drift and snap back to the bottom.
    anchor.dispatchEvent(new Event(HOLD_STICK_EVENT, { bubbles: true }));
    // `auto`, not `smooth`, and deliberately so. use-stick-to-bottom treats a
    // scroll outside its 300ms user-gesture window as accidental drift and
    // snaps back to the bottom while pinned; an instant scroll emits its one
    // event on the frame right after this click's pointerdown, safely inside
    // that window, so the hook releases the pin for us. A smooth scroll's
    // later frames fall outside it. Instant also reads better here: you land
    // and start reading rather than watching half a second of blur.
    // The scroller's own scroll padding keeps it clear of what floats over
    // the messages, such as a Concierge chat's header; a manual scroll does
    // not apply it, so it is added here.
    const clear = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
    scroller.scrollTo({
      top: Math.max(top - clear - TIMELINE_JUMP_OFFSET_PX, 0),
      behavior: "auto",
    });
  }, []);

  // Scrolls to a message and tints it. An anchor names one message id, or
  // every id of an agent turn separated by spaces.
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const scroller = scrollerEl;
      if (!scroller) return;
      const anchor = findMessageAnchor(scroller, messageId);
      if (!anchor) return;
      scrollToAnchor(scroller, anchor);
      // Every user bubble is the same tint, so without this you cannot tell
      // whether the jump landed on the question you picked.
      landOn(scroller, anchor);
    },
    [scrollerEl, landOn, scrollToAnchor],
  );

  // A jump to a message, a quote's original or the unread divider may point
  // above the loaded pages, so each reads history in until it renders.
  const olderRef = useRef({ hasOlder, loadOlder });
  olderRef.current = { hasOlder, loadOlder };
  const shownCountRef = useRef(0);
  useEffect(() => {
    shownCountRef.current = displayMessages.length;
  }, [displayMessages]);
  const findingMessageRef = useRef(false);
  // Pages older history in until `find` returns an element, then hands it to
  // `reveal`. When the search runs out, or reaches `maxPages`, it says
  // `missing` in a toast, or ends without a word when that is null. With
  // `through`, the message it looks for, one read brings the history down to
  // it instead of a page at a time. Only one search runs at a time. Resolves
  // whether it revealed it.
  const revealWhenLoaded = useCallback(
    async (
      find: () => HTMLElement | null,
      reveal: () => void | Promise<void>,
      missing: string | null,
      options: { through?: string; maxPages?: number } = {},
    ): Promise<boolean> => {
      const { through, maxPages = MAX_JUMP_PAGES } = options;
      if (!mainSessionId || findingMessageRef.current) return false;
      if (find()) {
        await reveal();
        return true;
      }
      findingMessageRef.current = true;
      const loading =
        missing === null ? undefined : toast.loading(t("concierge.tasks.findingMessage"));
      try {
        let stalled = 0;
        for (let page = 0; page < (through ? 1 : maxPages); page++) {
          if (!olderRef.current.hasOlder(mainSessionId)) break;
          const before = shownCountRef.current;
          await olderRef.current.loadOlder(mainSessionId, through ? { through } : undefined);
          // The page lands in state first and renders a moment later.
          for (let wait = 0; wait < 40 && shownCountRef.current === before; wait++) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (find()) {
            await reveal();
            return true;
          }
          // A page that fails to load changes nothing; two in a row end the search.
          stalled = shownCountRef.current === before ? stalled + 1 : 0;
          if (stalled >= 2) break;
        }
        if (missing !== null) toast.error(missing);
        return false;
      } finally {
        if (loading !== undefined) toast.dismiss(loading);
        findingMessageRef.current = false;
      }
    },
    [mainSessionId, t],
  );
  // Respond in the Tasks panel points to a Concierge message that may sit
  // pages above the loaded ones, so the jump reads history down through it in
  // one page.
  const showSourceMessage = useCallback(
    (messageId: string) => {
      const scroller = scrollerEl;
      if (!scroller) return Promise.resolve(false);
      return revealWhenLoaded(
        () => findMessageAnchor(scroller, messageId),
        () => jumpToMessage(messageId),
        t("concierge.tasks.sourceMissing"),
        { through: messageId },
      );
    },
    [scrollerEl, revealWhenLoaded, jumpToMessage, t],
  );
  // A click on a quote of a chat that has no reply chains to open goes to the
  // original: older pages load until it is there, up to QUOTE_JUMP_PAGES, and a
  // search that finds nothing ends quietly.
  const showQuotedMessage = useCallback(
    (messageId: string) => {
      const scroller = scrollerEl;
      if (!scroller) return;
      void revealWhenLoaded(
        () => findMessageAnchor(scroller, messageId),
        () => jumpToMessage(messageId),
        null,
        { maxPages: QUOTE_JUMP_PAGES },
      );
    },
    [scrollerEl, revealWhenLoaded, jumpToMessage],
  );
  // The unread divider's pill: scrolls to the divider, paging in older
  // messages first when it is still on one.
  const showUnreadDivider = useCallback(() => {
    const scroller = scrollerEl;
    if (!scroller) return;
    const find = () => scroller.querySelector<HTMLElement>("[data-concierge-unread-divider]");
    // The server named the first unread reply, so one read brings the
    // history down to it.
    const through = unreadAtOpen?.firstId ?? undefined;
    void revealWhenLoaded(
      find,
      () => {
        const divider = find();
        if (divider) scrollToAnchor(scroller, divider);
      },
      t("concierge.newMessagesMissing"),
      { through },
    );
  }, [scrollerEl, revealWhenLoaded, scrollToAnchor, t, unreadAtOpen]);
  useEffect(() => {
    if (!concierge) return;
    return onConciergeJump(showSourceMessage);
  }, [concierge, showSourceMessage]);

  // A Concierge chat opens the reply chain of a quote in place, and goes to
  // the original where the server has none.
  const chain = useChainFocus({
    sessionId: mainSessionId ?? null,
    scroller: scrollerEl,
    messages: displayMessages,
    fallback: showQuotedMessage,
  });
  chainFocusedRef.current = chain.focus !== null;
  // The sibling floor has no native scroll path to the list. Keep wheel
  // gestures over it scrolling the chat, unless an inner field owns them.
  useEffect(() => {
    if (!floorEl || !mainSessionId) return;
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey || !event.deltaY) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const scroller = chain.layer.current ?? scrollerEl;
      if (!scroller) return;
      for (
        let el = event.target as HTMLElement | null;
        el && el !== floorEl;
        el = el.parentElement
      ) {
        const style = getComputedStyle(el);
        if (!allowsVerticalScroll(style.overflowY) || el.scrollHeight <= el.clientHeight) continue;
        const canScroll =
          event.deltaY < 0
            ? el.scrollTop > 0
            : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
        if (
          canScroll ||
          style.overscrollBehaviorY === "contain" ||
          style.overscrollBehaviorY === "none"
        )
          return;
      }
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? scroller.clientHeight
            : 1;
      event.preventDefault();
      scroller.scrollBy({ top: event.deltaY * unit });
    };
    floorEl.addEventListener("wheel", wheel, { passive: false });
    return () => floorEl.removeEventListener("wheel", wheel);
  }, [floorEl, mainSessionId, scrollerEl, chain.layer]);

  const closeChain = chain.close;
  // A comment's preview goes to what it quotes in the chat, out of a chain in focus.
  const showInChat = useCallback(
    (messageId: string) => void closeChain().then(() => showQuotedMessage(messageId)),
    [closeChain, showQuotedMessage],
  );

  // A search result opens its chat on the message it matched: once the first
  // page is drawn, history reads down through it in one page and it lands
  // tinted, as a quote's jump does, out of a reply chain in focus. The jump
  // leaves the history state at once, so a reload or Back opens the chat as
  // usual.
  const location = useLocation();
  const searchJump = searchJumpOf(location.state, mainSessionId);
  // Not before the newest page: a cached copy may not hold the message yet. Nor
  // out of sight, where the tint would fade before anyone sees it.
  const firstPageShown = newestPageLoaded && displayMessages.length > 0 && !transcriptWaits;
  useEffect(() => {
    const scroller = scrollerEl;
    if (!searchJump || !scroller || !firstPageShown) return;
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: withoutSearchJump(location.state),
    });
    void closeChain().then(() =>
      revealWhenLoaded(
        () => findMessageAnchor(scroller, searchJump),
        () => jumpToMessage(searchJump),
        t("searchJump.missing"),
        { through: searchJump },
      ),
    );
  }, [
    searchJump,
    scrollerEl,
    firstPageShown,
    navigate,
    location.pathname,
    location.search,
    location.hash,
    location.state,
    closeChain,
    revealWhenLoaded,
    jumpToMessage,
    t,
  ]);

  // Messages pinned above the message box. The tab hides while a reply chain
  // is in focus, so Go to message reads history down to the message as
  // Respond in the Tasks panel does.
  const pinnedMessages = usePinnedMessagesState(mainSessionId ?? null);
  // A comment's preview of a quote from an app's page shows the app's tab. A
  // chat not made yet has no tabs of its own to show, so its quote stays text.
  const showAppQuoted = useCallback(
    (appId: string) => {
      if (mainSessionId) showAppIfSessionActive(mainSessionId, appId);
    },
    [mainSessionId],
  );
  // A quote from a file opens the file beside the chat, as a link to it does.
  // Set once the chat's outputs are read, further down.
  const showFileRef = useRef<((path: string) => void) | null>(null);
  const showFileQuoted = useCallback((path: string) => showFileRef.current?.(path), []);
  const replyDraft = useReplyDraftState({
    chatId: mainSessionId ?? undefined,
    sessionId: mainSessionId ?? null,
    jump: concierge ? chain.open : showQuotedMessage,
    show: showInChat,
    showApp: mainSessionId ? showAppQuoted : undefined,
    showFile: mainSessionId ? showFileQuoted : undefined,
    onDismiss: chain.close,
    focusComposer: () => composerRef.current?.focus(),
  });

  // Share picks every turn in a common chat. A Concierge chat holds its
  // owner's private history, so there it starts with none picked. Turns are
  // picked on the chat itself, so a reply chain in focus closes first.
  // Then to the newest message, where the guardian's words grow.
  const startVoiceInChat = useCallback(
    () => void closeChain().then(() => scrollToBottom("auto")),
    [closeChain, scrollToBottom],
  );
  const enterShareMode = useCallback(() => {
    void closeChain();
    setSelectedShareTurns(new Set(concierge ? [] : mainTurnIds));
    setShareMode(true);
  }, [closeChain, concierge, mainTurnIds]);

  // Share on a message: the same share mode, with only that message's turn
  // selected. A message outside the chat's own turns selects nothing. Read
  // through the ref so the shortcut keeps one identity while messages arrive.
  const shareMessageTurn = useCallback(
    (messageId: string, turn?: SharedMessageTurn) => {
      // The loaded timeline first; else the turn the message's own view knows,
      // for a message the timeline has not loaded.
      const turnId = mainSessionId
        ? (messagesRef.current.get(mainSessionId)?.find((m) => m.id === messageId)?.turnId ??
          (turn?.sessionId === mainSessionId ? turn.turnId : undefined))
        : undefined;
      void closeChain();
      setSelectedShareTurns(new Set(turnId ? [turnId] : []));
      setShareMode(true);
    },
    [closeChain, mainSessionId],
  );

  const exitShareMode = useCallback(() => {
    setShareMode(false);
    setSelectedShareTurns(new Set());
  }, []);
  // A chat opened by its link is known to be on a connection only once its
  // kind is read: a share started before then ends.
  useEffect(() => {
    if (onConnection) exitShareMode();
  }, [onConnection, exitShareMode]);

  const toggleShareTurn = useCallback((turnId: string) => {
    setSelectedShareTurns((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  // The mobile "⋯" menu lives in FreeGrid's header, not here, so it kicks the
  // share flow over the workspace event bus.
  useEffect(() => {
    if (!workspaceEventBus || onConnection) return;
    return workspaceEventBus.on("share:start", () => enterShareMode());
  }, [workspaceEventBus, enterShareMode, onConnection]);

  // Leaving the chat drops any in-progress selection.
  useEffect(() => {
    setShareMode(false);
    setSelectedShareTurns(new Set());
  }, [mainSessionId]);
  useEffect(() => {
    mainSessionIdRef.current = mainSessionId;
  }, [mainSessionId]);

  // A message shows its sender before the server has it, so the signed-in
  // person's avatar appears on their bubble as they send.
  const { data: viewer } = useDashboardIdentity();
  const viewerSenderRef = useRef(senderFromIdentity(viewer));
  useEffect(() => {
    viewerSenderRef.current = senderFromIdentity(viewer);
  }, [viewer]);
  const isReadVisibleSession = useCallback((id: string) => id === mainSessionIdRef.current, []);
  const activeSessionStream = streamingSessions.get(activeSessionId) ?? null;
  // The `turnId` the stream was opened under addresses the follower and Stop.
  // The transcript matches the turn by its runningTurnId, which differs for a
  // backend task.
  const activeStreamTurnId = activeSessionStream?.turnId ?? null;
  const runningTurnId = runningTurnIdOf(activeSessionStream);
  // A reattached turn has no replayed snapshot yet, but its saved trace is
  // already in the transcript. The live row replaces that trace, so it starts
  // from the saved summary instead of an empty bubble; the replay then fills in
  // the segments and `summary_update` replaces the summary. Derived at render
  // so it holds whichever of the messages and the turn lookup lands first.
  const streamSnapshot = activeSessionStream?.snapshot ?? null;
  const savedSummary = streamSnapshot
    ? null
    : savedTraceSummary(messages.get(activeSessionId), runningTurnId);
  const currentSnapshot = useMemo<TraceSnapshot | null>(
    () => streamSnapshot ?? (savedSummary ? { segments: [], summary: savedSummary } : null),
    [streamSnapshot, savedSummary],
  );
  const isActiveSessionStreaming = !!activeSessionStream;
  const awaitingGuardian = useMemo(
    () => isAwaitingGuardian(view, runningTurnId),
    [view, runningTurnId],
  );
  const lockedByCard = useMemo(() => isLockedByCard(view, runningTurnId), [view, runningTurnId]);
  const currentReplyMessageIds = useMemo(
    () => new Set(currentReplyMessages(view, runningTurnId).map((message) => message.id)),
    [view, runningTurnId],
  );

  const lastTurnFailed = useMemo(() => isLastTurnFailed(view), [view]);
  // The latest assistant text block. The live row follows it (and smooths it
  // into typing, see LiveTail); the chat does not render for it.
  const liveTextStore = liveTextOf(activeSessionId);

  // Pull host callbacks through refs so the many internal `useCallback`s
  // depending on them don't need to re-create whenever the host swaps in a
  // fresh handler.
  const onSessionsChangedRef = useRef(onSessionsChanged);
  const onSessionNotFoundRef = useRef(onSessionNotFound);
  const onSessionMessageRef = useRef(onSessionMessage);
  const onSessionLayoutRef = useRef(onSessionLayout);
  const recoverMissingSessionRef = useRef(recoverMissingSession);
  recoverMissingSessionRef.current = recoverMissingSession;
  useEffect(() => {
    onSessionsChangedRef.current = onSessionsChanged;
  }, [onSessionsChanged]);
  useEffect(() => {
    onSessionNotFoundRef.current = onSessionNotFound;
    return () => {
      // A late 404 from a chat we left must not redirect the current page.
      onSessionNotFoundRef.current = undefined;
    };
  }, [onSessionNotFound]);
  useEffect(() => {
    onSessionMessageRef.current = onSessionMessage;
  }, [onSessionMessage]);
  useEffect(() => {
    onSessionLayoutRef.current = onSessionLayout;
  }, [onSessionLayout]);
  const notifySessionsChanged = useCallback(() => {
    onSessionsChangedRef.current?.();
  }, []);

  const createTurnStreamController = useCallback((turnId: string) => {
    turnStreamControllersRef.current.get(turnId)?.abort();
    const controller = new AbortController();
    turnStreamControllersRef.current.set(turnId, controller);
    return controller;
  }, []);

  const releaseTurnStreamController = useCallback((turnId: string, controller: AbortController) => {
    if (turnStreamControllersRef.current.get(turnId) === controller) {
      turnStreamControllersRef.current.delete(turnId);
    }
  }, []);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const controller of turnStreamControllersRef.current.values()) {
        controller.abort();
      }
      turnStreamControllersRef.current.clear();
    };
  }, []);

  // A chat that changes while its tab is hidden, or before its transcript
  // shows, stays unread, so the sidebar and other devices show it as new until
  // the guardian sees it.
  const hiddenReadsRef = useRef(new Set<string>());
  const markSessionRead = useCallback(
    async (id: string) => {
      if (chainFocusedRef.current && id === mainSessionIdRef.current) return;
      // Marking the chat read first would erase the read mark the divider needs.
      const waiting = pendingMark();
      if (waiting) {
        await waiting;
        // The chat may have closed, or moved on, while it waited. A read mark
        // then would clear messages the guardian never saw.
        if (!isMountedRef.current || id !== mainSessionIdRef.current) return;
      }
      if (
        transcriptWaitsRef.current ||
        (typeof document !== "undefined" && document.visibilityState === "hidden")
      ) {
        hiddenReadsRef.current.add(id);
        return;
      }
      try {
        await apiMarkSessionRead(id);
        // A read changes this chat's unread mark: clear it in the cached
        // lists rather than refetch every list that holds it. The Concierge's
        // lists are read again only when the read can move a topic chat into Older.
        void markChatSessionReadInCache(queryClient, id);
        void markConciergeChatReadInCache(queryClient, id);
      } catch {
        // Best effort. The next successful active-session load can retry.
      }
    },
    [queryClient, pendingMark],
  );
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === "hidden") return;
      const ids = [...hiddenReadsRef.current];
      hiddenReadsRef.current.clear();
      for (const id of ids) void markSessionRead(id);
    };
    if (!transcriptWaits) flush();
    document.addEventListener("visibilitychange", flush);
    return () => document.removeEventListener("visibilitychange", flush);
  }, [markSessionRead, transcriptWaits]);

  // A task chat open in the side pane's Chat tab, beside its Concierge chat.
  const inPane = useTaskChatInPane();
  const voiceOffered = useVoiceConversationOffered();
  // A voice conversation talks here with its field in sight. In a new topic's
  // draft its chat is still being made. Out of sight, the shell's line shows it.
  const callHere = useVoiceCallSelect((call) =>
    call.active && call.attached && call.chatId === (mainSessionId ?? null)
      ? call.folded
        ? ("folded" as const)
        : ("open" as const)
      : undefined,
  );
  const spokenReply = useSpokenReply(mainSessionId, displayMessages);

  // Delete the current chat from the navbar's "⋯" menu, then refresh the
  // sidebar list and drop back to a fresh chat. `stopWork` ends a topic
  // chat's follows and open tasks instead of moving them to the main chat.
  const handleDeleteSession = useCallback(
    async (stopWork?: boolean) => {
      setDeleteConfirmOpen(false);
      if (!mainSessionId) return;
      try {
        if (stopWork) await deleteSession(mainSessionId, { followsAndTasks: "stop" });
        else await deleteSession(mainSessionId);
      } catch {
        // best-effort — the list refresh below reconciles either way
      }
      notifySessionsChanged();
      // In the side pane only its tab goes: the Concierge chat beside it stays.
      if (inPane) {
        inPane.onClose();
        return;
      }
      // `forkable` holds for a common or fork chat, the ordinary chats. Leaving
      // one for the main chat's page would switch the chat list to Concierge.
      navigate(forkable ? "/chat" : MAIN_CHAT_PATH);
    },
    [forkable, mainSessionId, notifySessionsChanged, navigate, inPane],
  );

  // Archive (read-only soft-hide) or restore the current chat. Archiving does
  // not navigate away — the transcript stays open, read-only. The override flips
  // the composer immediately; the sidebar reconciles via the changed event.
  // `stopWork` ends a topic chat's follows and open tasks instead of moving
  // them to the main chat; `moveFollowsBack` moves back the follows its
  // archive moved there.
  const handleArchive = useCallback(
    async (stopWork = false) => {
      if (!mainSessionId) return;
      setArchivedOverride(true);
      try {
        // Archive mutation PATCHes and broadcasts the sessions-changed event.
        await setArchived(mainSessionId, true, stopWork ? { followsAndTasks: "stop" } : {});
      } catch {
        setArchivedOverride(false);
      }
    },
    [mainSessionId, setArchived],
  );

  const handleUnarchive = useCallback(
    async (moveFollowsBack = false) => {
      if (!mainSessionId) return;
      setArchivedOverride(false);
      try {
        await setArchived(mainSessionId, false, moveFollowsBack ? { follows: "moveBack" } : {});
      } catch {
        setArchivedOverride(true);
      }
    },
    [mainSessionId, setArchived],
  );

  const isTopicChat = concierge && !isMainChat;
  // Pins or unpins the open topic chat; the chat list and this header read it again.
  const togglePin = useCallback(async () => {
    if (!mainSessionId) return;
    try {
      await pinSession(mainSessionId, !pinnedAt);
    } catch {
      toast.error(t("recentChats.pinFailed", { ns: "common" }));
    }
    emitSessionsChanged();
  }, [mainSessionId, pinnedAt, t]);
  // A topic chat asks, as the sidebar does, what becomes of its follows and
  // open tasks when it is archived, and of the follows that moved when it is
  // unarchived.
  const topicArchive = useTopicChatArchive({
    chatId: mainSessionId ?? null,
    name: sessionName?.trim() || t("recentChats.newChat", { ns: "common" }),
    topic: isTopicChat,
    onArchive: (stopWork) => void handleArchive(stopWork),
    onUnarchive: (moveBack) => void handleUnarchive(moveBack),
  });

  useEffect(() => {
    onSessionMessageRef.current?.({ sessionId: activeSessionId, turnId: activeStreamTurnId });
  }, [activeStreamTurnId, activeSessionId]);

  // Fetch messages for a session
  const loadMessages = useCallback(
    async (
      id: string,
      // `onlyNew` reads the chat again on a timer: it marks the chat read only
      // when a message came, so a quiet chat sends no read, and no badge push.
      options: { force?: boolean; dropLocalOptimistic?: boolean; onlyNew?: boolean } = {},
    ) => {
      if (!options.force && loadedSessionsRef.current.has(id)) return;
      const newestBefore = messagesRef.current.get(id)?.at(-1)?.id;
      // Only mark loaded once we have data in hand. Marking before the await
      // permanently suppressed retries on any failure — the user would land in
      // a silently-empty chat with no recovery short of a page refresh.
      // The local rows a fetch may stand in for are the ones sent before it
      // asked. A row sent while it is on the way is newer than the page it
      // brings, so it stays until a later fetch holds it.
      const localBeforeFetch = options.dropLocalOptimistic
        ? new Set(localOptimisticMessageIdsRef.current.get(id) ?? [])
        : undefined;
      // The first page read after drawing the cached messages replaces them,
      // as the history read on a first opening, so none stays stale.
      const cachedBeforeFetch =
        id === sessionId && cachedAtOpen && !loadedSessionsRef.current.has(id)
          ? new Set(cachedAtOpen.messages.map((message) => message.id))
          : undefined;
      try {
        const fetchPage = () => listSessionMessagePage(id, { limit: pageSize });
        let page = await fetchPage();
        if (page === null && (await recoverMissingSessionRef.current?.(id))) {
          // The quick bar asked for its folders before the chat was there too.
          refreshChatSettings(queryClient, id);
          page = await fetchPage();
        }
        if (page === null) {
          // Server says this session doesn't exist (HTTP 404). Hand it back
          // to the host so they can redirect to the draft surface instead of
          // leaving the user staring at an empty active-chat shell.
          forgetCachedChatMessages(queryClient, id);
          onSessionNotFoundRef.current?.(id);
          return;
        }
        if (id === mainSessionIdRef.current) chain.onPage(page.messages);
        const newestMessages = page.messages;
        const restart =
          cachedBeforeFetch !== undefined ||
          startsNewHistory(messagesRef.current.get(id) ?? [], {
            messages: newestMessages,
            hasOlder: page.nextCursor !== null,
          });
        const fetchedMessages = page.messages;
        if (fetchedMessages.some((message) => message.traceArchived))
          traceArchivedSessionsRef.current.add(id);
        else traceArchivedSessionsRef.current.delete(id);
        const dropMessageIds = localBeforeFetch;
        // A row sent while the page was on the way stays when the history starts over.
        // So does one that came in live over the cached messages.
        const keepMessageIds = new Set([
          ...[...(localOptimisticMessageIdsRef.current.get(id) ?? [])].filter(
            (messageId) => !localBeforeFetch?.has(messageId),
          ),
          ...(cachedBeforeFetch
            ? (messagesRef.current.get(id) ?? [])
                .filter((message) => !cachedBeforeFetch.has(message.id))
                .map((message) => message.id)
            : []),
        ]);
        const commitMessages = () =>
          setMessages((prev) => {
            const next = new Map(prev);
            next.set(
              id,
              mergeLatestMessagePage(next.get(id) ?? [], fetchedMessages, {
                restart,
                dropMessageIds,
                keepMessageIds,
              }),
            );
            return next;
          });
        // A refetch of the newest page leaves older loaded pages, and the
        // cursor that reaches past them, as they are. The cursor lands in the
        // same commit as the messages, so what runs when they draw, such as a
        // search result's jump, knows whether older history remains.
        const setsCursor = !loadedSessionsRef.current.has(id) || restart;
        const commitPage = () => {
          commitMessages();
          if (setsCursor) setOlderCursor(id, page.nextCursor);
          if (id === mainSessionIdRef.current) setNewestPageLoaded(true);
        };
        const handLayoutToHost = onSessionLayoutRef.current;
        if (handLayoutToHost && !loadedSessionsRef.current.has(id)) {
          // The host's layout store re-renders synchronously while this state
          // update is not, so flush both together: the tool panel and the
          // messages then appear in one frame instead of reflowing the chat.
          flushSync(() => {
            commitPage();
            handLayoutToHost(id, page.layout ?? null);
          });
        } else {
          commitPage();
        }
        if (localBeforeFetch) {
          const local = localOptimisticMessageIdsRef.current.get(id);
          for (const messageId of localBeforeFetch) local?.delete(messageId);
          if (local?.size === 0) localOptimisticMessageIdsRef.current.delete(id);
        }
        loadedSessionsRef.current.add(id);
        const came = !options.onlyNew || newestMessages.at(-1)?.id !== newestBefore;
        if (isReadVisibleSession(id) && came) {
          void markSessionRead(id);
        }
      } catch {
        // Leave the session unmarked so callers (auto-load + post-stream
        // refresh) can retry on the next trigger.
      }
    },
    [
      shareMode,
      isReadVisibleSession,
      markSessionRead,
      pageSize,
      setOlderCursor,
      chain.onPage,
      queryClient,
      sessionId,
      cachedAtOpen,
    ],
  );

  // A new message reactivates every turn's steps. Fetch server truth once,
  // rather than waiting for the new turn to finish or guessing the cutoff here.
  const refreshArchivedSession = useCallback(
    (sid: string) => {
      if (traceArchivedSessionsRef.current.delete(sid)) void loadMessages(sid, { force: true });
    },
    [loadMessages],
  );

  // Load messages when the main session changes (also covers initial mount).
  useEffect(() => {
    if (mainSessionId) {
      loadMessages(mainSessionId);
    }
  }, [mainSessionId, loadMessages]);

  // Subscribe to the main session's events through useLiveEvents.
  // A chat on a connection has no live topic: it reads itself again on a timer.
  const sessionEventIds = useMemo(
    () => (mainSessionId && !onConnection ? [mainSessionId] : []),
    [mainSessionId, onConnection],
  );
  // Turns a provider card explains: their end shows no error banner.
  const cardedTurnsRef = useRef(new Set<string>());
  const handleMessageInsert = useCallback(
    (sid: string, message: ChatMessage, rewritten: boolean) => {
      if (message.sessionId !== sid) return;
      // A provider failure card says why the turn stopped and what to do, so
      // the composer's error banner would only repeat it.
      if (message.content.includes('"provider_failure"')) {
        if (message.turnId) cardedTurnsRef.current.add(message.turnId);
        if (sid === mainSessionIdRef.current) setStreamError(null);
      }
      setMessages((prev) => {
        const next = new Map(prev);
        const existing = next.get(sid) ?? [];
        next.set(sid, mergeLiveMessage(existing, message, rewritten));
        return next;
      });
      if (sid === mainSessionIdRef.current) chain.onLive(message);
      refreshArchivedSession(sid);
      void markSessionRead(sid);
      onSessionMessageRef.current?.({ sessionId: sid, turnId: message.turnId ?? null });
    },
    [markSessionRead, refreshArchivedSession, chain.onLive],
  );
  const handleSessionName = useCallback(
    (sid: string, event: z.infer<typeof sessionNameSchema>) => {
      if (event.sessionId === sid && event.name) notifySessionsChanged();
    },
    [notifySessionsChanged],
  );
  const resyncSessionMessages = useCallback(
    (sid: string) => {
      void loadMessages(sid, { force: true });
    },
    [loadMessages],
  );

  useEffect(() => {
    if (!onConnection || !mainSessionId) return;
    const reread = () => {
      if (document.visibilityState !== "visible") return;
      void loadMessages(mainSessionId, { force: true, onlyNew: true });
      // Its Outputs hear no live change either: the next look reads them again.
      void queryClient.invalidateQueries({ queryKey: chatOutputsKey(mainSessionId) });
      // Nor its working folders and its model, which anyone on the team may change.
      refreshChatSettings(queryClient, mainSessionId);
      void pickSettled.current.then(refreshModels);
    };
    const timer = window.setInterval(reread, CONNECTION_CHAT_REREAD_MS);
    // Coming back to the tab reads it at once, not at the next tick.
    document.addEventListener("visibilitychange", reread);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", reread);
    };
  }, [onConnection, mainSessionId, loadMessages, queryClient, refreshModels]);

  // On session switch, snap to the bottom and re-engage stickiness. Ongoing
  // growth (streaming text, late media) is followed by the hook's ResizeObserver
  // — no per-render scroll effect needed.
  useEffect(() => {
    if (mainSessionId) scrollToBottom("auto");
  }, [mainSessionId, scrollToBottom]);

  const consumeStream = useCallback(
    // Resolves true once the turn reported a terminal event (`done` or
    // `stream_error`); false means the transport ended first.
    async (res: Response, sessionId: string, turnId: string): Promise<boolean> => {
      if (!res.body) {
        setStreamError(t("stream.errors.emptyStream"));
        return false;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      // Live snapshot mirror: server emits segment_upsert + summary_update;
      // we upsert by id and replace the summary. Insertion order in segArr
      // matches the server's segment ordinals because the server emits each
      // segment's first upsert in ordinal order.
      const segArr: TraceSegment[] = [];
      const segIdx = new Map<string, number>();
      // The last `summary_update`. Until one arrives, a reattached turn keeps
      // its saved summary, looked up at each flush because the transcript may
      // still be loading when the stream opens.
      let replayedSummary: TraceSnapshot["summary"] | null = null;
      const flushSnapshot = () => {
        const summary = replayedSummary ??
          savedTraceSummary(
            messagesRef.current.get(sessionId),
            runningTurnIdOf(streamingSessionsRef.current.get(sessionId)) ?? turnId,
          ) ?? {
            distinctApps: [],
            totalSteps: 0,
            invocationCounts: {},
          };
        updateSessionSnapshot(sessionId, turnId, { segments: segArr.slice(), summary });
      };
      let shouldStop = false;

      while (!shouldStop) {
        // Stall watchdog: race each read against the keepalive-derived
        // timeout. A silently-dead connection (the mobile failure mode)
        // never rejects the read — it just stops delivering bytes — so
        // without this the loop hangs forever and the session's streaming
        // entry is never released.
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          reader.read(),
          new Promise<"stalled">((resolve) => {
            stallTimer = setTimeout(() => resolve("stalled"), STREAM_STALL_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(stallTimer));
        if (result === "stalled") {
          // Dead connection. Release the reader; followTurn reopens the
          // same turn's stream.
          void reader.cancel().catch(() => {});
          break;
        }
        const { done, value } = result;
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Trim the buffer to the last complete event boundary BEFORE parsing,
        // so a partial trailing event doesn't fire early (e.g. a half-arrived
        // `done` flipping `shouldStop`).
        const lastDoubleNewline = buffer.lastIndexOf("\n\n");
        let completed = "";
        if (lastDoubleNewline !== -1) {
          completed = buffer.slice(0, lastDoubleNewline + 2);
          buffer = buffer.slice(lastDoubleNewline + 2);
        }
        const events = parseSSEEvents(completed);

        for (const evt of events) {
          if (evt.event === "done") {
            try {
              const payload = JSON.parse(evt.data) as DoneEventData;
              // Model-resolution failures are persisted as assistant error
              // messages, so they render once in the conversation rather than
              // being duplicated above the composer.
              // The composer banner belongs to the chat's own turn, as for
              // reconnect errors below; a background turn's failure stays off it.
              if (
                !payload.success &&
                payload.error &&
                !isModelResolutionErrorCode(payload.code) &&
                !cardedTurnsRef.current.has(turnId) &&
                sessionId === mainSessionIdRef.current
              ) {
                setStreamError({
                  message: payload.error,
                  ...(payload.code ? { code: payload.code } : {}),
                  ...(payload.provider ? { provider: payload.provider } : {}),
                  ...(payload.reason ? { reason: payload.reason } : {}),
                });
              }
            } catch {
              // ignore parse errors
            }
            if (isReadVisibleSession(sessionId)) setTurnEnds((n) => n + 1);
            shouldStop = true;
            break;
          }
          if (evt.event === "stream_error") {
            try {
              const payload = JSON.parse(evt.data) as Partial<DoneEventData>;
              if (
                payload.error &&
                !isModelResolutionErrorCode(payload.code) &&
                !cardedTurnsRef.current.has(turnId) &&
                sessionId === mainSessionIdRef.current
              ) {
                setStreamError({
                  message: payload.error,
                  ...(payload.code ? { code: payload.code } : {}),
                  ...(payload.provider ? { provider: payload.provider } : {}),
                  ...(payload.reason ? { reason: payload.reason } : {}),
                });
              }
            } catch {
              // ignore parse errors
            }
            if (isReadVisibleSession(sessionId)) setTurnEnds((n) => n + 1);
            shouldStop = true;
            break;
          }
          if (evt.event === "segment_upsert") {
            try {
              const seg = JSON.parse(evt.data) as TraceSegment;
              const existing = segIdx.get(seg.id);
              if (existing !== undefined) {
                segArr[existing] = seg;
              } else {
                segIdx.set(seg.id, segArr.length);
                segArr.push(seg);
              }
              flushSnapshot();
              // Only the chat's own turn drives the host's workspace follow. A
              // background turn keeps its own trace without retargeting the host.
              if (sessionId === mainSessionIdRef.current) {
                onSessionMessageRef.current?.({ sessionId, turnId, segment: seg });
              }
            } catch {
              // ignore parse errors
            }
            continue;
          }
          if (evt.event === "summary_update") {
            try {
              replayedSummary = JSON.parse(evt.data) as TraceSnapshot["summary"];
              flushSnapshot();
            } catch {
              // ignore parse errors
            }
            continue;
          }
          if (evt.event === "assistant_text") {
            // Live preview of the latest assistant text block. The server
            // sends the block's accumulated text (not a delta) plus the
            // block's index within the turn; each event replaces the
            // previous one, and a higher blockIx replaces the block.
            try {
              const { blockIx, text } = JSON.parse(evt.data) as {
                blockIx?: number;
                text?: string;
              };
              updateSessionAssistantText(sessionId, turnId, blockIx ?? 0, text ?? "");
            } catch {
              // ignore parse errors
            }
            continue;
          }
          if (evt.event === "input_status") {
            try {
              const status = JSON.parse(
                evt.data,
              ) as import("@rome/api-types/trace-segments").InputStatusEvent;
              // An input from another caller has no local optimistic row. Load its
              // durable sender before first paint, without waiting for the reply.
              if (
                !(messagesRef.current.get(sessionId) ?? []).some(
                  (message) => message.id === status.inputId,
                )
              ) {
                void loadMessages(sessionId, { force: true });
              }
              setMessages((prev) => {
                const next = new Map(prev);
                next.set(
                  sessionId,
                  (prev.get(sessionId) ?? []).map((message) =>
                    message.id === status.inputId
                      ? { ...message, inputState: status.state, turnId: status.turnId }
                      : message,
                  ),
                );
                return next;
              });
            } catch {
              /* Reconnection reloads the durable input state. */
            }
            continue;
          }
          if (evt.event === "turn_id") {
            // A backend task names the agent turn it runs. The entry keeps the
            // `turnId` its stream was opened under; the transcript matches the
            // turn by this id.
            try {
              const { turnId: agentTurnId } = JSON.parse(evt.data) as { turnId?: string };
              if (agentTurnId) adoptSessionAgentTurn(sessionId, turnId, agentTurnId);
            } catch {
              // ignore parse errors
            }
            continue;
          }
          if (evt.event === "session_status") {
            // SSE-driven status lets the UI flip the
            // Send/Stop button without polling /stream-status.
            // No-op for now beyond letting it pass through; the per-session
            // streaming entry flips via locally-tracked send/stop.
            continue;
          }
          if (evt.event === "widget_placement") {
            // An action returned `place_widget`: mount the app's widget on the
            // freegrid without parking the agent. Placement keys by appId, so a
            // repeat placement retargets the existing tile (to the new
            // route/params) in place rather than stacking duplicates, and a
            // replayed `placementId` the layout already applied is skipped.
            try {
              const { placementId, appId, route, params } = JSON.parse(evt.data) as {
                placementId?: string;
                appId?: string;
                route?: string;
                params?: Record<string, string | number | boolean>;
              };
              // The chat's own turn owns the workspace; a background turn's
              // replayed placement would remount (and reset) a widget in use.
              if (appId && sessionId === mainSessionIdRef.current) {
                applyAgentPlacement(placementId, appId, route, params);
              }
            } catch {
              // ignore parse errors
            }
            continue;
          }
        }
      }

      return shouldStop;
    },
    [
      t,
      streamingSessionsRef,
      updateSessionSnapshot,
      updateSessionAssistantText,
      adoptSessionAgentTurn,
      isReadVisibleSession,
    ],
  );

  // Follow one turn to its end. A dropped SSE connection (mobile background,
  // network swap, stall) is not a turn outcome, so the live entry stays up and
  // the same turn's stream is reopened. The server replays a turn's stream —
  // including its terminal `done` for 30 s after it ends — and 404s once the
  // turn is gone, so each retry gets a definitive answer. Settlement is keyed
  // to this turnId: if Stop or a newer turn took the entry over, we just leave.
  // The persisted answer loads before the live preview is released.
  const followTurn = useCallback(
    async (sessionId: string, turnId: string): Promise<void> => {
      const ownsEntry = () =>
        isMountedRef.current && streamingSessionsRef.current.get(sessionId)?.turnId === turnId;
      let delayMs = TURN_RESUME_BASE_DELAY_MS;
      let shownError: string | null = null;
      let controller: AbortController;
      for (;;) {
        controller = createTurnStreamController(turnId);
        try {
          const res = await openTurnStream(turnId, controller.signal);
          if (res.status === 404) {
            if (isReadVisibleSession(sessionId)) setTurnEnds((n) => n + 1);
            break;
          }
          if (res.ok && res.body) {
            if (shownError) {
              const cleared = shownError;
              setStreamError((current) => (current === cleared ? null : current));
              shownError = null;
            }
            const openedAt = Date.now();
            if (await consumeStream(res, sessionId, turnId)) break;
            // Retry fast after a connection that held; keep backing off when
            // streams keep closing right away.
            if (Date.now() - openedAt >= TURN_RESUME_MAX_DELAY_MS) {
              delayMs = TURN_RESUME_BASE_DELAY_MS;
            }
          } else if (sessionId === mainSessionIdRef.current) {
            // The composer banner belongs to the chat's own turn; a background
            // turn retries quietly.
            // Rome answering nothing behind its proxy is a dropped
            // connection, and this loop already reconnects. It is named an
            // upgrade only when this page knows one is under way.
            shownError = isUnreachableStatus(res.status)
              ? isUpgradeUnderWay()
                ? t("stream.errors.updatingReconnecting")
                : t("stream.errors.reconnecting")
              : t("stream.errors.reconnectStatus", { status: res.status });
            setStreamError(shownError);
          }
        } catch {
          // Network blip or aborted reader: retry below.
        }
        // Hold the controller through the backoff so Stop's force-release or
        // unmount can still abort this follower. Both already settled the
        // turn, so an abort ends the follower at once; waiting out the
        // backoff would hold the send bookkeeping and swallow a new send.
        const { signal } = controller;
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const timer = setTimeout(resolve, delayMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        releaseTurnStreamController(turnId, controller);
        if (signal.aborted) return;
        delayMs = Math.min(delayMs * 2, TURN_RESUME_MAX_DELAY_MS);
        if (!ownsEntry()) return;
      }
      releaseTurnStreamController(turnId, controller);
      if (!isMountedRef.current) return;
      await loadMessages(sessionId, { force: true, dropLocalOptimistic: true });
      endSessionStream(sessionId, turnId);
    },
    [
      consumeStream,
      createTurnStreamController,
      releaseTurnStreamController,
      loadMessages,
      endSessionStream,
      isReadVisibleSession,
      streamingSessionsRef,
      t,
    ],
  );

  // Reattach to the session's in-flight turn, so on reload the live preview
  // picks up where it left off.
  const pollTurns = useCallback(
    async (reattachSessionId: string, isCancelled: () => boolean): Promise<TurnPollOutcome> => {
      // Skip if the foreground send is mid-flight (locallyStreaming was added
      // before its POST, so it catches the window before its per-session
      // entry exists) or a prior reattach hasn't drained yet.
      if (
        locallyStreamingSessionIdsRef.current.has(reattachSessionId) ||
        streamingSessionsRef.current.has(reattachSessionId)
      ) {
        return "busy";
      }
      // List in-flight turns by turnId. Reattach to the running
      // one (or the first queued one) — its events stream is keyed by
      // turnId, so reattach is unambiguous even if more turns arrive
      // while we're polling.
      const turns = await listSessionTurns(reattachSessionId);
      if (!turns || turns.length === 0 || isCancelled()) return "idle";
      // A foreground send may have started while the lookup was in flight.
      // It already follows its turn; a second follower would fight it for
      // the stream controller.
      if (locallyStreamingSessionIdsRef.current.has(reattachSessionId)) return "busy";

      const target = turns.find((t) => t.status === "running") ?? turns[0];
      startSessionStream(reattachSessionId, target.turnId, target.quiet);
      // A backend turn already listed under its agent turn id hides its saved
      // trace from the first render, before the replayed `turn_id` arrives.
      if (target.agentTurnId) {
        adoptSessionAgentTurn(reattachSessionId, target.turnId, target.agentTurnId);
      }
      setStreamError(null);
      // Not cancelled with the poll: followTurn ends with its turn (or on
      // unmount), and the entry it holds pauses the poll meanwhile.
      await followTurn(reattachSessionId, target.turnId);
      return "followed";
    },
    [followTurn, startSessionStream, adoptSessionAgentTurn, streamingSessionsRef],
  );
  // A `session_running` event or a reconnect kicks the poll, so its timer is
  // only a fallback for a lost event.
  // A chat on a connection's turns are not followed by its chat id: its
  // reread brings what they said.
  const kickTurnPoll = useTurnPoll(
    onConnection ? null : activeSessionId,
    { paused: isActiveSessionStreaming, revision: streamReconnectRevision },
    pollTurns,
  );
  const handleSessionRunning = useCallback(
    (event: z.infer<typeof sessionRunningSchema>) => {
      if (event.sessionId !== mainSessionIdRef.current) return;
      // A turn queued or ended with the chat still running is one to follow.
      if (event.running) kickTurnPoll();
      // The chat stopped: what its last turn left, such as an error, may have
      // come after the last read, and no message event announces it. A turn
      // too short for this tab to follow ends here alone. `turnEnds` stays: a
      // task's change of state sends this too, with no turn ended.
      else {
        resyncSessionMessages(event.sessionId);
        refreshChatSettings(queryClient, event.sessionId);
        void pickSettled.current.then(refreshModels);
      }
    },
    [kickTurnPoll, resyncSessionMessages, queryClient, refreshModels],
  );
  // Events missed while the stream was down may include a turn's start.
  const handleSessionEventsReconnect = useCallback(
    (sid: string) => {
      setLiveReactions(new Map());
      setLiveStatuses(new Map());
      setLiveCards(new Map());
      setPromptSuggestion(null);
      // The word before the drop may be stale; the server replays the latest
      // to the new subscription.
      setLiveWriting((prev) => {
        if (!prev.has(sid)) return prev;
        const next = new Map(prev);
        next.delete(sid);
        return next;
      });
      resyncSessionMessages(sid);
      // A card on an older page than the reload reads how its approval stands.
      emitChatReconnected();
      if (sid === mainSessionIdRef.current) {
        kickTurnPoll();
        // A turn may have ended meanwhile. `turnEnds` stays: it says one did.
        refreshChatSettings(queryClient, sid);
        void pickSettled.current.then(refreshModels);
      }
    },
    [resyncSessionMessages, kickTurnPoll, queryClient, refreshModels],
  );

  // Shared lifecycle for "post a turn → attach SSE → consume" so both the
  // composer send and the inline app-component submit go through the same
  // bookkeeping (inflight turn set, optimistic user row, stream attach,
  // teardown). Callers supply the post payload + the optimistic user message
  // content (already JSON-serialized MessagePart[]).
  // DOMException("AbortError") from an aborted XHR/fetch; matched by name so
  // it survives the structured-clone boundaries these errors cross.
  const isAbortError = (err: unknown): boolean =>
    err instanceof DOMException ? err.name === "AbortError" : (err as Error)?.name === "AbortError";

  const runTurnLifecycle = useCallback(
    async (
      sendingSessionId: string,
      postTurn: () => Promise<PostTurnResult>,
      optimisticUserContent: string,
      // The client-minted input id, when the row may show before the POST
      // settles. The server keeps it as the message id, so the accepted row
      // replaces this one in place instead of mounting a second bubble.
      immediateInputId?: string,
    ): Promise<void> => {
      setStreamError(null);
      // The composer empties at once, and the server ends the suggestion only later.
      setPromptSuggestion(null);
      // Sending re-engages stickiness so the user follows their own message and
      // the reply, even if they'd scrolled up to read history.
      scrollToBottom("auto");
      const wasLocallyStreaming = locallyStreamingSessionIdsRef.current.has(sendingSessionId);
      locallyStreamingSessionIdsRef.current.add(sendingSessionId);
      const sentAt = new Date().toISOString();

      const putUserMessage = (message: ChatMessage, replacesId?: string) => {
        const localIds =
          localOptimisticMessageIdsRef.current.get(sendingSessionId) ?? new Set<string>();
        localIds.add(message.id);
        localOptimisticMessageIdsRef.current.set(sendingSessionId, localIds);
        setMessages((prev) => {
          const next = new Map(prev);
          next.set(
            sendingSessionId,
            mergeChatMessage(next.get(sendingSessionId) ?? [], message, replacesId),
          );
          return next;
        });
      };
      const dropImmediateMessage = () => {
        if (!immediateInputId) return;
        localOptimisticMessageIdsRef.current.get(sendingSessionId)?.delete(immediateInputId);
        setMessages((prev) => {
          const existing = prev.get(sendingSessionId);
          if (!existing?.some((m) => m.id === immediateInputId)) return prev;
          const next = new Map(prev);
          next.set(
            sendingSessionId,
            existing.filter((m) => m.id !== immediateInputId),
          );
          return next;
        });
      };
      if (immediateInputId) {
        putUserMessage({
          id: immediateInputId,
          sessionId: sendingSessionId,
          turnId: null,
          inputState: "submitted",
          role: "user",
          content: optimisticUserContent,
          createdAt: sentAt,
          sender: viewerSenderRef.current,
        });
      }

      // The POST result is the acceptance boundary. Whether the composer clears
      // or restores the user's input hinges on this result alone — never on the
      // SSE stream's fate. A turn the server
      // accepted is submitted, full stop; a stream that drops afterwards must
      // not reject back to the composer and bounce the already-sent text into
      // the textarea (the original bug). So a failed submit rejects here; a
      // dropped stream never does.
      const result = await postTurn().catch((err: unknown) => {
        // Transport failure posting the turn — a genuine failed submit.
        dropImmediateMessage();
        if (!wasLocallyStreaming) locallyStreamingSessionIdsRef.current.delete(sendingSessionId);
        setStreamReconnectRevision((revision) => revision + 1);
        // A cancelled attachment upload is a deliberate act, not a failure:
        // the composer already restored the draft, so an error banner would
        // just be noise about something the user chose.
        if (!isAbortError(err)) setStreamError(t("stream.errors.sendInvalidResponse"));
        throw err;
      });
      if (!result.ok) {
        dropImmediateMessage();
        if (!wasLocallyStreaming) locallyStreamingSessionIdsRef.current.delete(sendingSessionId);
        setStreamReconnectRevision((revision) => revision + 1);
        const message =
          result.message ||
          (result.status === 0
            ? t("stream.errors.sendInvalidResponse")
            : isUnreachableStatus(result.status)
              ? t(isUpgradeUnderWay() ? "stream.errors.updating" : "stream.errors.unreachable")
              : t("stream.errors.sendStatus", { status: result.status }));
        setStreamError({
          message,
          ...(result.code ? { code: result.code } : {}),
          ...(result.provider ? { provider: result.provider } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
        });
        throw new Error(result.message || `post turn failed (${result.status})`);
      }

      refreshArchivedSession(sendingSessionId);
      const createResp: CreateTurnResponse = result.data;
      const pendingTurnId = createResp.turnId;
      const turnsForSession = inflightTurnsRef.current.get(sendingSessionId) ?? new Set<string>();

      const userMsg: ChatMessage = {
        id: createResp.inputId ?? immediateInputId ?? randomUUID(),
        sessionId: sendingSessionId,
        turnId: pendingTurnId,
        inputState: createResp.inputState ?? (createResp.inputId ? "queued" : undefined),
        role: "user",
        // The stored message, as a reload shows it: an upload's line links its
        // asset, which the text built before the POST cannot.
        content: createResp.content ?? optimisticUserContent,
        createdAt: sentAt,
        sender: viewerSenderRef.current,
      };
      putUserMessage(userMsg, immediateInputId);
      // Guardian inputs have no live insert event. Read the focused chain
      // at acceptance, not after a potentially long-running answer ends.
      if (sendingSessionId === mainSessionIdRef.current) void chain.reconcile();

      // Appending input does not own a second stream or replace the live tail.
      // Late follow-up turns are discovered by the existing reattach loop.
      if (turnsForSession.size || streamingSessionsRef.current.has(sendingSessionId)) {
        if (!turnsForSession.size) locallyStreamingSessionIdsRef.current.delete(sendingSessionId);
        return;
      }
      if (!pendingTurnId) {
        locallyStreamingSessionIdsRef.current.delete(sendingSessionId);
        setStreamReconnectRevision((revision) => revision + 1);
        return;
      }
      turnsForSession.add(pendingTurnId);
      inflightTurnsRef.current.set(sendingSessionId, turnsForSession);
      startSessionStream(sendingSessionId, pendingTurnId);

      // The turn is already submitted, so a failed attach or a mid-stream drop
      // must never reject this function — that rejection is what used to
      // restore the already-sent input. followTurn rides out dropped
      // connections and settles only when the turn itself ends.
      void (async () => {
        try {
          await followTurn(sendingSessionId, pendingTurnId);
        } finally {
          const turns = inflightTurnsRef.current.get(sendingSessionId);
          if (turns) {
            turns.delete(pendingTurnId);
          }
          const currentEntry = streamingSessionsRef.current.get(sendingSessionId);
          if (currentEntry?.turnId === pendingTurnId) {
            const remaining = turns ? Array.from(turns) : [];
            const next = remaining[0];
            if (next) {
              startSessionStream(sendingSessionId, next);
            }
          }
          if (!turns || turns.size === 0) {
            inflightTurnsRef.current.delete(sendingSessionId);
            locallyStreamingSessionIdsRef.current.delete(sendingSessionId);
            setStreamReconnectRevision((revision) => revision + 1);
            endSessionStream(sendingSessionId, pendingTurnId);
          }
        }
      })();
    },
    [
      followTurn,
      endSessionStream,
      startSessionStream,
      streamingSessionsRef,
      t,
      scrollToBottom,
      refreshArchivedSession,
      chain.reconcile,
    ],
  );

  // A voice conversation's words not sent yet, which grow at the end of the
  // transcript. Once Rome sends the turn, it shows as the message it was sent
  // as, so the stored message takes its place when the chat loads it.
  const [voiceHeard, setVoiceHeard] = useState("");
  const showVoiceTurn = useCallback((text: string, inputId: string) => {
    const sessionId = mainSessionIdRef.current;
    setVoiceHeard("");
    if (!sessionId) return;
    const localIds = localOptimisticMessageIdsRef.current.get(sessionId) ?? new Set<string>();
    localIds.add(inputId);
    localOptimisticMessageIdsRef.current.set(sessionId, localIds);
    const message: ChatMessage = {
      id: inputId,
      sessionId,
      turnId: null,
      inputState: "submitted",
      role: "user",
      content: JSON.stringify([{ type: "text", content: text }]),
      createdAt: new Date().toISOString(),
      sender: viewerSenderRef.current,
    };
    setMessages((prev) => {
      const next = new Map(prev);
      next.set(sessionId, mergeChatMessage(next.get(sessionId) ?? [], message));
      return next;
    });
  }, []);

  // A chat that refused the voice conversation's turn stored nothing: the
  // chat loads again without the message that showed it as sent.
  const voiceStopped = useCallback(
    (reason: ConversationStopReason) => {
      const sessionId = mainSessionIdRef.current;
      if (reason !== "chat-refused" || !sessionId) return;
      void loadMessages(sessionId, { force: true, dropLocalOptimistic: true });
    },
    [loadMessages],
  );

  // A draft's session is created once, shared by its first send and a voice
  // conversation started in it, so the two never make two chats.
  const pendingSessionRef = useRef<Promise<string> | null>(null);
  const ensureSession = useCallback((create: () => Promise<string>) => {
    if (mainSessionIdRef.current) return Promise.resolve(mainSessionIdRef.current);
    pendingSessionRef.current ??= create().finally(() => {
      pendingSessionRef.current = null;
    });
    return pendingSessionRef.current;
  }, []);
  const adoptSession = useCallback(
    (id: string, agentMention: AgentMention | null = null) => {
      if (mainSessionIdRef.current === id) return;
      // The refs normally follow the render that adopts the session. A turn
      // can start before that render, and its stream reads them to decide
      // which session's end counts as read and which may move the workspace.
      mainSessionIdRef.current = id;
      setCreatedAgentMention(agentMention);
      setCreatedSessionId(id);
      onSessionCreated?.(id);
      notifySessionsChanged();
    },
    [onSessionCreated, notifySessionsChanged],
  );

  // A voice conversation started in a draft creates its session, as the
  // draft's first send would, and talks in it. A draft left meanwhile stays
  // left: the chat is made, but nothing moves to it.
  const startConversationChat = useCallback(async () => {
    if (!startSession) throw new Error("This draft cannot start a chat");
    // A message sent meanwhile waits for the same chat.
    const id = await ensureSession(() => startSession(() => creatingSessionRef.current));
    if (isMountedRef.current) adoptSession(id);
    return id;
  }, [startSession, ensureSession, adoptSession]);

  // Send a turn into the active session. The composer owns the input state
  // (text/uploads/options); this handler builds the POST and delegates the
  // turn lifecycle to runTurnLifecycle.
  //
  // The session decides whether input joins the active run or starts the next.
  const handleComposerSend = useCallback(
    async (snapshot: ChatComposerSnapshot, controls: ChatComposerSendControls) => {
      let sendingSessionId = mainSessionIdRef.current;
      if (!sendingSessionId) {
        // A repeat submit (a double Enter) would otherwise create a second session.
        if (creatingSessionRef.current) return;
        creatingSessionRef.current = true;
        try {
          sendingSessionId = await ensureSession(async () =>
            startSession
              ? startSession(() => true)
              : (
                  await createSession({
                    name: t("sidebar.newChat"),
                    projectPath: snapshot.projectPath,
                    largeModelSelection: snapshot.largeModelSelection,
                    geminiRevision: snapshot.geminiRevision,
                    reasoningEffort: snapshot.reasoningEffort,
                    agentName: snapshot.agentMention?.agentName,
                    deviceFolder: snapshot.deviceFolder
                      ? {
                          deviceId: snapshot.deviceFolder.deviceId,
                          path: snapshot.deviceFolder.path,
                        }
                      : undefined,
                  })
                ).id,
          );
          controls.onSessionCreated?.();
        } catch (error) {
          setStreamError(
            // A topic chat's start answers why a working folder it was given is refused.
            (error instanceof ChatApiError || error instanceof FetchJsonError) && error.message
              ? snapshot.deviceFolder && error.status === 409
                ? // Core answers a folder it could not check with a DeviceFilesErrorCode.
                  t(`project.devices.errors.${error.message}`, {
                    defaultValue: t("project.devices.errors.unavailable"),
                  })
                : error.message
              : t("stream.errors.createChatFallback"),
          );
          throw error;
        } finally {
          creatingSessionRef.current = false;
        }
        adoptSession(sendingSessionId, snapshot.agentMention ?? null);
      }
      // A comment from an app's page or a file goes as part of the text.
      // Never fold a private path or app URL into plain text for OpenCode.
      // Until an existing chat loads, its provider may still be unknown.
      const omitSources =
        !!openCodeCandidate(snapshot.largeModelSelection ?? storedModelSelection) ||
        (!concierge && !!mainSessionId && (sessionLoading || !sessionKind));
      // Concierge hands work to task chats, which see their own workspace.
      // An app chat sends only its app's tab, whose page its header links.
      // Read before the pictures load: another chat may be open after.
      const ws = concierge
        ? appChatId
          ? appTabOnly(snapshotWorkspaceForSend(workspaceContextRegistry), appChatId)
          : null
        : snapshotWorkspaceForSend(workspaceContextRegistry);
      let pictures: Awaited<ReturnType<typeof attachPictures>>;
      try {
        pictures = await attachPictures(
          snapshot.comments ?? [],
          snapshot.uploads.map((upload) => upload.file.name),
          controls.signal,
        );
      } catch (error) {
        if (!controls.signal?.aborted && mainSessionIdRef.current === sendingSessionId)
          setStreamError(t("comment.pictureUnreadable"));
        throw error;
      }
      const files = [...snapshot.uploads.map((upload) => upload.file), ...pictures.files];
      // The composer checked its attachments before the pictures joined them.
      if (pictures.files.length > 0 && uploadsTooLarge(files.map((file) => ({ file })))) {
        const limit = Math.round(MAX_MESSAGE_UPLOAD_BYTES / (1024 * 1024));
        if (mainSessionIdRef.current === sendingSessionId)
          setStreamError(t("composer.uploadsTooLarge", { limit }));
        throw new Error("Too large to send");
      }
      const { text: sentText, comments } = foldSourcedComments(
        snapshot.text,
        pictures.comments,
        omitSources,
      );
      const baseOptimisticText = buildOptimisticUserText(
        sentText,
        files.map((file) => ({ file })),
      );
      // Mirror the server's persisted form for a structured skill turn
      // (`/<name> task`) so the optimistic row matches what the reload shows.
      const optimisticText = snapshot.skillName
        ? `/${artifactLocalName(snapshot.skillName)}${
            baseOptimisticText.trim() ? ` ${baseOptimisticText}` : ""
          }`
        : baseOptimisticText;
      const last = chain.focus && lastTextMessage(chain.focus.messages);
      const replyTo = snapshot.replyTo ?? (last ? targetOf(last) : undefined);
      // The quote shows at once; the accepted row carries the server's snapshot of it.
      const optimisticContent = JSON.stringify([
        ...(replyTo
          ? [
              {
                type: "reply_to",
                messageId: replyTo.messageId,
                author: replyTo.author,
                ...(replyTo.name ? { name: replyTo.name } : {}),
                text: replyTo.preview,
              },
            ]
          : []),
        ...commentParts(comments),
        { type: "text", content: optimisticText },
      ]);
      await runTurnLifecycle(
        sendingSessionId,
        async () => {
          const formData = new FormData();
          formData.set("text", sentText);
          if (snapshot.inputId) formData.set("inputId", snapshot.inputId);
          if (snapshot.skillName) formData.set("skillName", snapshot.skillName);
          if (snapshot.largeModelSelection)
            formData.set("largeModelSelection", snapshot.largeModelSelection);
          if (snapshot.reasoningEffort) formData.set("reasoningEffort", snapshot.reasoningEffort);
          if (concierge) formData.set("priority", snapshot.priority ?? "now");
          // An explicit reply wins; otherwise a focused chain supplies its last
          // text message without changing the composer's reply draft.
          if (replyTo) {
            for (const [name, value] of Object.entries(replyFormFields(replyTo))) {
              formData.set(name, value);
            }
          }
          if (comments.length > 0) formData.set("comments", commentFormField(comments));
          for (const file of files) formData.append("files", file);
          if (ws) formData.set("workspace", JSON.stringify(ws));
          // The turn reads the chat's working folders, so one just changed is
          // stored first, and a change that failed holds the message back.
          if (!(await foldersStored(sendingSessionId))) {
            return { ok: false, status: 409, message: t("stream.errors.foldersNotStored") };
          }
          // POST returns JSON `{ turnId }`. SSE lives on a
          // separate GET keyed by turnId.
          const accepted = await postSessionTurn(sendingSessionId, formData, {
            onUploadProgress: files.length ? controls.onUploadProgress : undefined,
            signal: controls.signal,
          });
          return accepted;
        },
        optimisticContent,
        // A text-only send shows its bubble at once. An upload keeps its text
        // in the composer until the server accepts it, so its bubble waits too.
        files.length === 0 ? snapshot.inputId : undefined,
      );
    },
    [
      runTurnLifecycle,
      workspaceContextRegistry,
      t,
      startSession,
      ensureSession,
      adoptSession,
      concierge,
      storedModelSelection,
      mainSessionId,
      sessionLoading,
      sessionKind,
      chain.focus,
    ],
  );

  // An inline app component submitted its result. Posts an `interaction_result`
  // part (the same resolution shape a workspace surface uses): it's persisted so
  // the card re-renders read-only on reload, and the server builds the resuming
  // turn's prompt from the artifact — the client no longer hands the model prose.
  // The reasoning metadata is pulled from the composer so this turn matches
  // what onSend would have sent — otherwise the server silently falls back to
  // the stored reasoningEffort setting.
  const handleSubmitAppComponent = useCallback(
    async (sendingSessionId: string, toolUseId: string, output: Record<string, unknown>) => {
      // Post to the session that owns the component (the block's row).
      if (!sendingSessionId) return;
      const parts = [{ type: "interaction_result", toolUseId, output }];
      const meta = composerRef.current?.getMetadataSnapshot();
      const body: Record<string, unknown> = { parts };
      if (meta?.reasoningEffort) body.reasoningEffort = meta.reasoningEffort;
      const ws = snapshotWorkspaceForSend(workspaceContextRegistry);
      if (ws) body.workspace = ws;
      await runTurnLifecycle(
        sendingSessionId,
        () => postSessionTurnJson(sendingSessionId, body),
        JSON.stringify(parts),
      );
    },
    [runTurnLifecycle, workspaceContextRegistry],
  );

  // The chat's own turn fields, which a widget sends with every event: core
  // uses them only when the event starts a turn.
  const widgetTurnFields = useCallback(() => {
    const meta = composerRef.current?.getMetadataSnapshot();
    const turn: Record<string, unknown> = {};
    if (meta?.reasoningEffort) turn.reasoningEffort = meta.reasoningEffort;
    const ws = snapshotWorkspaceForSend(workspaceContextRegistry);
    if (ws) turn.workspace = ws;
    return turn;
  }, [workspaceContextRegistry]);

  // A widget's event may start a turn that ends before the poll sees it run,
  // and the guardian's own answer is never announced: read the chat again.
  const widgetHost = useMemo<WidgetHost>(
    () => ({
      turnFields: widgetTurnFields,
      onSettled: () => {
        const sid = mainSessionIdRef.current;
        if (!sid) return;
        resyncSessionMessages(sid);
        kickTurnPoll();
      },
    }),
    [widgetTurnFields, resyncSessionMessages, kickTurnPoll],
  );

  const handleDismissAppComponent = useCallback(
    async (sessionId: string, toolUseId: string) => {
      await handleSubmitAppComponent(sessionId, toolUseId, { dismissed: true });
    },
    [handleSubmitAppComponent],
  );

  // Stop generation for the active streaming session by targeting
  // the specific running turnId; queued turns behind it run normally.
  const stopMessage = useCallback(async () => {
    const sid = mainSessionIdRef.current;
    if (!sid) return;
    const turnId = streamingSessionsRef.current.get(sid)?.turnId ?? null;
    if (!turnId) return;
    const targetController = turnStreamControllersRef.current.get(turnId);

    // A dead SSE connection can miss `done`. Release it only after the server
    // confirms this turn ended; accepting Stop is not confirmation of exit.
    const forceReleaseIfStuck = (delayMs: number, confirmedFinished = false) => {
      const stillOwnsStream = () =>
        streamingSessionsRef.current.get(sid)?.turnId === turnId &&
        turnStreamControllersRef.current.get(turnId) === targetController;
      setTimeout(async () => {
        if (!stillOwnsStream()) return;
        if (!confirmedFinished) {
          const turns = await listSessionTurns(sid).catch(() => null);
          if (!turns || turns.some((turn) => turn.turnId === turnId)) return;
          if (!stillOwnsStream()) return;
        }
        targetController?.abort();
        endSessionStream(sid, turnId);
        void loadMessages(sid, { force: true, dropLocalOptimistic: true });
      }, delayMs);
    };

    try {
      const res = await interruptTurn(turnId);
      if (res.status === 404) {
        // The turn already finished server-side (stop landed late, or the
        // local entry outlived a dead stream) — release the stale entry now.
        forceReleaseIfStuck(0, true);
      } else if (res.ok) {
        // Interrupt accepted. A healthy stream flips the UI via `done`
        // within moments; the grace-period check only fires on a dead one.
        forceReleaseIfStuck(STOP_FORCE_RELEASE_GRACE_MS);
      } else {
        const message = plainErrorText(await res.text().catch(() => ""));
        setStreamError(
          message ||
            (isUnreachableStatus(res.status)
              ? t(isUpgradeUnderWay() ? "stream.errors.updating" : "stream.errors.unreachable")
              : t("stream.errors.stopStatus", { status: res.status })),
        );
      }
    } catch {
      setStreamError(t("stream.errors.stopFallback"));
    }
  }, [streamingSessionsRef, endSessionStream, loadMessages, t]);

  const displayedStreaming = isActiveSessionStreaming;
  const cardWaits = useMemo(
    () =>
      isAwaitingApproval(view) || waitingTaskCardMessages(view.displayMessages, liveCards).size > 0,
    [view, liveCards],
  );
  const suggestion =
    promptSuggestion?.sessionId === mainSessionId &&
    !cardWaits &&
    !displayedStreaming &&
    !awaitingGuardian &&
    !lockedByCard &&
    !chain.focus
      ? promptSuggestion?.text
      : null;

  // The grouped speaker rows. Memoized so a streaming turn never rebuilds the
  // transcript. runningTurnId and isStreaming change only at turn boundaries,
  // and once more when a backend turn names its agent turn.
  const rows = useMemo(
    () =>
      buildRows(spokenReply.messages, identityBySession, mainIdentity, {
        runningTurnId,
        isStreaming: isActiveSessionStreaming,
      }),
    [
      spokenReply.messages,
      identityBySession,
      mainIdentity,
      runningTurnId,
      isActiveSessionStreaming,
    ],
  );

  // Concierge before its first message. It waits for the history fetch, so a
  // chat with messages never flashes the guidance while they load.
  // A topic chat's draft, before its first send, shows the same empty state.
  const conciergeEmpty =
    concierge &&
    (!mainSessionId || (messages.has(mainSessionId) && rows.length === 0 && !transcriptWaits)) &&
    !displayedStreaming &&
    !voiceHeard;
  // A draft, or a blank Concierge chat with a greeting: the greeting and the
  // composer lay out as one page instead of a transcript, so the main chat
  // and a new topic chat open alike. A draft's first send leaves the page at
  // once, as before, rather than once its message is back.
  const blankPage = !mainSessionId || (conciergeEmpty && blankGreeting != null && !startSession);
  // The pinned tab shows with a transcript, out of a reply chain in focus and share mode.
  const showPinnedTab = Boolean(
    pinnedMessages && pinnedMessages.pins.length > 0 && !chain.focus && !blankPage && !shareMode,
  );
  // The row under a Concierge chat's composer, once the chat exists and can be
  // changed. Share mode puts it away with the composer.
  const hasQuickBar = concierge && Boolean(mainSessionId) && !isArchived;
  // A fork's bar has no model entry: its model cannot be picked.
  const barHasModel = hasQuickBar && (!isForkChat || onConnection);
  // The bar's model entry says a chat is pinned. A pinned chat without one says
  // it in its last row, with one way back, an empty one too.
  const pinnedHint =
    mainSessionId && shownPin && shownPin.providerId !== "opencode" && !barHasModel ? (
      <PinnedModelHint
        sessionId={mainSessionId}
        pinnedModel={shownPin}
        disabled={sessionLoading}
        onFollowed={followedDefault}
      />
    ) : null;

  // The composer is memoized so a streaming turn does not render it, which only
  // holds while what it is handed keeps its identity.
  const composerModelSelection = useMemo(
    () =>
      chatModelPickable ? { value: chatModelValue, onChange: pickChatModel, autoModel } : undefined,
    [chatModelPickable, chatModelValue, pickChatModel, autoModel],
  );
  const stopComposerTurn = useCallback(() => void stopMessage(), [stopMessage]);
  useChatTabStatus(
    isActiveSessionStreaming,
    awaitingGuardian,
    lastTurnFailed && !isActiveSessionStreaming,
    turnEnds,
  );

  // Share mode hides the composer, so it takes no dropped file: the drop is
  // refused rather than filed into a draft no one sees.
  const sharingRef = useRef(false);
  sharingRef.current = shareMode && Boolean(mainSessionId);
  // A narrow workspace shows the open tool pane in place of the chat.
  const toolTasksHost = useToolTasks();
  const paneCoversChat = toolTrace.paneOpen && Boolean(toolTasksHost?.compact);
  // Any of these stops listening: no one could see it listen. A task chat in
  // the side pane is hidden, not unmounted, while another tab shows, so its
  // field keeps a size and the voice input cannot tell by itself.
  const composerHidden = sharingRef.current || paneCoversChat || inPane?.active === false;

  // Ask Rome on an app's page or a file's preview in the side pane puts its
  // comment in this chat's composer (docs/domains/chats.md#comment). A pane
  // that covers the chat steps aside, so the composer shows with it. A task
  // chat in the pane takes none: the comment is for the chat the app or the
  // file is beside. Nor does a chat not made yet, whose draft would not keep it.
  const paneCoversChatRef = useRef(paneCoversChat);
  paneCoversChatRef.current = paneCoversChat;
  const addComment = replyDraft.addComment;
  // A file this chat opens over itself, in its Outputs sheet or a memory
  // file's sheet, puts its comment in this chat's own composer, a task chat's
  // in the side pane too. A chat not made yet takes none.
  const ownFileAskRome = useMemo<FileAskRomeTarget | null>(
    () =>
      mainSessionId && addComment
        ? { add: (comment) => addComment(comment), textOnly: textOnlyChat }
        : null,
    [mainSessionId, addComment, textOnlyChat],
  );
  const setPaneCollapsed = toolTrace.setPaneCollapsed;
  useEffect(() => {
    if (!workspaceEventBus || inPane || !addComment || !mainSessionId || onConnection) return;
    return workspaceEventBus.on<AskRomeComment>(ASK_ROME_COMMENT_EVENT, (comment) => {
      if (paneCoversChatRef.current) setPaneCollapsed(true);
      addComment(comment);
    });
  }, [workspaceEventBus, inPane, addComment, setPaneCollapsed, mainSessionId, onConnection]);
  useEffect(() => {
    if (composerHidden) composerRef.current?.stopVoiceInput();
  }, [composerHidden, composerRef]);
  // A shared chat takes no files: the composer is hidden while sharing.
  const fileDrop = useFileDropArea({
    onActiveChange: setIsDraggingFiles,
    refuse: () => sharingRef.current || onConnection,
    onDrop: (event) => {
      event.stopPropagation();
      const files = extractFilesFromDataTransfer(event.dataTransfer);
      if (files.length === 0) return;
      composerRef.current?.addFiles(files);
      composerRef.current?.focus();
    },
  });

  const refreshActiveSession = useCallback(() => {
    if (mainSessionId) {
      void loadMessages(mainSessionId, { force: true });
    }
  }, [mainSessionId, loadMessages]);

  // The block-level callbacks + resolved-interaction map, bundled once so the
  // memoized StaticTranscript stays stable across a streaming turn.
  // `interactionResults` is rebuilt whenever a message changes; kept by value, a
  // new message does not hand every transcript row new actions.
  const stableInteractionResults = useStableMap(interactionResults);
  // A chat on a connection takes no card answer, as a read-only viewer's.
  const blockActions = useMemo<BlockActions>(
    () => ({
      onApprovalResolved: refreshActiveSession,
      onSubmitAppComponent: onConnection ? NO_OP : handleSubmitAppComponent,
      onDismissAppComponent: onConnection ? NO_OP : handleDismissAppComponent,
      interactionResults: stableInteractionResults,
    }),
    [
      refreshActiveSession,
      handleSubmitAppComponent,
      handleDismissAppComponent,
      stableInteractionResults,
      onConnection,
    ],
  );

  // Keyed by (session, turn) so dismissal naturally clears when the turn
  // advances or the user switches sessions.
  const liveDismissedRef = useRef<{ sessionId: string; turnId: string } | null>(null);

  // The live trace always targets the session's running turn. One builder keeps
  // that (sessionId, turnId) pairing consistent across open + the keep-in-sync effect.
  const buildLiveTraceTarget = useCallback((): TraceDrawerTarget | null => {
    if (!activeSessionId || !runningTurnId) return null;
    return {
      kind: "live",
      sessionId: activeSessionId,
      turnId: runningTurnId,
      summary: currentSnapshot?.summary ?? {
        distinctApps: [],
        totalSteps: 0,
        invocationCounts: {},
      },
      segments: currentSnapshot?.segments ?? [],
      streaming: true,
    };
  }, [activeSessionId, runningTurnId, currentSnapshot]);

  const closeTraceDrawer = useCallback(() => {
    setTraceDrawerTarget((prev) => {
      if (prev?.kind === "live" && activeSessionId && runningTurnId) {
        liveDismissedRef.current = { sessionId: activeSessionId, turnId: runningTurnId };
      }
      return null;
    });
  }, [activeSessionId, runningTurnId]);

  // Open the live trace drawer on demand (e.g. via the trace trigger button).
  const revealTrace = toolTrace.reveal;
  const openLiveTraceDrawer = useCallback(() => {
    const target = buildLiveTraceTarget();
    if (!target) return;
    liveDismissedRef.current = null;
    setTraceDrawerTarget(target);
    revealTrace();
  }, [buildLiveTraceTarget, revealTrace]);

  const openStoredTraceDrawer = useCallback(
    (target: TraceDrawerTarget) => {
      setTraceDrawerTarget(target);
      revealTrace();
    },
    [revealTrace],
  );

  const openSubagentTraceDrawer = useCallback(
    (node: TraceSubagentSummary) => {
      setTraceDrawerTarget({
        kind: "turn",
        sessionId: node.sessionId,
        turnId: node.turnId,
        summary: node.traceSummary ?? {
          distinctApps: [],
          totalSteps: 0,
          invocationCounts: {},
        },
        dumpHref: `/api/sessions/${encodeURIComponent(node.sessionId)}/turns/${encodeURIComponent(node.turnId)}/trace.json`,
        running: node.status === "running",
      });
      revealTrace();
    },
    [revealTrace],
  );

  // Keep a live trace target in sync when the user has already opened it,
  // but don't auto-open the drawer on new streams.
  useEffect(() => {
    if (!isActiveSessionStreaming || !currentSnapshot) return;
    setTraceDrawerTarget((prev) =>
      prev?.kind === "live" ? (buildLiveTraceTarget() ?? prev) : prev,
    );
  }, [isActiveSessionStreaming, currentSnapshot, buildLiveTraceTarget]);

  // When the active stream ends, the live trace becomes that turn's stored
  // trace in place, so its tab stays where it is: a tab never closes by itself.
  useEffect(() => {
    if (isActiveSessionStreaming) return;
    setTraceDrawerTarget((prev) =>
      prev?.kind === "live"
        ? {
            kind: "turn",
            sessionId: prev.sessionId,
            turnId: prev.turnId,
            summary: prev.summary,
            dumpHref: `/api/sessions/${encodeURIComponent(prev.sessionId)}/turns/${encodeURIComponent(prev.turnId)}/trace.json`,
          }
        : prev,
    );
  }, [isActiveSessionStreaming]);

  // Clear drawer when switching sessions so we don't bleed one session's
  // trace into another.
  useEffect(() => {
    setTraceDrawerTarget(null);
  }, [mainSessionId]);

  // Offer the open trace to the tool pane as its Trace tab. The tab's close
  // button calls back into `closeTraceDrawer`, so closing there and closing
  // from here end the same way.
  const traceOwner = useId();
  const setToolTrace = toolTrace.set;
  const traceOpen = traceDrawerTarget !== null;
  const traceStreaming = traceDrawerTarget?.kind === "live" && traceDrawerTarget.streaming;
  const closeTraceRef = useRef(closeTraceDrawer);
  closeTraceRef.current = closeTraceDrawer;
  useEffect(() => {
    setToolTrace(
      traceOwner,
      traceOpen ? { streaming: traceStreaming, onClose: () => closeTraceRef.current() } : null,
    );
  }, [setToolTrace, traceOwner, traceOpen, traceStreaming]);
  useEffect(() => () => setToolTrace(traceOwner, null), [setToolTrace, traceOwner]);

  // Read through context, not the throwing hook: a chat may render outside a workspace.
  const workspaceStore = useContext(WorkspaceStoreContext);

  const conciergeActivity = useConciergeActivity(concierge ? (mainSessionId ?? null) : null);
  // The header's ⋯ menu opens the chat's task list: what runs for it.
  const taskList = useTaskList(concierge ? (mainSessionId ?? null) : null);
  // A dot on the quick bar's Tasks says a task chat needs its owner.
  const { needsYou: tasksNeedYou } = useChatTaskList(concierge ? (mainSessionId ?? null) : null);
  // On a narrow screen the task list's sheet covers the composer.
  useEffect(() => {
    if (taskList.sheetOpen) composerRef.current?.stopVoiceInput();
  }, [taskList.sheetOpen, composerRef]);
  // The files the chat's agent produced, opened from the header's button or
  // from a message's link to one of them. docs/domains/chats.md#outputs
  // Every chat has them, from its header's ⋯ menu.
  const outputsChatId = mainSessionId ?? null;
  const outputsPane = useOutputsPane(outputsChatId, { taskChats: concierge });
  useEffect(() => {
    if (outputsPane.sheetOpen) composerRef.current?.stopVoiceInput();
  }, [outputsPane.sheetOpen, composerRef]);
  // A finished turn may have written or shown a file, or moved one, which no
  // event says. A list nothing shows is only marked stale here, so the next
  // look at it, from the tab or a message's link, reads it again.
  useEffect(() => {
    if (turnEnds > 0 && outputsChatId) {
      void queryClient.invalidateQueries({ queryKey: chatOutputsKey(outputsChatId) });
    }
  }, [turnEnds, outputsChatId, queryClient]);
  // A turn changes what the chat's menus show: a task's may come with a new
  // depth from the Concierge, and any turn moves the model its session last
  // ran, which Auto keeps. Read them again, once a model pick under way is
  // stored: its answer may come from before the turn ended.
  useEffect(() => {
    if (turnEnds === 0 || !mainSessionId) return;
    // The Concierge may have changed the working folders in it.
    refreshChatSettings(queryClient, mainSessionId);
    let current = true;
    void pickSettled.current.then(() => {
      if (current) void refreshModels();
    });
    return () => {
      current = false;
    };
  }, [turnEnds, mainSessionId, queryClient, refreshModels]);
  // Read through a ref, so the context stays the same object and the
  // memoized transcript does not draw again when the list or pane changes.
  const outputsLatest = useRef({ chatId: outputsChatId, open: outputsPane.open });
  outputsLatest.current = { chatId: outputsChatId, open: outputsPane.open };
  const outputLinks = useMemo<OutputLinks>(
    () => ({
      open: async (path) => {
        const { chatId, open } = outputsLatest.current;
        if (!chatId) return false;
        try {
          // The list is read only when a link asks, and kept briefly for the next one.
          const list = await queryClient.fetchQuery({
            ...chatOutputsQuery(chatId),
            staleTime: 30_000,
          });
          const output = outputOfLink(list.outputs, path);
          if (!output) return false;
          open(output.id);
          return true;
        } catch {
          return false;
        }
      },
    }),
    [queryClient],
  );
  // The header's buttons sit on round badges like its name tag, floating or in
  // the Mac app's title bar.
  const actionBadge = cn("rounded-full text-foreground", FLOATING_SURFACE);
  // The name the header shows for the Concierge, which a share of this chat
  // labels its turns by too.
  const conciergeDisplayName = resolveMainAgentDisplayName(conciergeName);
  // A chat started in a project the guardian chose names it in the menu. The
  // default project is where a chat goes when none was chosen.
  const chosenProject =
    !concierge && projectPath && projectPath !== DEFAULT_PROJECT_NAME ? projectPath : null;
  // A file a comment quotes: one of the chat's outputs opens in its Outputs
  // tab, any other project file in the Projects panel, as a link to it does.
  showFileRef.current = (path: string) => {
    void outputLinks.open(path).then((opened) => {
      if (opened || !path.startsWith("/projects/")) return;
      workspaceEventBus?.emit("projects:opened", { paths: [path], force: true });
      workspaceStore?.set("followTargetPath", path);
    });
  };
  const openProject = (path: string) => {
    const logical = `/projects/${path}`;
    // Where the pane would cover the chat, the Projects page opens instead.
    if (toolTasksHost?.compact) {
      navigate(logical);
      return;
    }
    workspaceEventBus?.emit("projects:opened", { paths: [logical], force: true });
    workspaceStore?.set("followTargetPath", logical);
  };
  // The header's ⋯ menu, in three parts: what opens in the side pane (Tasks,
  // Outputs, the chosen project), what is done to the
  // chat (the main chat is only shared), and the model its next turn runs,
  // where no quick bar names it.
  const opens: HeaderMenuItem[] = [
    // A Concierge chat's tasks; an ordinary chat, or any Concierge chat
    // before its first message, has none.
    ...(concierge && !conciergeEmpty
      ? [
          {
            key: "tasks",
            icon: <ListChecks />,
            label: t("concierge.menu.tasks"),
            run: () => taskList.open(),
          },
        ]
      : []),
    {
      key: "outputs",
      icon: <Files />,
      label: t("concierge.menu.outputs"),
      run: () => outputsPane.open(),
    },
    ...(chosenProject
      ? [
          {
            key: "project",
            icon: <FolderOpen />,
            label: t("chatHeader.project", {
              name: chosenProject.split("/").filter(Boolean).at(-1) ?? chosenProject,
            }),
            run: () => openProject(chosenProject),
          },
        ]
      : []),
  ];
  const pinItem: HeaderMenuItem = {
    key: "pin",
    icon: pinnedAt ? <PinOff /> : <Pin />,
    label: pinnedAt
      ? t("recentChats.unpin", { ns: "common" })
      : t("recentChats.pin", { ns: "common" }),
    run: () => void togglePin(),
  };
  // A chat on a connection has its pin, for the owner who keeps it, and
  // nothing else: its platform shares and keeps it.
  const connectionActions: HeaderMenuItem[] = canChangeSettings && mainSessionId ? [pinItem] : [];
  const actions: HeaderMenuItem[] = connection
    ? connectionActions
    : [
        // Only a topic chat is pinned, and an archived one shows no pin.
        ...(isTopicChat && mainSessionId && !isArchived ? [pinItem] : []),
        // As in the chat list: the main chat, an app main chat and an archived
        // topic chat keep their names.
        ...(!concierge || (isTopicChat && mainSessionId && !isArchived && !appMainChat)
          ? [
              {
                key: "rename",
                icon: <Pencil />,
                label: t("recentChats.rename", { ns: "common" }),
                run: () => setRenameOpen(true),
              },
            ]
          : []),
        {
          key: "share",
          icon: <Share2 />,
          label: t("chatHeader.share"),
          run: () => enterShareMode(),
        },
        // The main chat stays. An app main chat is archived, and never deleted.
        ...(isMainChat
          ? []
          : [
              isArchived
                ? {
                    key: "unarchive",
                    icon: <ArchiveRestore />,
                    label: t("navbar.unarchive"),
                    run: () => void topicArchive.unarchive(),
                  }
                : {
                    key: "archive",
                    icon: <Archive />,
                    label: t("navbar.archive"),
                    run: () => void topicArchive.archive(),
                  },
              ...(appMainChat
                ? []
                : [
                    {
                      key: "delete",
                      icon: <Trash2 />,
                      label: t("navbar.delete"),
                      destructive: true,
                      run: () => setDeleteConfirmOpen(true),
                    },
                  ]),
            ]),
      ];
  const headerMenu: HeaderMenu = {
    sections: [opens, actions],
    // As the model menu's Auto names it.
    caption:
      nextModel && !barHasModel ? (
        <span
          className="flex min-w-0 items-center gap-2"
          title={t("chatHeader.nextModel", { model: modelDisplayName(nextModel) })}
        >
          <Cpu aria-hidden />
          <span className="truncate">{modelDisplayName(nextModel)}</span>
        </span>
      ) : undefined,
  };
  const headerBadge = concierge ? (
    // One header for a blank Concierge chat and the chat its first send makes, so
    // the badge, the name and the capsule stay put as the first message lands.
    <ConciergeHeaderStatus
      // Every Concierge chat, main or topic, goes by the Concierge's name
      // here; a topic chat's own name is in the chat list. An app chat, its
      // main chat or a topic with it, goes by its app: the same round badge
      // with the app's icon cut round inside it, and the app's name. A chat on
      // a connection goes by its platform's mark and the name its platform
      // gave it, which says where it is.
      name={connection ? (sessionName ?? null) : appChatId ? appChatName : conciergeDisplayName}
      activity={conciergeActivity}
      call={callHere}
      avatar={
        connection ? (
          <ServiceMark
            iconUrl={connection.iconUrl}
            iconDarkUrl={connection.iconDarkUrl}
            label={platformName(connection.platform)}
            className="size-8.5 rounded-full object-cover"
            fallback={<MessagesSquare aria-hidden className="size-5 text-foreground/80" />}
          />
        ) : appChatId ? (
          appChatIcon ? (
            <img
              src={appChatIcon}
              alt=""
              aria-hidden
              data-app-chat-icon
              className="size-8.5 rounded-full object-cover"
            />
          ) : (
            <AppWindow aria-hidden className="size-5 text-foreground/80" data-app-chat-icon />
          )
        ) : undefined
      }
    />
  ) : (
    <ConciergeHeaderStatus
      // Nothing while the chat's name loads, so "New chat" never flashes first.
      name={sessionLoading ? null : sessionName?.trim() || t("sidebar.newChat")}
      // The same mascot as the Concierge's; the tag names the chat instead.
      // A chat bound to an app's agent shows that app's icon, as its agent.
      avatar={
        pinnedAgentMention?.iconUrl ? (
          <AgentAvatar
            iconUrl={pinnedAgentMention.iconUrl}
            label={pinnedAgentMention.appLabel}
            size="sm"
          />
        ) : undefined
      }
      showsActivity={false}
    />
  );

  // A chat on a connection has no Tasks and Outputs in it: its header opens both.
  const openTaskBeside = toolTasksHost?.openTask;
  const quickBar =
    hasQuickBar && mainSessionId && !shareMode ? (
      <ConciergeQuickBar
        key={mainSessionId}
        chatId={mainSessionId}
        model={
          chatModelPickable
            ? {
                value: chatModelValue,
                onChange: pickChatModel,
                autoModel,
                // A pick not answered yet, such as Auto, already replaces both.
                nextModel: pickedModel?.sessionId === mainSessionId ? null : nextModel,
                keptOn:
                  shownPin?.by === "kept" &&
                  shownPin.selection === null &&
                  pickedModel?.sessionId !== mainSessionId
                    ? pinnedHintText(shownPin, t)
                    : undefined,
                // Nothing tells an open chat that another tab or teammate changed it.
                onOpen: () => void pickSettled.current.then(refreshModels),
              }
            : undefined
        }
        tasksNeedYou={tasksNeedYou}
        onOpenTasks={connection ? undefined : taskList.open}
        onOpenTask={
          openTaskBeside ? (id, name) => openTaskBeside(mainSessionId, id, name) : undefined
        }
        onOpenOutputs={connection ? undefined : outputsPane.open}
      />
    ) : null;

  // A voice conversation talks in a Concierge chat whose field is in sight. A
  // new topic's draft makes its chat as it starts.
  const callOffered =
    voiceOffered &&
    concierge &&
    !isArchived &&
    !connection &&
    !shareMode &&
    !paneCoversChat &&
    Boolean(mainSessionId || startSession);
  const navbarActions = (
    <>
      {(mainSessionId || callOffered || callHere === "folded") && (
        <ChatHeaderActions
          call={
            callHere === "folded"
              ? { end: endCall }
              : callOffered
                ? { start: () => composerRef.current?.startVoiceConversation?.() }
                : undefined
          }
          menu={mainSessionId ? headerMenu : undefined}
        />
      )}
      {!toolTrace.paneOpen && (
        <IconButton
          size="md"
          className={actionBadge}
          data-coach="add-widget"
          aria-expanded={false}
          onClick={() => toolTrace.setPaneCollapsed(false)}
          label={t("chat.expandTools", { ns: "common" })}
          icon={
            <span className="relative">
              <PanelRightOpen />
              {toolView.unreadIds.length > 0 && (
                <span
                  className="absolute -right-1 -top-1 size-1.5 rounded-full bg-info"
                  aria-label={t("chat.toolUpdated", { ns: "common" })}
                />
              )}
            </span>
          }
        />
      )}
    </>
  );

  // A Concierge chat's header floats over its messages: no bar, just the
  // mascot's badge with the name pill under it in the middle, and round
  // buttons either side, centred on the badge. The equal side columns keep the
  // middle centred over the chat. Only its pieces take the pointer, so the
  // messages under the gaps stay reachable.
  const chainBack = chain.focus ? (
    <IconButton
      data-chain-back
      size="md"
      label={t("reply.closeChain")}
      icon={<ArrowLeft />}
      onClick={chain.close}
      className={cn("pointer-events-auto rounded-full", actionBadge)}
    />
  ) : null;
  const floatingHeader = (trailing: ReactNode) => (
    <div
      data-concierge-header
      className="pointer-events-none absolute inset-x-0 top-0 z-20 grid grid-cols-[1fr_minmax(0,max-content)_1fr] items-center gap-x-2 px-2 pt-2 max-md:pt-[calc(var(--rome-safe-area-top)+0.5rem)] md:px-3 md:pt-[var(--control-header-pt)]"
    >
      <ChatEdgeBlur />
      {chainBack ? (
        <div className="col-start-1 row-start-1 justify-self-start">{chainBack}</div>
      ) : null}
      {/* The phone shell's back and menu buttons move in here, and its bar
          steps aside. Not while the tool pane covers the chat: the shell's
          bar is then the only way back from the pane. */}
      {inPane ? null : taskOf ? (
        chain.focus ? null : (
          // A task chat names the Concierge chat it reports to, and goes back
          // there. On the phone it takes the place of the chat list's button.
          <BackToConciergeChat
            to={
              taskOf.main ? MAIN_CHAT_PATH : `/chat/${encodeURIComponent(taskOf.conciergeChatId)}`
            }
            name={taskOf.main ? t("taskLink.mainChat") : taskOf.conciergeChatName}
          />
        )
      ) : paneCoversChat ? null : (
        <SlotOutlet
          name={CONCIERGE_LEADING_SLOT}
          className={cn(
            "pointer-events-auto col-start-1 row-start-1 flex items-center gap-1 justify-self-start md:hidden",
            chain.focus && "invisible pointer-events-none",
          )}
        />
      )}
      {headerBadge}
      <div className="pointer-events-auto col-start-3 row-start-1 flex items-center gap-1 justify-self-end">
        {trailing}
      </div>
    </div>
  );
  // In the Mac app the title bar takes the header apart: the buttons go into
  // the bar on their badges, and the badge and pill hang from its lower edge.
  // Not while the tool pane covers the chat, whose mascot it would be.
  const conciergeHeaderWith = navbarSlot
    ? (trailing: ReactNode) => (
        <>
          <SlotContent name={navbarSlot}>
            {chainBack}
            <div className="min-w-0 flex-1" />
            {trailing}
          </SlotContent>
          {paneCoversChat ? null : (
            <SlotContent name={CONCIERGE_TITLEBAR_SLOT}>{headerBadge}</SlotContent>
          )}
        </>
      )
    : floatingHeader;
  // Every chat floats the same header: its agent's badge, its name, and its
  // buttons either side. A task chat in the side pane's tab has none: the tab
  // names it, and its ⋯ menu sits in the pane's tab row while the tab shows.
  const chatHeader = inPane ? (
    inPane.actions && mainSessionId ? (
      createPortal(<ChatHeaderActions plain menu={headerMenu} />, inPane.actions)
    ) : null
  ) : (
    <>
      {conciergeHeaderWith(navbarActions)}
      {taskList.sheet}
    </>
  );

  const blankTranscript = conciergeEmpty ? (
    <>
      <ConciergeEmptyState
        // Only a topic chat's draft picks working folders; the main chat has none.
        folders={mainSessionId ? undefined : draftFolders}
        greeting={blankPage ? blankGreeting : undefined}
      />
      {pinnedHint ? <div className="px-3 md:px-6">{pinnedHint}</div> : null}
    </>
  ) : (
    emptyState
  );

  const page = (
    <WidgetHostContext.Provider value={onConnection ? READ_ONLY_WIDGET_HOST : widgetHost}>
      <TooltipProvider delayDuration={150}>
        {sessionEventIds.map((sid) => (
          <ChatSessionEvents
            key={sid}
            sessionId={sid}
            onMessageInsert={handleMessageInsert}
            onMessageReaction={handleMessageReaction}
            onMessageStatus={handleMessageStatus}
            onChatCardSettled={handleChatCardSettled}
            onSessionName={handleSessionName}
            onSessionRunning={handleSessionRunning}
            onMessageWriting={handleMessageWriting}
            onPromptSuggestion={setPromptSuggestion}
            onReconnect={handleSessionEventsReconnect}
          />
        ))}
        <div
          className="@container/chat relative flex h-full overflow-hidden bg-chat-canvas [--background:var(--chat-canvas)]"
          {...fileDrop.dropAreaProps}
        >
          {/* ---- Main Chat Area ---- */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {isDraggingFiles && (
              <div className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-16 border-2 border-dashed border-info bg-info-bg/85 text-ui text-info-fg md:inset-6">
                {t("composer.dropFiles")}
              </div>
            )}

            {/* No rule under the bar: the chat canvas runs up to the top. A new
              chat with no app has nothing to name yet, since the welcome below
              says it already, so the bar keeps only its height and controls
              and the page does not move when the first message starts the
              session. */}
            {chatHeader}
            {/* The message scroller — the ONLY scrolling node in the chat. It is
              bounded by the /chat viewport shell, so message reflow (mermaid,
              late media) stays inside here and never resizes the document or
              moves the sidebar/composer. `overscroll-contain` kills page-level
              rubber-banding/scroll-chaining; momentum scrolling keeps the iPad
              touch feel. */}
            {/* Positioning + measurement parent for the timeline rail. Its own
              container name matters: `@container/chat` is declared on the outer
              element, which also holds the standalone trace overlay, so a gate
              keyed to it would not follow the transcript column itself. */}
            <div
              className={cn(
                "@container/transcript relative flex min-h-0 flex-1 flex-col",
                blankPage && "concierge-header-clear overflow-y-auto",
                // On a phone the call's card takes the top of the chat, whose messages clear it.
                callHere === "open" &&
                  "max-md:[--rome-concierge-header-offset:calc(var(--rome-safe-area-top)+23rem)]",
              )}
            >
              <div
                ref={chain.scope}
                data-message-list
                className={cn(
                  "relative z-0 flex min-h-0 flex-1 flex-col overflow-clip",
                  blankPage && "hidden",
                )}
              >
                {/* Around the chat and the reply chain over it alike, so a task
                  link reads the same in both. */}
                <TaskLinksScope chatId={concierge ? mainSessionId : null}>
                  <TaskChatContext.Provider value={isTaskChat}>
                    {/* The left inset opens the timeline rail's lane. Without it the
                    transcript's own `max-w-5xl` body reaches the container edge
                    once the container drops under 1024px, and the markers would land
                    on the bubbles. Padding sits inside the scroller's border box,
                    so the scrollbar does not move — only the content shifts. The
                    query MUST match ChatTimelineRail's visibility gate. */}
                    <ScrollArea
                      className="min-h-0 flex-1"
                      viewportRef={attachScroller}
                      viewportProps={{ "data-chat-scroller": "" }}
                      viewportClassName={cn(
                        // The list grows to fill the pane and keeps the
                        // composer's spacer at the bottom, so the content block
                        // stays a full-height column.
                        "relative overscroll-contain [&>div]:!flex [&>div]:min-h-full [&>div]:flex-col",
                        // Concierge has no timeline rail, so no lane for it. Its
                        // header floats over the messages, so the first one starts
                        // below it, and a jump to a message stops below it too.
                        concierge
                          ? "concierge-header-clear"
                          : "concierge-header-clear @min-[48rem]/transcript:pl-8",
                      )}
                    >
                      {mainSessionId ? (
                        conciergeEmpty ? (
                          // A blank page draws it below, outside the hidden transcript.
                          blankPage ? null : (
                            blankTranscript
                          )
                        ) : (
                          // The chat under a reply chain in focus stays as it is, out of
                          // sight, as does one whose own read is still on its way.
                          <div
                            className="contents"
                            style={
                              chain.focus || transcriptWaits ? { visibility: "hidden" } : undefined
                            }
                          >
                            {hasOlder(mainSessionId) ? (
                              <div ref={olderSentinelRef} aria-hidden className="h-px shrink-0" />
                            ) : null}
                            <ConnectionChatContext.Provider value={connection}>
                              <MessageList
                                rows={rows}
                                live={{
                                  isStreaming: displayedStreaming,
                                  runningTurnId,
                                  quiet: activeSessionStream?.quiet,
                                  // On a call the mascot shows that the agent works, and a
                                  // message shows as it is heard: no typing bubble.
                                  writing: callHere
                                    ? null
                                    : (liveWriting.get(activeSessionId) ?? null),
                                  snapshot: currentSnapshot,
                                  textStore: liveTextStore,
                                  blockIx: activeSessionStream?.assistantBlockIx,
                                  textThroughOrdinal: activeSessionStream?.textThroughOrdinal,
                                  identity: mainIdentity,
                                }}
                                selection={
                                  shareMode
                                    ? {
                                        selectedTurns: selectedShareTurns,
                                        selectableSessionId: mainSessionId,
                                        onToggleTurn: toggleShareTurn,
                                      }
                                    : undefined
                                }
                                contentRef={attachContent}
                                onOpenLiveTrace={openLiveTraceDrawer}
                                onOpenStoredTrace={openStoredTraceDrawer}
                                onOpenSubagentTrace={openSubagentTraceDrawer}
                                activeTraceTarget={traceDrawerTarget}
                                subagentIconByName={subagentIconByName}
                                actions={blockActions}
                                feedback={!onConnection}
                                fork={forkable && !openCodeCandidate(storedModelSelection)}
                                variant={variant}
                                unreadFrom={unread?.firstId ?? null}
                                voiced={spokenReply.voiced}
                                tail={
                                  <>
                                    {spokenReply.spoken ? (
                                      <VoiceSpokenBubble text={spokenReply.spoken} />
                                    ) : null}
                                    {voiceHeard ? <VoiceHeardBubble text={voiceHeard} /> : null}
                                    {pinnedHint}
                                  </>
                                }
                              />
                            </ConnectionChatContext.Provider>
                          </div>
                        )
                      ) : null}

                      {/* The floating composer is outside the list's
                          transition scope. Its spacer grows with it, and the
                          stick-to-bottom hook keeps a reader following the
                          tail on the last row. */}
                      <div
                        ref={stickSpacerRef}
                        data-chat-floor-space
                        aria-hidden
                        className="shrink-0"
                        style={{ height: floorHeight }}
                      />
                    </ScrollArea>
                    {/* The chat under a reply chain in focus takes no comments. */}
                    <AskRomeSelection
                      root={chain.focus ? null : scrollerEl}
                      pictures={!textOnlyChat}
                    />
                    {chain.focus ? (
                      <ChainFocusLayer
                        focus={chain.focus}
                        layerRef={chain.layer}
                        floor={floorEl}
                        identityBySession={identityBySession}
                        identity={mainIdentity}
                        actions={blockActions}
                        onMore={chain.more}
                        onRetry={chain.retry}
                        onClose={chain.close}
                      />
                    ) : null}
                  </TaskChatContext.Provider>
                </TaskLinksScope>
              </div>
              {blankPage ? blankTranscript : null}
              {/* Outside the message-list scope: the same composer stays live
                  through focus and messages still scroll behind its blur. A
                  measured spacer inside the list keeps its last row clear. */}
              <div
                ref={setFloorEl}
                data-chat-floor
                className={cn(
                  "pointer-events-none bottom-0 px-3 md:px-6",
                  blankPage ? "sticky" : "absolute inset-x-0",
                  "z-10 max-md:pointer-events-auto",
                )}
              >
                {/* Back to the live tail. It rides the sticky floor rather than the
                    scroller, so it tracks a composer whose height changes with the
                    draft, and it sits in every floor state — scrolling has nothing
                    to do with which one is showing.

                    `auto`, never `smooth`: scrollToBottom re-engages the pin and
                    then animates, and a smooth animation emits scroll events while
                    the click is still inside the hook's user-gesture window. The
                    first one reports "not at the bottom yet" and is read as the
                    user scrolling away, which releases the pin the call just set —
                    the view lands at the bottom with following switched off. One
                    instant jump emits a single event, already at the bottom.

                    Kept mounted and faded rather than unmounted, so the exit
                    animates too. `visibility` is what makes that safe: it flips at
                    the END of the transition, so the faded-out button stops taking
                    clicks and leaves the tab order instead of lurking invisibly
                    over the transcript. */}
                <IconButton
                  size="md"
                  label={t("jumpToLatest")}
                  icon={<ArrowDown />}
                  // IconButton mirrors its label into `title`, which the browser
                  // renders as a native tooltip. The aria-label already names the
                  // control, and a lone arrow above the composer needs no gloss.
                  title={undefined}
                  onClick={() => scrollToBottom("auto")}
                  className={cn(
                    // `touch-target` because this control, unlike the timeline
                    // rail, has no width gate: it is reachable on a phone, where
                    // the 36px step is under the 44px floor.
                    "touch-target pointer-events-auto absolute bottom-full left-1/2 mb-3 -translate-x-1/2 rounded-full border border-border bg-surface/95 text-muted-foreground shadow-10 backdrop-blur-md transition-[opacity,visibility] duration-150 ease-out supports-[backdrop-filter]:bg-surface/80 hover:text-foreground motion-reduce:transition-none",
                    blankPage || isAtBottom || chain.focus
                      ? "invisible opacity-0"
                      : "visible opacity-100",
                  )}
                />
                <div className="group/composer pointer-events-auto relative mx-auto max-w-5xl">
                  {/* Sits on the composer's top-right corner, clear of the
                      centered jump to latest. */}
                  {mainSessionId && !chain.focus && !transcriptWaits && (
                    <div className="pointer-events-none absolute right-0 bottom-full mb-2">
                      {concierge ? (
                        <ConciergeCardJump
                          scroller={scrollerEl}
                          content={contentEl}
                          floor={floorEl}
                          currentReplyMessageIds={currentReplyMessageIds}
                          messages={view.displayMessages}
                          liveCards={liveCards}
                        />
                      ) : (
                        <ChatPendingCardJump
                          scroller={scrollerEl}
                          content={contentEl}
                          floor={floorEl}
                          currentReplyMessageIds={currentReplyMessageIds}
                        />
                      )}
                    </div>
                  )}
                  {/* Pinned messages sit right above the box, where the
                      person types, so they never cover the messages. */}
                  {showPinnedTab && pinnedMessages ? (
                    <div className="mb-2 flex">
                      <PinnedMessageTab pinned={pinnedMessages} onJump={showSourceMessage} />
                    </div>
                  ) : null}
                  {shareMode && mainSessionId ? (
                    <ShareBar
                      sessionId={mainSessionId}
                      selectedTurnIds={[...selectedShareTurns]}
                      agentName={concierge ? conciergeDisplayName : mainIdentity.name}
                      onExit={exitShareMode}
                    />
                  ) : null}
                  {/* Share mode hides the composer rather than unmounting it,
                      so a draft is still there when share mode ends. */}
                  <div className={shareMode && mainSessionId ? "hidden" : "contents"}>
                    {isArchived ? (
                      <div className="flex items-center justify-between gap-3 rounded-16 border border-border bg-surface/95 px-4 py-3 text-ui text-muted-foreground shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80">
                        <span className="min-w-0 flex-1">{t("archived.readOnly")}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void topicArchive.unarchive()}
                        >
                          <ArchiveRestore data-icon="inline-start" className="size-3.5" />
                          {t("archived.unarchive")}
                        </Button>
                      </div>
                    ) : connection ? (
                      // Its people speak on their platform: no composer here.
                      <div
                        data-connection-chat-note
                        className="rounded-16 border border-border bg-surface/95 px-4 py-3 text-ui text-muted-foreground shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80"
                      >
                        {connection.reachable === false
                          ? t("connectionChat.readOnlyUnreachable")
                          : t("connectionChat.readOnly", {
                              platform:
                                platformName(connection.platform) || t("connectionChat.platform"),
                            })}
                      </div>
                    ) : concierge ? (
                      <ConciergeComposer
                        ref={composerRef}
                        chatId={mainSessionId}
                        onVoiceHeard={setVoiceHeard}
                        onVoiceTurn={showVoiceTurn}
                        onVoiceStopped={voiceStopped}
                        // The conversation talks in the chat itself, so a reply chain in focus closes first.
                        onVoiceStart={startVoiceInChat}
                        startChat={startSession ? startConversationChat : undefined}
                        // Out of sight, a voice conversation here shows as the shell's line.
                        voiceControlsHidden={
                          composerHidden || taskList.sheetOpen || outputsPane.sheetOpen
                        }
                        boxClassName="rounded-16 border border-border bg-surface/95 p-2 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80"
                        placeholder={chain.focus ? t("composer.placeholderInThread") : undefined}
                        suggestion={suggestion}
                        onSend={handleComposerSend}
                        isStreaming={displayedStreaming}
                        onStop={stopComposerTurn}
                        streamError={streamError}
                        // An open topic chat names itself in its box.
                        chatName={isMainChat ? null : sessionName?.trim() || null}
                      />
                    ) : (
                      <ChatComposer
                        persistNewChatDraft={!mainSessionId}
                        newWebChat={!mainSessionId && !startSession && !concierge}
                        openCodeChat={!!openCodeCandidate(storedModelSelection)}
                        chatId={mainSessionId}
                        ref={composerRef}
                        // The box look lives on the composer now so the chip row can sit
                        // outside it; this mount adds the floating blur/translucency.
                        boxClassName="rounded-16 border border-border bg-surface/95 p-4 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80"
                        placeholder={chain.focus ? t("composer.placeholderInThread") : undefined}
                        suggestion={suggestion}
                        onSend={handleComposerSend}
                        // A draft picks the session's project, model, and agent.
                        // A session keeps its project and agent, and its model
                        // can change from the next turn.
                        showProjectSelector={!mainSessionId}
                        showModelSelector={!mainSessionId || chatModelPickable}
                        chatModelSelection={composerModelSelection}
                        // A chat whose depth set its effort shows what its turns run on;
                        // one that stores none, such as a task on another agent, keeps
                        // the menus, whose effort its turns run at.
                        taskRunsAt={
                          mainSessionId && !sessionLoading && chatEffort
                            ? {
                                effort: chatEffort,
                                model: nextModel ? modelDisplayName(nextModel) : undefined,
                                depth: taskDepth,
                              }
                            : undefined
                        }
                        // Until the chat is read, its own effort is unknown: no pick
                        // may go to the dashboard's in its place.
                        effortLocked={Boolean(mainSessionId) && (sessionLoading || !sessionKind)}
                        initialProjectName={initialProjectName}
                        initialDeviceFolder={initialDeviceFolder}
                        initialAgentMention={initialAgentMention}
                        isStreaming={displayedStreaming}
                        onStop={stopComposerTurn}
                        streamError={streamError}
                        pinnedAgentMention={pinnedAgentMention}
                        lockAgentMention={Boolean(mainSessionId)}
                        // Locks once the turn that saved the card has ended, so
                        // Stop stays in reach while it still streams.
                        lockedReason={
                          lockedByCard && !displayedStreaming ? t("composer.lockedByCard") : null
                        }
                      />
                    )}
                  </div>
                  <ChatFloorCover
                    className={
                      // Presentation mode gives the draft's bottom gap 5x its normal
                      // size so a recording framed on the empty state keeps the
                      // composer clear of the capture's lower edge.
                      presentationMode && blankPage
                        ? "pb-[calc(var(--rome-safe-area-bottom)+5rem)] md:pb-[calc(var(--rome-safe-area-bottom)+7.5rem)]"
                        : quickBar
                          ? "pb-[calc(var(--rome-safe-area-bottom)+0.5rem)]"
                          : "pb-[calc(var(--rome-safe-area-bottom)+1rem)] md:pb-[calc(var(--rome-safe-area-bottom)+1.5rem)]"
                    }
                  >
                    {quickBar ? (
                      // Out of the way on a phone while its keyboard is up.
                      <div className="max-md:[@media(hover:none)]:group-has-[textarea:focus]/composer:hidden">
                        {quickBar}
                      </div>
                    ) : null}
                  </ChatFloorCover>
                </div>
              </div>
              {/* Pairs with the empty state's `md:flex-auto`. Both use auto basis,
                  so the free space splits evenly above and below the greeting and
                  composer; a 0 basis (`flex-1`) on either side puts them off-center.
                  Phones keep the docked composer, where the keyboard owns the
                  bottom of the screen. */}
              {centerDraftComposer && blankPage ? (
                <div aria-hidden data-draft-center-spacer className="hidden flex-auto md:block" />
              ) : null}
              {concierge && unread && mainSessionId && !chain.focus && !transcriptWaits ? (
                // Under the floating header, on the transcript's top-right corner.
                <div className="pointer-events-none absolute top-[calc(var(--rome-concierge-header-offset)+0.5rem)] right-3 z-10 md:right-6">
                  <ConciergeUnreadPill
                    scroller={scrollerEl}
                    content={contentEl}
                    count={unread.count}
                    anchored={unread.firstId !== null}
                    onJump={showUnreadDivider}
                  />
                </div>
              ) : null}
              {concierge || transcriptWaits ? null : (
                <ChatTimelineRail
                  scroller={scrollerEl}
                  content={contentEl}
                  questions={timelineQuestions}
                  onJump={jumpToMessage}
                />
              )}
            </div>
          </div>
          <TraceDrawer
            target={traceDrawerTarget}
            onClose={closeTraceDrawer}
            // A chat on a connection's raw trace is not served.
            readOnly={onConnection}
            outlet={toolTrace.outlet}
            actions={toolTrace.actions}
            renderInlineBlock={(block, key) =>
              renderSingleEntry(block, key, {
                onApprovalResolved: refreshActiveSession,
                compact: true,
              })
            }
            renderRunBlocks={(blocks, live) =>
              renderFlatEntries(blocks, {
                onApprovalResolved: refreshActiveSession,
                compact: true,
                live,
              })
            }
          />
          {topicArchive.dialog}
          {mainSessionId && !isMainChat ? (
            <RomeInputDialog
              open={renameOpen}
              title={t("recentChats.rename", { ns: "common" })}
              inputLabel={t("recentChats.renameLabel", { ns: "common" })}
              confirmLabel={t("recentChats.rename", { ns: "common" })}
              initialValue={sessionName?.trim() ?? ""}
              onCancel={() => setRenameOpen(false)}
              onConfirm={(value) => {
                setRenameOpen(false);
                const name = value.trim();
                if (!name || name === sessionName?.trim()) return;
                // After a name still being saved, so the later one stays.
                queueSave(mainSessionId, "name", async () => {
                  const save = concierge
                    ? updateChatSettings(mainSessionId, { name })
                    : renameSession(mainSessionId, name);
                  const stored = await save.then(
                    () => true,
                    () => false,
                  );
                  if (!stored) toast.error(t("recentChats.renameFailed", { ns: "common" }));
                  // The chat list and this header read the name again. The list
                  // hears the event only while it is open.
                  if (concierge) void refreshTopicChats(queryClient);
                  emitSessionsChanged();
                  return stored;
                });
              }}
            />
          ) : null}
          {/* A topic chat asks, as the sidebar does, what becomes of its
              follows and open tasks. */}
          {concierge && mainSessionId && !isMainChat ? (
            <TopicChatDeleteDialog
              open={deleteConfirmOpen}
              chatId={mainSessionId}
              name={sessionName?.trim() || t("recentChats.newChat", { ns: "common" })}
              archived={isArchived}
              onCancel={() => setDeleteConfirmOpen(false)}
              onConfirm={(stopWork) => void handleDeleteSession(stopWork)}
            />
          ) : (
            <RomeConfirmDialog
              open={deleteConfirmOpen}
              destructive
              title={t("navbar.delete")}
              description={t("navbar.deleteConfirm")}
              confirmLabel={t("navbar.delete")}
              onCancel={() => setDeleteConfirmOpen(false)}
              onConfirm={() => void handleDeleteSession()}
            />
          )}
        </div>
      </TooltipProvider>
    </WidgetHostContext.Provider>
  );

  return (
    <ReplyDraftProvider value={onConnection ? null : replyDraft}>
      <MessageSharingContext.Provider value={onConnection ? null : shareMessageTurn}>
        <LiveReactionsProvider value={liveReactions}>
          <LiveMessageStatusesProvider value={liveStatuses}>
            <LiveTaskCardsProvider value={liveCards}>
              <OutputLinksContext.Provider value={outputLinks}>
                <PinnedMessagesProvider value={pinnedMessages}>
                  <FileAskRomeContext.Provider value={onConnection ? null : ownFileAskRome}>
                    {page}
                    {outputsPane.sheet}
                  </FileAskRomeContext.Provider>
                </PinnedMessagesProvider>
              </OutputLinksContext.Provider>
            </LiveTaskCardsProvider>
          </LiveMessageStatusesProvider>
        </LiveReactionsProvider>
      </MessageSharingContext.Provider>
    </ReplyDraftProvider>
  );
}
