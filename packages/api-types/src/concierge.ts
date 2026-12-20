// Wire types of the Concierge task panel, the assistant's own todo list. The
// server is packages/core/src/concierge and the client is packages/web.

import type { ConciergeActivity } from "./concierge-activity.js";
import type { ConciergeTaskEndReason, ConciergeTaskStatus } from "./concierge-task-status.js";
import type { TaskCardRender } from "./chat.js";

/**
 * The reactions the Concierge may put on a guardian message of its chat with
 * `react` (docs/domains/chats.md#reaction). Clients draw whatever string the
 * server sends, so the set grows here only. 👀 is not one: it is the
 * `working` status, which Rome derives.
 */
export const CONCIERGE_REACTIONS = ["👍", "✅", "❤️", "🙏", "😂", "🎉", "🤔", "👌"] as const;
export type ConciergeReaction = (typeof CONCIERGE_REACTIONS)[number];

/** A message's reaction changed (`message_reaction`). Null: it has none. */
export interface MessageReactionEvent {
  sessionId: string;
  messageId: string;
  reaction: string | null;
}

/**
 * How the work on a guardian message of a Concierge chat stands, as Rome
 * derives it (docs/domains/chats.md#status): `working` (👀) while the
 * Concierge works on it, `failed` (⚠️) once that work failed. A message with
 * neither has none. It shows over the message's reaction.
 */
export const CONCIERGE_MESSAGE_STATUSES = ["working", "failed"] as const;
export type ConciergeMessageStatus = (typeof CONCIERGE_MESSAGE_STATUSES)[number];

/** A message's status changed (`message_status`). Null: it has none now. */
export interface MessageStatusEvent {
  sessionId: string;
  messageId: string;
  status: ConciergeMessageStatus | null;
}

/**
 * How a turn shows the typing dots (docs/domains/chats.md#reaction):
 * `exact` where the provider says when it writes a message, so the dots show
 * while `writing`; `simulated` where it cannot, so each message of the turn
 * lands behind the dots for a moment, by its length, 0.5 to 1 s.
 */
export type MessageWritingMode = "exact" | "simulated";

/**
 * `message_writing` on a chat's session topic: how its running turn `turnId`
 * shows the typing dots, sent when the turn starts, whenever `writing`
 * changes, and once more with `writing` false when it ends. A subscriber gets
 * the running turn's latest at once.
 */
export interface MessageWritingEvent {
  sessionId: string;
  turnId: string;
  mode: MessageWritingMode;
  /** Exact turns only: a message is being written now. Always false when simulated. */
  writing: boolean;
}

/** The panel actions. Each one sends the Concierge a message, and never writes the row. */
export type ConciergeTaskAction = "stop" | "archive" | "done";

/** The guardian's main Concierge chat has a fixed id, and the dashboard opens it at `/message`. */
export const CONCIERGE_CHAT_ID = "concierge";

/** The Concierge chat something reports to, as a list shows it. */
export interface ConciergeChatRef {
  id: string;
  name: string;
  main: boolean;
  /**
   * The app a topic chat is with (docs/domains/chats.md#app-chat), set when
   * the chat is started and never changed. Absent for every other chat, and
   * from servers before app chats.
   */
  appId?: string;
  /**
   * The chat is its owner's app main chat with `appId`
   * (docs/domains/chats.md#app-main-chat): one per person and app, never
   * archived or deleted. Absent for every other chat. Not `main`, which
   * clients read as the owner's main chat.
   */
  appMain?: true;
}

/**
 * Where a chat on a connection is (docs/domains/chats.md#chat-on-a-connection):
 * a Discord or Slack DM, channel or thread the Concierge answers. The
 * dashboard reads it and changes its settings, and never speaks in it: its
 * people speak on the platform.
 */
export interface ConciergeChatConnection {
  /** The platform, such as `discord` or `slack`, while Rome still records the account it is on. */
  platform?: string;
  /** The platform's mark in light mode, a public file of this instance, when it has one. */
  iconUrl?: string;
  /** The mark in dark mode, only where it differs from the light one. */
  iconDarkUrl?: string;
  /**
   * The platform's logo alone, in one color on nothing, when this instance
   * has one: a list row tints it with the color of a topic chat's `#`, and
   * shows `iconUrl` only where there is none.
   */
  markUrl?: string;
  /** The platform's name for the chat, such as a channel's name, when it gave one. */
  place?: string;
  /** A DM, rather than a channel or a thread. */
  direct?: true;
  /**
   * Whether the Concierge answers there now. False once its account is no
   * longer connected: its messages can still be read.
   */
  reachable: boolean;
}

