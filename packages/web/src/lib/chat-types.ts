import type { DeviceFolder, DeviceList } from "@rome/api-types/devices";
import type { ChatKind, ChatMessageSender, TranscriptPart } from "@rome/api-types/chat";
import type { ConciergeChatConnection } from "@rome/api-types/concierge";
import type { TraceErrorEvent, TraceEventDto, TraceSummary } from "@rome/api-types/trace-segments";
import type {
  RomeSessionDetail,
  RomeSessionExplorerRecord,
  RomeSessionsPageResult,
} from "@rome/api-types/sessions";

export type ChatErrorCode = NonNullable<TraceErrorEvent["code"]>;
export type ChatErrorProvider = NonNullable<TraceErrorEvent["provider"]>;
export type ChatErrorReason = NonNullable<TraceErrorEvent["reason"]>;

export interface ChatErrorNotice {
  message: string;
  code?: ChatErrorCode;
  provider?: ChatErrorProvider;
  reason?: ChatErrorReason;
}

export interface ChatSession {
  id: string;
  name: string;
  largeModelSelection?: string | null;
  /** Whether the chat follows the default provider. Absent from an older server. */
  followsDefault?: boolean;
  /**
   * The model the chat is pinned to while it does not follow the default: its
   * owner's pick, or one a card or a change of the default kept. A held fork
   * names only the provider.
   */
  pinnedModel?: {
    by: "owner" | "kept";
    providerId: string;
    selection: string | null;
    model: string | null;
  } | null;
  /** Concrete model pinned by the session’s last successful turn, when known. */
  model?: string | null;
  /**
   * The model the chat's next turn runs, as core resolves it, reading only.
   * Null when Rome cannot name it; absent from an older server.
   */
  nextModel?: string | null;
  /**
   * For a chat on a model of its own, the model its next turn would run once
   * its owner picks Auto. Null for any other chat, or when Rome cannot name
   * it; absent from an older server.
   */
  autoModel?: string | null;
  /** Effort the session’s last successful turn ran with, in the provider’s own terms, when known. */
  reasoningEffort?: string | null;
  /**
   * The effort the chat stores, which every turn runs at whatever its message
   * names, as a task chat stores its depth's. Null: the message's, else the
   * dashboard's; absent from an older server.
   */
  savedReasoningEffort?: string | null;
  /** A task chat's depth, quick, standard or deep, when its model and effort tell it. */
  taskDepth?: string | null;
  projectName: string;
  projectPath?: string | null;
  /** Folder on a rome-node device the chat works in, set when the chat was created. */
  deviceFolder?: DeviceFolder | null;
  agentName?: string | null;
  /**
   * What kind the chat is, as core decides it (docs/domains/chats.md#chat-kind).
   * The one place the dashboard learns it: it never works it out from the
   * agent, trigger or parent fields.
   */
  kind: ChatKind;
  /** The chat is its owner's app main chat (docs/domains/chats.md#app-main-chat). */
  appMain?: true;
  /** The chat a fork chat branched from, kept once it is promoted to a chat. */
  parentSessionId?: string | null;
  /** Why the chat exists, when something other than the guardian started it, e.g. `concierge`. */
  triggerKind?: string | null;
  /**
   * Present on `GET /chat/sessions/:id` for a task chat: the Concierge chat it
   * reports to, which its header links back to.
   */
  taskOf?: { conciergeChatId: string; conciergeChatName: string; main: boolean } | null;
  /**
   * Present on `GET /chat/sessions/:id` for a chat on a connection the
   * Concierge answers (docs/domains/chats.md#chat-on-a-connection): where it
   * is. The dashboard reads it and never sends to it.
   */
  connection?: ConciergeChatConnection;
  /**
   * Present with `connection`: whether the caller keeps the chat, its pin
   * and its read mark. Its Settings are the team's (`canEdit`).
   */
  canChangeSettings?: boolean;
  /** ISO timestamp when the chat was archived (soft-hidden), or null. */
  archivedAt?: string | null;
  /** ISO timestamp when this chat was pinned by the guardian, or null. */
  pinnedAt?: string | null;
  /** The app a Concierge topic chat is with (docs/domains/chats.md#app-chat); null or absent for every other chat. */
  appId?: string | null;
  createdAt: string;
  activityAt: string;
  lastSeenActivityAt: string | null;
  unread: boolean;
  /** Present on `GET /chat/sessions/:id`: what was unread before this read, the count and the first reply's id. */
  unreadAtOpen?: { count: number; firstId: string | null };
  /** Present on `GET /chat/sessions` rows: a turn is running right now. */
  running?: boolean;
  /** Present on `GET /chat/sessions` rows: the latest turn ended in an error. */
  lastTurnFailed?: boolean;
  /** Present on `GET /chat/sessions` rows: an open card or a pending approval waits on the guardian. */
  awaitingGuardian?: boolean;
  messageCount: number;
}

