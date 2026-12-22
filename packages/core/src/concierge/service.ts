import { randomUUID } from "node:crypto";
import type { ConciergeTaskRow } from "../db/repositories/concierge-tasks.js";
import type { ConciergeBriefSchedules } from "./brief-schedules.js";
import type { ConciergeFollowItemRow } from "../db/repositories/concierge-follow-items.js";
import type { AgentPlan, SystemInputSource } from "@rome/api-types/trace-segments";
import { automatedInputLabel } from "./automated-input.js";
// Concierge: texting-style chats that hand work to task chats. One Concierge
// talks in a main chat and in any topic chats its owner starts, all sharing one
// memory, one list of follows and one task list (docs/domains/chats.md#concierge-chat,
// docs/adrs/one-concierge-with-several-chats.md). Design: rome-os/rome#1344.

import type { PhoneWatching } from "../lib/phone-watching.js";
import type { DashboardActivity } from "../lib/dashboard-activity.js";
import { MessageStatusTracker } from "./message-status.js";
import { type AppDescription, appContextBlock, appHomePath } from "./app-context.js";
import {
  CONCIERGE_CHAT_ID,
  type ConciergeChatConnection,
  type ConciergeChatRef,
  type MessageStatusEvent,
  type ChatInstructions,
  type ConciergeChatSettings,
  type WorkingFolder,
} from "@rome/api-types/concierge";
import type {
  Account,
  AgentTurnFailure,
  BackendTurnParams,
  ReasoningEffort,
} from "@rome-os/app-runtime";
import type { Place } from "../chats/place.js";
import type { Body, SendResult } from "../chats/send.js";
import { DASHBOARD_PLATFORM } from "../webchat/dashboard-account.js";
import { pinnedModelOf, type ChatProviders } from "../webchat/chat-providers.js";
import { channelSessionKey, chatSessionKey, webchatSessionKey } from "../core/agent-session-key.js";
import {
  GUARDIAN_LANGUAGE_SETTING_KEY,
  type SettingsRepository,
} from "../db/repositories/settings.js";
import type { WebChatRepository } from "../webchat/repository.js";
import type { ApprovalsRepository } from "../apps/repositories/approvals.js";
import type { SkillCatalog, TierSource } from "../agent/index.js";
import { resolveWebchatLargeModelSelection } from "../core/model-selector.js";
import type { AgentTurnFailedBeforeStart } from "../agent/index.js";
import type { Sessions } from "../agent/index.js";
import {
  followingSelection,
  isModelSelectionId,
  MODEL_SELECTIONS,
  providerOfDefault,
  runsOnRomeCredits,
  selectionOfStrength,
  selectionOfDepth,
  readTaskDepthOverrides,
  codexModelAllowed,
  type CodexLogin,
  TASK_DEPTH_MAPPINGS_SETTING_KEY,
  TASK_DEPTHS,
  type TaskDepth,
  type AccountedProviderId,
  type DefaultProviders,
  type ModelStrength,
  sameProviderTarget,
  type ModelAccounts,
  type ModelSelectionId,
  type SessionRepository,
} from "../agent/index.js";
import { v7 as uuidv7 } from "uuid";
import { createLogger } from "../logger.js";
import { timestampToMillis } from "../lib/timestamp.js";
import type { DeviceFolderDevices } from "../webchat/device-folder.js";
import {
  applyFolderChanges,
  checkWorkingFolders,
  type WorkingFolderChecks,
  removalKeys,
  sameLocations,
  workingFoldersBlock,
} from "./working-folders.js";
import {
  CONVERSATION_TITLE_MAX_LENGTH,
  conversationTitleLength,
} from "../core/conversation-title.js";
import type { ConciergeFollowing } from "./following.js";
import type { TaskEventCoalescer } from "./task-events.js";
import type { ConciergeActivityTracker } from "./activity.js";
import { type ConciergeTasks, stopHolds } from "./tasks.js";
import type { TaskSchedule, TaskSchedules } from "./task-schedule.js";
import { latestSaid, type TaskChatMessages, taskChatPlace } from "./task-chat.js";
import {
  ChatInstructionsError,
  changedInstructions,
  chatInstructionsBlock,
  instructionsOf,
  instructionsStamp,
  taskInstructionsSection,
} from "./chat-instructions.js";
import type { TaskChecks } from "./task-checks.js";
import { RESOLVED_BY_STOP, type TurnDown } from "./approval-expiry.js";
import type { NotifyLevel } from "../instance/notify-client.js";
import { ConciergeBadge } from "./badge.js";
import { ConciergePush, type ConciergePushDeps, type SaidInTurn } from "./push.js";
import {
  type ConciergeOwner,
  conciergeOwnerOf,
  GUARDIAN_OWNER,
  ownerOf,
  storedChatId,
} from "../webchat/owner.js";
import {
  appMainChatIdOf,
  isAppMainChat,
  isMainConciergeChat,
  MAIN_CHAT_NAME,
  mainChatIdOf,
} from "./main-chat.js";
import { chatKindOf } from "./chat-kind.js";
import type { ChatCardSettledEvent, InputsSettledEvent } from "@rome/api-types/chat";
import { openCards, settledCard, type TaskCardSources } from "./task-cards.js";
import {
  APP_VISITOR_AGENT_ID,
  CONCIERGE_AGENT_ID,
  isConciergeAgent,
  isConciergeChat,
  isVisitorChat,
  privateOwnerOf,
  TASK_CHAT_TRIGGER_KIND,
} from "../webchat/privacy.js";
import { OWNERS_BY_ROLE, type ConciergeOwners, type OwnerProfile } from "./owners.js";
import { serviceIconUrls, serviceMarkUrl } from "@rome/api-types/service-icons";
import { guardianNow } from "./alerts.js";
import { resolveGuardianTimezone } from "../instance/timezone.js";
import { isCoreMainAgentId } from "../apps/artifact-id.js";

const log = createLogger("concierge");

/** What a digest adds about a chat's tasks, and which notes it lists. */
export interface DigestTaskNotes {
  text: string;
  /** Tasks that ended for no response. */
  noResponse: string[];
}

/** How long a stopped task's failed approval turn-down waits to be tried again, doubling up to the most. */
const STOP_RETRY_FIRST_MS = 30_000;
const STOP_RETRY_MAX_MS = 60 * 60 * 1000;
/**
 * The scheduled runs stopped from their task chat whose approvals are still
 * to be turned down: `{ runs: [{ chatId, stoppedAt }] }`. A run's stop keeps
 * its task, so the stopped tasks the start sweep reads do not hold it.
 */
const STOPPED_RUNS_SETTING_KEY = "conciergeStoppedRuns";

/** What a stop ended: its whole task, or one scheduled run of it. */
type StopScope = "task" | "run";

interface StoppedRun {
  chatId: string;
  stoppedAt: number;
}

function parseStoppedRuns(value: unknown): StoppedRun[] {
  const runs = (value as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) return [];
  return runs.flatMap((run) => {
    const { chatId, stoppedAt } = (run ?? {}) as Record<string, unknown>;
    return typeof chatId === "string" && typeof stoppedAt === "number"
      ? [{ chatId, stoppedAt }]
      : [];
  });
}

/** A task checked this many times and still waiting is flagged in the digest. */
export const POSTPONED_CHECKS = 3;

export { CONCIERGE_CHAT_ID, GUARDIAN_LANGUAGE_SETTING_KEY };
export {
  CONCIERGE_AGENT_ID,
  isAppMainChat,
  isConciergeAgent,
  isConciergeChat,
  isMainConciergeChat,
  privateOwnerOf,
  TASK_CHAT_TRIGGER_KIND,
};
/** Concierge's own account on the dashboard, which says what it sends into a
 *  task chat. */
export const CONCIERGE_ACCOUNT: Account = { platform: DASHBOARD_PLATFORM, id: CONCIERGE_AGENT_ID };

/** Why a Concierge chat's settings were not changed: `invalid` for a value the caller can fix. */
export class ChatSettingsError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "archived" | "invalid" | "conflict",
  ) {
    super(message);
    this.name = "ChatSettingsError";
  }
}

/** Why a change to a chat's notes was refused: they changed since the client read them. */
const NOTES_CHANGED = "The instructions changed since they were read. Read them again.";

/** How a Concierge chat was retired. */
export type RetiredHow = "archived" | "deleted";

/** A Concierge chat as a list shows it, with when it last moved and when it was pinned. */
export interface ConciergeChatRow extends ConciergeChatRef {
  ownerKey?: ConciergeOwner;
  activityAt: Date | number;
  pinnedAt: Date | null;
  /** Where a chat on a connection is. Absent for every other chat. */
  connection?: ConciergeChatConnection;
}

/**
 * A chat on a connection that a Concierge answers, or answered until its
 * connection went (docs/domains/chats.md#chat-on-a-connection): a Discord or
 * Slack DM, channel or thread, read on the dashboard, spoken in on the
 * platform. It is the same `rome_sessions` row its messages and its tasks
 * name, and its session runs under its address, never a dashboard key.
 */
export interface ConciergeConnectionChat {
  id: string;
  /** The name a list shows: the platform's name for the chat, when it gave one. */
  name: string;
  /** The channel it is on and the platform's id for it: where its messages go. */
  channel: string;
  threadId: string;
  /** The platform, such as `discord`, while Rome records the channel's account. */
  platform: string | null;
  /** The connection kind of that account, such as `discord_app`, which names its mark. */
  connectionKind: string | null;
  /** The platform's name for the chat, when it gave one. */
  place: string | null;
  /** A DM, rather than a channel or a thread. */
  direct: boolean;
  /** Whether the Concierge answers there now: false once its connection is gone. */
  reachable: boolean;
  /** Who keeps its settings: the owner it records, the guardian when none. */
  owner: ConciergeOwner;
  activityAt: Date | number;
  pinnedAt: Date | null;
}

/** A Concierge chat's app fields: the app it is with, and whether it is that app's main chat. */
function appFields(chat: {
  id: string;
  appId?: string | null;
  agentName?: string | null;
  ownerKey?: string | null;
}): Pick<ConciergeChatRef, "appId" | "appMain"> {
  if (!chat.appId) return {};
  return { appId: chat.appId, ...(isAppMainChat(chat) ? { appMain: true as const } : {}) };
}

/** Whether a chat's Settings keep its name: the main chat's, an app main chat's and a chat on a connection's. */
export function fixedName(chat: {
  main: boolean;
  appMain: boolean;
  onConnection: boolean;
}): boolean {
  return chat.main || chat.appMain || chat.onConnection;
}