/** A Concierge chat: the main chat, or a topic chat its owner started. */
export interface ConciergeChatDto extends ConciergeChatRef {
  /** The other owner's name or email on an All chats row. */
  owner?: string;
  /**
   * Agent messages since the guardian last read the chat, at most the server's
   * cap. Always 0 for a chat on a connection, which is read on its platform.
   */
  unread: number;
  /**
   * What the chat is doing now, as the `concierge.activity` live-events topic
   * says it, so a fresh load starts right. Absent from servers before it.
   */
  activity?: ConciergeActivity;
  /**
   * When the chat last moved, ISO, as its row in `GET /chat/sessions` says.
   * Absent from servers before it.
   */
  activityAt?: string;
  /** When its owner pinned it, ISO, or null. Absent from servers before it. */
  pinnedAt?: string | null;
  /**
   * The topic chat is in the Older group (docs/domains/chats.md#topic-chat).
   * Absent for every other chat, and from servers before it. A chat on a
   * connection gets it by the same rule, and is then in Older, not Channels.
   */
  older?: true;
  /**
   * The chat on a connection is in the Channels group
   * (docs/domains/chats.md#chat-list): every one that is not pinned and not
   * `older`. Servers before older chats left Channels marked an old one both
   * ways, and a client lets `channels` win. Absent for every other chat, and
   * from servers before it.
   */
  channels?: true;
  /** The topic chat is archived. Only `status=archived` and `all` list one. */
  archived?: true;
  /**
   * The chat is a chat on a connection, listed only when the request asks
   * with `includeChannelChats=1`. Absent for every other chat.
   */
  connection?: ConciergeChatConnection;
}

/**
 * `GET /api/concierge/chats`: the main chat first, then the topic chats in
 * list order: the pinned ones first, the latest pinned on top, then the rest,
 * latest activity first. Servers before that listed topic chats oldest first.
 * `?status=archived` lists only archived topic chats, the latest archived
 * first, with no main chat; `all` lists them after the rest; the default is
 * `active`. No archived topic chat is in Older. `includeChannelChats=1` lists
 * the chats on connections among the topic chats, in the same order, each
 * with `connection` and, unless pinned or older, `channels`; a client that cannot open
 * one leaves it out of the request, and a server before it lists none.
 */
export interface ConciergeChatsResponse {
  chats: ConciergeChatDto[];
  /**
   * The caller's unread messages across these chats, the count the app icons
   * show (docs/domains/chats.md#app-icon-badge). Absent from servers before it.
   */
  unreadTotal?: number;
}

/**
 * A topic chat's working folder: a place its tasks can work in. A Rome
 * project is named by its path relative to the projects root; a device folder
 * by its device and absolute path, with the device's name and platform as
 * they were when the folder was added.
 * docs/domains/chats.md#working-folder
 */
export type WorkingFolder =
  | { kind: "project"; path: string }
  | {
      kind: "device";
      deviceId: string;
      deviceName: string;
      platform: string | null;
      path: string;
    };

/** A working folder as a client sends it: a project path, or a device and a path. */
export type WorkingFolderInput =
  | { kind: "project"; path: string }
  | { kind: "device"; deviceId: string; path: string };

/** The most working folders a Concierge chat holds. */
export const WORKING_FOLDERS_MAX = 20;

/**
 * A decision kept in a Concierge chat's instructions: an authorization or a
 * lasting correction the guardian gave, which the Concierge and the tasks
 * started from that chat follow.
 * docs/domains/chats.md#chat-instructions
 */
export interface ChatDecision {
  id: string;
  /** What was decided, in one line. */
  text: string;
  /** The guardian's words it rests on, briefly. */
  source: string;
  /** What kind of decision it is, such as "authorization"; absent for a plain one. */
  scope?: string;
  /** The task it came up in, when one. */
  taskId?: string;
  /** When it was recorded, as an ISO 8601 time. */
  at: string;
}

/**
 * A Concierge chat's instructions, the main chat's or a topic chat's: the
 * rules, decisions and authorizations for the work started in that chat.
 * Facts about the guardian stay in memory.
 * docs/domains/chats.md#chat-instructions
 */
export interface ChatInstructions {
  /** The guardian's own words, such as "discuss first" or "tell me less". Empty for none. */
  notes: string;
  decisions: ChatDecision[];
}

/** The most decisions one chat's instructions keep. */
export const CHAT_DECISIONS_MAX = 20;

/**
 * `GET` and `PATCH /api/concierge/chats/:chatId/settings`: a Concierge chat's
 * settings, the main chat's or a topic chat's. The main chat's name is
 * always "Main chat".
 */