/** One hit from `GET /chat/sessions/search`: the session plus its most recent
 * message whose transcript text matched the query, or, for a session only its
 * name matched, its latest message. */
export interface ChatSearchMessageMatch {
  session: ChatSession;
  message: {
    id: string;
    role: "user" | "assistant" | "notification";
    snippet: string;
    createdAt: string;
    /** What matched: the message, or only the session's name. Absent from an older server. */
    matched?: "line" | "name";
  };
}

export type { RomeSessionDetail, RomeSessionExplorerRecord, RomeSessionsPageResult };

export interface AgentMention {
  appId: string;
  appLabel: string;
  agentName: string;
  // Owning app's icon for chip rendering. Optional because mentions are also
  // built from static config (starter chips) — absent falls back to the Rome mark.
  iconUrl?: string | null;
}

export interface AgentCatalogEntry {
  name: string;
  localName?: string;
  description: string;
}

export interface AgentCatalogGroup {
  ownerId: string;
  ownerType: "core" | "app";
  label: string;
  description: string;
  iconUrl: string | null;
  agents: AgentCatalogEntry[];
}

/** One catalog skill, as returned by `GET /api/skills`. */
export interface SkillSummary {
  name: string;
  localName: string;
  description: string;
  tools: string[];
  ownerType: "core" | "app";
  ownerId: string;
  ownerLabel: string;
  ownerDescription: string;
  iconUrl: string | null;
}

export type {
  ApprovalCardStatus,
  PreviewPayload,
  RoutineDraftSpec,
  TranscriptPart,
} from "@rome/api-types/chat";

/** One block a chat surface renders: a part of a stored message's content, or
 * a trace event. Switch on `type` to narrow it. */
export type ChatEntry = TranscriptPart | TraceEventDto;

export interface ApprovalRecord {
  id: string;
  status: "pending" | "approved" | "rejected" | "auto_approved";
  executionState?: "idle" | "queued" | "running" | "succeeded" | "failed" | null;
  executionError?: string | null;
  /**
   * Who resolved it: `rome:task-ended` when Rome turned it down as its task's
   * wait ran out, `rome:task-stopped` as its task was stopped.
   */
  resolvedBy?: string | null;
}

export interface DoneEventData {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: ChatErrorCode;
  provider?: ChatErrorProvider;
  reason?: ChatErrorReason;
}

// A single in-flight turn returned by GET /chat/sessions/:id/turns.
export interface TurnInfo {
  turnId: string;
  /**
   * The agent's own turn id, when a backend task streams it under a synthetic
   * `turnId`. The turn's saved trace and reply carry this id.
   */
  agentTurnId?: string;
  streamId: string;
  startedAt: string;
  status: "running" | "queued";
  /** A backend turn that is housekeeping for the agent; see `SessionStreamState.quiet`. */
  quiet?: boolean;
}

// Shape of POST /chat/sessions/:id/turns response.
export interface CreateTurnResponse {
  turnId: string | null;
  inputId?: string;
  disposition?: "started" | "queued" | "steering";
  inputState?: import("@rome/api-types/trace-segments").AgentInputState | null;
  sessionId: string;
  startedAt: string;
  /** The user message as the server stored it (a JSON array of parts). */
  content?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  turnId?: string | null;
  inputState?: import("@rome/api-types/trace-segments").AgentInputState | null;
  role: "user" | "assistant" | "notification" | "trace";
  content: string; // JSON array of blocks
  createdAt: string;
  traceSummary?: TraceSummary | null;
  traceArchived?: boolean;
  /** Who sent a user message. Absent when the message recorded no sender. */
  sender?: ChatMessageSender;
  /** The emoji the Concierge reacted to a guardian message of its chat with.
   *  Absent when it has none, and from servers before it. */
  reaction?: string | null;
  /** Rome's status on a guardian message of a Concierge chat, shown over its
   *  reaction. Absent when it has none, and from servers before it. */
  status?: import("@rome/api-types/concierge").ConciergeMessageStatus | null;
  /** The id of the root of the message's reply chain (its own id for a root). Absent from servers before it. */
  chatThreadId?: string | null;
}

export interface ProjectOption {
  displayName?: string;
  name: string;
  path: string;
  projectPath?: string;
}

export interface ProjectCatalog {
  rootPath: string;
  defaultPath: string;
  projects: ProjectOption[];
}

/**
 * What the new-chat location menu shows. `devices` is null when Rome could not
 * read Cloud's device list in time.
 */
export interface ChatLocations {
  projects: ProjectCatalog;
  devices: DeviceList["devices"] | null;
}

export interface PendingUpload {
  id: string;
  file: File;
}

export type { ReasoningEffort } from "@rome/api-types/models";