/** Where a chat on a connection is, as its list row and its routes say it. */
export function connectionOf(chat: ConciergeConnectionChat): ConciergeChatConnection {
  const brand = chat.connectionKind ? `brand:${chat.connectionKind}` : null;
  const { iconUrl, iconDarkUrl } = serviceIconUrls(brand);
  const markUrl = serviceMarkUrl(brand);
  return {
    ...(chat.platform ? { platform: chat.platform } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    ...(iconDarkUrl ? { iconDarkUrl } : {}),
    ...(markUrl ? { markUrl } : {}),
    ...(chat.place ? { place: chat.place } : {}),
    ...(chat.direct ? { direct: true as const } : {}),
    reachable: chat.reachable,
  };
}

/**
 * The name a chat on a connection is listed by: its own, unless that is the
 * address its row was made with, then the platform's name for it, else what
 * kind of chat it is.
 */
function connectionChatName(
  name: string,
  chat: { channel: string; threadId: string; place: string | null; direct: boolean },
): string {
  if (name.trim() && name !== `${chat.channel}:${chat.threadId}`) return name;
  return chat.place ?? (chat.direct ? "Direct message" : "Channel");
}

function chatRow(
  chat: {
    id: string;
    name: string;
    activityAt: Date | number;
    pinnedAt?: Date | null;
    appId?: string | null;
    agentName?: string | null;
    ownerKey?: string | null;
  },
  main: boolean,
): ConciergeChatRow {
  return {
    id: chat.id,
    name: chat.name,
    main,
    ...appFields(chat),
    activityAt: chat.activityAt,
    pinnedAt: chat.pinnedAt ?? null,
  };
}

function attr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * The line that opens every Concierge turn's input: which Concierge chat the
 * turn runs in. It rides each turn rather than the session's setup, so a
 * rename reaches a running session (rome-os/rome#1739).
 */
export function conciergeChatLine(chat: ConciergeChatRef): string {
  return `<concierge_chat id="${attr(chat.id)}" name="${attr(chat.name)}" main="${chat.main}"/>`;
}

/** The line naming the person whose a Concierge chat is. */
/**
 * Whether a chat is a Concierge chat of the guardian's or a member's own, as
 * their settings, badge and task routes ask: a visitor chat is none of them.
 */
function ownChat<T extends { id: string; agentName?: string | null; type?: string }>(
  chat: T | null | undefined,
): chat is T {
  // A chat on a connection is never a dashboard Concierge chat, whatever
  // agent its row records: it is read as one apart (connectionChatOf).
  return isConciergeChat(chat) && !isVisitorChat(chat) && chat?.type !== "channel";
}

export function conciergeOwnerLine(owner: OwnerProfile): string {
  const fields = [
    `role="${owner.role}"`,
    ...(owner.name ? [`name="${attr(owner.name)}"`] : []),
    ...(owner.email ? [`email="${attr(owner.email)}"`] : []),
  ];
  return `<concierge_owner ${fields.join(" ")}/>`;
}

/**
 * The dashboard's chat operations a task chat needs beyond saying something
 * in it: starting the chat, and its turns' state. They belong to the
 * dashboard and to Agents, not to Chats.
 */
export interface TaskChats {
  /** Starts a dashboard chat owned by `ownerKey`. */
  startChat(
    input: {
      agentName?: string;
      projectPath?: string;
      /** The chat's model, whatever the dashboard's model selector says. */
      model?: ModelSelectionId;
      /** Who chose `model`: Rome ("auto", the default), which follows the default provider, or its owner. */
      modelBy?: "auto" | "owner";
      /** The effort its messages run at when they name none. */
      reasoningEffort?: ReasoningEffort;
      /** A folder on a device to work in, instead of a project. */
      deviceFolder?: { deviceId: string; path: string };
    },
    ownerKey: string,
  ): Promise<string>;
  /**
   * Opens the runtime session of a chat that has had no turn yet, as its
   * first message would, and answers its id.
   */
  openSession(chatId: string): Promise<string>;
  isRunning(chatId: string): boolean;
  /** Whether the chat runs a turn its owner sees: any but a quiet one that has said nothing yet. */
  isBusy(chatId: string): boolean;
  /** The tool the chat's running turn is in now, as the trace names it, or null. */
  openTool(chatId: string): string | null;
  /** The plan of the chat's running turn, as its Plan card shows it, or null for none. */
  turnPlan(chatId: string): AgentPlan | null;
  /** The turn the chat runs now and the tool it is in, or null when none runs. */
  runningTurn?(chatId: string): RunningTurn | null;
  /**
   * Calls `listener` with the chat's id whenever it starts or stops running
   * a turn, or its running turn enters or leaves a tool; the latter alone
   * comes with `toolOnly`. Returns the unsubscribe.
   */
  onTurnChange(listener: (chatId: string, change: { toolOnly?: boolean }) => void): () => void;
  /** Sends `text` into the chat as the guardian's own message, the way their composer does. */
  sendAsGuardian(chatId: string, text: string): Promise<void>;
  /** Ids of the chat's turns whose streams have not ended, running or queued. */
  activeTurns(chatId: string): string[];
  interruptTurn(turnId: string): Promise<void>;
}

/** A follow-up waiting for a turn of its task to take it. */
/** How many of a task's latest turns Rome keeps what each answered for: wake-ups come from recent turns. */
const TURN_TARGETS_KEPT = 50;

export interface FollowUpWaiting {
  taskId: string;
  /** The Concierge chat of the guardian message it passes on. */
  chatId: string;
  messageKey: string;
  /** It becomes the task's start message once taken; a scheduled task's keeps its own. */
  moveStart: boolean;
}

/** A chat's running turn as `chat_send` reads it. Times are epoch milliseconds. */
export interface RunningTurn {
  /** The ids it answers to: the turn's own, and its agent's for a backend turn. */
  turnIds: string[];
  startedAt: number;
  /** The latest tool call whose result has not come back, or null. */
  tool: string | null;
  toolStartedAt: number | null;
}

/** The dashboard as Concierge reaches it. The API layer builds it after
 *  Concierge, so it is attached once that layer is up. */
export interface ConciergeDashboard {
  chats: TaskChats;
  /** The ordinary send into a chat (chats/send.ts), with the dashboard able to take it. */
  send(place: Place, body: Body, as: Account): Promise<SendResult>;
}

export interface ConciergeDeps {
  skillCatalog: Pick<SkillCatalog, "find">;
  settingsRepo: Pick<SettingsRepository, "get" | "set">;
  /** The owner's local time, as each turn names it. Absent, the clock in the owner's time zone. */
  localNow?: () => Promise<string>;
  /** Who each owner is, and whether Rome still serves them. Every owner, by role only, when left out. */
  owners?: ConciergeOwners;
  webchatRepo: Pick<
    WebChatRepository,
    | "createSession"
    | "countUnreadAgentMessages"
    | "getSession"
    | "chatOfSession"
    | "listSessions"
    | "updateSessionName"
    | "updateSessionLargeModelSelection"
    | "updateSessionReasoningEffort"
    | "getTurnChatMessages"
    | "getTraceContentByTurn"
    | "getReplyTarget"
    | "addBackendMessage"
    | "setMessageReaction"
    | "setSessionTrigger"
    | "setAskingDevice"
    | "listProjects"
    | "onMessageInserted"
    | "awaitingGuardianSince"
    | "openWaitsOf"
    | "taskCardsOf"
    | "widgetMessage"
    | "ownerSpokeAt"
    | "archiveSessionIn"
    | "unarchiveSession"
    | "deleteSessionIn"
    | "deleteSession"
    | "setWorkingFolders"
    | "setChatSettings"
    | "listConciergeConnectionChats"
  >;
  /** The device connection, which checks a topic chat's new device working
   *  folder. Absent, none can be added. */
  devices?: DeviceFolderDevices;
  /** The todo list. */
  tasks: ConciergeTasks;
  /** The checks scheduled with `defer`. Absent, no task is ever later. */
  checks?: TaskChecks;
  /** Each task's repeating schedule. Absent, no task has one. */
  schedules?: TaskSchedules;
  approvals: Pick<ApprovalsRepository, "onCreated" | "onResolved" | "onChanged" | "findById">;
  messages: TaskChatMessages;
  sessionRepository: Pick<SessionRepository, "current">;
  /** The agent that answers on a channel: the agent of the account the
   *  channel is, as Rome routes it. A chat on a connection stores no
   *  agent of its own. Absent, a chat's stored agent is read. */
  channelAgentOf?: (channel: string) => string | null | undefined;
  /** The platform a channel's account is on, and whether a connection still
   *  backs it, or null when Rome no longer records the channel. Absent, every
   *  channel is connected, on no platform Rome names. */
  channelAccountOf?: (
    channel: string,
  ) => { platform: string; connectionKind: string; connected: boolean } | null;
  /** Reacts to message `messageId` of a chat on a connection with `emoji`, as
   *  the account. Rejects when the chat's platform takes no reaction. Absent,
   *  no chat on a connection takes one. */
  reactInChat?: (
    chat: { channel: string; threadId: string },
    messageId: string,
    emoji: string,
  ) => Promise<void>;
  /** Whether the account a chat on a connection is on takes a reaction:
   *  false only when its running connection offers none, such as a Slack
   *  workspace that refused the app's reactions. Such an account gives a
   *  Concierge session opened there no `react`, and gets the fallback ✅
   *  said. A connection that is not running counts as taking one, so an
   *  outage never changes a session's tools. Absent, every account takes one
   *  where `reactInChat` is given. */
  takesReaction?: (channel: string) => boolean;
  /** The key a reply in chat `chatId` quotes the message the platform calls
   *  `platformMessageId` by, or null when the chat's session stands in no
   *  chat. Absent, the platform's id is quoted as it is. */
  replyKeyOf?: (chatId: string, platformMessageId: string) => string | null;
  /** Says a message of turn `turnId` in a chat on a connection: to the
   *  platform, quoting the message keyed `replyTo` when given, and recorded in
   *  the chat. Answers the platform's key for it. Absent, nothing can be said
   *  in a chat on a connection. */
  sayInChat?: (
    chat: { id: string; channel: string; threadId: string },
    message: { text: string; replyTo?: string; turnId: string },
  ) => Promise<string>;
  accounts: Pick<ModelAccounts, "read">;
  /** The login Codex runs on now, whose Rome credits name the models the gateway serves. */
  codexLogin?: () => CodexLogin;
  /** The default provider. Absent, none is set, and chats keep their models. */
  defaults?: Pick<DefaultProviders, "current"> & Partial<Pick<DefaultProviders, "signedIn">>;
  /** Whether a chat is held on a provider, off Rome credits. Absent, none is. */
  held?: (chatId: string) => boolean;
  /**
   * Keeps a chat on a provider with its subagents, lets it go, and reads
   * where a conversation is held. Absent, every task chat follows the default.
   */
  chatProviders?: Pick<ChatProviders, "keep" | "heldProvider" | "release">;
  agentSessionManager: Pick<Sessions, "find">;
  /** Runs a system turn in a chat and waits for it to end. A quiet turn
   *  shows the guardian no sign that it runs, until the agent speaks. */
  /** Runs a backend turn; answers whether it ran to its end, when the runner says. */
  runBackendTurn: (
    params: BackendTurnParams,
    options?: SystemTurnOptions,
  ) => Promise<"completed" | "stopped" | "interrupted" | "failed" | void>;
  /** Asks Rome Cloud to push to a person's phone. Absent, nothing is pushed. */
  notify?: ConciergePushDeps["notify"];
  /** The chats each person's phone app holds open; nothing said there is pushed to them. */
  phoneWatching?: Pick<PhoneWatching, "watchersOf">;
  /** Whether each person is at a web dashboard; while they are, nothing is pushed to them. */
  dashboardActivity?: Pick<DashboardActivity, "seen">;
  /** What an app chat tells the Concierge about its app; null for an app not installed now. Absent, every app reads as not installed. */
  describeApp?: (appId: string) => Promise<AppDescription | null>;
}

/** A backend turn where it runs, with the message it answers when it reports on a task. */
/**
 * A backend turn as Rome asks for it: `taskIds`, the tasks whose news it
 * carries, as a task event's batch names them.
 */
export type TurnParams = BackendTurnParams & { taskIds?: readonly string[] };
export type ResolvedTurn = TurnParams & {
  reportedTask?: string;
  /** Where its input came from, when a check the Concierge set came due: its replies are labelled with it. */
  inputSource?: SystemInputSource;
  inputLabel?: string;
};

/**
 * How many of a chat's latest messages keep an open question in view: one
 * they name or show needs no follow-up line yet.
 */
export const FOLLOW_UP_GAP = 6;

/** The most unread messages one chat counts; the dashboard's badge reads 99+ at this. */
export const CONCIERGE_UNREAD_CAP = 100;

/**
 * Each chat's unread messages, counted up to {@link CONCIERGE_UNREAD_CAP}, and
 * their sum: for a person's Concierge chats, the count their app icons show
 * (docs/domains/chats.md#app-icon-badge). The one place it is added up.
 */
export async function unreadOfChats(
  chats: readonly { id: string }[],
  repo: Pick<WebChatRepository, "countUnreadAgentMessages">,
): Promise<{ unread: Map<string, number>; total: number }> {
  const unread = new Map<string, number>();
  let total = 0;
  for (const chat of chats) {
    const count = await repo.countUnreadAgentMessages(chat.id, CONCIERGE_UNREAD_CAP);
    unread.set(chat.id, count);
    total += count;
  }
  return { unread, total };
}

/** How many times the Concierge sends one task request back for what is missing. */
export const SEND_BACK_MAX = 2;

/** How many tasks one Concierge turn starts at most. */
export const STARTS_PER_TURN_MAX = 4;

/** The moments a task chat records before its result, for the progress view. */
export const MILESTONE_KINDS = ["plan_set", "phase_done"] as const;
export type MilestoneKind = (typeof MILESTONE_KINDS)[number];

/** A milestone a task chat reported, and when. */
export interface Milestone {
  kind: MilestoneKind;
  text: string;
  at: number;
}

export interface SystemTurnOptions {
  sharedContext?: Record<string, unknown>;
  quiet?: boolean;
  inputLabel?: string;
  /** Who sent the input, when something sent it into the chat (RunParams.inputSource). */
  inputSource?: SystemInputSource;
  /** Each message the Concierge says in the turn goes to the phone of the
   *  person the chat serves at this level. A reminder, a recovery or a notice has none. */
  pushLevel?: NotifyLevel;
  /** The tasks whose news the turn carries, as a task event's batch names them. */
  taskIds?: readonly string[];
  /** The turn's reasoning effort over the Concierge's own. Absent, the Concierge's. */
  reasoningEffort?: ReasoningEffort;
  /** Where the turn's tier comes from (docs/design/access.md): `event` when
   *  something from outside started it, such as a mail alert or a digest;
   *  `{ continues }` when it carries on a turn, such as a reminder or a
   *  recovery. Absent, it is Rome's own work. */
  tierSource?: TierSource;
}

/** A system turn's options, at Rome's own tier unless they name another. */
function systemTurn(options: SystemTurnOptions): SystemTurnOptions {
  return { ...options, tierSource: options.tierSource ?? "rome" };
}

/**
 * The check a `defer` wake-up is, named as Rome's headline right above its
 * `<defer_note>` line names it ("⏰ Time's up: <name>"), or null for a turn
 * that is no wake-up.
 */
function deferCheckOf(prompt: string): { name: string | null } | null {
  const lines = prompt.split("\n");
  const header = lines.findIndex((line) => line.startsWith("<defer_note "));
  if (header < 0) return null;
  const name = lines[header - 1]?.match(/^(?:⏰ Time's up|📨 Event arrived): (.+)$/u)?.[1]?.trim();
  return { name: name || null };
}

/** The source and trace label of a wake-up's turn, when the prompt is one. */
function checkSourceOf(prompt: string): { inputSource?: SystemInputSource; inputLabel?: string } {
  const check = deferCheckOf(prompt);
  if (!check) return {};
  const inputSource: SystemInputSource = { type: "check", name: check.name };
  return { inputSource, inputLabel: automatedInputLabel(inputSource) };
}

/**
 * The task a `defer` wake-up is for, from the `chat_id` of the `<defer_note>`
 * line Rome writes ahead of the note (routines/defer.ts): the task is its task
 * chat. Only the first such line counts: what the note itself says names
 * nothing.
 */
function deferTaskIds(prompt: string): string[] {
  const header = prompt.match(/^<defer_note [^\n]*$/m)?.[0];
  const id = header?.match(/\bchat_id="([^"]+)"/)?.[1];
  return id ? [id.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&")] : [];
}

/** How long a task start or follow-up waits for its chat's start lock before it gives up. */
const START_LOCK_WAIT_MS = 60_000;

export class ConciergeService {
  private readonly leftModels = new Map<string, number>();
  /** The main chat being created, per owner, so concurrent calls share one. */
  private readonly creating = new Map<ConciergeOwner, Promise<string>>();
  /** The app main chat being created, per chat id, so concurrent opens share one. */
  private readonly creatingAppMain = new Map<string, Promise<string>>();
  private attached: ConciergeDashboard | null = null;
  /**
   * Per Concierge chat, what each of its latest turns did for guardian
   * messages: the tasks it made for one, and the tasks it started, by message
   * and all the start's arguments.
   */
  private turnMessageTasks = new Map<
    string,
    Map<
      string,
      { made: Map<string, number | null>; starts: Map<string, string>; failed: Map<string, string> }
    >
  >();
  /** Per Concierge chat, the end of the line of starts and follow-ups waiting for its lock. */
  private readonly startLocks = new Map<string, Promise<void>>();
  private approvalExpiry: ((chatId: string, turnDown: TurnDown) => Promise<number>) | null = null;
  /** The stopped-run backlog's writes, one after another. */
  private stoppedRunWrites: Promise<void> = Promise.resolve();
  private taskEvents: TaskEventCoalescer | null = null;
  private readonly cardListeners = new Set<(event: ChatCardSettledEvent) => void>();
  private readonly statusListeners = new Set<(event: MessageStatusEvent) => void>();
  /** The one watch on message statuses while anyone listens, and its stop. */
  private stopStatusWatch: (() => void) | null = null;
  private readonly inputListeners = new Set<(event: InputsSettledEvent) => void>();
  /**
   * Follow-ups queued behind a turn their task chat runs of its own, by
   * their input id, each with its task and guardian message. Until a turn of
   * the task takes it, the task's results answer the message before it.
   * Held in memory: after a restart the start message stays where it was.
   */
  private readonly followUpsWaiting = new Map<string, FollowUpWaiting>();
  /** Per task, what each of its latest turns answered, by turn id: a wake-up the turn set answers it too. */
  private readonly turnTargets = new Map<string, Map<string, string>>();
  /** Per task, the turn that asked for the approval waiting on its owner. */
  private readonly approvalAskedIn = new Map<string, string>();
  /**
   * Per task, the follow-ups turns took that their reports have not used
   * yet: the turn, the message it answers, and the task's start message
   * before it, which a report of an earlier turn still answers.
   */
  private readonly handoffs = new Map<
    string,
    { turnId: string; before: string | null; messageKey: string }[]
  >();
  /** Per Concierge chat, the task whose report a newer input took over. */
  private readonly carriedReports = new Map<string, readonly string[]>();
  /** Per Concierge chat, the guardian messages superseded turns handed on. */
  private readonly handedOnPrompts = new Map<string, string[]>();
  /** What each Concierge turn said, by its parts, task and answered messages: a repeat is the same message. */
  private readonly saidByKey = new Map<string, Map<string, string>>();
  private failedBeforeStart: ((event: AgentTurnFailedBeforeStart) => void) | null = null;
  private attachedFollowing: ConciergeFollowing | null = null;
  private readonly push: ConciergePush | null;
  private readonly badge: ConciergeBadge | null;
  /** When each open guardian message starts to show its turn working (docs/domains/chats.md#status). */
  readonly messageStatus: MessageStatusTracker;

  constructor(readonly deps: ConciergeDeps) {
    this.messageStatus = new MessageStatusTracker(() => this.deps.tasks.repo);
    this.badge = deps.notify
      ? new ConciergeBadge({ notify: deps.notify, total: (owner) => this.unreadTotal(owner) })
      : null;
    // A turn's end may leave new messages unread, whatever said them.
    if (this.badge) this.watchTurns((chatId) => this.unreadChanged(chatId));
    this.push = deps.notify
      ? new ConciergePush({
          notify: deps.notify,
          ...(this.badge ? { badge: this.badge } : {}),
          // A visitor chat pushes to no one: the visitor has no app here.
          ownerOf: async (chatId) =>
            isVisitorChat(await this.deps.webchatRepo.getSession(chatId))
              ? null
              : this.ownerOfChat(chatId),
          quietUntil: async (at, owner) =>
            (await this.attachedFollowing?.quietUntil(at, owner)) ?? null,
          watchersOf: (chatId) => deps.phoneWatching?.watchersOf(chatId) ?? new Set(),
          dashboards: () => deps.dashboardActivity?.seen() ?? new Map(),
          // A visitor has no language setting of their own; the dashboard's is the guardian's.
          language: async () => {
            const stored = await this.deps.settingsRepo.get(GUARDIAN_LANGUAGE_SETTING_KEY);
            return typeof stored === "string" ? stored : null;
          },
        })
      : null;
  }

  /**
   * The Concierge said something in a chat. A message of a turn with a push
   * level also goes to the phone of the person the chat serves, the guardian
   * or a visitor, by the rules of {@link ConciergePush}.
   */
  said(said: SaidInTurn): void {
    this.push?.said(said);
    this.unreadChanged(said.chatId);
  }

  /**
   * Chat `chatId` may have a new unread count: a message came, or its owner
   * read it. If it is a Concierge chat, its owner's app icons get the new
   * total.
   */
  unreadChanged(chatId: string): void {
    const badge = this.badge;
    if (!badge) return;
    void this.ownerOfConciergeChat(chatId)
      .then((owner) => {
        if (owner) badge.changed(owner);
      })
      .catch(() => {
        // The next change counts again.
      });
  }

  /**
   * `owner`'s unread messages across their Concierge chats, each chat counted up to
   * {@link CONCIERGE_UNREAD_CAP}: the one count their app icons show
   * (docs/domains/chats.md#app-icon-badge).
   */
  async unreadTotal(owner: ConciergeOwner): Promise<number> {
    return (await unreadOfChats(await this.listChatRows(owner), this.deps.webchatRepo)).total;
  }

  attachDashboard(dashboard: ConciergeDashboard): void {
    this.attached = dashboard;
    for (const watcher of this.turnWatchers) {
      watcher.stop = dashboard.chats.onTurnChange(watcher.listener);
    }
  }

  private turnWatchers = new Set<{
    listener: (chatId: string, change: { toolOnly?: boolean }) => void;
    stop: (() => void) | null;
  }>();

  /**
   * Calls `listener` whenever a chat's turn changes, as
   * `TaskChats.onTurnChange` says, from when the dashboard is attached, which
   * may be after this call. Returns the unsubscribe.
   */
  watchTurns(listener: (chatId: string, change: { toolOnly?: boolean }) => void): () => void {
    const watcher = {
      listener,
      stop: this.attached ? this.attached.chats.onTurnChange(listener) : null,
    };
    this.turnWatchers.add(watcher);
    return () => {
      watcher.stop?.();
      this.turnWatchers.delete(watcher);
    };
  }

  private attachedActivity: ConciergeActivityTracker | null = null;

  /** What each Concierge chat is doing, for its header; null until the events are started. */
  get activity(): ConciergeActivityTracker | null {
    return this.attachedActivity;
  }

  attachActivity(activity: ConciergeActivityTracker | null): void {
    this.attachedActivity = activity;
  }

  /** The dashboard. Throws before the API layer has attached it, which no
   *  turn can outrun, since turns start from that layer. */
  get dashboard(): ConciergeDashboard {
    if (!this.attached) throw new Error("The dashboard is not up yet");
    return this.attached;
  }

  /** An owner's main Concierge chat's id, or null when it does not exist yet. */
  async findChatId(owner: ConciergeOwner = GUARDIAN_OWNER): Promise<string | null> {
    const id = mainChatIdOf(owner);
    return (await this.deps.webchatRepo.getSession(id)) ? id : null;
  }

  /**
   * An owner's main Concierge chat's id. Creates the chat on first use, for a
   * visitor when they first open the Concierge; concurrent calls share one
   * creation. The initial model is picked here; later selections and quota
   * failover are stored on the chat. A chat created before any provider was
   * signed in has no model, so it gets one the first time a provider is
   * available.
   */
  async ensureChatId(owner: ConciergeOwner = GUARDIAN_OWNER): Promise<string> {
    const id = mainChatIdOf(owner);
    const existing = await this.deps.webchatRepo.getSession(id);
    if (existing) {
      if (!existing.largeModelSelection && !this.deps.held?.(id)) {
        const picked = this.pickModel();
        if (picked) {
          await this.deps.webchatRepo.updateSessionLargeModelSelection(id, picked, "auto");
        }
      }
      return id;
    }
    let creating = this.creating.get(owner);
    if (!creating) {
      creating = this.createChat(owner).finally(() => this.creating.delete(owner));
      this.creating.set(owner, creating);
    }
    return await creating;
  }

  private async createChat(owner: ConciergeOwner): Promise<string> {
    const id = mainChatIdOf(owner);
    await this.deps.webchatRepo.createSession(
      id,
      MAIN_CHAT_NAME,
      undefined,
      undefined,
      this.pickModel(),
      undefined,
      CONCIERGE_AGENT_ID,
      "webchat",
      null,
      // The guardian's chat keeps no owner, as before; a visitor's names them.
      owner === GUARDIAN_OWNER ? {} : { ownerKey: owner },
      null,
      "auto",
    );
    log.info("concierge chat created", { chatId: id });
    return id;
  }

  /**
   * The guardian's first sign-in: makes sure their main chat exists. With a
   * `message`, it goes into that chat as the guardian's own, the way the
   * composer sends it, and the Concierge answers it as any other. Answers the
   * main chat's id. The message is not awaited, and a failure to send it (no
   * model signed in yet) is logged, so the sign-in that calls this never fails
   * on it.
   */
  async startMainChat(message: string | null): Promise<string> {
    const chatId = await this.ensureChatId();
    if (message) {
      this.dashboard.chats.sendAsGuardian(chatId, message).catch((error: unknown) =>
        log.warn("first message to the Concierge was not sent", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return chatId;
  }

  /**
   * `service` was connected from Concierge chat `chatId`: tells the Concierge
   * there, quietly, so it goes on without the guardian typing. `shown` says
   * what Rome posted for it there: its suggestion's card, its intro, or
   * nothing. Not awaited; a failure is logged.
   */
  serviceConnected(chatId: string, service: string, shown?: "card" | "intro" | "none"): void {
    const said = shown ? ` shown="${shown}"` : "";
    this.runSystemTurn(chatId, `<service_connected service="${attr(service)}"${said}/>`, {
      quiet: true,
      inputLabel: "Service connected",
    }).catch((error: unknown) =>
      log.warn("service connected notice failed", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  /** The guardian's language setting, which Rome's own words read in; null when unset. */
  async language(): Promise<string | null> {
    const stored = await this.deps.settingsRepo.get(GUARDIAN_LANGUAGE_SETTING_KEY);
    return typeof stored === "string" ? stored : null;
  }

  /**
   * Writes Rome's own words into a chat as a message of its own, outside any
   * turn: no model reads them first, and nothing pushes. Answers the message's id.
   */
  async sayAsRome(
    chatId: string,
    part: Parameters<WebChatRepository["addBackendMessage"]>[2][number],
    messageId?: string,
  ): Promise<string> {
    const { id } = await this.deps.webchatRepo.addBackendMessage(
      chatId,
      uuidv7(),
      [part],
      messageId ? { id: messageId } : {},
    );
    return id;
  }

  /**
   * Starts a task chat that runs on `schedule` from Concierge chat
   * `conciergeChatId`, for `owner`: the chat, named `title`, with no first
   * turn, since a scheduled task runs first at its time. What `chat_start`
   * does with a schedule, for a start no turn asked for, such as a
   * connection's suggestion: every run runs at `depth`, on the Concierge
   * chat's provider as `chat_start` keeps it. Answers the task chat's id.
   */
  async startScheduledTask(input: {
    conciergeChatId: string;
    owner: ConciergeOwner;
    title: string;
    schedule: TaskSchedule;
    depth: TaskDepth;
  }): Promise<string> {
    const { schedules, tasks, webchatRepo } = this.deps;
    if (!schedules) throw new Error("Rome cannot schedule tasks here");
    const keptOn = await this.taskProvider(input.conciergeChatId);
    const picked = await this.taskDepth(input.depth, keptOn);
    const chatId = await this.dashboard.chats.startChat(
      { ...(picked.model ? { model: picked.model } : {}), reasoningEffort: picked.effort },
      input.owner,
    );
    try {
      if (keptOn) await this.deps.chatProviders?.keep(chatId, keptOn);
      await webchatRepo.setSessionTrigger(chatId, {
        triggerKind: TASK_CHAT_TRIGGER_KIND,
        triggerName: input.title,
      });
      await webchatRepo.updateSessionName(chatId, input.title);
      await tasks.repo.create(chatId, { chatId: input.conciergeChatId });
      await schedules.set({ id: chatId, title: input.title, owner: input.owner }, input.schedule);
    } catch (error) {
      // No scheduled task was made: no chat is left behind, its row with it.
      await webchatRepo.deleteSession(chatId).catch(() => undefined);
      if (keptOn) await this.deps.chatProviders?.release(chatId).catch(() => undefined);
      throw error;
    }
    log.info("concierge.task_depth", {
      chatId: input.conciergeChatId,
      taskChatId: chatId,
      via: "suggestion",
      depth: input.depth,
      asked: input.depth,
      model: picked.model ?? null,
      effort: picked.effort,
    });
    return chatId;
  }

  /** Who each owner is. */
  get owners(): ConciergeOwners {
    return this.deps.owners ?? OWNERS_BY_ROLE;
  }

  /**
   * What every turn in a Concierge chat opens with: the chat it runs in, and
   * the person whose chat it is, who may not be the guardian. An app chat adds
   * its app, at `appPage` when the turn's message names the page open beside it.
   */
  async turnHeader(chat: ConciergeChatRef, appPage?: string | null): Promise<string> {
    // A chat whose owner cannot be found serves no one: never the guardian by default.
    const ownerKey = await this.ownerOfChat(chat.id);
    if (ownerKey === null) throw new Error(`No Concierge chat ${chat.id}`);
    const stored = await this.deps.webchatRepo.getSession(chat.id);
    // A visitor chat's owner is a visitor of its app, whom no member is.
    const visitor = isVisitorChat(stored);
    const profile = await this.owners.profileOf(ownerKey);
    const owner: OwnerProfile = visitor ? { ...profile, role: "app-visitor" } : profile;
    const lines = [conciergeChatLine(chat), conciergeOwnerLine(owner)];
    // The chat's working folders, where its tasks can work.
    lines.push(workingFoldersBlock(chat.id, stored?.workingFolders ?? []));
    // The chat's instructions, which the work started here follows.
    lines.push(chatInstructionsBlock(chat.id, instructionsOf(stored?.chatInstructions)));
    if (chat.appId) lines.push(await this.appContext(chat.id, chat.appId, appPage, { visitor }));
    const due = await this.followUpDue(chat.id, ownerKey).catch((error: unknown) => {
      log.warn("follow-up check failed", {
        chatId: chat.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (due) lines.push(due);
    return lines.join("\n");
  }

  /**
   * What a Concierge turn in chat on a connection `chatId` opens with: the
   * chat's working folders and instructions, as a dashboard Concierge chat's
   * turns open with theirs, so what its Settings hold reaches every turn
   * there: one its platform's message starts, a task's report, a wake-up.
   * Null for any other chat.
   */
  async connectionTurnHeader(chatId: string): Promise<string | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (chat?.type !== "channel") return null;
    return [
      workingFoldersBlock(chat.id, chat.workingFolders ?? []),
      chatInstructionsBlock(chat.id, instructionsOf(chat.chatInstructions)),
    ].join("\n");
  }

  /**
   * The model `connectionTurnSetup` runs a turn of chat on a connection
   * `chat` on, read only: its owner's pick, else the strong model of the
   * provider the chat runs on: `held`, the one its conversation is held on,
   * else the default's.
   */
  connectionModel(
    chat: {
      type?: string;
      id: string;
      sourceChannel?: string | null;
      sourceThreadId?: string | null;
      largeModelSelection?: string | null;
      largeModelSelectionBy?: string | null;
    },
    held: AccountedProviderId | null = this.deps.chatProviders?.heldProvider(
      chatSessionKey(chat),
    ) ?? null,
  ): ModelSelectionId | null {
    // The owner's pick stays: only Auto (none picked) is Rome's to choose.
    const stored = chat.largeModelSelection;
    if (chat.largeModelSelectionBy !== "auto" && isModelSelectionId(stored)) return stored;
    return this.taskModel("strong", held);
  }

  /**
   * What a Concierge turn in chat on a connection `chatId` takes from the
   * chat: its header (`connectionTurnHeader`), and the model it runs: the one
   * its owner picked in its Settings, else, as a topic chat's, the strong
   * model of the provider the chat runs on, which is the default's unless a
   * change of the default kept the chat's conversation where it was, stored
   * on the chat as Rome's choice. It is read on every turn, so the session
   * runs it whether it is open, resumed or opened anew. Null for any other
   * chat.
   */
  async connectionTurnSetup(
    chatId: string,
  ): Promise<{ opening: string | null; model: ModelSelectionId | null } | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (chat?.type !== "channel") return null;
    const opening = await this.connectionTurnHeader(chatId);
    const stored = chat.largeModelSelection;
    const model = this.connectionModel(chat);
    if (chat.largeModelSelectionBy !== "auto" && isModelSelectionId(stored)) {
      return { opening, model };
    }
    if (stored !== model || chat.largeModelSelectionBy !== "auto") {
      await this.deps.webchatRepo.updateSessionLargeModelSelection(chatId, model, "auto");
    }
    return { opening, model };
  }

  /**
   * The open questions of chat `chatId` that are due a follow-up line, as a
   * `<follow_up_due>` block, or null for none: each task of the chat that
   * waits on the guardian's answer, unless one of the chat's last
   * {@link FOLLOW_UP_GAP} messages already names it or shows its card.
   */
  // Read for a dashboard Concierge chat's header only: a chat on a
  // connection opens no header (resolveTurn), so its history, kept on the
  // connection, is never read here.
  async followUpDue(chatId: string, owner: ConciergeOwner): Promise<string | null> {
    const { tasks, messages } = this.deps;
    const rows = await tasks.repo.listForConciergeChat(chatId, owner, new Date());
    if (rows.length === 0) return null;
    const status = await tasks.statusOf(rows.map((task) => task.row));
    const waiting = rows.filter(
      (task) => task.row.sessionId && status.get(task.row.id)?.status === "needs_you",
    );
    if (waiting.length === 0) return null;
    const recent = await latestSaid(messages, taskChatPlace(chatId), FOLLOW_UP_GAP, () => true);
    const named = (taskChatId: string) =>
      recent.some(
        (message) =>
          message.body.text.includes(taskChatId) ||
          (message.card !== undefined && JSON.stringify(message.card).includes(taskChatId)),
      );
    const due = waiting.filter(
      (task) =>
        !named(task.row.sessionId as string) &&
        !this.isPutOff(task.row, status.get(task.row.id)?.waitingSince ?? null),
    );
    if (due.length === 0) return null;
    return [
      "<follow_up_due>",
      ...due.map(
        (task) =>
          `- [${task.chat.name.replace(/[[\]]/g, "")}](#rome-task=${task.row.sessionId}) waits on their answer`,
      ),
      "</follow_up_due>",
    ].join("\n");
  }

  /**
   * Concierge chat `chatId`'s settings, the main chat's or a topic chat's, as
   * its Settings dialog shows them, when it is `owner`'s; null for any other
   * chat. The main chat is always named "Main chat".
   */
  async chatSettings(
    chatId: string,
    owner: ConciergeOwner,
  ): Promise<
    | (ConciergeChatSettings & {
        main: boolean;
        appMain: boolean;
        archived: boolean;
        onConnection: boolean;
      })
    | null
  > {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat || ownerOf(chat) !== owner) return null;
    // A chat on a connection has the same settings, kept on its own row
    // (docs/domains/chats.md#chat-on-a-connection), and keeps its platform's name.
    const onConnection =
      chat.type === "channel" ? await this.conciergeConnectionChat(chatId) : null;
    if (chat.type === "channel" ? !onConnection : !isConciergeChat(chat)) return null;
    const main = !onConnection && isMainConciergeChat(chat);
    const instructions = instructionsOf(chat.chatInstructions);
    return {
      name: main ? MAIN_CHAT_NAME : (onConnection?.name ?? chat.name),
      workingFolders: chat.workingFolders ?? [],
      notes: instructions.notes,
      decisions: instructions.decisions,
      main,
      appMain: !onConnection && isAppMainChat(chat),
      archived: !!chat.archivedAt,
      onConnection: !!onConnection,
    };
  }

  /** What each task chat last read of its chat's instructions, by task chat id. */
  private readonly instructionsGiven = new Map<string, string>();

  /** The instructions of the chat task chat `taskChatId` was started from, or null for no task chat. */
  private async sourceInstructions(taskChatId: string) {
    const task = await this.deps.tasks.repo.findBySession(taskChatId);
    if (!task) return null;
    const source = (await this.deps.tasks.repo.getWithChat(task.id))?.conciergeChat.id;
    const chat = source ? await this.deps.webchatRepo.getSession(source) : null;
    return instructionsOf(chat?.chatInstructions);
  }

  /**
   * The instructions of the Concierge chat task chat `taskChatId` was started
   * from, as its session reads them when it opens, or null for none or no
   * task chat. The task counts as having read them.
   */
  async taskChatInstructions(taskChatId: string): Promise<string | null> {
    const instructions = await this.sourceInstructions(taskChatId);
    if (!instructions) return null;
    this.instructionsGiven.set(taskChatId, instructionsStamp(instructions));
    return taskInstructionsSection(instructions);
  }

  /**
   * The instructions of task chat `taskChatId`'s chat when they changed since
   * the task last read them, as a follow-up carries them, or null. The task
   * counts as having read them only once `given` runs, after the follow-up
   * reached it.
   */
  async changedTaskInstructions(
    taskChatId: string,
  ): Promise<{ section: string; given: () => void } | null> {
    const instructions = await this.sourceInstructions(taskChatId);
    if (!instructions) return null;
    const stamp = instructionsStamp(instructions);
    const read = this.instructionsGiven.get(taskChatId);
    if (read === stamp) return null;
    // A task that never read any, such as one started before a restart,
    // reads none as unchanged.
    if (read === undefined && !stamp) return null;
    const given = () => this.instructionsGiven.set(taskChatId, stamp);
    // A follow-up after the instructions were cleared says so.
    const section =
      taskInstructionsSection(instructions) ??
      "## Instructions of the chat this task came from\n\nThey were cleared: none apply now.";
    return { section, given };
  }

  /**
   * Changes Concierge chat `chatId`'s settings, the main chat's or a topic
   * chat's, as its Settings dialog and the Concierge's `topic_update` both
   * do: fields left out stay, and `workingFolders` replaces the whole list,
   * as the Settings dialog sends it. `addWorkingFolders` and
   * `removeWorkingFolders` change the list as it is stored when they are
   * written, as the Concierge's topic_update sends them, so a folder added
   * meanwhile elsewhere stays. The main chat keeps its name. Everything is
   * checked before anything is written, so a refusal changes nothing. An
   * archived topic chat is changed once it is unarchived. Answers the
   * settings as they now are.
   */
  async updateChatSettings(
    chatId: string,
    owner: ConciergeOwner,
    update: {
      name?: unknown;
      workingFolders?: unknown;
      expectedWorkingFolders?: unknown;
      addWorkingFolders?: unknown;
      removeWorkingFolders?: unknown;
      notes?: unknown;
      expectedNotes?: unknown;
      addDecisions?: unknown;
      removeDecisions?: unknown;
    },
  ): Promise<ConciergeChatSettings> {
    const settings = await this.chatSettings(chatId, owner);
    if (!settings) throw new ChatSettingsError(`No Concierge chat ${chatId}`, "not_found");
    if (settings.archived) {
      throw new ChatSettingsError(
        "This topic chat is archived. Unarchive it to change its settings.",
        "archived",
      );
    }
    if (settings.main && update.name !== undefined) {
      throw new ChatSettingsError("The main chat keeps its name", "invalid");
    }
    if (settings.appMain && update.name !== undefined) {
      throw new ChatSettingsError("An app's main chat keeps the app's name", "invalid");
    }
    if (settings.onConnection && update.name !== undefined) {
      throw new ChatSettingsError("A chat on a connection keeps its platform's name", "invalid");
    }
    // A client that read the list or the notes before someone else changed
    // them would overwrite that change: it reads them again instead. Checked
    // before the folders are, which can wait on a device, and again on write.
    if (
      update.expectedWorkingFolders !== undefined &&
      !sameLocations(update.expectedWorkingFolders, settings.workingFolders)
    ) {
      throw new ChatSettingsError(
        "The working folders changed since they were read. Read them again.",
        "conflict",
      );
    }
    if (update.expectedNotes !== undefined && update.expectedNotes !== (settings.notes ?? "")) {
      throw new ChatSettingsError(NOTES_CHANGED, "conflict");
    }
    let name: string | undefined;
    if (update.name !== undefined) {
      if (typeof update.name !== "string" || !update.name.trim()) {
        throw new ChatSettingsError("name must not be empty", "invalid");
      }
      name = update.name.trim();
      if (conversationTitleLength(name) > CONVERSATION_TITLE_MAX_LENGTH) {
        throw new ChatSettingsError(
          `name is too long: at most ${CONVERSATION_TITLE_MAX_LENGTH} characters`,
          "invalid",
        );
      }
    }
    if (update.expectedNotes !== undefined && typeof update.expectedNotes !== "string") {
      throw new ChatSettingsError("expectedNotes must be a string", "invalid");
    }
    const instructionsChange =
      update.notes !== undefined ||
      update.addDecisions !== undefined ||
      update.removeDecisions !== undefined;
    const stored0: ChatInstructions = {
      notes: settings.notes ?? "",
      decisions: settings.decisions ?? [],
    };
    const now = new Date();
    const nextInstructions = (stored: ChatInstructions) => {
      try {
        return changedInstructions(stored, update, now);
      } catch (error) {
        if (!(error instanceof ChatInstructionsError)) throw error;
        throw new ChatSettingsError(error.message, "invalid");
      }
    };
    // Checked before anything is written, so a refused change writes nothing.
    if (instructionsChange) nextInstructions(stored0);
    const changes =
      update.addWorkingFolders !== undefined || update.removeWorkingFolders !== undefined;
    if (changes && update.workingFolders !== undefined) {
      throw new ChatSettingsError(
        "Pass workingFolders or the folders to add and remove, not both",
        "invalid",
      );
    }
    const check = (input: unknown) =>
      checkWorkingFolders(input, settings.workingFolders, this.workingFolderChecks());
    let replaced: WorkingFolder[] | undefined;
    let added: WorkingFolder[] = [];
    let removed: string[] = [];
    try {
      if (update.workingFolders !== undefined) replaced = await check(update.workingFolders);
      if (update.addWorkingFolders !== undefined) added = await check(update.addWorkingFolders);
      if (update.removeWorkingFolders !== undefined) {
        removed = removalKeys(update.removeWorkingFolders);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ChatSettingsError(
        changes ? message.replace(/^workingFolders\[/, "addWorkingFolders[") : message,
        "invalid",
      );
    }
    if (changes) {
      const missing = applyFolderChanges(settings.workingFolders, added, removed).missing;
      if (missing.length > 0) {
        throw new ChatSettingsError(
          `Not in the list, so nothing to remove: ${missing.join(", ")}`,
          "invalid",
        );
      }
    }
    const foldersChange = changes || replaced !== undefined;
    // The folders and the instructions are written together, in one
    // conditional write against the row as last read, so a save is written
    // whole or not at all. A change made meanwhile fails the write: what the
    // client said it read (expectedWorkingFolders, expectedNotes) must still
    // hold, and the changes go again on the row as it now is.
    let folders = settings.workingFolders;
    let instructions = stored0;
    let next: { workingFolders?: WorkingFolder[]; instructions?: ChatInstructions } = {};
    for (let attempt = 0; ; attempt++) {
      if (
        update.expectedWorkingFolders !== undefined &&
        !sameLocations(update.expectedWorkingFolders, folders)
      ) {
        throw new ChatSettingsError(
          "The working folders changed since they were read. Read them again.",
          "conflict",
        );
      }
      if (update.expectedNotes !== undefined && update.expectedNotes !== instructions.notes) {
        throw new ChatSettingsError(NOTES_CHANGED, "conflict");
      }
      next = {
        ...(foldersChange
          ? {
              workingFolders: changes
                ? applyFolderChanges(folders, added, removed).next
                : (replaced as WorkingFolder[]),
            }
          : {}),
        ...(instructionsChange ? { instructions: nextInstructions(instructions) } : {}),
      };
      const wrote = await this.deps.webchatRepo.setChatSettings(chatId, next, {
        ...(foldersChange ? { workingFolders: folders } : {}),
        ...(instructionsChange ? { instructions } : {}),
      });
      if (wrote) break;
      if (attempt >= 4) {
        throw new ChatSettingsError("The settings kept changing. Try again.", "conflict");
      }
      const row = await this.deps.webchatRepo.getSession(chatId);
      folders = row?.workingFolders ?? [];
      instructions = instructionsOf(row?.chatInstructions);
    }
    if (next.instructions) {
      log.info("concierge.instructions", {
        chatId,
        notes: next.instructions.notes !== "",
        decisions: next.instructions.decisions.length,
      });
    }
    // Renamed once the folders and instructions are written, so a refused
    // save changes nothing.
    if (name !== undefined && name !== settings.name) {
      await this.deps.webchatRepo.updateSessionName(chatId, name);
    }
    const written = next.instructions ?? instructions;
    return {
      name: name ?? settings.name,
      workingFolders: next.workingFolders ?? folders,
      notes: written.notes,
      decisions: written.decisions,
      ...(fixedName(settings) ? { fixedName: true as const } : {}),
    };
  }

  /**
   * The pages of the app each app chat last had open, by chat id, as its
   * person's messages said. Kept in memory: a turn with no page, such as a
   * task's report or one sent after a restart, names the last one, else the
   * app's home page.
   */
  private readonly appPages = new Map<string, string>();

  /**
   * The `<app_context>` line of app chat `chatId` with `appId`, at `page` when
   * a message names one. A visitor chat's (docs/domains/chats.md#visitor-chat)
   * leaves out the app's source folder, a path on this machine.
   */
  async appContext(
    chatId: string,
    appId: string,
    page: string | null | undefined,
    { visitor = false }: { visitor?: boolean } = {},
  ): Promise<string> {
    if (page) this.appPages.set(chatId, page);
    const app = (await this.deps.describeApp?.(appId)) ?? null;
    return appContextBlock(
      appId,
      app && visitor ? { ...app, sourceFolder: null } : app,
      this.appPages.get(chatId) ?? appHomePath(appId),
    );
  }

  /**
   * The chat owner's local weekday, date and time, which each Concierge turn
   * names after its opening headers. The model's own date line names no
   * weekday and follows the container's clock, which runs in UTC. This rides
   * each turn, so the cached system prompt never changes with the clock. The
   * zone is the owner's, as their follows and scheduled tasks use it.
   */
  async nowLine(chatId: string): Promise<string> {
    if (this.deps.localNow) return `<now>${await this.deps.localNow()}</now>`;
    const owner = (await this.ownerOfChat(chatId)) ?? GUARDIAN_OWNER;
    const guardianZone = () => resolveGuardianTimezone(this.deps.settingsRepo);
    const zone = this.attachedFollowing
      ? await this.attachedFollowing.timezone(owner).catch(guardianZone)
      : await guardianZone();
    return `<now>${guardianNow(Date.now(), zone)}</now>`;
  }

  /**
   * Whose Concierge a chat is: the owner it records, and the guardian's for
   * a chat on a connection, whoever keeps it (`conciergeOwnerOf`). No chat,
   * and the guardian's main chat's id, name the guardian. Null for a chat
   * that no longer exists, whose owner only what still names it can tell.
   */
  async ownerOfChat(chatId: string | null | undefined): Promise<ConciergeOwner | null> {
    if (!chatId || chatId === CONCIERGE_CHAT_ID) return GUARDIAN_OWNER;
    const chat = await this.deps.webchatRepo.getSession(chatId);
    return chat ? conciergeOwnerOf(chat) : null;
  }

  /**
   * Whose topic chat `chatId` is, archived or not, or null when it is none:
   * what its archive, unarchive or delete asks about.
   */
  async ownerOfTopicChat(chatId: string): Promise<ConciergeOwner | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    return ownChat(chat) && !isMainConciergeChat(chat) ? ownerOf(chat) : null;
  }

  /**
   * Whose Concierge chat `chatId` is, the main chat or a topic chat, archived
   * or not, or null when it is none: what its settings ask about.
   */
  async ownerOfConciergeChat(chatId: string): Promise<ConciergeOwner | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    const onConnection = chat?.type === "channel";
    if (ownChat(chat)) return ownerOf(chat);
    // A chat on a connection has settings too, kept by the owner it records.
    return onConnection ? ((await this.conciergeConnectionChat(chatId))?.owner ?? null) : null;
  }

  /** Whose Concierge chat `chatId` is, or null when it is none or archived. */
  async ownerOfLiveChat(chatId: string): Promise<ConciergeOwner | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    return ownChat(chat) && !chat.archivedAt ? ownerOf(chat) : null;
  }

  /**
   * Whose task list chat `chatId` has: a live Concierge chat's owner's, and
   * a chat on a connection's, the guardian's, whose Concierge answers there
   * and holds what is followed from it, and which lists every person's tasks
   * started there (docs/domains/chats.md#chat-on-a-connection). Null for any
   * other chat.
   */
  async ownerOfTaskList(chatId: string): Promise<ConciergeOwner | null> {
    return (
      (await this.ownerOfLiveChat(chatId)) ??
      ((await this.conciergeConnectionChat(chatId)) ? GUARDIAN_OWNER : null)
    );
  }

  /** A Concierge chat that is not archived, as a list shows it, or null. */
  async conciergeChat(chatId: string): Promise<ConciergeChatRef | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat || !isConciergeChat(chat) || chat.archivedAt) return null;
    return {
      id: chat.id,
      name: chat.name,
      main: isMainConciergeChat(chat),
      ...appFields(chat),
    };
  }

  /**
   * Where something that reports to Concierge chat `chatId` goes: that chat
   * while it is a live Concierge chat, else the main chat of `owner`, the
   * owner the thing itself records, so a chat that is gone never sends it to
   * another owner's chat. Answers null only while that main chat does not
   * exist.
   */
  async deliveryChat(
    chatId: string | null | undefined,
    owner: ConciergeOwner,
  ): Promise<string | null> {
    if (chatId && (await this.conciergeChat(chatId))) return chatId;
    // A task started in a chat on one of Rome's connected accounts reports
    // there while that chat is live, whichever member started it.
    if (chatId && (await this.connectionChat(chatId))) return chatId;
    return this.findChatId(owner);
  }

  /**
   * Chat `chatId` when it is a chat on one of Rome's connected accounts where
   * the Concierge answers, such as a Discord or Slack DM, channel or thread:
   * the channel it is on, the platform's id for it and its name. Null for
   * any other chat, and for one that is gone.
   */
  async connectionChat(
    chatId: string,
  ): Promise<{ id: string; channel: string; threadId: string; name: string } | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (
      !chat ||
      chat.type !== "channel" ||
      // A dashboard chat is a channel row too, on the webchat channel.
      chat.sourceChannel === "webchat" ||
      chat.archivedAt ||
      !chat.sourceChannel ||
      !chat.sourceThreadId
    ) {
      return null;
    }
    // A chat on a connection records no agent: the account's agent answers it,
    // as Rome routes each message.
    const agent = this.deps.channelAgentOf?.(chat.sourceChannel) ?? chat.agentName;
    if (!agent || !isConciergeAgent(agent)) return null;
    return {
      id: chat.id,
      channel: chat.sourceChannel,
      threadId: chat.sourceThreadId,
      name: chat.name,
    };
  }

  /**
   * The chats on connections a Concierge chat list shows, the latest activity
   * first (docs/domains/chats.md#chat-on-a-connection): each one a Concierge
   * session ran in where the Concierge answers now, and, once its connection
   * is gone, one where it answered, which can still be read. A chat whose
   * account now answers with another agent is not one, nor is a row no
   * Concierge session ran in, such as the channel a platform thread's row was
   * made under.
   */
  async listConnectionChats(): Promise<ConciergeConnectionChat[]> {
    const rows = await this.deps.webchatRepo.listConciergeConnectionChats();
    return rows.flatMap((row) => {
      const chat = this.connectionChatOf(row);
      return chat ? [chat] : [];
    });
  }

  /** Chat `chatId` when {@link listConnectionChats} would list it, else null. */
  async conciergeConnectionChat(chatId: string): Promise<ConciergeConnectionChat | null> {
    const [row] = await this.deps.webchatRepo.listConciergeConnectionChats({ id: chatId });
    return row ? this.connectionChatOf(row) : null;
  }

  private connectionChatOf(
    row: Awaited<ReturnType<WebChatRepository["listConciergeConnectionChats"]>>[number],
  ): ConciergeConnectionChat | null {
    const { sourceChannel: channel, sourceThreadId: threadId } = row;
    if (!channel || !threadId) return null;
    const account = this.deps.channelAccountOf ? this.deps.channelAccountOf(channel) : undefined;
    // The agent that answers there now, as connectionChat reads it.
    const agent = this.deps.channelAgentOf?.(channel) ?? row.agentName;
    const answers = isConciergeAgent(agent) && agent !== APP_VISITOR_AGENT_ID;
    // A chat whose account answers with another agent now is that agent's;
    // only one whose connection is gone stays, to be read.
    const gone = account === null || account?.connected === false;
    if (!answers && !gone) return null;
    const place = row.sourceThreadName?.trim() || null;
    const direct = row.sourceThreadType === "private";
    return {
      id: row.id,
      name: connectionChatName(row.name, { channel, threadId, place, direct }),
      channel,
      threadId,
      platform: account?.platform ?? null,
      connectionKind: account?.connectionKind ?? null,
      place,
      direct,
      // A gone account reaches no one, whatever agent its row stored.
      reachable: answers && !gone,
      owner: ownerOf(row),
      activityAt: row.activityAt,
      pinnedAt: row.pinnedAt ?? null,
    };
  }

  /** An owner's Concierge chats: the main chat first, then the topic chats, oldest first. */
  async listChats(owner: ConciergeOwner = GUARDIAN_OWNER): Promise<ConciergeChatRef[]> {
    return (await this.listChatRows(owner)).map(({ id, name, main, appId, appMain }) => ({
      id,
      name,
      main,
      ...(appId ? { appId } : {}),
      ...(appMain ? { appMain } : {}),
    }));
  }

  /**
   * With allTopics, includes every owner's topic chats but only this owner's
   * main chat. With connections, the chats on connections after the topic
   * chats, by the same rule: the owner's own, or with allTopics every
   * owner's.
   */
  async listChatRows(
    owner: ConciergeOwner = GUARDIAN_OWNER,
    allTopics = false,
    connections = false,
  ): Promise<ConciergeChatRow[]> {
    const mainChat = await this.deps.webchatRepo.getSession(await this.ensureChatId(owner));
    const main =
      mainChat && isConciergeChat(mainChat) && !mainChat.archivedAt
        ? [chatRow(mainChat, chatKindOf(mainChat) === "main")]
        : [];
    // A member who was a visitor once keeps that visitor chat out of their list.
    const topics = (
      await this.deps.webchatRepo.listSessions("active", allTopics ? undefined : owner)
    )
      .filter((chat) => chatKindOf(chat) === "topic")
      .filter((chat) => !allTopics || !isAppMainChat(chat) || ownerOf(chat) === owner)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((chat) => ({
        ...chatRow(chat, false),
        ...(allTopics ? { ownerKey: ownerOf(chat) } : {}),
      }));
    const onConnections = connections
      ? (await this.listConnectionChats())
          .filter((chat) => allTopics || chat.owner === owner)
          .map(
            (chat): ConciergeChatRow => ({
              id: chat.id,
              name: chat.name,
              main: false,
              activityAt: chat.activityAt,
              pinnedAt: chat.pinnedAt,
              ...(allTopics ? { ownerKey: chat.owner } : {}),
              connection: connectionOf(chat),
            }),
          )
      : [];
    return [...main, ...topics, ...onConnections];
  }

  /**
   * The owner's archived topic chats, or every owner's with allTopics, the latest archived first
   * (docs/domains/chats.md#topic-chat). None is listed pinned: its pin shows
   * again once it is unarchived.
   */
  async listArchivedTopicChatRows(
    owner: ConciergeOwner,
    allTopics = false,
  ): Promise<ConciergeChatRow[]> {
    const archivedAt = (chat: { archivedAt?: Date | number | null }) =>
      chat.archivedAt ? timestampToMillis(chat.archivedAt) : 0;
    return (await this.deps.webchatRepo.listSessions("archived", allTopics ? undefined : owner))
      .filter((chat) => chatKindOf(chat) === "topic")
      .sort((a, b) => archivedAt(b) - archivedAt(a))
      .map((chat) => ({
        ...chatRow(chat, false),
        pinnedAt: null,
        ...(allTopics ? { ownerKey: ownerOf(chat) } : {}),
      }));
  }

  /**
   * Starts a topic chat of `owner` that follows the default provider, on its
   * strong model as Rome's choice, and answers it. A model picked in the main
   * chat stays there. With no name it is untitled (an empty name), and its first
   * message names it. `workingFolders`, as a new chat's blank page picks them,
   * are checked as its Settings dialog checks them before the chat is made,
   * so a refused folder starts no chat. With `appId` it is an app chat with
   * that app (docs/domains/chats.md#app-chat); the caller checks the app.
   */
  async startTopicChat(
    owner: ConciergeOwner,
    name?: string,
    workingFolders?: unknown,
    appId?: string,
  ): Promise<ConciergeChatRef> {
    const trimmed = name?.trim() ?? "";
    if (name !== undefined && !trimmed) throw new Error("A topic chat needs a name");
    let folders: WorkingFolder[] = [];
    if (workingFolders !== undefined) {
      try {
        folders = await checkWorkingFolders(workingFolders, [], this.workingFolderChecks());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ChatSettingsError(message, "invalid");
      }
    }
    await this.ensureChatId(owner);
    const id = uuidv7();
    await this.deps.webchatRepo.createSession(
      id,
      trimmed,
      undefined,
      undefined,
      this.pickModel(),
      undefined,
      CONCIERGE_AGENT_ID,
      "webchat",
      null,
      { ownerKey: owner },
      null,
      "auto",
      appId ?? null,
    );
    if (folders.length > 0) await this.deps.webchatRepo.setWorkingFolders(id, folders);
    log.info("concierge topic chat started", { chatId: id, ...(appId ? { appId } : {}) });
    return { id, name: trimmed, main: false, ...(appId ? { appId } : {}) };
  }

  /**
   * Opens `owner`'s app main chat with app `appId`
   * (docs/domains/chats.md#app-main-chat): the existing one, else a new one
   * that follows the default provider, as a topic chat does. It is named
   * `name`, the app's display name, and takes the app's current name whenever
   * it is opened, so a client that shows the stored name stays current.
   * Concurrent opens share one creation. The caller checks the app.
   */
  async openAppMainChat(
    owner: ConciergeOwner,
    appId: string,
    name: string,
  ): Promise<{ chat: ConciergeChatRef; created: boolean }> {
    const id = appMainChatIdOf(owner, appId);
    const existing = await this.deps.webchatRepo.getSession(id);
    if (existing) {
      if (existing.name !== name) await this.deps.webchatRepo.updateSessionName(id, name);
      return { chat: { id, name, main: false, appId, appMain: true }, created: false };
    }
    let creating = this.creatingAppMain.get(id);
    if (!creating) {
      creating = this.createAppMainChat(owner, id, appId, name).finally(() =>
        this.creatingAppMain.delete(id),
      );
      this.creatingAppMain.set(id, creating);
    }
    await creating;
    return { chat: { id, name, main: false, appId, appMain: true }, created: true };
  }

  private async createAppMainChat(
    owner: ConciergeOwner,
    id: string,
    appId: string,
    name: string,
  ): Promise<string> {
    await this.ensureChatId(owner);
    await this.deps.webchatRepo.createSession(
      id,
      name,
      undefined,
      undefined,
      this.pickModel(),
      undefined,
      CONCIERGE_AGENT_ID,
      "webchat",
      null,
      { ownerKey: owner },
      null,
      "auto",
      appId,
    );
    log.info("concierge app main chat created", { chatId: id, appId });
    return id;
  }

  /** What checking a chat's working folders needs. */
  private workingFolderChecks(): WorkingFolderChecks {
    return {
      projectPaths: async () =>
        (await this.deps.webchatRepo.listProjects()).map((project) => project.path),
      ...(this.deps.devices ? { devices: this.deps.devices } : {}),
    };
  }

  /**
   * What archiving or deleting topic chat `chatId` of `owner` moves to the
   * main chat: the follows that report to it, and its open tasks, counted as
   * {@link retireChat} counts them (status is not `ended`). While it is
   * archived, `movedFollows` are the follows its archive moved that still
   * report to the main chat, which restoring it can move back.
   */
  async followsAndTasksOf(
    chatId: string,
    owner: ConciergeOwner,
  ): Promise<{
    follows: { source: string; label: string; target: string }[];
    openTasks: { id: string; title: string }[];
    movedFollows: { source: string; label: string; target: string }[];
  }> {
    const follows = (await this.attachedFollowing?.followsOfChat(chatId, owner)) ?? [];
    const movedFollows =
      (await this.attachedFollowing?.followsMovedFrom(
        chatId,
        storedChatId(mainChatIdOf(owner)),
        owner,
      )) ?? [];
    // Every row since the start, ended or not: a row's ended mark can be
    // stale, and the read keeps activity to the second, so the status below
    // is what tells an open task from an ended one.
    const rows = (await this.deps.tasks.repo.listForConciergeChat(chatId, owner, new Date(0))).map(
      (task) => task.row,
    );
    const status = await this.deps.tasks.statusOf(rows);
    const openTasks = rows
      .filter((row) => status.get(row.id)?.status !== "ended")
      .map(({ id, title }) => ({ id, title }));
    return { follows, openTasks, movedFollows };
  }

  /**
   * Ends the follows and stops the open tasks of topic chat `chatId`, before
   * {@link retireChat} runs, so it finds nothing to move and posts no notice.
   * A task ends as archiving its task chat ends it, once its running work is
   * interrupted, so no row lands on the main chat's panel, and no news of it
   * reaches the main chat, which never knew it. One that fails to end,
   * a turn that cannot be interrupted included, is logged and left open for
   * `retireChat` to move.
   */
  async endChatWork(chatId: string): Promise<void> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat || !isConciergeChat(chat) || isMainConciergeChat(chat)) return;
    const owner = ownerOf(chat);
    const { follows, openTasks } = await this.followsAndTasksOf(chatId, owner);
    const failed = (what: string, error: unknown) =>
      log.warn(`failed to end a retired chat's ${what}`, {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    for (const { source, target } of follows) {
      await this.attachedFollowing
        ?.unfollow(source, target, owner)
        .catch((e) => failed("follow", e));
    }
    for (const task of openTasks) {
      try {
        // Work that cannot be stopped keeps its task open, to move.
        for (const turnId of this.attached?.chats.activeTurns(task.id) ?? []) {
          await this.attached?.chats.interruptTurn(turnId);
        }
        this.taskEvents?.silence([task.id]);
        await this.endTaskChat(task.id, "archived");
      } catch (error) {
        failed("task", error);
      }
    }
  }

  /**
   * A Concierge chat is being archived or deleted. Its follows, its unfinished
   * tasks and the events owed to it move to its owner's main chat, and the
   * Concierge says so there. A main chat is never retired: this throws for one.
   * Answers the main chat the chat's work moved to, or null when it is no
   * Concierge chat. After a delete, call `chatGone` once the chat is gone.
   */
  async retireChat(chatId: string, how: RetiredHow): Promise<string | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (chatId === CONCIERGE_CHAT_ID || (chat && isMainConciergeChat(chat)))
      throw new Error("The main Concierge chat cannot be archived or deleted");
    if (!chat || !isConciergeChat(chat)) return null;
    const owner = ownerOf(chat);
    // Its unread messages leave its owner's count; counted once the settle
    // time ends, when it is archived or gone.
    this.badge?.changed(owner);
    const main = await this.ensureChatId(owner);
    const follows =
      (await this.attachedFollowing?.moveToMainChat(
        chatId,
        storedChatId(main),
        how === "archived",
      )) ?? 0;
    // Its rows are its owner's main chat's from now on, as rows are read:
    // none is moved.
    const tasks = await this.deps.tasks.repo.leaveChat(chatId, async (rows) => {
      const status = await this.deps.tasks.statusOf(rows);
      return new Set(
        rows.filter((row) => status.get(row.id)?.status !== "ended").map((row) => row.id),
      );
    });
    log.info("concierge chat retired", { chatId, how, follows, tasks });
    // A deleted chat is still there now: its caller tells the activity once
    // it is gone, so finished rows read as the main chat's by then.
    if (how === "archived") await this.chatGone(chatId, main);
    if (follows === 0 && tasks === 0) return main;
    void this.runSystemTurn(
      main,
      `<concierge_chat_retired name="${attr(chat.name)}" how="${how}" follows="${follows}" tasks="${tasks}"/>`,
      { quiet: true, inputLabel: "Concierge chat retired" },
    ).catch((error: unknown) =>
      log.warn("retired chat notice failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return main;
  }

  /**
   * Topic chat `chatId` is restored. The follows its archive moved to the
   * main chat, and that still report there, move back to it when its owner
   * chose so, and stay otherwise. Its task rows read as its own again without
   * moving, so they need nothing.
   */
  async restoreChat(chatId: string, moveFollowsBack: boolean): Promise<void> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat || !isConciergeChat(chat) || isMainConciergeChat(chat)) return;
    const owner = ownerOf(chat);
    // Its unread messages count again.
    this.badge?.changed(owner);
    const main = storedChatId(mainChatIdOf(owner));
    const moved =
      (await this.attachedFollowing?.restoreToChat(chatId, main, owner, moveFollowsBack)) ?? 0;
    if (moved > 0) log.info("concierge chat restored", { chatId, follows: moved });
  }

  /**
   * A retired Concierge chat is archived or deleted now, and its tasks are
   * `mainChatId`'s. Finished rows stay on the retired chat, so no row write
   * tells the activity that their task chats now move the main chat.
   */
  async chatGone(chatId: string, mainChatId: string, deleted = false): Promise<void> {
    // A deleted chat's messages are gone, and the turns that took them with them.
    if (deleted) {
      await this.deps.tasks.repo.forgetMessages(chatId).catch((error: unknown) =>
        log.warn("failed to forget a deleted chat's turns", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    await this.activity?.retired(chatId, mainChatId).catch((error: unknown) =>
      log.warn("concierge activity retire failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  // The Concierge runs the default provider's strongest model, stored on the
  // chat as Rome's choice, so it follows the default when that changes. Opus
  // answers a simple turn as fast as Sonnet, since its thinking adapts to the
  // question (docs/concierge-eval.md#baseline). An Anthropic-compatible
  // provider serves its own models through the tier mappings, so it keeps the
  // tier's choice, as does a Rome with no default yet.
  private pickModel(): ModelSelectionId | null {
    const provider = this.defaultModelProvider();
    if (!provider) return null;
    const { anthropic: claude, openai: codex } = this.deps.accounts.read();
    if (provider === "anthropic" && claude?.account.authMethod === "stored-compatible") return null;
    return selectionOfStrength(provider, "strong", codex?.account);
  }

  /**
   * The model Rome picks for `chat` on the default now: a Concierge chat's
   * strong model. Null for any other chat, which runs by its agent's tier.
   */
  romeModel(chat: { id: string; agentName?: string | null }): ModelSelectionId | null {
    return ownChat(chat) ? this.pickModel() : null;
  }

  /** The provider the default runs on, or null when none is set. */
  private defaultModelProvider(): "anthropic" | "openai" | null {
    const current = this.deps.defaults?.current() ?? null;
    return current ? providerOfDefault(current) : null;
  }

  /**
   * The model of `strength` for a task chat a Concierge chat starts: on
   * `provider` when the task is kept there, else on the default provider,
   * stored as Rome's choice. Null with no default, and on a Claude that is an
   * Anthropic-compatible provider, which serves its own models through the
   * tier mappings, as for the Concierge chat itself.
   */
  taskModel(
    strength: ModelStrength,
    provider: AccountedProviderId | null = null,
  ): ModelSelectionId | null {
    const on = provider ?? this.defaultModelProvider();
    if (!on) return null;
    const { anthropic: claude, openai: codex } = this.deps.accounts.read();
    if (on === "anthropic" && claude?.account.authMethod === "stored-compatible") return null;
    return selectionOfStrength(on, strength, codex?.account);
  }

  /**
   * The model and effort of `depth` for a task chat a Concierge chat starts,
   * on `provider` when the task is held there, else on the default provider
   * as `taskModel` picks, with the guardian's own choices for the depth from
   * settings. On Codex the model is the first the login may run: a held task
   * runs on the guardian's account, one that follows a Rome credits default
   * on the gateway's models. The model is null where `taskModel`'s is; the
   * effort holds there too.
   */
  async taskDepth(
    depth: TaskDepth,
    provider: AccountedProviderId | null = null,
    stored?: ModelSelectionId | null,
  ): Promise<{ model: ModelSelectionId | null; effort: ReasoningEffort }> {
    const on = provider ?? this.defaultModelProvider();
    const overrides = readTaskDepthOverrides(
      await this.deps.settingsRepo.get<unknown>(TASK_DEPTH_MAPPINGS_SETTING_KEY),
    );
    const { anthropic: claude, openai: codex } = this.deps.accounts.read();
    const onCredits = provider === null && this.deps.defaults?.current() === "rome_credits";
    const login = onCredits ? this.deps.codexLogin?.() : undefined;
    const allows = (model: string) =>
      codexModelAllowed(
        {
          report: codex,
          credits: onCredits,
          // Before Rome has read the gateway's list, credits run what they always served.
          modelsServed: login?.kind === "rome_credits" ? login.modelsServed : null,
        },
        model,
      );
    // Without a provider, the effort is the one both providers give the depth.
    const effortOn = on === "openai" ? "openai" : "anthropic";
    const picked = selectionOfDepth(
      effortOn,
      depth,
      effortOn === "openai" ? allows : undefined,
      overrides,
      stored,
    );
    if (!on) return { model: null, effort: picked.effort };
    if (on === "anthropic" && claude?.account.authMethod === "stored-compatible") {
      return { model: null, effort: picked.effort };
    }
    return picked;
  }

  /**
   * Moves task chat `chatId` to `depth` from its next turn: its effort, and
   * its model when Rome chose it. A model Rome chose for a chat that follows
   * the default moves to the default provider before that turn, so the depth
   * resolves there; a kept chat stays on its provider. A model its owner
   * picked, or one stored before Rome recorded who picked it, stays.
   * Answers what its next turn runs.
   */
  async setTaskDepth(
    chatId: string,
    depth: TaskDepth,
  ): Promise<{
    model: ModelSelectionId | null;
    effort: ReasoningEffort;
    /** Puts back the model and effort it replaced, unless something changed them since. */
    undo: () => Promise<void>;
  }> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat) throw new Error(`No chat ${chatId}`);
    const { stored, romeBy, on } = this.depthTarget(chat);
    const picked = await this.taskDepth(depth, on);
    // A task on main that no one chose a model for, such as a suggested
    // schedule started before depths, takes the depth's model as Rome's.
    const unchosen =
      !chat.largeModelSelection &&
      !chat.largeModelSelectionBy &&
      isCoreMainAgentId(chat.agentName ?? "main");
    const by = romeBy ?? (unchosen ? (on ? "kept" : "auto") : null);
    const moved = (stored ? romeBy : unchosen) && picked.model !== stored ? picked.model : null;
    if (moved && by) {
      await this.deps.webchatRepo.updateSessionLargeModelSelection(chatId, moved, by);
    }
    await this.deps.webchatRepo.updateSessionReasoningEffort(chatId, picked.effort);
    const undo = async () => {
      const now = await this.deps.webchatRepo.getSession(chatId);
      if (!now) return;
      if (moved && by && now.largeModelSelection === moved && now.largeModelSelectionBy === by) {
        await this.deps.webchatRepo.updateSessionLargeModelSelection(chatId, stored, by);
      }
      if (now.reasoningEffort === picked.effort) {
        await this.deps.webchatRepo.updateSessionReasoningEffort(
          chatId,
          chat.reasoningEffort ?? null,
        );
      }
    };
    return {
      model: moved ?? stored,
      effort: picked.effort,
      undo,
    };
  }

  /**
   * The depth task chat `chatId` runs at from its next turn, read back from
   * the effort it stores and the model Rome chose for it, including a saved
   * Opus or Sonnet version from the depth's list. Null when none matches or more
   * than one does, as for a model its owner picked at medium effort.
   */
  async taskDepthOf(chatId: string): Promise<TaskDepth | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat?.reasoningEffort) return null;
    const { stored, romeBy, on } = this.depthTarget(chat);
    // A model Rome chose for a chat that follows the default moves there before the turn.
    const next = romeBy === "auto" ? (this.followingModel(chat) ?? stored) : stored;
    const matches: TaskDepth[] = [];
    for (const depth of TASK_DEPTHS) {
      const picked = await this.taskDepth(depth, on, romeBy ? next : null);
      if (picked.effort !== chat.reasoningEffort) continue;
      if (stored && romeBy && picked.model && picked.model !== next) continue;
      matches.push(depth);
    }
    return matches.length === 1 ? matches[0]! : null;
  }

  /**
   * What a depth of task chat `chat` resolves against: the model it stores,
   * whether Rome chose it (`auto` follows the default, `kept` stays on its
   * provider), and the provider to resolve on, null for the default's.
   */
  private depthTarget(
    chat: {
      id: string;
      largeModelSelection?: string | null;
      largeModelSelectionBy?: string | null;
    } & Parameters<typeof chatSessionKey>[0],
  ): {
    stored: ModelSelectionId | null;
    romeBy: "auto" | "kept" | null;
    on: AccountedProviderId | null;
  } {
    const stored = isModelSelectionId(chat.largeModelSelection) ? chat.largeModelSelection : null;
    const by = chat.largeModelSelectionBy;
    const romeBy = by === "auto" || by === "kept" ? by : null;
    // A chat held with no stored model, as on an Anthropic-compatible provider, is held there.
    const storedProvider = stored
      ? MODEL_SELECTIONS[stored].providerId
      : (this.deps.chatProviders?.heldProvider(chatSessionKey(chat)) ?? null);
    const held =
      storedProvider === "anthropic" || storedProvider === "openai" ? storedProvider : null;
    return { stored, romeBy, on: romeBy === "auto" && stored ? null : held };
  }

  /**
   * The provider a task chat that Concierge chat `chatId` starts is kept on:
   * the one the chat is pinned to, when that is not the default's, so the
   * task runs where the chat it came from runs. Null when the chat follows
   * the default, and while Rome credits are the default, since a kept chat
   * never runs on them.
   */
  async taskProvider(chatId: string): Promise<AccountedProviderId | null> {
    const current = this.deps.defaults?.current() ?? null;
    const providers = this.deps.chatProviders;
    if (!current || current === "rome_credits" || !providers) return null;
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat) return null;
    // A chat on a connection is held under its address, where its session runs.
    const pinned = pinnedModelOf(chat, providers.heldProvider(chatSessionKey(chat)));
    const provider = pinned?.providerId;
    if (provider !== "anthropic" && provider !== "openai") return null;
    return provider === providerOfDefault(current) ? null : provider;
  }

  /**
   * The model `followDefault` stores for `chat` before its next turn, read
   * only: a model Rome chose, on the default provider now. Null when the
   * chat's stored model is not Rome's choice, which its turn runs as stored.
   */
  followingModel(chat: {
    id: string;
    agentName?: string | null;
    largeModelSelection?: string | null;
    largeModelSelectionBy?: string | null;
  }): ModelSelectionId | null {
    const stored = chat.largeModelSelection;
    if (chat.largeModelSelectionBy !== "auto" || !isModelSelectionId(stored)) return null;
    return (
      this.romeModel(chat) ??
      followingSelection(
        stored,
        this.deps.defaults?.current() ?? null,
        this.deps.accounts.read().openai?.account,
      )
    );
  }

  /**
   * Before a turn in chat `chatId`: a model Rome chose for it follows the
   * default provider, a Concierge chat's on its strong model and any other at
   * the same strength. A saved choice with no recorded provenance stays on its
   * original target. Returns the provider the chat moved from and to, or null
   * when it stayed.
   */
  async followDefault(
    chatId: string,
  ): Promise<{ from: "anthropic" | "openai"; to: "anthropic" | "openai" } | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    const stored = chat?.largeModelSelection;
    if (!chat || chat.largeModelSelectionBy !== "auto" || !isModelSelectionId(stored)) return null;
    const next = this.followingModel(chat) ?? stored;
    if (next === stored) return null;
    await this.deps.webchatRepo.updateSessionLargeModelSelection(chatId, next, "auto");
    const agentName = chat.agentName ?? CONCIERGE_AGENT_ID;
    this.deps.agentSessionManager
      .find({ agentName, channelThreadKey: webchatSessionKey(chatId) })
      ?.selectModel(next);
    const from = MODEL_SELECTIONS[stored].providerId;
    const to = MODEL_SELECTIONS[next].providerId;
    log.info("chat follows the default provider", { chatId, from: stored, to: next });
    return from === to ||
      (from !== "anthropic" && from !== "openai") ||
      (to !== "anthropic" && to !== "openai")
      ? null
      : { from, to };
  }

  /**
   * A chat whose model hit a limit of its own runs its next turn on another
   * model of the same provider, with a note, and only that turn: the turn
   * after it tries its own model again. The other model is never stored as the
   * chat's. It never moves to another provider, and never off a model its
   * owner picked: that chat shows a card instead. Null when it cannot move,
   * as when the chat has no live session to run the turn in.
   */
  async switchForModelLimit(chatId: string, failure: AgentTurnFailure, agentName?: string) {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat) return null;
    const ownerPicked =
      chat.largeModelSelectionBy === "owner" ||
      (chat.largeModelSelection !== null && chat.largeModelSelectionBy === null);
    if (ownerPicked) return null;
    const key = {
      agentName:
        agentName ??
        (isConciergeChat(chat)
          ? (chat.agentName ?? CONCIERGE_AGENT_ID)
          : (chat.agentName ?? "main")),
      channelThreadKey: webchatSessionKey(chatId),
    };
    const session = this.deps.agentSessionManager.find(key);
    if (!session?.selectModelForOneTurn) return null;
    // On Rome credits every chat runs its model's strength on Codex, whatever
    // provider its stored model names. They run only while no account is
    // logged in, and never for a chat held on the guardian's own account.
    const current = this.deps.defaults?.current() ?? null;
    const credits =
      (this.deps.defaults?.signedIn
        ? runsOnRomeCredits(current, this.deps.defaults.signedIn())
        : current === "rome_credits") && this.deps.held?.(chatId) !== true;
    const stored = resolveWebchatLargeModelSelection(chat.largeModelSelection);
    const selected = credits && stored?.providerId !== "openai" ? null : stored;
    const runtime = selected
      ? null
      : await this.deps.sessionRepository.current(key.channelThreadKey, key.agentName);
    const from = credits
      ? "openai"
      : (selected?.providerId ?? runtime?.provider ?? failure.provider);
    if (from !== "openai" && from !== "anthropic") return null;
    if (failure.provider && failure.provider !== from) return null;
    const read = this.deps.accounts.read();
    // An account billed per use has no subscription to switch from.
    if (read[from]?.account.usageLimited === false) return null;
    // The turn reached the provider, which refused one model only: the account
    // runs, whatever an older read of it says.
    const report = read[from];
    const state = report ? { ...read, [from]: { ...report, state: "available" as const } } : read;
    // A chat whose turns never ran records no model: it asked for the
    // provider's strong one, as every chat that follows the default does.
    // The model the failed turn ran: a chat with no stored or pinned model
    // has not recorded it yet, and on Rome credits the gateway may have run
    // another than the stored one.
    const live = session.providerId === from ? session.runningModel : undefined;
    const fromModel =
      live ??
      selected?.model ??
      (runtime?.provider === from ? runtime.model : undefined) ??
      MODEL_SELECTIONS[selectionOfStrength(from, "strong", report?.account)].model;
    // A model each Concierge chat left, so one chat's move never blocks another's.
    const modelKey = (model: string) => `${chatId}\u0000${model.replace(/\[.*\]$/, "")}`;
    // On Rome credits the gateway's list decides what the chat may move to.
    const login = credits && from === "openai" ? this.deps.codexLogin?.() : undefined;
    const allows =
      from === "openai"
        ? (model: string) =>
            codexModelAllowed(
              {
                report: state.openai,
                credits,
                modelsServed: login?.kind === "rome_credits" ? login.modelsServed : null,
              },
              model,
            )
        : undefined;
    const target = sameProviderTarget(state, from, fromModel, allows);
    if (
      !target ||
      (this.leftModels.get(modelKey(MODEL_SELECTIONS[target.selectionId].model)) ?? 0) > Date.now()
    )
      return null;
    // Nothing is stored: the session's pin keeps its own model, so the turn
    // after the swap resolves that one again.
    session.selectModelForOneTurn(target.selectionId);
    this.leftModels.set(modelKey(fromModel), Date.now() + 10 * 60_000);
    await this.deps.webchatRepo.addBackendMessage(chatId, uuidv7(), [
      {
        type: "quota_switch",
        from,
        to: target.provider,
        reason: "model_limit",
        fromModel,
        model: MODEL_SELECTIONS[target.selectionId].model,
        oneTurn: true,
      },
    ]);
    return { from, to: target.provider, selectionId: target.selectionId };
  }

  /** The runtime session id of a Concierge chat, or null before its first turn. */
  async runtimeSessionId(chatId: string): Promise<string | null> {
    const stored = await this.deps.sessionRepository.current(
      webchatSessionKey(chatId),
      CONCIERGE_AGENT_ID,
    );
    return stored?.id ?? null;
  }

  /**
   * Where a Concierge turn runs, decided when it is sent: the chat it names
   * while that is a live Concierge chat, else the main chat. A chat that never
   * had a turn gets its runtime first, after the same quota check a send makes.
   * The turn's input opens with the line naming the chat. Every backend turn
   * passes here (alerts, digests, task events, recoveries and the wake-ups of
   * `defer`), so a turn never lands in a chat the guardian closed.
   */
  async resolveTurn(params: TurnParams): Promise<ResolvedTurn> {
    if (params.channel !== "webchat" || !isConciergeAgent(params.agentName)) return params;
    // A visitor chat takes its visitor's messages alone: it has no tasks,
    // follows or checks, and nothing else of this Rome may wake its
    // Concierge, nor move the turn into a chat of the visitor's own.
    if (isVisitorChat(await this.deps.webchatRepo.getSession(params.threadId))) {
      log.warn("Concierge turn dropped: a visitor chat takes only its visitor's messages", {
        chatId: params.threadId,
      });
      throw new Error(`Chat ${params.threadId} takes only its visitor's messages`);
    }
    // The owner a wake-up recorded when it was scheduled, else its chat's.
    // With neither, its chat is gone and nothing says whose it was: it is
    // dropped, never sent to another person's chat.
    const owner = params.ownerKey ?? (await this.ownerOfChat(params.threadId));
    if (owner === null) {
      log.warn("Concierge turn dropped: its chat is gone and it records no owner", {
        chatId: params.threadId,
      });
      throw new Error(`No Concierge chat ${params.threadId}, and no owner to send its turn to`);
    }
    // Before the main chat exists, the turn stays where it was sent.
    const chatId = (await this.deliveryChat(params.threadId, owner)) ?? params.threadId;
    // A turn is bound to its chat, not to the runtime session that asked for
    // it: a wake-up of `defer` set in a session since renewed wakes the chat's
    // current one, and its note carries what it needs.
    const sessionId = (await this.runtimeOf(chatId)) || params.sessionId;
    const chat = await this.conciergeChat(chatId);
    const opens = !!chat && !params.prompt.startsWith("<concierge_chat ");
    const opening = [
      opens ? await this.turnHeader(chat) : "",
      chat ? await this.stoppedRequestLines(chatId) : "",
      opens ? await this.nowLine(chatId) : "",
    ].filter(Boolean);
    const prompt = opening.length > 0 ? `${opening.join("\n")}\n\n${params.prompt}` : params.prompt;
    const reportedTask = await this.reportedTaskOf(this.taskIdsOf(params), chatId);
    return {
      ...params,
      threadId: chatId,
      sessionId,
      prompt,
      ...(reportedTask ? { reportedTask } : {}),
      // A check that came due: the Concierge speaks on its own, and its
      // replies say which check woke it.
      ...checkSourceOf(params.prompt),
    };
  }

  /**
   * The tasks a turn is about, from what it was started with: a task event's
   * batch, or a `defer` wake-up's task. Never read from the text it carries,
   * where a stray name could stand for another task.
   */
  private taskIdsOf(params: TurnParams): readonly string[] {
    return params.taskIds ?? deferTaskIds(params.prompt);
  }

  /** The tasks of `taskIds` that are `chatId`'s rows. */
  private async ownTasks(taskIds: readonly string[], chatId: string): Promise<string[]> {
    const own: string[] = [];
    for (const id of taskIds) {
      const found = await this.deps.tasks.repo.getWithChat(id);
      if (found && found.conciergeChat.id === chatId) own.push(found.row.id);
    }
    return own;
  }

  /**
   * The one task row a turn reports on: the row it was started about, when
   * it is `chatId`'s. A turn about several rows reports on none that a line
   * can be filed under.
   */
  private async reportedTaskOf(
    taskIds: readonly string[],
    chatId: string,
  ): Promise<string | undefined> {
    // Which of several tasks a line reports on is not ours to guess.
    if (new Set(taskIds).size !== 1) return undefined;
    const [own] = await this.ownTasks(taskIds, chatId);
    return own;
  }

  /**
   * A Concierge chat's runtime session, opened when it has none yet, as its
   * first message would open it: on a provider the quota check left it, read
   * again after that check.
   */
  private async runtimeOf(chatId: string): Promise<string | null> {
    const existing = await this.runtimeSessionId(chatId);
    if (existing || !this.attached) return existing;
    await this.followDefault(chatId);
    return this.attached.chats.openSession(chatId);
  }

  /**
   * Runs `prompt` as a system turn in a Concierge chat, or in the main chat
   * when that chat is archived or gone. Answers whether a turn ran to its end:
   * false when no runtime could be found or opened, and when the turn errored
   * or was stopped.
   */
  briefSchedules: Pick<ConciergeBriefSchedules, "configure"> | null = null;
  deliverImportant:
    | ((items: ConciergeFollowItemRow[], owner: string, chatId: string) => Promise<boolean>)
    | null = null;

  briefPublisher: {
    publish(
      runId: string,
      chatId: string,
      draft: unknown,
      send: (text: string, messageId: string) => Promise<string>,
    ): Promise<{ items: number; messageId?: string }>;
  } | null = null;

  async runSystemTurn(
    chatId: string,
    prompt: string,
    options: SystemTurnOptions = {},
  ): Promise<boolean> {
    return (await this.systemTurnOutcome(chatId, prompt, options)) === "completed";
  }

  /** {@link runSystemTurn}, telling a turn cut short by a Stop or a newer message from one that failed. */
  async systemTurnOutcome(
    chatId: string,
    prompt: string,
    options: SystemTurnOptions = {},
  ): Promise<"completed" | "stopped" | "interrupted" | "failed"> {
    const onConnection = await this.connectionChat(chatId);
    if (onConnection) return this.connectionTurnOutcome(onConnection, prompt, options);
    const params = await this.resolveTurn({
      agentName: CONCIERGE_AGENT_ID,
      sessionId: "",
      channel: "webchat",
      threadId: chatId,
      prompt,
      ...(options.taskIds ? { taskIds: options.taskIds } : {}),
    });
    if (!params.sessionId) return "failed";
    const outcome = (await this.deps.runBackendTurn(params, systemTurn(options))) ?? "failed";
    // A newer input took a report over before the Concierge said it: the
    // turn that took over also carries every task's news it held, one task's
    // or a batch's.
    if (outcome === "interrupted") {
      const carried = await this.ownTasks(this.taskIdsOf(params), params.threadId);
      if (carried.length > 0) this.carriedReports.set(params.threadId, carried);
    }
    // The tasks it reported on settle with the flush that carried them: the
    // coalescer settles exactly the news a completed turn carried
    // (docs/domains/chats.md#reaction).
    return outcome;
  }

  /**
   * A system turn, such as a task's report, in a chat on a connected account.
   * It runs in the chat's own session, and its text is the reply, sent to the
   * same DM, channel or thread. A chat that never had a turn has no session,
   * and nothing runs.
   */
  private async connectionTurnOutcome(
    chat: { id: string; channel: string; threadId: string },
    prompt: string,
    options: SystemTurnOptions,
  ): Promise<"completed" | "stopped" | "interrupted" | "failed"> {
    const stored = await this.deps.sessionRepository.current(
      channelSessionKey(chat.channel, chat.threadId),
      CONCIERGE_AGENT_ID,
    );
    if (!stored) return "failed";
    const taskIds = options.taskIds ?? [];
    const reportedTask = await this.reportedTaskOf(taskIds, chat.id);
    const params: ResolvedTurn = {
      agentName: CONCIERGE_AGENT_ID,
      sessionId: stored.id,
      channel: chat.channel,
      threadId: chat.threadId,
      prompt,
      ...(options.taskIds ? { taskIds: options.taskIds } : {}),
      ...(reportedTask ? { reportedTask } : {}),
    };
    const outcome = (await this.deps.runBackendTurn(params, systemTurn(options))) ?? "failed";
    if (outcome === "interrupted") {
      const carried = await this.ownTasks(taskIds, chat.id);
      if (carried.length > 0) this.carriedReports.set(chat.id, carried);
    }
    return outcome;
  }

  /**
   * Follow-up `inputId`, queued behind a turn its task chat runs of its own,
   * is what the task's results answer once a turn of the task takes it
   * (docs/domains/chats.md#chat-thread): its start message, when `moveStart`.
   */
  followUpWhenTaken(inputId: string, waiting: FollowUpWaiting): void {
    this.followUpsWaiting.set(inputId, waiting);
  }

  /**
   * A newer follow-up of task `taskId` came, or the task stopped: the ones
   * waiting before it are answered by it, or by nothing.
   */
  dropFollowUps(taskId: string): void {
    for (const [inputId, waiting] of this.followUpsWaiting) {
      if (waiting.taskId === taskId) this.followUpsWaiting.delete(inputId);
    }
  }

  /**
   * Turn `turnId` of a task chat took inputs `inputIds`: each follow-up among
   * them that its task still follows is what that turn's result answers, and
   * the task's start message from now on unless the task is scheduled. A turn
   * of the task that ended before still answers the message before it.
   */
  async inputsTaken(inputIds: readonly string[], turnId: string): Promise<void> {
    for (const inputId of inputIds) {
      const waiting = this.followUpsWaiting.get(inputId);
      if (!waiting) continue;
      this.followUpsWaiting.delete(inputId);
      const { taskId, chatId, messageKey } = waiting;
      if (this.deps.tasks.repo.liveLinkOf(taskId)?.messageKey !== messageKey) continue;
      await this.handTo(taskId, turnId, messageKey);
      if (waiting.moveStart) {
        await this.deps.tasks.repo.setSourceMessage(taskId, chatId, messageKey);
      }
    }
  }

  // Turn `turnId` of task `taskId` took follow-up `messageKey`: its result
  // answers it, while a report of an earlier turn answers the start message
  // as it stands now.
  private async handTo(taskId: string, turnId: string, messageKey: string): Promise<void> {
    const before = (await this.deps.tasks.repo.getWithChat(taskId))?.sourceMessageId ?? null;
    this.handoffs.set(taskId, [
      ...(this.handoffs.get(taskId) ?? []),
      { turnId, before, messageKey },
    ]);
  }

  /**
   * The message the result of task `taskId`'s turn `turnId`, which just
   * ended, answers, read when it ends so its report keeps it whenever it is
   * sent: a follow-up that turn took; else the start message as it stood
   * before a later turn took one; else, for a wake-up or an approval's run,
   * what the turn that set its check or asked for the approval answered;
   * else the task's start message. Null when the task has none.
   */
  async replyTargetOf(
    taskId: string,
    turnId: string,
    { wakeOf = null, approvalRun = false }: { wakeOf?: string | null; approvalRun?: boolean } = {},
  ): Promise<string | null> {
    const target = await this.replyTargetOfTurn(taskId, turnId, wakeOf, approvalRun);
    // What this turn answered is what its own checks' wake-ups answer.
    const answered = this.turnTargets.get(taskId) ?? new Map<string, string>();
    if (target) answered.set(turnId, target);
    while (answered.size > TURN_TARGETS_KEPT) {
      answered.delete(answered.keys().next().value as string);
    }
    this.turnTargets.set(taskId, answered);
    return target;
  }

  private async replyTargetOfTurn(
    taskId: string,
    turnId: string,
    wakeOf: string | null,
    approvalRun: boolean,
  ): Promise<string | null> {
    // A turn that ended without its handoffs read, as when its end failed to
    // be told, runs no more: its handoffs are dropped, not held on to.
    const running = new Set(this.dashboard.chats.activeTurns(taskId));
    const handoffs = (this.handoffs.get(taskId) ?? []).filter(
      (handoff) => handoff.turnId === turnId || running.has(handoff.turnId),
    );
    this.handoffs.set(
      taskId,
      handoffs.filter((handoff) => handoff.turnId !== turnId),
    );
    const followed = this.deps.tasks.repo.liveLinkOf(taskId)?.messageKey;
    // A newer follow-up steered into the same turn wins over the one it took first.
    const own = handoffs.filter((handoff) => handoff.turnId === turnId).at(-1);
    if (own && own.messageKey === followed) return own.messageKey;
    const later = handoffs.find((handoff) => handoff.turnId !== turnId);
    if (later) return later.before;
    // A wake-up carries on the work of the turn that set its check, and an
    // approval's run that of the turn that asked for it.
    const origin = wakeOf ?? (approvalRun ? this.approvalAskedIn.get(taskId) : undefined);
    if (approvalRun) this.approvalAskedIn.delete(taskId);
    const carried = origin ? this.turnTargets.get(taskId)?.get(origin) : undefined;
    if (carried) return carried;
    return (await this.deps.tasks.repo.getWithChat(taskId))?.sourceMessageId ?? null;
  }

  /** Turn `turnId` of task `taskId` ended: when an approval it asked for waits, that approval's run answers what it answered. */
  async noteApprovalAsked(taskId: string, turnId: string): Promise<void> {
    const waits = (await this.deps.webchatRepo.openWaitsOf([taskId])).get(taskId) ?? [];
    if (waits.some((item) => item.kind === "approval")) this.approvalAskedIn.set(taskId, turnId);
  }

  /**
   * Task `taskId`'s result was said, as by `say` naming it. Saying it settles
   * nothing: the news stays until a report that carried it runs to its end.
   * Only a Stop of that report turn reads it, so the result is not shown as
   * never told.
   */
  noteSaid(taskId: string): void {
    this.taskEvents?.said(taskId);
  }

  /** The message Concierge turn `turnId` said as `key` already, if it did. */
  saidInTurn(turnId: string, key: string): string | undefined {
    return this.saidByKey.get(turnId)?.get(key);
  }

  /**
   * The events of a Concierge turn a message started in a chat on a
   * connection, as the dashboard's route takes a Concierge chat's turn: it
   * takes the message, and its working tool calls show it working
   * (docs/domains/chats.md#status). Null for any other turn.
   */
  observeConnectionTurn(turn: {
    agentName: string;
    turnId: string;
    channel?: string;
    chatId?: string;
    messageKey?: string;
  }): {
    event(msg: { type: string; tool?: string; id?: string; toolUseId?: string }): void;
    end(): void;
  } | null {
    const { chatId, messageKey, turnId } = turn;
    if (
      !isConciergeAgent(turn.agentName) ||
      !turn.channel ||
      turn.channel === "webchat" ||
      !chatId ||
      !messageKey
    ) {
      return null;
    }
    // Its working triggers start with the turn: it may wait behind another.
    void this.deps.tasks.repo.takeMessage(turnId, { chatId, messageKey }).catch((error: unknown) =>
      log.warn("failed to record the message a turn took", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    let ending: string | undefined;
    return {
      event: (msg) => {
        if (msg.type === "turn_start") {
          this.messageStatus.taken(chatId, messageKey, turnId, { ownTurn: true });
        } else if (msg.type === "tool_use" && msg.tool && msg.id) {
          void this.messageStatus.toolCalled(chatId, turnId, msg.tool, msg.id);
        } else if (msg.type === "tool_result" && msg.toolUseId) {
          this.messageStatus.toolEnded(chatId, turnId, msg.toolUseId);
        } else if (msg.type === "turn_end") {
          ending = (msg as { status?: string }).status;
        }
      },
      end: () => {
        // A turn stopped while it waited behind another never started, so no
        // turn end settles its message: it settles here, as stopped. A turn
        // on a connection is never handed on, its messages queue after.
        if (ending !== "interrupted") return;
        this.messageStatus.turnEnded(chatId, turnId);
        void this.deps.tasks.repo
          .answerTurn(chatId, turnId, new Date(), { stopped: true })
          .catch((error: unknown) =>
            log.warn("failed to settle a stopped turn's message", {
              chatId,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      },
    };
  }

  /**
   * Concierge turn `turnId` in chat on a connection `chatId` failed before it
   * started: the messages it took and left open fail, and no other.
   */
  async connectionTurnFailed(chatId: string, turnId: string): Promise<void> {
    this.messageStatus.turnEnded(chatId, turnId);
    await this.deps.tasks.repo.answerTurn(chatId, turnId, new Date(), { failed: true });
  }

  /**
   * A Concierge turn for a message said in a chat on a connection could not
   * open its session, as on a model that cannot run: the message fails, as
   * one whose turn failed before it started, so its sender sees ⚠️ or a short
   * reply rather than nothing. Ignored for any other turn.
   */
  async connectionTurnUnopened(turn: {
    agentName: string;
    channel?: string;
    chatId: string;
    messageKey: string;
  }): Promise<void> {
    if (!isConciergeAgent(turn.agentName) || !turn.channel || turn.channel === "webchat") return;
    if (!(await this.connectionChat(turn.chatId))) return;
    // No turn ever had the message: one that never ran takes it, and fails.
    const turnId = `unopened:${randomUUID()}`;
    const target = { chatId: turn.chatId, messageKey: turn.messageKey };
    await this.deps.tasks.repo.takeMessage(turnId, target);
    await this.connectionTurnFailed(turn.chatId, turnId);
  }

  /** Whether Concierge turn `turnId` has said any message yet. */
  saidAnyInTurn(turnId: string): boolean {
    return (this.saidByKey.get(turnId)?.size ?? 0) > 0;
  }

  /** Concierge turn `turnId` said message `id` as `key`; forgotten once the turn ends. */
  keepSaid(turnId: string, key: string, id: string): void {
    const said = this.saidByKey.get(turnId) ?? new Map<string, string>();
    said.set(key, id);
    this.saidByKey.set(turnId, said);
  }

  /** Forgets what Concierge turn `turnId` said, once it ended. */
  forgetTurn(turnId: string): void {
    this.saidByKey.delete(turnId);
  }

  /**
   * The tasks whose report a newer input took over in Concierge chat
   * `chatId`, until the turn that took it over ends. That turn is about the
   * owner's message and these tasks, so what it says is not certainly an
   * answer to the owner's message alone.
   */
  carriedReport(chatId: string): readonly string[] | undefined {
    return this.carriedReports.get(chatId);
  }

  /** Whether a running Concierge turn took over a cut-short report that holds task `taskId`'s news. */
  carriesReport(taskId: string): boolean {
    for (const tasks of this.carriedReports.values()) if (tasks.includes(taskId)) return true;
    return false;
  }

  /** A Concierge turn in `chatId` ended without handing its work on. */
  turnSettled(chatId: string): void {
    this.carriedReports.delete(chatId);
    this.handedOnPrompts.delete(chatId);
  }

  /**
   * A newer input took a Concierge turn in `chatId` over before it finished:
   * the guardian messages it took are the next turn's too, until a turn there
   * ends without handing its work on.
   */
  handOnPrompts(chatId: string, messageIds: readonly string[]): void {
    const held = this.handedOnPrompts.get(chatId) ?? [];
    this.handedOnPrompts.set(chatId, [...new Set([...held, ...messageIds])]);
  }

  /** The guardian messages earlier turns in `chatId` handed on to the running one. */
  promptsHandedOn(chatId: string): readonly string[] {
    return this.handedOnPrompts.get(chatId) ?? [];
  }

  /**
   * Says a card the Concierge shows, which replies as its messages do: to the
   * message `named`, if it names one. A name that is no message of the chat is
   * dropped, not refused: the guardian was shown the card already. A card is a
   * message of its own, so it carries no quote.
   */
  async addCard(
    chatId: string,
    turnId: string,
    part: Parameters<WebChatRepository["addBackendMessage"]>[2][number],
    named?: string,
  ): Promise<string> {
    const { webchatRepo } = this.deps;
    const target = named ? await webchatRepo.getReplyTarget(chatId, named) : null;
    const { id } = await webchatRepo.addBackendMessage(
      chatId,
      turnId,
      [part],
      target ? { replyTo: target.id } : {},
    );
    return id;
  }

  /** The delivery of task-chat changes, once {@link startConciergeEvents} has started it. */
  /**
   * Calls `listener` with the owner's messages a Concierge turn took in once
   * that turn ended and nothing carries them on. Returns the unsubscribe.
   */
  onInputsSettled(listener: (event: InputsSettledEvent) => void): () => void {
    this.inputListeners.add(listener);
    return () => {
      this.inputListeners.delete(listener);
    };
  }

  /** The turn that took messages `inputIds` of Concierge chat `chatId` in ended. */
  inputsSettled(chatId: string, inputIds: readonly string[]): void {
    if (inputIds.length === 0) return;
    for (const listener of this.inputListeners)
      listener({ sessionId: chatId, inputIds: [...inputIds] });
  }

  /**
   * Calls `listener` whenever a guardian message's status changes
   * (docs/domains/chats.md#status), in any Concierge chat. Each change is
   * worked out once, however many listen. Returns the unsubscribe.
   */
  onMessageStatus(listener: (event: MessageStatusEvent) => void): () => void {
    this.statusListeners.add(listener);
    this.stopStatusWatch ??= this.deps.tasks.onMessageStatus((target, status) => {
      const event = { sessionId: target.chatId, messageId: target.messageKey, status };
      for (const each of this.statusListeners) each(event);
    });
    return () => {
      this.statusListeners.delete(listener);
      if (this.statusListeners.size > 0) return;
      this.stopStatusWatch?.();
      this.stopStatusWatch = null;
    };
  }

  /** Calls `listener` whenever a card a task card shows settles. Returns the unsubscribe. */
  onCardSettled(listener: (event: ChatCardSettledEvent) => void): () => void {
    this.cardListeners.add(listener);
    return () => {
      this.cardListeners.delete(listener);
    };
  }

  /**
   * A question or approval of task chat `chatId` settled: answered,
   * dismissed, decided, turned down, or out of time (`openQuestions`, as a
   * wait's expiry ends every one still open), or its task ended or started
   * again (`openCards`, which closes or opens every card still open). The
   * Concierge chats its task reports to hear it as it reads now. Every settle
   * comes through here.
   */
  async cardSettled(
    chatId: string,
    item: { kind: "question" | "approval"; id: string } | "openQuestions" | "openCards",
  ): Promise<void> {
    if (this.cardListeners.size === 0) return;
    const row = await this.deps.tasks.repo.findBySession(chatId);
    if (!row) return;
    const found = await this.deps.tasks.repo.getWithChat(row.id);
    // The chat it reports to now, and the one it was said in, if it moved since.
    const chats = new Set([found?.conciergeChat.id, row.chatId]);
    const sources = this.taskCardSources();
    const cards =
      item === "openQuestions" || item === "openCards"
        ? await openCards(sources, chatId, { approvals: item === "openCards" })
        : [await settledCard(sources, chatId, item)].filter((card) => card !== null);
    for (const card of cards) {
      for (const sessionId of chats) {
        if (!sessionId) continue;
        for (const listener of this.cardListeners) listener({ sessionId, card });
      }
    }
  }

  /** Where task cards read what they show (task-cards.ts). */
  taskCardSources(): TaskCardSources {
    return {
      taskCardsOf: (chatIds) => this.deps.webchatRepo.taskCardsOf(chatIds),
      findBySessions: (chatIds) => this.deps.tasks.repo.findBySessions(chatIds),
      waitExpiry: this.deps.tasks.waitExpiry,
    };
  }

  attachTaskEvents(events: TaskEventCoalescer | null): void {
    this.taskEvents = events;
  }

  /** Each task's latest milestone, by task id, while this process runs. */
  private readonly milestones = new Map<string, Milestone>();
  /** How many tasks each recent turn started, by chat and turn id, oldest first. */
  private readonly starts = new Map<string, number>();

  /**
   * Takes one of turn `turnId`'s {@link STARTS_PER_TURN_MAX} task starts in
   * chat `chatId`, or answers false when they are all taken. Keeps only
   * recent turns.
   */
  reserveStart(turn: { chatId: string; turnId: string }): boolean {
    const key = `${turn.chatId}:${turn.turnId}`;
    const taken = this.starts.get(key) ?? 0;
    if (taken >= STARTS_PER_TURN_MAX) return false;
    this.starts.delete(key);
    this.starts.set(key, taken + 1);
    // A turn's count matters only while it runs.
    while (this.starts.size > 100) this.starts.delete(this.starts.keys().next().value as string);
    return true;
  }

  /** Gives back a start {@link reserveStart} took for a task that did not start. */
  releaseStart(turn: { chatId: string; turnId: string }): void {
    const key = `${turn.chatId}:${turn.turnId}`;
    const taken = this.starts.get(key) ?? 0;
    if (taken <= 1) this.starts.delete(key);
    else this.starts.set(key, taken - 1);
  }

  async putOff(
    taskId: string,
    waitingSince: number | null,
    until: Date | null = null,
  ): Promise<void> {
    await this.deps.tasks.repo.putOff(taskId, waitingSince, until);
  }

  private isPutOff(
    task: { putOffAt?: Date | null; putOffWaitSince?: number | null; putOffUntil?: Date | null },
    waitingSince: number | null,
  ): boolean {
    return (
      task.putOffAt != null &&
      (task.putOffWaitSince ?? null) === waitingSince &&
      (task.putOffUntil == null || task.putOffUntil.getTime() > Date.now())
    );
  }

  /** How often each task request went back for what was missing, by task id and start message. */
  private readonly sendBacks = new Map<string, number>();

  /**
   * Counts one send-back of task `taskId`'s request `request` (its start
   * message), and answers false without counting once it went back
   * {@link SEND_BACK_MAX} times. Kept in memory: a restart forgets it.
   */
  countSendBack(taskId: string, request: string | null): boolean {
    const key = `${taskId}:${request ?? ""}`;
    const sent = this.sendBacks.get(key) ?? 0;
    if (sent >= SEND_BACK_MAX) return false;
    this.sendBacks.set(key, sent + 1);
    return true;
  }

  /** Takes back a send-back {@link countSendBack} counted that never reached the task. */
  uncountSendBack(taskId: string, request: string | null): void {
    const key = `${taskId}:${request ?? ""}`;
    const sent = this.sendBacks.get(key) ?? 0;
    if (sent <= 1) this.sendBacks.delete(key);
    else this.sendBacks.set(key, sent - 1);
  }

  /** Task `taskId` got new work from a person: its send-backs count from none again. */
  resetSendBacks(taskId: string): void {
    for (const key of [...this.sendBacks.keys()]) {
      if (key.startsWith(`${taskId}:`)) this.sendBacks.delete(key);
    }
  }

  /** The tasks whose results the turn running in each Concierge chat checks, by chat id. */
  private readonly resultsChecked = new Map<string, ReadonlySet<string>>();

  /**
   * The turn about to run in chat `chatId` checks the results of tasks
   * `taskIds`, until the returned release runs.
   */
  checkingResults(chatId: string, taskIds: readonly string[]): () => void {
    const checked = new Set(taskIds);
    this.resultsChecked.set(chatId, checked);
    return () => {
      if (this.resultsChecked.get(chatId) === checked) this.resultsChecked.delete(chatId);
    };
  }

  /** Whether the turn running in chat `chatId` checks task `taskId`'s result. */
  checksResult(chatId: string, taskId: string): boolean {
    return this.resultsChecked.get(chatId)?.has(taskId) ?? false;
  }

  /**
   * Task chat `chatId` reports a milestone: chat_list shows it as the task's
   * latest, and it rides the next task event something else arms, never
   * waking the Concierge itself. Answers false when the chat is no task's.
   */
  async reportMilestone(chatId: string, kind: MilestoneKind, text: string): Promise<boolean> {
    const task = await this.deps.tasks.repo.findBySession(chatId);
    if (!task) return false;
    this.milestones.set(task.id, { kind, text, at: Date.now() });
    log.info("concierge.milestone", { taskId: task.id, chatId, kind });
    this.taskEvents?.mark({
      taskId: task.id,
      kind: `milestone:${kind}`,
      urgent: false,
      // Progress, not news: it waits for a flush a result or a question arms.
      rides: true,
      detail: `milestone ${kind}: ${text}`,
    });
    return true;
  }

  /** Task `taskId` ended: its milestones were progress, and none stands after it. */
  forgetMilestone(taskId: string): void {
    this.milestones.delete(taskId);
  }

  /** Task `taskId`'s latest milestone, or null for none since this process started. */
  milestoneOf(taskId: string): Milestone | null {
    return this.milestones.get(taskId) ?? null;
  }

  /** What the Concierge follows, once {@link startConciergeFollowing} has started it. */
  attachFollowing(following: ConciergeFollowing | null): void {
    this.attachedFollowing = following;
  }

  /** Whether {@link following} is running. */
  get hasFollowing(): boolean {
    return this.attachedFollowing !== null;
  }

  get following(): ConciergeFollowing {
    if (!this.attachedFollowing) throw new Error("Following is not running");
    return this.attachedFollowing;
  }

  /**
   * Archives or deletes dashboard chat `chatId`. A task chat's task stops
   * with it: its running work is interrupted, and its row is stopped in the
   * same transaction as the chat is archived, or goes with the chat when it is
   * deleted (docs/domains/chats.md#task-chat). Answers the task's id, or null
   * when the chat is no task chat of its owner.
   */
  async endTaskChat(chatId: string, end: "archived" | "deleted"): Promise<string | null> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    const { webchatRepo } = this.deps;
    // A chat already gone has no row of its owner to end: the write still runs.
    if (!chat) {
      if (end === "deleted") await webchatRepo.deleteSession(chatId);
      return null;
    }
    // Nothing approved later runs for a task that ends with its chat. Only
    // a task still open stops: one that ended keeps how it ended.
    const linked = await this.deps.tasks.repo.findBySession(chatId);
    const owned = linked && ownerOf(linked) === ownerOf(chat) ? linked : null;
    // Read before the turn-down: a task waiting on an approval is open, and
    // turning the approval down would make it read ended.
    const open = owned
      ? (await this.deps.tasks.statusOf([owned], { asReported: true })).get(owned.id)?.status !==
        "ended"
      : false;
    const row = await this.deps.tasks.repo.endWithChat(
      chatId,
      ownerOf(chat),
      end,
      (tx) =>
        end === "archived"
          ? webchatRepo.archiveSessionIn(tx, chatId)
          : webchatRepo.deleteSessionIn(tx, chatId),
      new Date(),
      open,
    );
    // A task that ends with its chat has nothing left to check on.
    if (row) await this.cancelChecksOf(row.id, row.ownerKey);
    if (row && end === "archived" && this.attached) {
      const { chats } = this.attached;
      for (const turnId of chats.activeTurns(chatId)) {
        await chats.interruptTurn(turnId).catch((error: unknown) =>
          log.warn("failed to stop an archived task chat's turn", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    // Turned down once its work has stopped, so one its turn asked for while
    // stopping is too.
    if (owned) await this.turnDownForStop(chatId, Date.now());
    return row?.id ?? null;
  }

  /**
   * The task that failed to start in Concierge chat `chatId`'s turn `turnId`
   * as `key` (its title, or the row it linked), or null. A retry of that
   * start in the same turn makes no second task.
   */
  failedStart(chatId: string, turnId: string, key: string): string | null {
    return this.turnRecord(chatId, turnId).failed.get(key) ?? null;
  }

  /**
   * Takes Concierge chat `chatId`'s lock for task starts and follow-ups,
   * waiting for whoever holds it, and answers its release. A start holds it
   * from reading which tasks its message already has until its task holds the
   * message, and a follow-up while it moves a message's link, so each reads
   * the links as the one before left them. One lock per chat, never taken
   * twice by one call, so no two calls wait for each other.
   */
  async lockStarts(chatId: string, timeoutMs = START_LOCK_WAIT_MS): Promise<() => void> {
    const before = this.startLocks.get(chatId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const end = before.then(() => held);
    this.startLocks.set(chatId, end);
    void end.then(() => {
      if (this.startLocks.get(chatId) === end) this.startLocks.delete(chatId);
    });
    // A start or follow-up that hangs holds the chat's lock; one waiting
    // behind it gives up and gives its place back, having read nothing.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<"gave_up">((resolve) => {
      timer = setTimeout(() => resolve("gave_up"), timeoutMs);
      timer.unref?.();
    });
    const turn = await Promise.race([before.then(() => "held" as const), gaveUp]);
    clearTimeout(timer);
    if (turn === "gave_up") {
      release();
      throw new Error(
        "Another task start or follow-up in this chat is still under way. Try again in a moment.",
      );
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  /**
   * Concierge chat `chatId`'s record of turn `turnId`. A start that ends
   * after a newer turn began still writes to its own turn's; only a chat's
   * latest few turns are kept.
   */
  private turnRecord(chatId: string, turnId: string) {
    let turns = this.turnMessageTasks.get(chatId);
    // Kept in order of use, so the chats dropped past the cap are the idlest.
    if (turns) this.turnMessageTasks.delete(chatId);
    else turns = new Map();
    this.turnMessageTasks.set(chatId, turns);
    while (this.turnMessageTasks.size > 100) {
      this.turnMessageTasks.delete(this.turnMessageTasks.keys().next().value as string);
    }
    let turn = turns.get(turnId);
    if (!turn) {
      turn = { made: new Map(), starts: new Map(), failed: new Map() };
      turns.set(turnId, turn);
      while (turns.size > 4) turns.delete(turns.keys().next().value as string);
    }
    return turn;
  }

  /**
   * The task Concierge chat `chatId`'s turn `turnId` started for guardian
   * message `messageKey` with the arguments `start` names, or null.
   */
  startedThisTurn(
    chatId: string,
    turnId: string,
    messageKey: string,
    start: string,
  ): string | null {
    return this.turnRecord(chatId, turnId).starts.get(JSON.stringify([messageKey, start])) ?? null;
  }

  /** Concierge chat `chatId`'s turn `turnId` started task `taskId` for message `messageKey` with the arguments `start` names. */
  noteStarted(
    chatId: string,
    turnId: string,
    messageKey: string,
    start: string,
    taskId: string,
  ): void {
    this.turnRecord(chatId, turnId).starts.set(JSON.stringify([messageKey, start]), taskId);
  }

  /**
   * The tasks an earlier turn of Concierge chat `chatId` made for guardian
   * message `messageKey` that still work on it, oldest first. Tasks turn
   * `turnId` made itself are left out. Read under {@link lockStarts}.
   */
  async earlierTasksFor(
    chatId: string,
    turnId: string,
    messageKey: string,
  ): Promise<ConciergeTaskRow[]> {
    const made = this.turnRecord(chatId, turnId).made;
    const { repo } = this.deps.tasks;
    // A task this turn linked counts as its own only while that link holds:
    // a later move by another turn makes it an earlier task again.
    const earlier = repo
      .tasksFollowing(chatId, messageKey)
      .filter((id) => !made.has(id) || made.get(id) !== repo.liveLinkSeq(id));
    if (earlier.length === 0) return [];
    const rows = await repo.getMany(earlier);
    return rows.sort((a, b) => (repo.liveLinkSeq(a.id) ?? 0) - (repo.liveLinkSeq(b.id) ?? 0));
  }

  /**
   * Concierge chat `chatId`'s turn `turnId` linked task `taskId` to a guardian
   * message, by the link it has now.
   */
  noteTurnTask(chatId: string, turnId: string, taskId: string): void {
    this.turnRecord(chatId, turnId).made.set(taskId, this.deps.tasks.repo.liveLinkSeq(taskId));
  }

  /** Task `taskId` failed to start as `key` in Concierge chat `chatId`'s turn `turnId`, kept with that turn's starts. */
  noteFailedStart(chatId: string, turnId: string, key: string, taskId: string): void {
    this.turnRecord(chatId, turnId).failed.set(key, taskId);
  }

  /**
   * The lines that tell a Concierge turn in chat `chatId` which of its
   * owner's messages they stopped before an answer, so the turn does not
   * act on them unless asked again (rome-os/rome#2044). Told once. Empty
   * when there are none.
   */
  async stoppedRequestLines(chatId: string): Promise<string> {
    // Only a hint for the turn: a failure to read them never holds a turn up.
    const stopped = await Promise.resolve()
      .then(() => this.deps.tasks.repo.takeStoppedRequests(chatId))
      .catch((error: unknown) => {
        log.warn("failed to read stopped requests", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [] as string[];
      });
    return stopped.map((key) => `<stopped_request message_id="${attr(key)}"/>`).join("\n");
  }

  /**
   * What a digest of Concierge chat `chatId` adds about its tasks: each task
   * still waiting on a check it scheduled `POSTPONED_CHECKS` times or more,
   * so the Concierge asks the guardian rather than check again, and each
   * task that ended for no response, listed once. `text` is empty when there is nothing to say.
   * Read only: {@link markTaskNotesListed} settles them once the digest's
   * turn ran to its end, so a failed digest leaves them for the next one.
   */
  async digestTaskNotes(chatId: string, owner: ConciergeOwner): Promise<DigestTaskNotes> {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const rows = (await this.deps.tasks.repo.listForConciergeChat(chatId, owner, since)).map(
      (task) => task.row,
    );
    const ids = rows.map((row) => row.id);
    const status = await this.deps.tasks.statusOf(rows);
    const later = rows.filter((row) => status.get(row.id)?.status === "later");
    const counts =
      (await this.deps.checks?.timesScheduled(later.map((row) => row.id))) ?? new Map();
    const lines = later.flatMap((row) => {
      const checks = counts.get(row.id) ?? 0;
      return checks >= POSTPONED_CHECKS
        ? [
            `<check_postponed task="${attr(row.id)}" title="${attr(row.title)}" checks="${checks}"/>`,
          ]
        : [];
    });
    // Each task that ended for no response is listed once, so it can be resumed.
    const noResponse = await this.deps.tasks.repo.noResponseUnlisted(ids);
    for (const row of rows) {
      if (noResponse.includes(row.id)) {
        lines.push(`<ended_no_response task="${attr(row.id)}" title="${attr(row.title)}"/>`);
      }
    }
    return {
      text: lines.length > 0 ? `<task_review>\n${lines.join("\n")}\n</task_review>` : "",
      noResponse,
    };
  }

  /** Settles the notes a digest listed, once its turn ran to its end. */
  async markTaskNotesListed(notes: DigestTaskNotes): Promise<void> {
    await this.deps.tasks.repo.markNoResponseListed(notes.noResponse);
  }

  /**
   * Stops task `taskId`, as `by` asked: it ends stopped, its task chat's
   * running work stops, and its checks are cancelled. A stop by its owner is
   * told to the Concierge quietly. Answers how many turns it stopped.
   */
  async stopTask(taskId: string, by: "concierge" | "guardian"): Promise<number> {
    await this.deps.tasks.repo.stop(taskId);
    // Its queued work stops with it: no follow-up of it waits any more.
    this.dropFollowUps(taskId);
    this.handoffs.delete(taskId);
    this.turnTargets.delete(taskId);
    this.approvalAskedIn.delete(taskId);
    return this.endTaskWork(taskId, by === "guardian" ? "stopped_by_owner" : null);
  }

  /**
   * Its owner marked task `taskId` done from the task list: it ends done, and
   * otherwise as a Stop ends it. Its running work stops, its checks are
   * cancelled, and the Concierge hears of it quietly. Answers whether it was
   * marked; one already ended is not.
   */
  async markTaskDone(taskId: string): Promise<boolean> {
    if (!(await this.deps.tasks.repo.markDone(taskId))) return false;
    await this.endTaskWork(taskId, "done_by_owner");
    return true;
  }

  /**
   * The rest of ending task `taskId`: its checks are cancelled, the Concierge
   * hears `told` quietly when there is one, its chat's turns stop, and what
   * they asked for is turned down. Answers how many turns it stopped.
   */
  private async endTaskWork(
    taskId: string,
    told: "stopped_by_owner" | "done_by_owner" | null,
  ): Promise<number> {
    await this.cancelChecks(taskId);
    if (told) this.taskEvents?.mark({ taskId, kind: told, urgent: false });
    const chatId = (await this.deps.tasks.repo.get(taskId))?.sessionId;
    if (!chatId) return 0;
    const turns = this.attached?.chats.activeTurns(chatId) ?? [];
    // One turn that will not stop, as one that ended meanwhile, stops neither
    // the others nor the turn-down below.
    for (const turnId of turns) {
      await this.attached?.chats.interruptTurn(turnId).catch((error: unknown) =>
        log.warn("failed to stop a stopped task's turn", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    // Nothing approved later runs for a stopped task: turned down once its
    // work has stopped, so one its turn asked for while stopping is too.
    await this.turnDownForStop(chatId, Date.now());
    return turns.length;
  }

  /**
   * Its owner's Stop in task `taskId`'s chat ended a turn. A scheduled task
   * ends only that run: what it asked for is turned down, and the task, its
   * schedule and its checks stay, since only the task list's Stop ends a
   * schedule. Any other task stops as any Stop stops it.
   */
  async stopFromChat(taskId: string): Promise<void> {
    if (await this.deps.schedules?.of(taskId)) {
      const chatId = (await this.deps.tasks.repo.get(taskId))?.sessionId;
      if (chatId) await this.turnDownForStop(chatId, Date.now(), 0, "run");
      return;
    }
    await this.stopTask(taskId, "guardian");
  }

  /**
   * Attaches how Rome turns down a chat's pending approvals, once the
   * approval handling is up. Until then an expiry turns none down.
   */
  attachApprovalExpiry(
    expire: ((chatId: string, turnDown: TurnDown) => Promise<number>) | null,
  ): void {
    this.approvalExpiry = expire;
    // A stop a crash or a failure cut off before its approvals were turned
    // down is finished now, so a stopped task never keeps one pending.
    if (expire) void this.sweepStoppedApprovals();
  }

  /**
   * An approval was asked for in task chat `chatId` while its task is
   * stopped: everything pending there was the stopped work's, so it is
   * turned down.
   */
  async turnDownWhileStopped(chatId: string): Promise<void> {
    await this.turnDownForStop(chatId, Number.POSITIVE_INFINITY);
  }

  /** Turns down every approval still pending in a stopped task's chat. */
  async sweepStoppedApprovals(): Promise<void> {
    const chats = await this.deps.tasks.repo.stoppedTaskChats().catch((error: unknown) => {
      log.warn("failed to read the stopped tasks' chats", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [] as { chatId: string; stoppedAt: number }[];
    });
    // Nothing runs for a stopped task at start: every approval pending in its
    // chat was its stopped work's, one asked for while it stopped included.
    for (const { chatId } of chats) {
      await this.turnDownForStop(chatId, Number.POSITIVE_INFINITY);
    }
    // A stopped run's task runs on: only what began by its stop is turned down.
    for (const run of await this.stoppedRuns()) {
      await this.turnDownForStop(run.chatId, run.stoppedAt, 0, "run");
    }
  }

  private async stoppedRuns(): Promise<StoppedRun[]> {
    try {
      return parseStoppedRuns(await this.deps.settingsRepo.get(STOPPED_RUNS_SETTING_KEY));
    } catch (error) {
      log.warn("failed to read the stopped runs", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Keeps or drops stopped run `run` for the start sweep. Written only while
   * its turn-down has failed, so a stop that turns down at once writes nothing.
   */
  private keepStoppedRun(run: StoppedRun, keep: boolean): Promise<void> {
    // One change at a time: each reads what the one before it wrote.
    const next = this.stoppedRunWrites.then(() => this.writeStoppedRun(run, keep));
    this.stoppedRunWrites = next.catch(() => {});
    return next;
  }

  private async writeStoppedRun(run: StoppedRun, keep: boolean): Promise<void> {
    const runs = await this.stoppedRuns();
    const same = (other: StoppedRun) =>
      other.chatId === run.chatId && other.stoppedAt === run.stoppedAt;
    const held = runs.some(same);
    if (held === keep) return;
    const next = keep ? [...runs, run] : runs.filter((other) => !same(other));
    await this.deps.settingsRepo
      .set(STOPPED_RUNS_SETTING_KEY, { runs: next })
      .catch((error: unknown) =>
        log.warn("failed to keep a stopped run", {
          chatId: run.chatId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }

  /**
   * Turns down task chat `chatId`'s approvals still pending (approval-expiry.ts).
   * A failure reaches the caller, so an expiry that turned none down is not
   * taken as handled and is tried again.
   */
  async expireApprovals(chatId: string, turnDown: TurnDown): Promise<number> {
    return (await this.approvalExpiry?.(chatId, turnDown)) ?? 0;
  }

  /**
   * A task ended by a stop: nothing approved later runs for it, and no turn
   * carries on. The stop goes ahead whatever happens here; a failed turn-down
   * is tried again, backing off, and the next start sweeps any left.
   */
  private async turnDownForStop(
    chatId: string,
    stoppedAt: number,
    failures = 0,
    scope: StopScope = "task",
  ): Promise<void> {
    // A retry after the task was taken up again turns down nothing: the
    // approvals its new work asks for are its own. A run's stop keeps its
    // task, so its retry goes on: the cutoff holds it to the stopped run's.
    if (failures > 0 && scope === "task") {
      const row = await this.deps.tasks.repo.findBySession(chatId);
      if (row && (!stopHolds(row) || (row.stoppedAt?.getTime() ?? 0) > stoppedAt)) return;
    }
    try {
      // Only approvals that began by the time its work stopped: they were the
      // stopped work's.
      await this.expireApprovals(chatId, {
        until: stoppedAt,
        reason: "The task was stopped",
        resolvedBy: RESOLVED_BY_STOP,
        continueTurn: false,
      });
      if (scope === "run") await this.keepStoppedRun({ chatId, stoppedAt }, false);
    } catch (error) {
      log.warn("failed to turn down a stopped task chat's approvals", {
        chatId,
        failures: failures + 1,
        error: error instanceof Error ? error.message : String(error),
      });
      // A stopped task's own row brings it back to the start sweep; a run's needs keeping.
      if (scope === "run") await this.keepStoppedRun({ chatId, stoppedAt }, true);
      const wait = Math.min(STOP_RETRY_FIRST_MS * 2 ** failures, STOP_RETRY_MAX_MS);
      setTimeout(
        () => void this.turnDownForStop(chatId, stoppedAt, failures + 1, scope),
        wait,
      ).unref?.();
    }
  }

  /** Cancels every check scheduled for task `taskId`, and its schedule, as when it is stopped or archived. */
  async cancelChecks(taskId: string): Promise<void> {
    const row = await this.deps.tasks.repo.get(taskId);
    if (!row) return;
    await this.cancelChecksOf(taskId, ownerOf(row));
  }

  /** {@link cancelChecks} for a task whose owner is known, so a task chat just deleted still cancels. */
  async cancelChecksOf(taskId: string, owner: string): Promise<void> {
    await this.deps.checks?.cancelFor(taskId, owner).catch((error: unknown) =>
      log.warn("failed to cancel a task's checks", {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    await this.deps.schedules?.remove(taskId).catch((error: unknown) =>
      log.warn("failed to remove a task's schedule", {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  /**
   * A scheduled run of task `taskId` fired at `firedAt`: its brief goes
   * straight into the task's own task chat, as the Concierge's words, with no
   * Concierge turn. The run comes back as any task's turn does. A run its
   * owner skipped, or one of a task that has stopped or lost its chat, sends
   * nothing; a stopped task's schedule is removed.
   */
  async runScheduledTask(
    taskId: string,
    firedAt: number,
  ): Promise<"sent" | "skipped" | "stopped" | "no_chat"> {
    const schedules = this.deps.schedules;
    const row = await this.deps.tasks.repo.get(taskId);
    if (!row || row.stoppedAt || row.archivedAt) {
      await schedules?.remove(taskId);
      return "stopped";
    }
    if (await schedules?.takeSkip(taskId, firedAt)) return "skipped";
    const schedule = await schedules?.of(taskId);
    if (!schedule) return "stopped";
    if (!row.sessionId || !(await this.deps.webchatRepo.getSession(row.sessionId))) {
      log.warn("a scheduled task has no task chat to run in", { taskId });
      return "no_chat";
    }
    const chatId = row.sessionId;
    // No one is asking from a device in a scheduled run, and a device id saved
    // by an earlier handoff ends at the next sign-in: the run's live reads
    // take a working device instead. A later handoff from a device sets it again.
    await this.deps.webchatRepo.setAskingDevice(chatId, null);
    const sent = await this.dashboard.send(
      taskChatPlace(chatId),
      { text: schedule.brief, ...(schedule.skill ? { skillName: schedule.skill } : {}) },
      CONCIERGE_ACCOUNT,
    );
    if (!sent.ok) {
      throw new Error("error" in sent ? sent.error : "The task chat cannot take the scheduled run");
    }
    return "sent";
  }

  /**
   * The owner cancelled check `checkId` of chat `chatId` from the chat's
   * checks. One for a task tells the Concierge quietly. Answers whether
   * there was such a check.
   */
  async cancelCheckByOwner(chatId: string, checkId: string): Promise<boolean> {
    const checks = this.deps.checks;
    if (!checks) return false;
    const check = (await checks.inChat(chatId)).find((found) => found.id === checkId);
    if (!(await checks.cancel(chatId, checkId))) return false;
    if (check?.taskId) {
      this.taskEvents?.mark({
        taskId: check.taskId,
        kind: "checks_cancelled_by_owner",
        urgent: false,
      });
      await this.deps.tasks.taskChanged(check.taskId);
    }
    return true;
  }

  /**
   * New words reached task chat `chatId` from its owner, typed in the chat:
   * a task its owner or the Concierge stopped is taken up again. One stopped
   * by archiving or deleting its chat stays stopped.
   */
  async resumeTaskChat(chatId: string): Promise<void> {
    const chat = await this.deps.webchatRepo.getSession(chatId);
    if (!chat || isConciergeChat(chat)) return;
    const row = await this.deps.tasks.repo.findBySession(chatId);
    if (row && ownerOf(row) === ownerOf(chat)) await this.deps.tasks.repo.resume(row.id);
  }

  /**
   * Cancels the checks a stopped or archived task still has, as a crash
   * between its stop and its cancel may leave. Run once at startup.
   */
  async cancelChecksOfEndedTasks(): Promise<void> {
    for (const taskId of (await this.deps.checks?.pendingTaskIds()) ?? []) {
      const row = await this.deps.tasks.repo.get(taskId);
      if (row && (row.stoppedAt || row.archivedAt)) await this.cancelChecks(taskId);
    }
  }

  /** Unarchived task chat `chatId` is listed again, and stays stopped when it was. */
  async restoreTaskChat(chatId: string): Promise<void> {
    await this.deps.tasks.repo.reannounce(chatId);
  }

  /** Where a turn that failed before it started is told, once {@link startConciergeEvents} runs. */
  attachFailedBeforeStart(handler: ((event: AgentTurnFailedBeforeStart) => void) | null): void {
    this.failedBeforeStart = handler;
  }

  /** A dashboard turn failed before any agent session opened, so nothing else tells of it. */
  turnFailedBeforeStart(event: AgentTurnFailedBeforeStart): void {
    this.failedBeforeStart?.(event);
  }
}