export interface ConciergeChatSettings {
  name: string;
  workingFolders: WorkingFolder[];
  /** The chat's instructions' notes. Absent from servers before them. */
  notes?: string;
  /** The chat's instructions' decisions. Absent from servers before them. */
  decisions?: ChatDecision[];
  /**
   * Whether the caller edits these settings, every one of them alike: name,
   * model, working folders and instructions. Everyone on the team does
   * (docs/domains/chats.md#chat-settings). Absent from older servers, which
   * send only `canChangeInstructions`.
   */
  canEdit?: boolean;
  /**
   * @deprecated Read `canEdit`; this carries the same for app builds from
   * before it. An older server answers it alone, false to anyone but the
   * chat's own person, and then refuses only notes and decisions.
   */
  canChangeInstructions?: boolean;
  /**
   * The owner's name or email, as All chats labels their chats, when the
   * chat is not the caller's own. Absent from older servers.
   */
  owner?: string;
  /**
   * The chat keeps its name: a chat on a connection keeps its platform's.
   * Absent for a chat its Settings may rename, and from older servers.
   */
  fixedName?: true;
}

/** The settings of a topic chat, as {@link ConciergeChatSettings} were called before the main chat had them. */
export type TopicChatSettings = ConciergeChatSettings;

/**
 * `PATCH /api/concierge/chats/:chatId/settings`. Fields left out stay;
 * `workingFolders` replaces the whole list.
 */
export interface ConciergeChatSettingsUpdate {
  /** A topic chat's new name. The main chat keeps its name: 400. */
  name?: string;
  workingFolders?: WorkingFolderInput[];
  /**
   * The working folders as the client last read them. When the stored list
   * differs, as after the Concierge changed it meanwhile, nothing is written
   * and the server answers 409 with `code: "conflict"`.
   */
  expectedWorkingFolders?: WorkingFolderInput[];
  /** Replaces the chat's instructions' notes; empty clears them. */
  notes?: string;
  /**
   * The notes as the client last read them. When the stored notes differ,
   * nothing is written and the server answers 409 with `code: "conflict"`.
   */
  expectedNotes?: string;
  /** Takes these decisions out of the chat's instructions, by id. */
  removeDecisions?: string[];
}

/** A topic chat's settings change, as {@link ConciergeChatSettingsUpdate} was called before the main chat had settings. */
export type TopicChatSettingsUpdate = ConciergeChatSettingsUpdate;

/** `POST /api/concierge/chats`. Without a name the chat is untitled until its first message names it. */
export interface ConciergeChatStartRequest {
  name?: string;
  /**
   * The chat's working folders, as its blank page picked them before the
   * first message. Checked as the Settings dialog checks them: a folder that
   * fails starts no chat, and the server answers 400 with the reason.
   */
  workingFolders?: WorkingFolderInput[];
  /** Starts an app chat with this installed app, which must have a page. */
  appId?: string;
  /**
   * With `appId`: opens the caller's app main chat with the app instead
   * (docs/domains/chats.md#app-main-chat), the existing one when there is
   * one, else a new one named after the app. `name` and `workingFolders` are
   * ignored. The server answers 200 for an existing chat and 201 for a new one.
   */
  main?: boolean;
}

/**
 * `GET /api/concierge/chats/:chatId/follows-and-tasks`: what archiving or
 * deleting the caller's topic chat moves to the main chat or, when they
 * choose so, stops.
 */
export interface ConciergeChatWorkResponse {
  /** `label` names the source as the connectors list does. */
  follows: { source: string; label: string; target: string }[];
  openTasks: { id: string; title: string }[];
  /**
   * While the chat is archived: the follows its archive moved to the main
   * chat that still report there, which restoring it can move back. Absent
   * from an older instance.
   */
  movedFollows?: { source: string; label: string; target: string }[];
}

/** How many days of finished task rows the Concierge reads by default. */
export const CONCIERGE_DONE_DAYS = 7;

/**
 * The card or approval a task chat waits on its owner for: a card by its
 * tool use id, with the message that holds it and how it renders, or a
 * pending approval by its id. `since` is when the wait began: the oldest
 * item still open in the chat, as all of them are one wait.
 */
export type ConciergeOpenWait =
  | {
      kind: "card";
      id: string;
      messageId: string;
      render: TaskCardRender | null;
      since: number;
    }
  | { kind: "approval"; id: string; since: number };

/** One row of the Tasks view. Times are epoch milliseconds. */
export interface ConciergeTaskDto {
  /** The task's id, which is its task chat's id. */
  id: string;
  /** The task chat's current name. */
  title: string;
  /**
   * How the task stands, derived by Rome (`taskStatus` in
   * concierge-task-status.ts). Read it with `parseTaskStatus`. Absent from
   * servers before it.
   */
  status?: ConciergeTaskStatus;
  /** Why an ended task ended; null while it has not. */
  endReason?: ConciergeTaskEndReason | null;
  /** When the wait on its owner began, while one is open in its task chat, epoch milliseconds. */
  waitingSince?: number | null;
  /**
   * What its task chat waits on its owner for now, or null: the newest open
   * card or approval. Open after the wait expired too, since the card still
   * takes an answer. Absent from servers before it.
   */
  openWait?: ConciergeOpenWait | null;
  /** When the check scheduled for it is due, while one is pending, epoch milliseconds. */
  laterAt?: number | null;
  /** The task chat: the task is its chat, so this is its id and its current name. */
  chat: { id: string; name: string };
  /** The Concierge chat the row came from; its results and the panel's buttons go there. */
  conciergeChat: ConciergeChatRef;
  /**
   * The Concierge chat message this row points back to, or null when the row has
   * none or the message is gone. An id only: the text lives in the chat.
   */
  sourceMessageId: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  archivedAt: number | null;
  /** Set when the Concierge did not pick up the row's task chat events after a retry. */
  notSynced: boolean;
}

/**
 * A wake-up pending in a chat: a check the agent scheduled with `defer`,
 * which the chat shows until it fires and its owner can cancel there. Times
 * are epoch milliseconds.
 */
export interface ChatPendingCheckDto {
  id: string;
  name: string;
  /** When it wakes the chat: its time, or the deadline of the event it waits for; null for an event wait with no deadline. */
  at: number | null;
  /** What an event wait waits for; null for a timed check. */
  waitingFor: string | null;
  /** The task it is for, or null. */
  taskId: string | null;
  /** That task's title, or null. */
  taskTitle?: string | null;
  /** The next run of the task's repeating schedule: cancelling it skips that run only. */
  recurring?: boolean;
  /** When it was scheduled, epoch milliseconds. */
  createdAt?: number;
}

/** `GET /chat/sessions/:id/checks`, the soonest first. */
export interface ChatPendingChecksResponse {
  checks: ChatPendingCheckDto[];
}

/** A daily window in the guardian's timezone, `HH:mm` to `HH:mm`; it may wrap midnight. */
export interface ConciergeQuietHours {
  start: string;
  end: string;
}

/**
 * The guardian's rules for what the Concierge follows, across every source:
 * when the digest of less urgent events comes, and an optional quiet window.
 * How events are batched, and the cap on urgent turns, are fixed in code.
 */
export interface ConciergeFollowRules {
  /** When the digest goes to the Concierge each day, `HH:mm` in the guardian's timezone, sorted. */
  digestTimes: string[];
  /** Urgent events wait until it ends. Off when null. */
  quietHours: ConciergeQuietHours | null;
}

export const CONCIERGE_FOLLOW_DEFAULT_RULES: ConciergeFollowRules = {
  digestTimes: ["09:00", "18:00"],
  quietHours: null,
};
/** The most digest times a day. */
export const CONCIERGE_FOLLOW_MAX_DIGEST_TIMES = 6;
/** The longest free-text preference a follow keeps. */
export const CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH = 500;

/**
 * What a service lets Rome do, by capability, in the words of Rome's
 * connection model (`GET /api/connections`): unlocked (possibly degraded,
 * with the reason), needing access, needing a subscription, or unsupported.
 */
export type ConciergeCapabilityStatus =
  | { state: "unlocked"; degradation?: { reason: string; retryAt?: string } }
  | { state: "needs-auth"; missingGrants: string[] }
  | { state: "needs-subscription" }
  | { state: "unsupported" };

/**
 * How a client starts connecting a service. `rome_oauth`: open `url`, Rome
 * Cloud's sign-in for the service. `composio`: one call on this Rome that
 * answers `{ redirectUrl }`, after signing in to Composio when `needsLogin`.
 * `dashboard`: the dashboard's Connections page is the only way in.
 * `start`, on a Rome connection's entry: where a client that runs connection
 * setups starts this one (`POST`), in place of `url` or the dashboard.
 */
export type ConciergeConnectEntry =
  | {
      kind: "rome_oauth";
      url: string | null;
      available: boolean;
      unavailableReason: string | null;
      start?: string;
    }
  | {
      kind: "composio";
      method: "POST";
      path: string;
      body: { provider: string };
      needsLogin: boolean;
      login: { method: "POST"; path: string };
    }
  | { kind: "dashboard"; start?: string };

/** One kind of event a source can tell of, in the guardian's words. */
export interface ConciergeFollowKindDto {
  kind: string;
  label: string;
  /** On when a follow names no kinds. */
  default: boolean;
  /** The kind applies only while an option has this value. */
  requires?: { option: string; value: string };
}

/** One option that tunes a follow, run in code when an event is judged. */
export interface ConciergeFollowOptionDto {
  key: string;
  label: string;
  type: "enum" | "boolean" | "list";
  values?: { value: string; label: string }[];
  default: string | boolean | string[];
  itemHint?: string;
}

/** One thing the Concierge follows at a source, with its settings as they are now. */
export interface ConciergeFollowDto {
  target: string;
  /**
   * `active`, `off` when every kind is off, or `unavailable` while its source
   * is not ready or a kind on is not delivered.
   */
  state: "active" | "off" | "unavailable";
  /** Which kinds on are not delivered and what to do, when that makes it unavailable. */
  reason?: string;
  kinds: { kind: string; on: boolean }[];
  /** Every option of the source, with the value the follow uses. */
  options: Record<string, string | boolean | string[]>;
  /** The guardian's own words on what matters, read when an event is judged. */
  preference: string | null;
  /**
   * Where its items go: `now`, an important one is told at once; `digest`,
   * every one kept goes into the digest. One is always on.
   */
  delivery: ConciergeFollowDelivery;
  /** The Concierge chat its alerts go to. */
  chat: ConciergeChatRef;
}

/** Where a follow's items go. A follow stored without it has both on. */
export interface ConciergeFollowDelivery {
  now: boolean;
  digest: boolean;
}

/**
 * The watch capability of a service, filled by the app that provides watch for
 * it: its status, and when it can be watched, the target format, the kinds
 * and options, and what the Concierge follows there.
 */
export type ConciergeWatchCapability = ConciergeCapabilityStatus & {
  /** Who events are judged for: the GitHub login, the mailbox address. */
  account?: string;
  /** What a follow names, or null: the connected account itself. */
  target?: { format: string; example: string } | null;
  kinds?: ConciergeFollowKindDto[];
  options?: ConciergeFollowOptionDto[];
  follows?: ConciergeFollowDto[];
};

/** One service: one of Rome's connections, or a service the connector app connects through Composio. */
export interface ConciergeConnectorDto {
  /** The connection kind (such as `github`, `telegram_user`) or the Composio toolkit (such as `gmail`). */
  service: string;
  /** The service's name as a person reads it, such as `GitHub`. */
  label: string;
  /**
   * The id of the service's mark, from whatever provides the service:
   * `brand:<connection kind>` for one of Rome's own connections, `glyph:<id>`
   * for a service its provider draws with a glyph. Null when the provider
   * names none; a client then shows a neutral tile.
   */
  icon: string | null;
  /**
   * The mark as a PNG this instance serves, with its content hash in the
   * query; null when it has none for the service (a client shows its
   * initial). Clients that predate it read `icon`.
   */
  iconUrl: string | null;
  /** The mark in dark mode, only where it differs from `iconUrl`. */
  iconDarkUrl?: string;
  origin: "connection" | "composio";
  /** The connection's id, or null for a Composio service or a kind never connected. */
  connectionId: string | null;
  /** `working`, `broken`, or null when not connected. */
  state: "working" | "broken" | null;
  /** The account it reaches, as a person reads it, when connected. */
  account: string | null;
  /** How a client starts connecting it, when it is not working. */
  connect: ConciergeConnectEntry | null;
  capabilities: {
    chat: ConciergeCapabilityStatus;
    act: ConciergeCapabilityStatus;
    watch: ConciergeWatchCapability;
  };
}

/**
 * `GET /api/concierge/connectors`: one structure for every client. The
 * Concierge's following list answers the same entries, without what only a
 * client draws with (`agentViewOf`). Which connectors are listed is decided
 * here, not by the client.
 */
export interface ConciergeConnectorsResponse {
  connectors: ConciergeConnectorDto[];
  rules: ConciergeFollowRules;
}

/** A change to one follow: kinds on or off by name, options by key, the preference. */
export interface ConciergeFollowChange {
  /** The service, as the list names it. */
  source: string;
  target?: string;
  kinds?: Record<string, boolean>;
  options?: Record<string, unknown>;
  /** Null clears it. */
  preference?: string | null;
  /** The switches to change; one left out keeps its value. Both off is refused. */
  delivery?: Partial<ConciergeFollowDelivery>;
  /**
   * The Concierge chat its alerts go to. Left out, a new follow reports to the
   * chat that asked, and one that exists keeps its chat.
   */
  chatId?: string;
}
