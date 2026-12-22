// Concierge's session tools: `say` is its only way to speak, the `chat_*`
// tools run its task chats (a task is its task chat) and read its other
// Concierge chats, `topic_start` starts a topic chat and `topic_update`
// changes its settings, `react` puts an emoji on a guardian message,
// `connect_service` shows a card that connects a service,
// `show_card` shows a card the Concierge composes itself, and `card_forward`
// passes on a task chat's card as it is.

import { randomUUID } from "node:crypto";
import { BRIEF_TEXT_LIMIT } from "./brief.js";
import { pushBody } from "./push.js";
import { ownPrompts, turnPrompts as turnPromptsOf } from "./reply-target.js";
import { approvalLine, taskCardLine } from "./task-cards.js";
import type { ForwardedFrom, TaskChatWaitedOn } from "@rome/api-types/chat";
import type { AgentPlan } from "@rome/api-types/trace-segments";
import { CHAT_DECISIONS_MAX, CONCIERGE_REACTIONS } from "@rome/api-types/concierge";
import { CONCIERGE_TASK_STATUSES } from "@rome/api-types/concierge-task-status";
import { taskLink } from "@rome/api-types/task-link";
import {
  MODEL_CATALOG,
  isModelSelectionId,
  type ModelSelectionId,
  type ReasoningEffort,
} from "@rome/api-types/models";
import { finiteOrNull, type TaskStatusView } from "./tasks.js";
import type { SaidMessage } from "../chats/message.js";
import {
  type AgentCardPart,
  agentCardPart,
  SHOW_CARD_INPUT_SCHEMA,
  SHOW_CARD_TOOL,
  showCardDescription,
} from "../chats/agent-card.js";
import { askingDeviceOf } from "../connections/device/live-route.js";
import { isCoreMainAgentId } from "../apps/artifact-id.js";
import { KIND_ALIASES } from "../connections/connect-card.js";
import { connectCardLabel, githubConnectKind } from "../connections/oauth/oauth-providers.js";
import {
  CONNECT_SERVICE_FORMER_NAMES,
  CONNECT_SERVICE_TOOL,
  kindDescription,
  NOT_A_DEVICE,
} from "../core/connect-service-tool.js";

import type { SendLanding, SendResult } from "../chats/send.js";
import type { ConciergeTaskWithChat } from "../db/repositories/concierge-tasks.js";
import {
  CONVERSATION_TITLE_MAX_LENGTH,
  clipConversationTitle,
  conversationTitleLength,
} from "../core/conversation-title.js";
import {
  DEFAULT_TASK_DEPTH,
  isLimitedTier,
  MODEL_SELECTIONS,
  REPLY_TO_PARAMETER,
  romeToolRunner,
  TASK_DEPTHS,
  type RomeTool,
  type TaskDepth,
} from "../agent/index.js";
import { webchatSessionKey } from "../core/agent-session-key.js";
import type { TaskInputSender, SessionToolContext } from "../core/session-tools.js";
import { createLogger } from "../logger.js";
import { getWebchatProjectsRoot, resolveAgentProjectPath } from "../webchat/projects.js";
import { DEFAULT_WEBCHAT_PROJECT_NAME } from "../webchat/constants.js";
import {
  CONCIERGE_ACCOUNT,
  type ConciergeService,
  isAppMainChat,
  isConciergeAgent,
  isConciergeChat,
  isMainConciergeChat,
  MILESTONE_KINDS,
  SEND_BACK_MAX,
  STARTS_PER_TURN_MAX,
  type MilestoneKind,
  type RunningTurn,
  TASK_CHAT_TRIGGER_KIND,
} from "./service.js";
import { answerBody } from "./conclusion.js";
import {
  ANSWER_MAX_CHARS,
  answerPart,
  finalAnswer,
  finalAnswerText,
  hasText,
  latestSaid,
  MAX_READ_LIMIT,
  taskChatPlace,
} from "./task-chat.js";
import { openQuestion } from "./transcript.js";
import { automatedSource } from "../webchat/automated-source.js";
import { replyQuoteOf } from "../webchat/reply-quote.js";
import { isPerson, type SessionActor, sessionOwnerKey } from "../access/session-actor.js";
import { GUARDIAN_OWNER, ownerOf } from "../webchat/owner.js";
import { PRIVATE_CHILD_TRIGGER_KIND } from "../webchat/privacy.js";
import { getConfiguredInstanceOrigin } from "../instance/rome-cloud-origin.js";
import { isConciergeOnConnection } from "./on-connection.js";
import { TASK_DEPTH_DESCRIPTION } from "./task-depth-copy.js";
import {
  parseTaskSchedule,
  SCHEDULE_REPORTS,
  SCHEDULE_WEEKDAYS,
  type TaskScheduleView,
} from "./task-schedule.js";

const log = createLogger("concierge-tools");

/** How long a task chat's tool call runs before a follow-up steered in waits for it. */
export const LONG_TOOL_CALL_MS = 5 * 60_000;

/** How long a turn the task chat runs of its own has run before a follow-up queued behind it is worth a word. */
export const LONG_RUNNING_TURN_MS = 60_000;

/** Why a follow-up `chat_send` sent is not read yet, as the tool answers it. */
export interface FollowUpWait {
  /** `turn`: queued behind a turn the send did not start. `tool`: steered into a turn inside one long tool call. */
  behind: "turn" | "tool";
  runningForMinutes: number;
  tool?: string;
}

const runTool = romeToolRunner(log);

/** A dashboard chat a list names as a chat, not as a task: neither a task
 *  chat nor a fork or subagent of a private chat. */
function isDashboardChat(chat: { triggerKind?: string | null }): boolean {
  return (
    chat.triggerKind !== TASK_CHAT_TRIGGER_KIND && chat.triggerKind !== PRIVATE_CHILD_TRIGGER_KIND
  );
}

const TASK_STATUSES = ["running", "idle", "waiting_input", "failed"] as const;
type TaskStatus = (typeof TASK_STATUSES)[number];
const DEFAULT_READ_LIMIT = 6;
/** How many steps of a running turn's plan chat_read shows, and how long each may be. */
const PLAN_STEPS = 8;
const PLAN_STEP_CHARS = 80;

/**
 * A running turn's plan as chat_read shows it: each step's text on one line,
 * cut to PLAN_STEP_CHARS, with its status. A plan of more than PLAN_STEPS
 * steps drops its first ones, but never the step before the first one not yet
 * completed, so the step in progress always shows.
 */
function planForRead({ steps }: AgentPlan) {
  const next = steps.findIndex((step) => step.status !== "completed");
  const from = Math.max(
    0,
    Math.min((next === -1 ? steps.length : next) - 1, steps.length - PLAN_STEPS),
  );
  return steps.slice(from, from + PLAN_STEPS).map((step) => {
    const text = step.text.replace(/\s+/g, " ").trim();
    return {
      step: text.length > PLAN_STEP_CHARS ? `${text.slice(0, PLAN_STEP_CHARS - 1)}…` : text,
      status: step.status,
    };
  });
}

/**
 * A running turn's plan in one line, as chat_list gives it: the step in
 * progress, counted from one, out of all steps, such as `3/7: writing tests`.
 * Null for a plan with no steps.
 */
export function planLine({ steps }: AgentPlan): string | null {
  if (steps.length === 0) return null;
  const next = steps.findIndex((step) => step.status !== "completed");
  if (next === -1) return `${steps.length}/${steps.length}: done`;
  const text = steps[next].text.replace(/\s+/g, " ").trim();
  const cut = text.length > PLAN_STEP_CHARS ? `${text.slice(0, PLAN_STEP_CHARS - 1)}…` : text;
  return `${next + 1}/${steps.length}: ${cut}`;
}

/** At most this many tasks in one chat_list read what they delivered. */
const LIST_DELIVERED_MAX = 20;
/** How many of a task's latest messages chat_list looks through for its result. */
const LIST_DELIVERED_ANSWERS = 6;

/** About this many characters of the opening of a task's latest answer show in chat_list. */
export const LIST_RESULT_CHARS = 200;

/** What a task delivered last, as chat_list gives it: the opening of its answer. */
export function deliveredOf(answer: string): { result: string } | null {
  const text = answerBody(answer).replace(/\s+/g, " ").trim();
  if (!text) return null;
  const chars = Array.from(text);
  return {
    result:
      chars.length > LIST_RESULT_CHARS
        ? `${chars.slice(0, LIST_RESULT_CHARS - 1).join("")}…`
        : text,
  };
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  return value.trim();
}

/**
 * A chat name from `field`, refused when longer than a chat name may be, so
 * chat_update holds the same rule as every other rename.
 */
function requireChatName(args: Record<string, unknown>, field: string): string {
  const name = requireString(args, field);
  const length = conversationTitleLength(name);
  if (length > CONVERSATION_TITLE_MAX_LENGTH) {
    throw new Error(
      `${field} is too long: ${length} characters, at most ${CONVERSATION_TITLE_MAX_LENGTH}. Use a shorter ${field}.`,
    );
  }
  return name;
}

/**
 * The spoken name from `field`, or undefined when left out or longer than a
 * chat name may be. A cut phrase reads badly aloud mid-sentence, and without
 * one Rome names the task by its title.
 */
function optionalSpokenName(args: Record<string, unknown>, field: string): string | undefined {
  const name = optionalString(args, field);
  return name && conversationTitleLength(name) <= CONVERSATION_TITLE_MAX_LENGTH ? name : undefined;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** One of `allowed`, or undefined when left out; anything else is refused. */
function optionalEnum<const T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const value = optionalString(args, field);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

/**
 * What `chat_start` takes as `model`: an exact model from the directory. A
 * strength, fast or strong, is still taken from a session that read the tool
 * before depths, as the quick or standard depth.
 */
const TASK_MODELS: readonly ModelSelectionId[] = MODEL_CATALOG.map((entry) => entry.id);
const LEGACY_STRENGTH_DEPTHS = { fast: "quick", strong: "standard" } as const;

/** What `chat_start` takes as `effort`. */
const TASK_EFFORTS = ["low", "medium", "high"] as const satisfies readonly ReasoningEffort[];

/** A chat whose latest turn ended in an error, such as on a model it could not use, is failed. */
function statusOf(
  running: boolean,
  chat: { awaitingGuardian: boolean; lastTurnFailed: boolean } | undefined,
): TaskStatus {
  if (running) return "running";
  if (chat?.awaitingGuardian) return "waiting_input";
  return chat?.lastTurnFailed ? "failed" : "idle";
}

/** How far back `chat_list`'s `recentlyEnded` reaches. */
const RECENTLY_ENDED_HOURS = 24;

/**
 * A task chat as `chat_list` answers it: compact, with no empty fields. Its
 * id, name, link, status, when it ended, the Concierge chat it came from,
 * start message and schedule, and with `details` also what the Concierge
 * wrote on it and its schedule's brief. Rome derives its status.
 */
function compactTask(
  { row, chat, conciergeChat, sourceMessageId }: ConciergeTaskWithChat,
  status: TaskStatusView | undefined,
  details: boolean,
  schedule?: TaskScheduleView | null,
  extra: {
    delivered?: ReturnType<typeof deliveredOf>;
    plan?: string | null;
    milestone?: string | null;
  } = {},
) {
  return {
    chatId: chat.id,
    title: chat.name,
    kind: "task chat",
    link: taskLink(chat.name, chat.id),
    from: conciergeChat.id,
    ...(status ? { status: status.status } : {}),
    ...(status?.endReason ? { endReason: status.endReason } : {}),
    ...(status?.status === "ended" && row.endedAt ? { endedAt: row.endedAt.toISOString() } : {}),
    ...(finiteOrNull(status?.laterAt ?? null) !== null
      ? { laterAt: new Date(status?.laterAt as number).toISOString() }
      : {}),
    ...(sourceMessageId ? { startMessageId: sourceMessageId } : {}),
    // What it delivered last and where its running turn stands, so a renewed
    // session knows each task without chat_read.
    ...(extra.plan ? { plan: extra.plan } : {}),
    ...(extra.milestone ? { milestone: extra.milestone } : {}),
    ...(extra.delivered ?? {}),
    ...(schedule
      ? {
          schedule: {
            at: schedule.at,
            ...(schedule.tzid ? { tzid: schedule.tzid } : {}),
            ...(schedule.days ? { days: schedule.days } : {}),
            report: schedule.report,
            ...(details ? { brief: schedule.brief } : {}),
            ...(schedule.nextRunAt
              ? { nextRunAt: new Date(schedule.nextRunAt).toISOString() }
              : {}),
          },
        }
      : {}),
    ...(details
      ? {
          ...(row.note ? { note: row.note } : {}),
          updatedAt: row.updatedAt.toISOString(),
        }
      : {}),
  };
}

/** One working folder as topic_update names it: a Rome project, or a folder on a device. */
const WORKING_FOLDER_PARAMETER = {
  type: "object",
  required: ["kind", "path"],
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      enum: ["project", "device"],
      description: "project: a Rome project. device: a folder on a device.",
    },
    path: {
      type: "string",
      description:
        "For a project, its path relative to the projects root; for a device folder, its path on the device.",
    },
    deviceId: { type: "string", description: "The device's id, for a device folder." },
  },
};

/** The `schedule` parameter of chat_start and chat_update. */
const SCHEDULE_PARAMETER = {
  type: ["object", "null"],
  description:
    "Run this task again and again: at each time, Rome sends `brief` into the task's own task chat, without a turn of yours, and the result comes back to you as any task's does. Between runs the task is later. On chat_update, null removes the schedule.",
  required: ["at"],
  properties: {
    at: {
      type: "string",
      description: 'Local time in tzid, or the owner\'s zone when absent, "HH:MM".',
    },
    tzid: {
      type: ["string", "null"],
      description:
        'IANA time zone such as "Asia/Taipei". Pins this task to that zone, independent of the owner. On chat_update, omission keeps the current choice; null returns to the owner\'s zone.',
    },
    days: {
      type: "array",
      items: { type: "string", enum: [...SCHEDULE_WEEKDAYS] },
      description: "The weekdays it runs on. Leave out for every day.",
    },
    report: {
      type: "string",
      enum: [...SCHEDULE_REPORTS],
      description:
        "every_run: tell the guardian each run's result. when_it_matters: tell them only news or a problem. Every run's result comes to you either way.",
    },
    brief: {
      type: "string",
      description:
        "What each run asks the task chat, standing on its own. chat_start uses its own brief when you leave it out; chat_update keeps the one the schedule has.",
    },
  },
} as const;

function refusal(result: Exclude<SendResult, { ok: true }>): string {
  if ("error" in result) return result.error;
  if ("invalid" in result) return result.invalid;
  return `The task chat cannot take a message (${result.send})`;
}

/** The tool use the one card part of a stored message waits on, or undefined. */
function toolUseOf(content: string): string | undefined {
  try {
    const parts: unknown = JSON.parse(content);
    const part = Array.isArray(parts) ? (parts[0] as { toolUseId?: unknown }) : undefined;
    return typeof part?.toolUseId === "string" ? part.toolUseId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Concierge tools for one session, or none when the session is not
 * Concierge's. Each handler acts on the session's running turn and fails
 * when none runs.
 */
/** The longest milestone report, in characters. */
export const MILESTONE_MAX_CHARS = 300;

/** How much of an answer the Concierge gave for the guardian its task's note keeps. */
const DECIDED_NOTE_CHARS = 300;
/** How many answers the Concierge gave for the guardian a task's note keeps, newest last. */
const DECIDED_NOTES_KEPT = 3;
const DECIDED_PREFIX = "Decided for the guardian (";

/** `note` with `decided` added and only the newest {@link DECIDED_NOTES_KEPT} decided lines left. */
function withDecided(note: string | null, decided: string): string {
  const lines = [...(note ?? "").split("\n").filter(Boolean), decided];
  const decidedLines = lines.filter((line) => line.startsWith(DECIDED_PREFIX));
  const dropped = new Set(decidedLines.slice(0, -DECIDED_NOTES_KEPT));
  return lines.filter((line) => !dropped.has(line)).join("\n");
}

/**
 * The tool a task chat's session reports a milestone to its Concierge with,
 * and only a task chat's: no other chat has a Concierge listening.
 */
function progressReportTool(service: ConciergeService, context: SessionToolContext): RomeTool {
  return {
    name: "progress_report",
    description:
      "Record a milestone of long work for the guardian's progress view, before your final answer: plan_set when you have settled the plan, phase_done when a large part is finished. Never on a timer and never for the result itself, which your final answer carries. It reaches the guardian only when they ask for progress: ask a question with a question card, and tell a failure in your answer.",
    inputSchema: {
      type: "object",
      required: ["kind", "text"],
      properties: {
        kind: { type: "string", enum: [...MILESTONE_KINDS] },
        text: {
          type: "string",
          description: `What happened, plainly, for the Concierge, at most ${MILESTONE_MAX_CHARS} characters, with any number, id or link exact.`,
        },
      },
    },
    handler: (input) =>
      runTool("progress_report", input, async (args) => {
        const kind = MILESTONE_KINDS.find((known) => known === args.kind) as
          | MilestoneKind
          | undefined;
        if (!kind) throw new Error(`kind must be one of ${MILESTONE_KINDS.join(", ")}.`);
        const text = requireString(args, "text").trim();
        if (Array.from(text).length > MILESTONE_MAX_CHARS) {
          throw new Error(
            `Not sent: the report is over ${MILESTONE_MAX_CHARS} characters. Say it shorter.`,
          );
        }
        const thread = context.getThreadContext();
        const chatId = thread?.channel === "webchat" ? thread.threadId : undefined;
        if (!chatId || !(await service.reportMilestone(chatId, kind, text))) {
          throw new Error("This chat is no task chat: there is no Concierge to report to.");
        }
        return { reported: kind };
      }),
  };
}

export async function buildConciergeTools(
  service: ConciergeService,
  context: SessionToolContext,
): Promise<RomeTool[]> {
  if (context.isSubagent) return [];
  if (!isConciergeAgent(context.agentName)) {
    // A task chat's own session reports milestones to its Concierge: not a
    // fork or side chat of it, which is a chat of its own on another key.
    const thread = context.getThreadContext();
    if (thread?.channel !== "webchat" || !thread.threadId) return [];
    if (context.channelThreadKey !== webchatSessionKey(thread.threadId)) return [];
    const chat = await service.deps.webchatRepo.getSession(thread.threadId).catch(() => null);
    return chat?.triggerKind === TASK_CHAT_TRIGGER_KIND && !chat.parentSessionId
      ? [progressReportTool(service, context)]
      : [];
  }
  const { webchatRepo, messages, tasks } = service.deps;
  // On a connection the Concierge keeps every tool: only where a message goes
  // differs. `say` sends to the platform, a task started there reports to that
  // chat, and a tool that needs a card answers that this chat shows none.
  const onConnection = isConciergeOnConnection(context.agentName, context.getThreadContext());
  // Whether this session's chat takes a reaction: every dashboard chat does,
  // and a chat on a connection does unless its account offers none as the
  // session opens. A live session keeps the tools it opened with.
  const reacts =
    !onConnection ||
    (service.deps.reactInChat !== undefined &&
      (service.deps.takesReaction?.(context.getThreadContext()?.channel ?? "") ?? true));
  // What the running turn's tools may reach (docs/design/access.md). Which
  // tools a turn with limited tools may call is checked before any runs; those
  // it may call read only this chat's tasks.
  const turnTier = () => context.getTurnTier?.() ?? "rome";
  const limited = () => isLimitedTier(turnTier());

  // The connection chat this session is in, for a turn whose thread does not
  // name it, as a task's report does.
  let sessionChatId: string | null = null;
  if (onConnection) {
    try {
      sessionChatId = (await webchatRepo.chatOfSession(context.sessionId))?.id ?? null;
    } catch {
      // A turn whose thread names its chat needs no lookup.
    }
  }

  const currentTurn = (): { chatId: string; turnId: string } => {
    const turnId = context.getTurnId();
    const thread = context.getThreadContext();
    if (onConnection) {
      const chatId = thread?.romeSessionId ?? sessionChatId;
      if (!turnId || !chatId) throw new Error("This tool works only during a turn in this chat");
      return { chatId, turnId };
    }
    if (!turnId || thread?.channel !== "webchat" || !thread.threadId) {
      throw new Error("This tool works only during a turn in a Concierge chat");
    }
    return { chatId: thread.threadId, turnId };
  };

  // The keys of this turn's messages in a chat on a connection, oldest first.
  // The model sees no message ids there, so a reply and a reaction name one
  // of these, never an id it guessed.
  const turnMessageKeys = async (chatId: string, turnId: string) =>
    (await webchatRepo.getTurnChatMessages(chatId, turnId))
      .filter((row) => row.role === "user")
      .map((row) => row.id);

  // A message a task still follows shows how that task stands until its
  // result is told: a reaction there would read as done
  // (docs/domains/chats.md#reaction).
  const TASK_WORKS_ON_IT =
    "Not reacted: a task still follows this message, and its status follows that task until its result is told. Answer it in one short line with say instead.";

  // A reaction in a chat on a connection: one emoji on the turn's message,
  // sent to the platform. It cannot be taken back there, and no message status
  // follows it.
  const reactOnConnection = async (args: Record<string, unknown>) => {
    const { chatId, turnId } = currentTurn();
    const { emoji } = args;
    if (emoji === null) throw new Error("A reaction here cannot be taken back.");
    if (!(CONCIERGE_REACTIONS as readonly unknown[]).includes(emoji)) {
      throw new Error(`emoji must be one of ${CONCIERGE_REACTIONS.join(" ")}`);
    }
    const chat = await service.connectionChat(chatId);
    if (!chat) throw new Error("This chat takes no reaction.");
    const keys = await turnMessageKeys(chatId, turnId);
    const asked = optionalString(args, "message_id");
    const target = asked && keys.includes(asked) ? asked : keys.at(-1);
    if (!target) throw new Error("No message in this turn to react to.");
    if (!service.deps.reactInChat) throw new Error("This chat takes no reaction.");
    if (await tasks.repo.taskFollows(chatId, target)) return TASK_WORKS_ON_IT;
    try {
      await service.deps.reactInChat(chat, target, emoji as string);
    } catch (error) {
      // A reaction the platform refused leaves the message without a sign.
      throw new Error(
        `Not reacted: ${error instanceof Error ? error.message : String(error)} Answer it in one short line with say instead.`,
      );
    }
    // The reaction is how the turn handles the message: it takes the place of
    // any 👀 it showed, and it shows working no more.
    await service.messageStatus.reactedTo(chatId, target);
    return `Reacted ${emoji as string}.`;
  };

  // A dashboard page's public address, or null with none: a loopback address
  // opens nowhere on the guardian's phone.
  const dashboardLink = (path: string) => {
    const origin = getConfiguredInstanceOrigin();
    return origin ? `${origin}${path}` : null;
  };

  const taskProjectPath = async (project: string | undefined) =>
    project === undefined
      ? undefined
      : resolveAgentProjectPath(
          project,
          (await webchatRepo.listProjects()).map((stored) => stored.path),
        );

  // The device folder chat_start names, or undefined for none. Its device and
  // folder are checked when the chat starts, as a new chat's are.
  const taskDeviceFolder = (value: unknown): { deviceId: string; path: string } | undefined => {
    if (value === undefined || value === null) return undefined;
    const { deviceId, path } = (typeof value === "object" ? value : {}) as Record<string, unknown>;
    if (
      typeof deviceId !== "string" ||
      !deviceId.trim() ||
      typeof path !== "string" ||
      !path.trim()
    ) {
      throw new Error("deviceFolder needs a deviceId and a path");
    }
    return { deviceId: deviceId.trim(), path: path.trim() };
  };

  // Whose Concierge this turn is: the owner of the chat it runs in. The
  // chats and rows its lists show are that owner's, and so is what it makes.
  const ownerHere = async () => {
    const { chatId } = currentTurn();
    // A chat on a connection is the guardian's Concierge's.
    if (onConnection) return GUARDIAN_OWNER;
    const owner = await service.ownerOfChat(chatId);
    if (owner === null) throw new Error(`No Concierge chat ${chatId}`);
    return owner;
  };

  // Whose a task started this turn is: on a connection, the member whose
  // message started the turn (`actor`), as on the dashboard; the guardian's
  // for a turn no person started. A task chat is a person's, so a community
  // account, which is no person, starts none: it would otherwise be the
  // guardian's, and a community account's work never is
  // (docs/product/access/between-concepts.md, requirement 6).
  const starterHere = async (actor: SessionActor | undefined) => {
    if (!onConnection) return ownerHere();
    if (actor?.kind === "community") {
      throw new Error("Not started: a task belongs to a person, and a community account is none.");
    }
    return isPerson(actor) ? sessionOwnerKey(actor) : GUARDIAN_OWNER;
  };

  const requireTaskChat = async (chatId: string) => {
    const chat = await webchatRepo.getSession(chatId);
    if (chat?.triggerKind !== TASK_CHAT_TRIGGER_KIND) {
      throw new Error(`No task chat ${chatId}. Use chat_list to find your task chats.`);
    }
    return chat;
  };

  // The Concierge chat that owns task chat `chatId`, when another one than
  // this does.
  const rowOwnedElsewhere = async (chatId: string, here = currentTurn().chatId) => {
    const found = await tasks.repo.getWithChat(chatId);
    return found && found.conciergeChat.id !== here ? found.conciergeChat : null;
  };

  // A task chat this Concierge chat started, which it may send into. A task
  // another Concierge chat started is refused.
  const requireOwnTaskChat = async (chatId: string) => {
    const chat = await requireTaskChat(chatId);
    const other = await rowOwnedElsewhere(chatId);
    if (other) {
      throw new Error(
        `Task chat ${chatId} belongs to another Concierge chat (${other.name}). ` +
          "Start a task here with chat_start; read that chat with chat_read first to reuse what it found.",
      );
    }
    return chat;
  };

  // A task chat this chat started, by the row that says so, for a turn with
  // limited tools. Any other chat is refused alike, naming none.
  const requireTaskOfThisChat = async (chatId: string) => {
    const { chatId: here } = currentTurn();
    const found = await tasks.repo.getWithChat(chatId);
    const chat = found?.conciergeChat.id === here ? await webchatRepo.getSession(chatId) : null;
    if (chat?.triggerKind !== TASK_CHAT_TRIGGER_KIND) {
      throw new Error(`No task chat ${chatId} started from this chat. chat_list lists them.`);
    }
    return chat;
  };

  // A task chat this chat may act on: for a turn with limited tools only one
  // this chat started, by the row that says so.
  const taskChatHere = (chatId: string) =>
    limited() ? requireTaskOfThisChat(chatId) : requireOwnTaskChat(chatId);

  // Why card `cardId` goes nowhere: the same words whether it is missing or
  // a task out of reach holds it, so a refusal tells nothing of either.
  const noCard = (cardId: string) =>
    new Error(
      `No card ${cardId} in a task chat. Pass the id of a \`card id=…\` line from a task event, or a cardId from chat_read. Nothing was sent. To tell the result yourself, use say, replying to the task's start message: pass its start_message_id from chat_list as replyTo.`,
    );

  // The task chat that holds card `cardId`, when this turn may act on it.
  // A turn with limited tools hears of a card out of its reach as of none.
  const cardTaskHere = async (cardId: string, taskChatId: string) => {
    if (!limited()) return requireOwnTaskChat(taskChatId);
    try {
      return await requireTaskOfThisChat(taskChatId);
    } catch {
      throw noCard(cardId);
    }
  };

  // A chat the Concierge may read: a task chat, a Concierge chat, or any
  // other dashboard chat, since every member may read every chat (#2722 D12).
  const requireReadableChat = async (chatId: string) => {
    const chat = await webchatRepo.getSession(chatId);
    const readable =
      chat !== null &&
      (chat.triggerKind === TASK_CHAT_TRIGGER_KIND ||
        isConciergeChat(chat) ||
        (chat.type === "webchat" && isDashboardChat(chat)));
    if (!chat || !readable) {
      throw new Error(`No task chat or Concierge chat ${chatId}. Use chat_list to find them.`);
    }
    return chat;
  };

  /** This owner's task chats, as the agent's list reads them; on a
   *  connection, every member's. */
  const ownRows = async (includeEnded: boolean) => {
    const owner = await ownerHere();
    const rows = (await tasks.repo.listForAgent(true)).filter(
      (task) => onConnection || task.owner === owner,
    );
    const status = await tasks.statusOf(rows.map((task) => task.row));
    return rows
      .map((task) => ({ ...task, status: status.get(task.row.id) }))
      .filter((task) => includeEnded || task.status?.status !== "ended");
  };

  /** Who `owner` is, as a list names them. */
  const ownerName = async (owner: string) => {
    const profile = await service.owners.profileOf(owner);
    return profile.name ?? profile.email ?? profile.role;
  };

  /** On a connection, every chat a member may read but the one the turn is
   *  in: each person's Concierge chats, named by whose they are, then the
   *  other dashboard chats. Task chats are listed as tasks. */
  const everyChat = async (here: string) => {
    const chats = (await webchatRepo.listSessions("active")).filter(
      (chat) => chat.id !== here && isDashboardChat(chat),
    );
    // One lookup per person, however many chats they have.
    const names = new Map<string, Promise<string>>();
    const nameOf = (owner: string) => {
      const known = names.get(owner) ?? ownerName(owner);
      names.set(owner, known);
      return known;
    };
    const conciergeChats = await Promise.all(
      chats.filter(isConciergeChat).map(async (chat) => ({
        chatId: chat.id,
        title: chat.name,
        kind: isMainConciergeChat(chat)
          ? "main chat"
          : isAppMainChat(chat)
            ? "app main chat"
            : "topic chat",
        owner: await nameOf(ownerOf(chat)),
      })),
    );
    const others = chats
      .filter((chat) => !isConciergeChat(chat))
      .map((chat) => ({ chatId: chat.id, title: chat.name, kind: "dashboard chat" }));
    return [...conciergeChats, ...others];
  };

  // Said as Concierge's account, so the task event reads who asked off the
  // message. The device the guardian asks from goes with the work, so the
  // task chat's live reads ask that device too, not another install.
  const sendInput = async (
    sender: TaskInputSender | undefined,
    chatId: string,
    text: string,
    skillName: string | undefined,
    agentNote: string | undefined,
    // The device the guardian asks from, read when the call came in, none
    // included: a call that waited for the chat's start lock may run in a
    // newer turn.
    asking: ReturnType<typeof askingDeviceOf>,
  ) => {
    if (asking) await webchatRepo.setAskingDevice(chatId, asking);
    const body = {
      text,
      ...(skillName ? { skillName } : {}),
      ...(agentNote ? { agentNote } : {}),
    };
    const send = () => service.dashboard.send(taskChatPlace(chatId), body, CONCIERGE_ACCOUNT);
    const sent = sender ? await sender(chatId, body, send) : await send();
    if (!sent.ok) throw new Error(refusal(sent));
    return sent.landing;
  };

  // Whether a follow-up that landed `landing` waits for its own turn behind
  // `running`, a turn it was not sent into, such as the task's own wake-up.
  const behindOtherTurn = (running: RunningTurn | null | undefined, landing?: SendLanding) =>
    !!running && landing?.landed === "queued" && !running.turnIds.includes(landing.turnId);

  // Where a follow-up waits before the task chat reads it, when it does:
  // queued behind a turn this send did not start, such as the task's own
  // wake-up, or steered into a turn that has been inside one tool call for
  // a while. Null when the task chat reads it at once.
  const waitsOf = (chatId: string, landing: SendLanding | undefined): FollowUpWait | null => {
    if (!landing) return null;
    const running = service.dashboard.chats.runningTurn?.(chatId);
    if (!running) return null;
    const now = Date.now();
    const minutes = (since: number) => Math.max(0, Math.round((now - since) / 60_000));
    // A turn that just began, such as an approval's run, likely ends before
    // the owner would wonder: no word for it.
    if (behindOtherTurn(running, landing)) {
      if (now - running.startedAt < LONG_RUNNING_TURN_MS) return null;
      return {
        behind: "turn",
        runningForMinutes: minutes(running.startedAt),
        ...(running.tool ? { tool: running.tool } : {}),
      };
    }
    if (
      landing.landed === "steered" &&
      running.tool &&
      running.toolStartedAt !== null &&
      now - running.toolStartedAt >= LONG_TOOL_CALL_MS
    ) {
      return {
        behind: "tool",
        runningForMinutes: minutes(running.toolStartedAt),
        tool: running.tool,
      };
    }
    return null;
  };

  // A task points back to a message of this chat, its start message.
  const requireSourceMessage = async (messageId: string) => {
    const { chatId } = currentTurn();
    if (!(await webchatRepo.getReplyTarget(chatId, messageId))) {
      throw new Error(
        `No message ${messageId} in this chat. Pass the messageId that say returned.`,
      );
    }
    return messageId;
  };

  // The latest thing the Concierge said this turn, or null.
  const latestSaidThisTurn = async () => {
    const { chatId, turnId } = currentTurn();
    const said = (await webchatRepo.getTurnChatMessages(chatId, turnId)).filter(
      (row) => row.role === "assistant",
    );
    return said[said.length - 1]?.id ?? null;
  };

  // A message is what its parts say, replying to which message: the same
  // words replying to another message are another message.
  const sayKey = (content: string, replyTo: string | undefined) =>
    JSON.stringify([replyTo ?? null, content]);

  const NO_ROW_MESSAGE =
    "A new task needs a message to point to. Call say first, then pass the messageId it returns.";

  // The message a new task's row points to: the one passed, else the
  // guardian message `answers` names, else the latest thing said this turn
  // when it is in the thread of the turn's only guardian message or the turn
  // has none, else that guardian message. What was said this turn may be
  // another task's report, so the guardian message the task is for comes
  // first.
  const sourceMessageForTask = async (
    explicit: string | undefined,
    answers: string | undefined,
  ) => {
    if (explicit) return requireSourceMessage(explicit);
    const { chatId } = currentTurn();
    // The guardian message the task is for comes before anything said this
    // turn, which may be another task's report.
    if (answers && (await webchatRepo.getReplyTarget(chatId, answers))?.role === "user") {
      return answers;
    }
    // With several guardian messages, which one the task is for, or which
    // one this turn's last line answered, is a guess.
    const prompts = await turnPrompts();
    if (prompts.length > 1) {
      throw new Error(
        "This turn carries several guardian messages. Pass answers: the message_id of the one this task is for.",
      );
    }
    const latest = await latestSaidThisTurn();
    const only = prompts[0];
    const guardian =
      only && (await webchatRepo.getReplyTarget(chatId, only))?.role === "user" ? only : undefined;
    // The latest thing said counts only when it is in the guardian message's
    // chat thread: a report on another task, said in this turn, is not.
    if (latest && guardian) {
      const rootOf = async (key: string) =>
        (await webchatRepo.getReplyTarget(chatId, key))?.chatThreadId ?? key;
      return (await rootOf(latest)) === (await rootOf(guardian)) ? latest : guardian;
    }
    if (latest) return latest;
    if (guardian) return guardian;
    throw new Error(NO_ROW_MESSAGE);
  };

  // Rome's status on the guardian message a task works for
  // (docs/domains/chats.md#status). It only shows how the work stands, so
  // failing to write it never fails the tool.
  const writeStatus = async <T>(label: string, write: () => Promise<T>): Promise<T | null> => {
    try {
      return await write();
    } catch (error) {
      log.warn(`failed to ${label} a message's task`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  // Sends `send` on to task `taskId` with guardian message `messageKey`
  // linked to it, so the message shows working while the task does: linked
  // first, so a task that ends at once still settles it. When the task never
  // hears it the link is taken back to what it was, unless `keepOnFailure`:
  // a task whose start failed stays, failed, and its message shows it.
  const sendLinked = async (
    taskId: string,
    messageKey: string | undefined,
    send: () => Promise<void>,
    turn: { chatId: string; turnId: string },
    { keepOnFailure = false }: { keepOnFailure?: boolean } = {},
  ) => {
    if (!messageKey) return send();
    // The caller holds the chat's start lock, so the link moves, the input
    // goes and any rollback happen before any start reads the link.
    const { chatId, turnId } = turn;
    const target = { chatId, messageKey };
    const before = await writeStatus("link", () => tasks.repo.linkMessage(taskId, target));
    try {
      await send();
    } catch (error) {
      // A failed first start keeps its task, made for the message, failed.
      if (keepOnFailure) service.noteTurnTask(chatId, turnId, taskId);
      else if (before) {
        await writeStatus("unlink", () => tasks.repo.unlinkMessage(taskId, target, before));
      }
      throw error;
    }
    // Made for the message by this turn only once it holds the message.
    service.noteTurnTask(chatId, turnId, taskId);
  };

  // Stops a task: Rome keeps it stopped, and its task chat's running work stops.
  const stopTask = (chatId: string) => service.stopTask(chatId, "concierge");

  const findListEntry = async (chatId: string) =>
    (await webchatRepo.listSessions("all")).find((chat) => chat.id === chatId);

  // Every message of a turn with a push level may also reach the phone. Its
  // lock-screen line is what the message shows: the Concierge's words, what a
  // card asks, or a forwarded card's preview; one marked private pushes a fixed
  // line.
  // A chat on a connection rings no phone: the platform tells its readers.
  const said = (chatId: string, turnId: string, ownWords: string | null, isPrivate = false) => {
    if (onConnection) return;
    service.said({
      turnId,
      chatId,
      ownWords,
      ...(isPrivate ? { private: true } : {}),
      level: context.getTurnPushLevel(),
    });
  };

  // What task chat `taskChatId` delivered last: its newest text answer. A
  // card's line or an approval's preview is no result, so it never hides one.
  const lastDelivered = async (taskChatId: string) => {
    const answers = await latestSaid(
      messages,
      taskChatPlace(taskChatId),
      LIST_DELIVERED_ANSWERS,
      (message) =>
        message.direction === "fromRome" &&
        hasText(message) &&
        !message.card &&
        !message.widgetLinesOnly,
    );
    for (const answer of answers.reverse()) {
      const delivered = deliveredOf(answer.body.text);
      if (delivered) return delivered;
    }
    return null;
  };

  // The messages this turn answers (reply-target.ts).
  const turnPrompts = () => {
    const { chatId, turnId } = currentTurn();
    return turnPromptsOf(service, chatId, turnId);
  };

  // Whether a person sent a message this turn took: an automation's or an
  // agent's input does not count, nor a message an earlier, cut-short turn
  // handed on, so a turn that only reports on tasks never counts.
  const personWroteThisTurn = async () => {
    const { chatId, turnId } = currentTurn();
    return (await ownPrompts(service, chatId, turnId)).some(
      (row) => automatedSource(row.senderId) === null,
    );
  };

  // The guardian messages turn `turnId` took, as its prompts.
  const promptsOf = async (chatId: string, turnId: string) =>
    (await webchatRepo.getTurnChatMessages(chatId, turnId))
      .filter((row) => row.role === "user" && row.inputState !== "queued")
      .map((row) => row.id);

  // The guardian message a task started for `answers` or `pointsTo` works
  // for, which shows working while the task does. `answers` names it, in
  // this turn or an earlier one. Without it, it is the message the task's
  // row points to when the guardian said it, else the only guardian message
  // of the turn that said it. Several, or none, is none.
  const promptFor = async (
    answers: string | undefined,
    pointsTo: string | undefined,
  ): Promise<string | undefined> => {
    const { chatId, turnId } = currentTurn();
    if (answers !== undefined) {
      if ((await webchatRepo.getReplyTarget(chatId, answers))?.role !== "user") {
        throw new Error(
          `No message ${answers} from a person in this chat. Pass a message_id from a <chat_thread> line.`,
        );
      }
      return answers;
    }
    const pointed = pointsTo ? await webchatRepo.getReplyTarget(chatId, pointsTo) : null;
    if (pointed?.role === "user") return pointed.id;
    const prompts =
      !pointed?.turnId || pointed.turnId === turnId
        ? await turnPrompts()
        : await promptsOf(chatId, pointed.turnId);
    return prompts.length === 1 ? prompts[0] : undefined;
  };

  // The key of task `taskId`'s start message in this Concierge chat, or
  // undefined: another chat's task, or one that points nowhere.
  const startOf = async (taskId: string) => {
    const found = await tasks.repo.getWithChat(taskId);
    return found?.conciergeChat.id === currentTurn().chatId
      ? (found.sourceMessageId ?? undefined)
      : undefined;
  };

  // The message in this chat keyed `messageId`, which a message the
  // Concierge says may reply to.
  const requireReplyTarget = async (messageId: string) => {
    const target = await webchatRepo.getReplyTarget(currentTurn().chatId, messageId);
    if (!target) {
      throw new Error(
        `No message ${messageId} in this chat. Pass a message_id from a <chat_thread> line, a task's start_message_id, or a messageId say returned.`,
      );
    }
    return target;
  };

  // The message `replyTo` names, which a message the Concierge says replies
  // to. On a connection the model sees no message ids: a replyTo that names
  // none of the chat's is none instead of a refusal.
  const replyTargetOf = async (replyTo: string | undefined) => {
    if (!replyTo) return undefined;
    if (!onConnection) return await requireReplyTarget(replyTo);
    return (await webchatRepo.getReplyTarget(currentTurn().chatId, replyTo)) ?? undefined;
  };

  // Task `taskId`'s start message, which its results and cards reply to
  // (docs/domains/chats.md#chat-thread), or undefined when it has none here.
  const startMessageOf = async (taskId: string | undefined) => {
    const start = taskId ? await startOf(taskId) : undefined;
    return start
      ? ((await webchatRepo.getReplyTarget(currentTurn().chatId, start)) ?? undefined)
      : undefined;
  };

  // The task a message that replies to `startKey` reports on: the one started
  // at that message, the turn's own when several are. Nothing when it is
  // not certain.
  const taskStartedAt = async (startKey: string) => {
    const { chatId } = currentTurn();
    const owner = await ownerHere();
    const started = (await tasks.repo.listStartedAt(chatId, startKey)).filter(
      (task) => task.owner === owner && task.conciergeChat.id === chatId,
    );
    const reported = context.getTurnReportedTask();
    const own = started.find((task) => task.row.id === reported);
    const found = (own ?? (started.length === 1 ? started[0] : undefined))?.row.id;
    if (found || started.length > 0) return found;
    // A follow-up given to a scheduled task is where its result goes, though
    // the task's start message stays its first.
    const scheduled: string[] = [];
    for (const id of tasks.repo.tasksFollowing(chatId, startKey)) {
      if (await service.deps.schedules?.of(id)) scheduled.push(id);
    }
    return scheduled.length === 1 ? scheduled[0] : undefined;
  };

  // Says `parts`. A message that replies to `replyTo` shows its quote
  // (docs/domains/chats.md#chat-thread), and joins its thread.
  const briefRunId = () => {
    const value = context.getTurnSharedContext?.()?.conciergeBriefRun;
    return typeof value === "string" ? value : undefined;
  };

  const assertPublication = (permit?: { runId: string; messageId: string }) => {
    if (briefRunId() && permit?.runId !== briefRunId())
      throw new Error("Publish this brief with brief_publish, not say or a card");
  };
  const postMessage = (
    chatId: string,
    turnId: string,
    parts: Parameters<typeof webchatRepo.addBackendMessage>[2],
    options: Parameters<typeof webchatRepo.addBackendMessage>[3] = {},
    permit?: { runId: string; messageId: string },
  ) => {
    assertPublication(permit);
    return webchatRepo.addBackendMessage(chatId, turnId, parts, options);
  };

  const addMessage = async (
    parts: Parameters<typeof webchatRepo.addBackendMessage>[2],
    replyTo?: { id: string; role: "user" | "assistant"; content: string; senderId?: string | null },
    publishedBrief?: { runId: string; messageId: string },
  ) => {
    assertPublication(publishedBrief);
    // On a connection the platform draws only text: the parts' text goes there.
    if (onConnection) {
      const text = parts
        .flatMap((part) => (part.type === "text" ? [part.content] : []))
        .join("\n\n");
      return await sayOnConnection(text, replyTo?.id);
    }
    const { chatId, turnId } = currentTurn();
    const quote = replyTo
      ? await replyQuoteOf(replyTo, (card, waitedOn) =>
          taskCardLine(service.taskCardSources(), card, waitedOn),
        )
      : null;
    const { id } = await postMessage(
      chatId,
      turnId,
      quote ? [quote, ...parts] : parts,
      {
        ...(replyTo ? { replyTo: replyTo.id } : {}),
        ...(publishedBrief ? { id: publishedBrief.messageId } : {}),
      },
      publishedBrief,
    );
    return id;
  };

  // Points task chat `taskChatId` to `messageId`, its start message. Answers
  // the row, or null.
  const pointTaskTo = async (
    taskChatId: string,
    messageId: string,
    chatId = currentTurn().chatId,
  ) => {
    const task = await tasks.repo.findBySession(taskChatId);
    // A task another Concierge chat owns stays where it is.
    if (!task || (await rowOwnedElsewhere(task.id, chatId))) return null;
    await tasks.repo.setSourceMessage(task.id, chatId, messageId);
    return task;
  };

  // Whether message `messageKey` of this chat is one a person sent: an
  // automation's or an agent's input is stored as a user message too.
  const isPersonMessage = async (messageKey: string) => {
    const message = await webchatRepo.getReplyTarget(currentTurn().chatId, messageKey);
    return message?.role === "user" && automatedSource(message.senderId) === null;
  };

  // The guardian message a `chat_send` passes on: the one `answers` names, in
  // this turn or an earlier one, which must be a guardian message of this
  // chat. Without it, the turn's only guardian message. Several, or none, is
  // none: a guess would link and move the wrong message.
  const relayedMessage = async (answers: string | undefined) => {
    if (answers !== undefined) {
      if (!(await isPersonMessage(answers))) {
        throw new Error(
          `No message ${answers} from a person in this chat. Pass a message_id from a <chat_thread> line.`,
        );
      }
      return answers;
    }
    const fromPeople: string[] = [];
    for (const key of await turnPrompts()) {
      if (await isPersonMessage(key)) fromPeople.push(key);
    }
    return fromPeople.length === 1 ? fromPeople[0] : undefined;
  };

  // Says `text` in this chat on a connection. Answers the platform's key.
  // The turn's first message quotes the message it answers, as Rome's
  // answer quotes every reply.
  const sayOnConnection = async (text: string, replyTo: string | undefined) => {
    const { chatId, turnId } = currentTurn();
    const chat = await service.connectionChat(chatId);
    if (!chat || !service.deps.sayInChat) throw new Error("Nothing can be said in this chat.");
    const quoting =
      replyTo ??
      (service.saidAnyInTurn(turnId) ? undefined : (await turnMessageKeys(chatId, turnId)).at(-1));
    return service.deps.sayInChat(chat, {
      text,
      ...(quoting ? { replyTo: quoting } : {}),
      turnId,
    });
  };

  const say = async (
    text: string,
    format: "bubble" | "long",
    isPrivate: boolean,
    replyTo?: string,
  ): Promise<{ id: string }> => {
    const { chatId, turnId } = currentTurn();
    // Others may read a chat on a connection, and no lock screen hides a
    // message there: nothing said there is private.
    if (onConnection && isPrivate) {
      throw new Error(
        "This chat has no private messages. Say it without the secret, or tell them to ask you for it on the dashboard.",
      );
    }
    // On a connection, a replyTo that names none of the chat's messages
    // quotes the turn's message.
    const target = await replyTargetOf(replyTo);
    const parts: Parameters<typeof webchatRepo.addBackendMessage>[2] = [
      { type: "text", content: text, ...(format === "long" ? { format } : {}) },
    ];
    // A model sometimes repeats a message word for word in one turn. Each
    // message can ring the guardian's phone, so the repeat is the same message.
    const key = sayKey(JSON.stringify(parts), replyTo);
    const repeated = service.saidInTurn(turnId, key);
    if (repeated) return { id: repeated };
    // Only where the message goes differs: the dashboard chat, or the
    // platform the chat on a connection is on.
    let id: string;
    if (onConnection) {
      id = await sayOnConnection(text, target?.id);
    } else {
      id = await addMessage(parts, target);
    }
    service.keepSaid(turnId, key, id);
    // A reply to a task's start message tells that task's result.
    const taskId = target ? await taskStartedAt(target.id) : undefined;
    if (taskId) {
      service.noteSaid(taskId);
      await writeStatus("settle", () => tasks.resultSaid(taskId));
    }
    said(chatId, turnId, text, isPrivate);
    await settleAnswered(target?.id, taskId);
    return { id };
  };

  // A message answers the guardian message of this turn that it replies to,
  // or the one it certainly answers: that message is settled.
  const settleAnswered = async (repliedTo: string | undefined, taskId: string | undefined) => {
    const { chatId } = currentTurn();
    const answered =
      repliedTo && (await turnPrompts()).includes(repliedTo)
        ? repliedTo
        : await certainlyAnswered(taskId);
    if (!answered) return;
    await tasks.repo.answerMessage(chatId, answered).catch((error: unknown) =>
      log.warn("failed to settle an answered message", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };

  // The guardian message a message answers when it names none of the turn's,
  // when that is certain: the turn's only one, when the message is about no
  // task or about a task started in the thread that one is in. Otherwise the
  // turn's end settles it.
  const certainlyAnswered = async (taskId: string | undefined) => {
    const { chatId } = currentTurn();
    if (service.carriedReport(chatId)) return undefined;
    const prompts = await turnPrompts();
    const only = prompts.length === 1 ? prompts[0] : undefined;
    if (!only || !taskId) return only;
    // A message about a task answers the turn's message when that message
    // is in the thread the task started in.
    const start = await startOf(taskId);
    if (!start) return undefined;
    const rootOf = async (key: string) =>
      (await webchatRepo.getReplyTarget(chatId, key))?.chatThreadId ?? key;
    return (await rootOf(start)) === (await rootOf(only)) ? only : undefined;
  };

  // The guardian message `react` puts its emoji on: the one named, in this
  // turn or an earlier one, as with `chat_start`'s `answers`, else the turn's
  // only one. A message of another chat, or one the Concierge said, is none.
  const reactionTarget = async (messageId: string | undefined) => {
    const { chatId } = currentTurn();
    const refusal = (id: string) =>
      new Error(
        `No message ${id} from a person in this chat. Pass a message_id from a <chat_thread> line.`,
      );
    if (messageId !== undefined) {
      if ((await webchatRepo.getReplyTarget(chatId, messageId))?.role !== "user") {
        throw refusal(messageId);
      }
      return messageId;
    }
    const prompts = await turnPrompts();
    if (prompts.length > 1) {
      throw new Error(
        "This turn carries several guardian messages. Pass message_id: the one you react to, from its <chat_thread> line.",
      );
    }
    const only = prompts[0];
    if (!only) {
      throw new Error(
        "This turn holds no guardian message. Pass message_id from a <chat_thread> line.",
      );
    }
    return only;
  };

  // The question card message `id` of a task chat holds: its chat, the tool
  // use it waits on, and its questions in one line. Null for any other
  // message, such as an app's own card, which its task chat answers.
  const questionCardIn = async (id: string) => {
    const message = await webchatRepo.widgetMessage(id);
    if (!message) return null;
    const holder = await webchatRepo.getSession(message.chatId);
    if (holder?.triggerKind !== TASK_CHAT_TRIGGER_KIND) return null;
    const asked = openQuestion([{ id, role: "assistant", content: message.content }]);
    const toolUseId = toolUseOf(message.content);
    return asked && toolUseId
      ? { chatId: message.chatId, toolUseId, line: asked.line, kind: asked.kind }
      : null;
  };

  // The approval `id` of a task chat: its chat, whether it still waits, and
  // what it asks in one line. Null for any other id.
  const approvalIn = async (id: string) => {
    const approval = await service.deps.approvals.findById(id);
    if (!approval?.threadId || approval.type !== "action_execution") return null;
    const holder = await webchatRepo.getSession(approval.threadId);
    if (holder?.triggerKind !== TASK_CHAT_TRIGGER_KIND) return null;
    return {
      chatId: approval.threadId,
      pending: approval.status === "pending",
      line: approvalLine(approval.payload, approval.description),
    };
  };

  // Forwards the question or approval `waitedOn` of task chat `taskChatId` as
  // the card itself: a task card that shows what it waits on and settles in
  // its task chat, so both chats show the same card and its one outcome
  // (docs/domains/chats.md#task). It replies to `replyTo`, else to the
  // task's start message.
  // Where this chat cannot draw cards, a question goes as a message, which
  // the guardian answers in words; `card_forward` refuses an approval there
  // before it gets here. Forwarding it twice in one turn is one message.
  const forwardAsk = async (
    taskChatId: string,
    waitedOn: TaskChatWaitedOn,
    cardId: string,
    title: string,
    line: string,
    replyTo?: Parameters<typeof addMessage>[1],
  ) => {
    const { chatId, turnId } = currentTurn();
    const key = sayKey(`card:${cardId}`, replyTo?.id);
    const repeated = service.saidInTurn(turnId, key);
    if (repeated) return repeated;
    const task = await tasks.repo.findBySession(taskChatId);
    const start = replyTo ?? (await startMessageOf(task?.id));
    // A card replies with no quote, as a forwarded result card does.
    const id =
      context.widgets === "card"
        ? (
            await postMessage(
              chatId,
              turnId,
              [{ type: "task_chat", chatId: taskChatId, title, show: "ask", waitedOn }],
              start ? { replyTo: start.id } : {},
            )
          ).id
        : await addMessage(
            [
              {
                type: "text",
                content: `${taskLink(title, taskChatId)}: ${line}`,
              },
            ],
            start,
          );
    said(chatId, turnId, `${title}: ${pushBody(line)}`);
    service.keepSaid(turnId, key, id);
    return id;
  };

  // Forwards the card message `cardId` of a task chat, as it is: Rome issues
  // it again here, checked as `show_card` checks one, so it never rests on
  // the task chat's stored part. It is a message of its own, as every card
  // is, replying with no quote to `replyTo`, else to the task's start message. Where this chat
  // cannot draw cards, the card's plain-text line goes as a message instead.
  // Forwarding the same card twice in one turn to the same message is one
  // message, as a repeated `say` is.
  const forwardCard = async (
    card: AgentCardPart,
    cardId: string,
    from: ForwardedFrom,
    replyTo?: Parameters<typeof addMessage>[1],
  ) => {
    const { chatId, turnId } = currentTurn();
    const key = sayKey(`card:${cardId}`, replyTo?.id);
    const repeated = service.saidInTurn(turnId, key);
    if (repeated) return repeated;
    const task = await tasks.repo.findBySession(from.chatId);
    const start = replyTo ?? (await startMessageOf(task?.id));
    let id: string;
    if (context.widgets === "card") {
      const issued = agentCardPart(card.ui, card.text, `forward-${randomUUID()}`);
      if ("problems" in issued) {
        throw new Error(
          `The task chat's card cannot be shown: ${issued.problems.join("; ")}. Nothing was sent. Tell the result yourself with say, replying to the task's start message.`,
        );
      }
      ({ id } = await postMessage(
        chatId,
        turnId,
        [{ ...issued.part, forwardedFrom: from }],
        start ? { replyTo: start.id } : {},
      ));
    } else {
      id = await addMessage([{ type: "text", content: card.text, format: "long" }], start);
    }
    // Only a result the guardian was shown counts as said.
    if (task) {
      service.noteSaid(task.id);
      await writeStatus("settle", () => tasks.resultSaid(task.id));
    }
    await settleAnswered(replyTo?.id, task?.id);
    // The push shows the task's title and a preview of the card's line (the
    // guardian's call, 2026-11-14). A secret is kept off the lock screen only
    // by `say … private`.
    said(chatId, turnId, task?.title ? `${task.title}: ${pushBody(card.text)}` : card.text);
    service.keepSaid(turnId, key, id);
    return id;
  };

  const tools: RomeTool[] = [
    {
      name: "brief_configure",
      description:
        "Change this owner's unified daily briefs (one routine with morning/evening occurrences) when they ask. The guardian starts with briefs on unless a prior schedule says otherwise. Other owners opt in unless they have a migrated schedule. A paused schedule alone tells you neither who paused it nor whether it was ever on. Off pauses the actual routine, not memory. No change affects Health or a task they scheduled.",
      inputSchema: {
        type: "object",

        properties: {
          enabled: { type: "boolean" },
          times: {
            type: "array",
            minItems: 1,
            maxItems: 2,
            items: { type: "string" },
            description:
              "Exact local HH:mm times: one morning occurrence is required, with at most one optional evening occurrence. One pause control covers both.",
          },
        },
      },
      handler: (input) =>
        runTool("brief_configure", input, async (args) => {
          if (briefRunId())
            throw new Error("A proactive input cannot change the owner's notification consent");
          const { chatId } = currentTurn();
          const chat = await webchatRepo.getSession(chatId);
          if (onConnection || chat?.appId || !service.briefSchedules)
            throw new Error("Change private briefs in the owner's private main or topic chat");
          const owner = await service.ownerOfChat(chatId);
          if (!owner) throw new Error("No owner");
          if (args.enabled !== undefined && typeof args.enabled !== "boolean")
            throw new Error("enabled must be true or false");
          if (args.enabled === undefined && args.times === undefined)
            throw new Error("Name whether to enable, pause, or change the time");
          if (
            args.times !== undefined &&
            (!Array.isArray(args.times) || args.times.some((time) => typeof time !== "string"))
          )
            throw new Error("times must be an array of local HH:mm values");
          return service.briefSchedules.configure(
            owner,
            args.enabled as boolean | undefined,
            args.times as string[] | undefined,
          );
        }),
    },
    {
      name: "brief_publish",
      description:
        "Publish this proactive brief or important-mail batch as one message in your own words. This works only in a code-started brief turn. " +
        "text is the whole message, in Markdown. Mark the words that tell each item as [words](item:N), using its ref: the code links them to its source, or leaves them plain when it has no link. Words that tell several items together carry all their refs, as [words](item:N,item:M), and stay plain. Write no other links or URLs. " +
        "items lists every candidate the message tells, with the id and fingerprint supplied. The code checks permissions and that each is still new before sending, and records them as told. No items and no text means silence.",
      inputSchema: {
        type: "object",
        required: ["items"],
        properties: {
          text: { type: "string", maxLength: BRIEF_TEXT_LIMIT },
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "fingerprint"],
              properties: {
                id: { type: "string" },
                fingerprint: { type: "string" },
                deadlineRisk: {
                  type: "object",
                  additionalProperties: false,
                  required: ["evidenceId", "evidenceFingerprint", "quote", "deadlineAt"],
                  properties: {
                    evidenceId: { type: "string" },
                    evidenceFingerprint: { type: "string" },
                    quote: { type: "string", maxLength: 500 },
                    deadlineAt: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
      handler: (input) =>
        runTool("brief_publish", input, async (args) => {
          const runId = briefRunId();
          if (!runId || !service.briefPublisher)
            throw new Error("No active proactive brief in this turn");
          const { chatId, turnId } = currentTurn();
          return service.briefPublisher.publish(runId, chatId, args, async (text, messageId) => {
            const id = await addMessage([{ type: "text", content: text }], undefined, {
              runId,
              messageId,
            });
            said(chatId, turnId, text);
            return id;
          });
        }),
    },
    {
      name: "say",
      description: onConnection
        ? "Send one message to this chat. This is the only way anyone here hears you: text you write outside this tool is private. " +
          "One call is one message. This chat has no private messages, so private is refused."
        : "Send the guardian one message. This is the only way the guardian hears you: text you write outside this tool is private. " +
          "One call is one message. Use format bubble (default) for a short chat line, and long for one long message with content the guardian asked for. " +
          "Every message can show on the guardian's phone lock screen: set private for one that holds a code, password, token or other secret, and the phone shows a fixed line instead.",
      inputSchema: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string", description: "The message, in Markdown." },
          format: {
            type: "string",
            enum: ["bubble", "long"],
            description: "bubble: a short chat line. long: one long message.",
          },
          private: {
            type: "boolean",
            description:
              "true: the message holds a secret, so its words never show on the phone's lock screen.",
          },
          replyTo: REPLY_TO_PARAMETER,
        },
      },
      handler: (input) =>
        runTool("say", input, async (args) => {
          const said = await say(
            requireString(args, "text"),
            args.format === "long" ? "long" : "bubble",
            args.private === true,
            optionalString(args, "replyTo"),
          );
          return {
            sent: onConnection
              ? "Sent to this chat. Call say again only for a new message."
              : "The guardian sees it. Call say again only for a new message.",
            messageId: said.id,
          };
        }),
    },
    {
      name: "react",
      description: onConnection
        ? "React to the message of this turn with an emoji. It cannot be taken back here."
        : "React to one guardian message with an emoji, or clear its reaction. A reaction never rings the phone and never answers the message. A message holds one reaction; a new one replaces it, and it stays until you change it.",
      inputSchema: onConnection
        ? {
            type: "object",
            required: ["emoji"],
            properties: {
              emoji: {
                type: "string",
                enum: [...CONCIERGE_REACTIONS],
                description: "The reaction.",
              },
            },
          }
        : {
            type: "object",
            required: ["emoji"],
            properties: {
              emoji: {
                type: ["string", "null"],
                enum: [...CONCIERGE_REACTIONS, null],
                description: "The reaction, or null to clear the message's reaction.",
              },
              message_id: {
                type: "string",
                description:
                  "The message_id of the guardian message, from its <chat_thread> line. Leave it out when this turn holds one guardian message: it reacts to that one. Required when the turn carries several.",
              },
            },
          },
      handler: (input) =>
        runTool("react", input, async (args) => {
          if (onConnection) return reactOnConnection(args);
          const { chatId } = currentTurn();
          // Only a Concierge chat, the main chat or a topic chat, takes a reaction.
          if (!(await service.conciergeChat(chatId))) {
            throw new Error(`No Concierge chat ${chatId}`);
          }
          const { emoji } = args;
          if (emoji !== null && !(CONCIERGE_REACTIONS as readonly unknown[]).includes(emoji)) {
            throw new Error(`emoji must be one of ${CONCIERGE_REACTIONS.join(" ")}, or null`);
          }
          const messageId = await reactionTarget(optionalString(args, "message_id"));
          if (emoji !== null && (await tasks.repo.taskFollows(chatId, messageId))) {
            return TASK_WORKS_ON_IT;
          }
          if (!(await webchatRepo.setMessageReaction(chatId, messageId, emoji as string | null))) {
            throw new Error(`Could not react to message ${messageId} in this chat.`);
          }
          // A reaction is how the turn handles the message: it replaces any 👀
          // the message showed, which shows no more (docs/domains/chats.md#status).
          if (emoji !== null) await service.messageStatus.reactedTo(chatId, messageId);
          // Taken back, the message is the turn's work again.
          else await service.messageStatus.reactionCleared(chatId, messageId);
          return emoji === null ? "Reaction cleared." : `Reacted ${emoji}.`;
        }),
    },
    {
      name: "chat_start",
      description:
        "Start a task chat: a normal chat with another agent (main by default) that does the work while you keep talking. The task chat is the task: its id is the chatId this returns, and its name is its title. " +
        "Pass skill to invoke a catalog skill on its first turn. Its result comes back to you in a <task_events> batch, in the Concierge chat you start it from. " +
        'Returns JSON text, such as {"chatId":"…","link":"[name](#rome-task=…)"}: JSON.parse it before you read a field, in a script too. ' +
        "`link` is already the whole Markdown link: paste it as it is into the message that tells the guardian about it, never inside another [title](…). It shows as a chip with the task's live status.",
      inputSchema: {
        type: "object",
        required: ["title", "brief"],
        properties: {
          title: {
            type: "string",
            description: `A short name for the chat, which is the task's name: at most ${CONVERSATION_TITLE_MAX_LENGTH} characters. A longer one is cut short.`,
          },
          spokenName: {
            type: "string",
            description: `How you would say the task aloud to the guardian, in their language: a short spoken phrase of what they asked you to do, such as "查语音第二句不念的事" or "find a hotel in Hawaii". When its result comes during a voice call, Rome asks with it, as in "你让我查语音第二句不念的事，有结果了，要听吗？", instead of reading out the title. Always give it. At most ${CONVERSATION_TITLE_MAX_LENGTH} characters: a longer one is left out.`,
          },
          brief: {
            type: "string",
            description:
              "The guardian's request, in their language, plus only what this conversation settled that the task cannot find itself. The task does not see this conversation, but reads memory and this chat's instructions itself.",
          },
          skill: {
            type: "string",
            description:
              "Exact catalog skill name to invoke on the first turn, with brief as its task.",
          },
          agent: { type: "string", description: 'Agent id. Defaults to "main".' },
          depth: { type: "string", enum: TASK_DEPTHS, description: TASK_DEPTH_DESCRIPTION },
          model: {
            type: "string",
            enum: TASK_MODELS,
            description:
              "An exact model ID, such as anthropic/claude-sonnet-5-6, only when the guardian names the model: the task stays on it. Otherwise leave it out: the depth picks the model. With another agent and no depth, the task runs as that agent is set up.",
          },
          effort: {
            type: "string",
            enum: TASK_EFFORTS,
            description:
              "An exact reasoning effort, only when the guardian names one. Otherwise leave it out: the depth picks it.",
          },
          project: {
            type: "string",
            description: `The Rome project the task chat works in, as a path relative to the projects root ${getWebchatProjectsRoot()}, such as "website" or "apps/notes": its folder becomes the task's working directory, and its AGENTS.md or CLAUDE.md loads. Pick it by the rules for working folders. Leave it and deviceFolder out to work in "default".`,
          },
          deviceFolder: {
            type: "object",
            required: ["deviceId", "path"],
            additionalProperties: false,
            description:
              "A folder on one of the guardian's devices the task chat works in, instead of a project: the task runs its programs there through rome-node, and Rome reads the folder's AGENTS.md (else CLAUDE.md) into the task's prompt. The device must be online and allow remote execution. Pick it by the rules for working folders. Not with project.",
            properties: {
              deviceId: { type: "string", description: "The device's id." },
              path: { type: "string", description: "The folder's path on the device." },
            },
          },
          messageId: {
            type: "string",
            description:
              "The message the task points to, as say returned it. Leave it out to use your latest message this turn.",
          },
          answers: {
            type: "string",
            description:
              "The message_id of the guardian message this task is for, from its <chat_thread> line, in this turn or an earlier one: the task starts at it. Required when this turn carries several guardian messages, its own or ones an interrupted turn handed on, or the task is for one from an earlier turn.",
          },
          schedule: SCHEDULE_PARAMETER,
          otherWork: {
            type: "boolean",
            description:
              "true only after chat_start was refused because an earlier turn made tasks for this guardian message, and you judged this start is other work than those.",
          },
        },
      },
      handler: (input) =>
        runTool("chat_start", input, async (args) => {
          const sender = context.captureTaskInput?.();
          // Read before any await: a message merged into the turn may change
          // who it acts for.
          const actor = context.getTurnActor?.();
          const turn = currentTurn();
          const asking = askingDeviceOf(context.getThreadContext());
          let reserved = false;
          let started = false;
          // The chat's start lock, once this start holds it.
          let unlock: (() => void) | undefined;
          try {
            // Checked before anything starts, so a refusal leaves nothing behind.
            // Cut to fit instead of refused: a refused start loses the whole
            // task when the model does not retry with a shorter title.
            const requestedTitle = requireString(args, "title");
            const title = clipConversationTitle(requestedTitle);
            const spokenName = optionalSpokenName(args, "spokenName");
            const brief = requireString(args, "brief");
            const requestedSkill = optionalString(args, "skill");
            const skill = requestedSkill
              ? service.deps.skillCatalog.find(requestedSkill)
              : undefined;
            // Like the other optional fields, null or empty means no skill.
            if (requestedSkill && !skill) {
              throw new Error(
                `Unknown skill: ${requestedSkill}. Pass the exact name from the slash command.`,
              );
            }
            const messageId = optionalString(args, "messageId");
            // A scheduled task runs first at its time, not now.
            const schedule =
              args.schedule === undefined || args.schedule === null
                ? null
                : parseTaskSchedule(args.schedule, brief);
            // Each run sends the brief with the skill the first send would have.
            if (schedule && skill) schedule.skill = skill.name;
            if (schedule && !service.deps.schedules)
              throw new Error("Rome cannot schedule tasks here");
            // Settled before the chat starts, so a refusal leaves nothing running.
            // A chat on a connection keeps no dashboard message for the task to
            // point to.
            const sourceMessageId = onConnection
              ? undefined
              : await sourceMessageForTask(messageId, optionalString(args, "answers"));
            // The guardian message the task is for, if one can tell. Checked
            // before anything starts.
            const prompt = onConnection
              ? undefined
              : await promptFor(optionalString(args, "answers"), sourceMessageId);
            // The turn this call came in, though a newer one may have begun since.
            const { chatId: conciergeChatId, turnId } = turn;
            // A retry may rename the task: a start counts as failed before by
            // its title or its brief.
            // The title as given, not as cut, so two long titles that cut alike
            // stay two starts.
            // Scoped to the guardian message, so a failed start for one
            // never refuses another message's task of the same title.
            const startKeys = [requestedTitle, `brief:${brief}`].map((key) =>
              prompt ? JSON.stringify([prompt, key]) : key,
            );
            // The task chat is the owner's, private to them as their Concierge is.
            const requestedModel = optionalEnum(args, "model", [
              ...TASK_MODELS,
              ...(Object.keys(LEGACY_STRENGTH_DEPTHS) as (keyof typeof LEGACY_STRENGTH_DEPTHS)[]),
            ]);
            const requestedDepth = optionalEnum(args, "depth", TASK_DEPTHS);
            const requestedEffort = optionalEnum(args, "effort", TASK_EFFORTS);
            // A depth's model is Rome's choice and follows the default; an
            // exact model is the guardian's and stays, as an exact effort does.
            const exactModel = isModelSelectionId(requestedModel) ? requestedModel : undefined;
            const legacyDepth =
              requestedModel === "fast" || requestedModel === "strong"
                ? LEGACY_STRENGTH_DEPTHS[requestedModel]
                : undefined;
            // Left out, a task on main runs standard, and one on another agent
            // runs as that agent is set up, on its own provider or model.
            const agentName = optionalString(args, "agent");
            const onMain = !agentName || isCoreMainAgentId(agentName);
            // Every run of a scheduled task runs at the depth it starts with,
            // so the default would decide it many times over.
            if (
              schedule &&
              onMain &&
              !requestedDepth &&
              !legacyDepth &&
              !(exactModel && requestedEffort)
            ) {
              throw new Error(
                "Not started, nothing made: a scheduled task needs a depth, since every run uses it. Start it again with one.",
              );
            }
            const depth: TaskDepth | undefined =
              requestedDepth ?? legacyDepth ?? (onMain ? DEFAULT_TASK_DEPTH : undefined);
            // A Concierge chat pinned off the default keeps the task it starts
            // on its provider, so the task runs where the chat runs. Its model
            // is picked there, so the depth asked for holds.
            const picksModel = depth !== undefined && !exactModel;
            const keptOn = picksModel ? await service.taskProvider(conciergeChatId) : null;
            // An exact model's own provider decides the depth's effort there.
            const exactProvider = exactModel ? MODEL_SELECTIONS[exactModel].providerId : null;
            const picked = depth
              ? await service.taskDepth(
                  depth,
                  exactProvider === "anthropic" || exactProvider === "openai"
                    ? exactProvider
                    : keptOn,
                )
              : null;
            const model = exactModel ?? (picksModel ? picked?.model : null) ?? undefined;
            // Every task the Concierge starts on main names its effort, so
            // none falls back to the dashboard's.
            const effort = requestedEffort ?? picked?.effort;
            // The chat exists before its first turn runs, so a start that fails
            // is a task chat whose first turn failed: its owner opens it to read
            // what went wrong, and writes in it to try again.
            const deviceFolder = taskDeviceFolder(args.deviceFolder);
            const projectPath = await taskProjectPath(optionalString(args, "project"));
            // "default" is no folder of its own, so it goes with a device folder.
            const ownProject =
              projectPath === DEFAULT_WEBCHAT_PROJECT_NAME ? undefined : projectPath;
            if (ownProject && deviceFolder) {
              throw new Error(
                "Pass project or deviceFolder, not both: a task works in one folder.",
              );
            }
            // A guardian message starts each task once. Starts and follow-ups
            // in one chat take its lock in turn, from reading which tasks the
            // message has until the new task holds it, so a start called
            // beside this one, or by a turn run again while this one is under
            // way, sees what this one made. Taken after every refusal above,
            // so no start waits on a fixable error.
            // A start for no guardian message checks nothing, so it takes no lock.
            // Who starts it, read before any wait: the turn may end meanwhile.
            const starter = await starterHere(actor);
            unlock = prompt ? await service.lockStarts(conciergeChatId) : undefined;
            const startKey = JSON.stringify([
              requestedTitle,
              brief,
              skill?.name ?? null,
              agentName ?? null,
              requestedModel ?? null,
              requestedDepth ?? null,
              requestedEffort ?? null,
              deviceFolder ?? projectPath,
              schedule,
            ]);
            const repeated = prompt
              ? service.startedThisTurn(conciergeChatId, turnId, prompt, startKey)
              : null;
            if (repeated) {
              const found = await tasks.repo.get(repeated);
              return {
                chatId: repeated,
                link: taskLink(found?.title ?? title, repeated),
                alreadyStarted:
                  "Nothing new started: this same start already made this task for this guardian message.",
              };
            }
            // Read under the lock, after a start that made its task, so a
            // start beside one whose first input failed sees that failure.
            const failedBefore = startKeys
              .map((key) => service.failedStart(conciergeChatId, turnId, key))
              .find((id) => id !== null);
            if (failedBefore) {
              throw new Error(
                `Task chat ${failedBefore} already failed to start this turn and ended failed. Do not start it again; tell the guardian.`,
              );
            }
            // Tasks an earlier turn made for this message that still work on
            // it, as a turn cut short and run again finds them, are shown
            // instead of a guess at which one this start repeats, until the
            // Concierge says it is other work. A scheduled start links no
            // message, so none is found for it.
            const checksEarlier = prompt && !schedule && args.otherWork !== true;
            const earlier =
              checksEarlier && prompt
                ? await service.earlierTasksFor(conciergeChatId, turnId, prompt)
                : [];
            if (earlier.length > 0) {
              const status = await tasks.statusOf(earlier);
              const lines = earlier.map(
                (row) =>
                  `- ${taskLink(row.title, row.id)} · ${status.get(row.id)?.status ?? "active"}`,
              );
              throw new Error(
                [
                  "Not started: an earlier turn already made these tasks for this guardian message, and they still work on it:",
                  ...lines,
                  "If this start is one of them, do not start it again. If it is other work, call chat_start again with otherWork: true.",
                ].join("\n"),
              );
            }
            // A Stop of the turn this start came from, while it waited for the
            // lock, wins: nothing starts, as a send would refuse it.
            if (sender?.isCurrent?.() === false) {
              throw new Error(
                "Not started: the turn this start came from was stopped while it waited.",
              );
            }
            // One request splits into one task per independent part, but a
            // turn that starts many is merging or over-splitting. The slot is
            // taken only by a start that will make a chat, without waiting,
            // so starts called side by side count each other.
            if (!service.reserveStart(turn)) {
              throw new Error(
                `Not started: this turn already started ${STARTS_PER_TURN_MAX} tasks. Keep dependent steps in one task, and send more work into a task you started with chat_send.`,
              );
            }
            reserved = true;
            const chatId = await service.dashboard.chats.startChat(
              {
                agentName,
                projectPath: deviceFolder ? undefined : projectPath,
                ...(deviceFolder ? { deviceFolder } : {}),
                ...(model ? { model } : {}),
                ...(exactModel ? { modelBy: "owner" as const } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              },
              starter,
            );
            // The first message would rename the chat, so it is named again once
            // that is sent. The task already runs, so a failure here must not read
            // as a failed start that the agent retries.
            const nameChat = async () => {
              await webchatRepo.updateSessionName(chatId, title).catch((error: unknown) =>
                log.warn("failed to name a task chat", {
                  chatId,
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            };
            let made = false;
            try {
              // Kept before the first turn, which would otherwise move it to the default.
              if (keptOn) await service.deps.chatProviders?.keep(chatId, keptOn);
              // Marked before the first turn, so that turn's event already sees it.
              await webchatRepo.setSessionTrigger(chatId, {
                triggerKind: TASK_CHAT_TRIGGER_KIND,
                triggerName: title,
              });
              // Named before the first turn: the chat is the task, and its name
              // is the task's.
              await nameChat();
              // Its row exists before the first turn, so that turn's events find it.
              await tasks.repo.create(chatId, {
                chatId: conciergeChatId,
                sourceMessageId,
                ...(spokenName ? { spokenName } : {}),
              });
              made = true;
              if (schedule) {
                // A schedule sends nothing now, so no send checks its turn:
                // a Stop while the chat was made refuses it here.
                if (sender?.isCurrent?.() === false) {
                  throw new Error(
                    "The turn this start came from was stopped; nothing was scheduled.",
                  );
                }
                await service.deps.schedules?.set({ id: chatId, title, owner: starter }, schedule);
              } else {
                await sendLinked(
                  chatId,
                  prompt,
                  async () => {
                    await sendInput(sender, chatId, brief, skill?.name, undefined, asking);
                  },
                  { chatId: conciergeChatId, turnId },
                  { keepOnFailure: true },
                );
              }
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              if (!made) {
                // No task was made: no chat is left behind, nor held.
                await webchatRepo.deleteSession(chatId).catch((cleanup: unknown) =>
                  log.warn("failed to remove a chat that did not become a task", {
                    chatId,
                    error: cleanup instanceof Error ? cleanup.message : String(cleanup),
                  }),
                );
                if (keptOn) {
                  await service.deps.chatProviders?.release(chatId).catch((cleanup: unknown) =>
                    log.warn("failed to let go of a chat that did not become a task", {
                      chatId,
                      error: cleanup instanceof Error ? cleanup.message : String(cleanup),
                    }),
                  );
                }
                throw error;
              }
              // A task chat whose first turn failed: it ended failed, and its
              // chat stays for its owner to read.
              await nameChat();
              await tasks.repo.markStartFailed(chatId);
              for (const key of startKeys) {
                service.noteFailedStart(conciergeChatId, turnId, key, chatId);
              }
              throw new Error(
                `${reason} Task chat ${chatId} did not start and ended failed; its owner can read the error there. Do not start it again; tell the guardian.`,
              );
            }
            await nameChat();
            started = true;
            log.info("concierge.task_depth", {
              chatId: conciergeChatId,
              taskChatId: chatId,
              via: "chat_start",
              depth: depth ?? null,
              asked: requestedDepth ?? requestedModel ?? null,
              askedEffort: requestedEffort ?? null,
              model: model ?? null,
              effort: effort ?? null,
            });
            if (prompt) service.noteStarted(conciergeChatId, turnId, prompt, startKey, chatId);
            const link = taskLink(title, chatId);
            if (schedule) {
              const view = await service.deps.schedules?.of(chatId);
              return {
                chatId,
                link,
                scheduled: view?.nextRunAt
                  ? `First run ${new Date(view.nextRunAt).toISOString()}. Nothing runs before then.`
                  : "Scheduled.",
              };
            }
            return { chatId, link };
          } finally {
            if (reserved && !started) service.releaseStart(turn);
            unlock?.();
          }
        }),
    },
    {
      name: "chat_send",
      description:
        "Send a follow-up to a task chat started from this Concierge chat: more detail, a correction, or the guardian's answer to its question. " +
        "A running task takes it as input, so it does not restart. " +
        "It answers the task's `link`, the Markdown link that names the task in a message. " +
        "It also answers `waits` when the task chat cannot read it yet: `behind: turn` when it is in a turn that takes no message, such as an app's or an action's, and reads this only once that turn ends; `behind: tool` when it is inside one tool call that has run long. `runningForMinutes` says for how long so far.",
      inputSchema: {
        type: "object",
        required: ["chatId", "text"],
        properties: {
          chatId: { type: "string" },
          text: {
            type: "string",
            description:
              "The message for the other agent, written by the rule for a brief, adding only facts settled in this conversation, none from memory or this chat's instructions, which the task reads itself.",
          },
          depth: {
            type: "string",
            enum: TASK_DEPTHS,
            description:
              "Moves the task to this depth from its next turn; when to is in your instructions. A depth only goes up: pass a lower one only when the guardian asks. Leave it out to keep the depth it runs at.",
          },
          answers: {
            type: "string",
            description:
              "The message_id of the guardian message this follow-up passes on, from its <chat_thread> line, in this turn or an earlier one: it shows working while the task works for it, and becomes the task's start message. Required when this turn carries several guardian messages: without it the send links and moves nothing.",
          },
        },
      },
      handler: (input) =>
        runTool("chat_send", input, async (args) => {
          const sender = context.captureTaskInput?.();
          // The turn this call came in, though a newer one may begin meanwhile.
          const entryTurn = currentTurn();
          const asking = askingDeviceOf(context.getThreadContext());
          const chatId = requireString(args, "chatId");
          const chat = await taskChatHere(chatId);
          const task = await tasks.repo.findBySession(chatId);
          // Read before any lock wait, to tell a stop from before this call.
          const stoppedBefore = task?.stoppedAt?.getTime() ?? null;
          const text = requireString(args, "text");
          const depth = optionalEnum(args, "depth", TASK_DEPTHS);
          // The guardian message whose words go on. It shows working while
          // the task works for it, and it becomes the task's start message
          // once the task has taken it, so the result replies to this request
          // and not to the first one. Checked before anything is sent, so a
          // bad id sends nothing.
          const relayed = onConnection
            ? undefined
            : await relayedMessage(optionalString(args, "answers"));
          // A follow-up that passes a guardian message on takes the chat's
          // start lock before it decides anything about the task, so what it
          // read still holds when it sends, and a start never reads a link it
          // is moving.
          const unlock = relayed ? await service.lockStarts(entryTurn.chatId) : undefined;
          try {
            // A Stop of the turn this follow-up came from, while it waited,
            // wins before anything about the task changes.
            if (sender?.isCurrent?.() === false) {
              throw new Error(
                "Not sent: the turn this follow-up came from was stopped while it waited.",
              );
            }
            // A Stop or Done while it waited for the lock wins: nothing goes.
            // One from before the call is taken up again below.
            const stoppedAt = task ? (await tasks.repo.get(task.id))?.stoppedAt : null;
            if (stoppedAt && stoppedAt.getTime() !== stoppedBefore) {
              throw new Error(
                "Not sent: the task was stopped while this follow-up waited. Tell the guardian, or start the work again if they ask.",
              );
            }
            // A send no person's message carries is the Concierge's own. To a
            // task waiting on the guardian's answer, it answers for them, and
            // the task's note records it once sent; an approval is the
            // guardian's to give, so its note records none. In a turn that
            // checks the task's result, it sends the result back for what is
            // missing, at most SEND_BACK_MAX times per request. Any other send,
            // such as a routine's or a deferred reminder's, counts as neither.
            // New work from a person starts the count again.
            const own = task && !relayed && !(await personWroteThisTurn());
            let decided: string | null = null;
            let sendBack: { taskId: string; request: string | null } | null = null;
            if (task && !own) service.resetSendBacks(task.id);
            if (task && own) {
              const status = (await tasks.statusOf([task])).get(task.id);
              if (status?.status === "needs_you") {
                if (status.openWait?.kind !== "approval") {
                  decided = `${DECIDED_PREFIX}${new Date().toISOString().slice(0, 10)}): ${Array.from(text.replace(/\s+/g, " ").trim()).slice(0, DECIDED_NOTE_CHARS).join("")}`;
                }
              } else if (service.checksResult(currentTurn().chatId, task.id)) {
                sendBack = { taskId: task.id, request: task.sourceMessageId?.toString() ?? null };
                if (!service.countSendBack(sendBack.taskId, sendBack.request)) {
                  throw new Error(
                    `Not sent: this request already went back to the task ${SEND_BACK_MAX} times. Tell the guardian the result there is, and in one clause what is still missing.`,
                  );
                }
              }
            }
            // New work for a task the guardian or you stopped takes it up again.
            if (task) await tasks.repo.resume(task.id);
            // A scheduled task's runs are no work for one message, but a
            // follow-up is: it links and moves no start message (below).
            const scheduled = task ? await service.deps.schedules?.of(task.id) : null;
            // Instructions of its chat that changed since the task read them
            // ride this follow-up as a note only the task reads, as its session
            // read them in its system prompt when it opened: the task chat shows
            // only the Concierge's words.
            const changed = await service.changedTaskInstructions(chatId);
            // The depth this follow-up moved the task to, once its send landed.
            const depthMove: { moved: Awaited<ReturnType<typeof service.setTaskDepth>> | null } = {
              moved: null,
            };
            let landing: SendLanding | undefined;
            const deliver = async () => {
              // Right before the send, under the chat's start lock when it
              // links a message, so a turn that starts with it runs at the new
              // depth and a follow-up queued behind this one sets its own after.
              // One it is steered into keeps the depth it started at.
              const moved = depth ? await service.setTaskDepth(chatId, depth) : null;
              try {
                landing = await sendInput(
                  sender,
                  chatId,
                  text,
                  undefined,
                  changed?.section,
                  asking,
                );
              } catch (error) {
                // Nothing reached the task: it keeps its depth.
                await moved?.undo().catch((undoError: unknown) =>
                  log.warn("failed to put back a task's depth", {
                    taskChatId: chatId,
                    error: undoError instanceof Error ? undoError.message : String(undoError),
                  }),
                );
                throw error;
              }
              depthMove.moved = moved;
            };
            let waits: FollowUpWait | null = null;
            try {
              if (task) {
                await sendLinked(task.id, relayed, deliver, entryTurn);
                waits = waitsOf(chatId, landing);
                // A scheduled task's later runs answer its own start message,
                // so a follow-up moves none. One the task cannot read yet is
                // what its results answer only once a turn of the task takes
                // it, so the report of the turn ahead of it still answers the
                // message before it. The newest follow-up wins either way.
                if (relayed) {
                  service.dropFollowUps(task.id);
                  // Queued behind any turn, even one of the queue that may not
                  // take it, it waits until a turn of the task does. So does
                  // any follow-up to a scheduled task, which keeps its start
                  // message: the turn that takes it is the one that answers it.
                  if (landing && (landing.landed === "queued" || scheduled)) {
                    if (!(await rowOwnedElsewhere(task.id, entryTurn.chatId))) {
                      service.followUpWhenTaken(landing.inputId, {
                        taskId: task.id,
                        chatId: entryTurn.chatId,
                        messageKey: relayed,
                        moveStart: !scheduled,
                      });
                    }
                  } else if (!scheduled) await pointTaskTo(chatId, relayed, entryTurn.chatId);
                }
              } else {
                await deliver();
                waits = waitsOf(chatId, landing);
              }
            } catch (error) {
              // Nothing reached the task: it went back no time.
              if (sendBack) service.uncountSendBack(sendBack.taskId, sendBack.request);
              throw error;
            }
            const { moved } = depthMove;
            if (depth && moved) {
              log.info("concierge.task_depth", {
                chatId: entryTurn.chatId,
                taskChatId: chatId,
                via: "chat_send",
                depth,
                asked: depth,
                model: moved.model,
                effort: moved.effort,
              });
            }
            // The task read the instructions it was sent.
            changed?.given();
            if (task && decided) {
              const now = (await tasks.repo.get(task.id)) ?? task;
              await tasks.repo.write(task.id, { note: withDecided(now.note, decided) });
              log.info("concierge.decided", { chatId: entryTurn.chatId, taskChatId: chatId });
            }
            // The line that tells the guardian which task took their message names it by this link.
            const link = taskLink(chat.name, chatId);
            if (waits) {
              return {
                sent: true,
                link,
                waits,
                note:
                  waits.behind === "turn"
                    ? "The task chat is in a turn this did not start and reads this only when that turn ends."
                    : "The task chat is inside one tool call and reads this when that call returns.",
              };
            }
            return { sent: true, link, note: "The task chat takes it as input." };
          } finally {
            unlock?.();
          }
        }),
    },
    {
      name: "chat_read",
      description:
        "Read a task chat's status (running, idle, waiting_input, or failed) and its latest messages, or the latest messages of another of your Concierge chats when the guardian's question needs what was said there. `from` names the person who wrote a message. A card in a task chat shows as a message with its plain-text line and a `cardId` that card_forward sends. While it runs, `plan` is its current turn's plan, each step with its status (completed, in_progress or pending): when there is one, report its progress by the plan." +
        " It also reads any other dashboard chat by its chatId.",
      inputSchema: {
        type: "object",
        required: ["chatId"],
        properties: {
          chatId: { type: "string" },
          last: {
            type: "integer",
            minimum: 1,
            maximum: MAX_READ_LIMIT,
            description: `How many latest messages to return. Defaults to ${DEFAULT_READ_LIMIT}.`,
          },
          from: {
            type: "integer",
            minimum: 0,
            description: `Where in each message's text to start, in characters, to read the rest of a long answer, as a task event's \`answer\` line counts them. Each message returns at most ${ANSWER_MAX_CHARS} characters from there, and \`chars\` gives its whole length when it is longer. A task chat's final answer reads as its task event gave it: on its message, or as \`answer\` when it sits before a card.`,
          },
        },
      },
      handler: (input) =>
        runTool("chat_read", input, async (args) => {
          const chatId = requireString(args, "chatId");
          // A turn with limited tools reads only the tasks this chat started.
          const chat = limited()
            ? await requireTaskOfThisChat(chatId)
            : await requireReadableChat(chatId);
          const limit =
            typeof args.last === "number"
              ? Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(args.last)))
              : DEFAULT_READ_LIMIT;
          const from = typeof args.from === "number" ? Math.max(0, Math.floor(args.from)) : 0;
          const said = await latestSaid(messages, taskChatPlace(chatId), limit, hasText);
          const row =
            chat.triggerKind === TASK_CHAT_TRIGGER_KIND ? await tasks.repo.get(chatId) : null;
          // A task chat's final answer as its task event gave it, which a
          // body written before a card is part of. Shown on its own message,
          // or as `answer` when no message holds it, such as before a card.
          const final =
            chat.triggerKind === TASK_CHAT_TRIGGER_KIND
              ? await finalAnswer(messages, taskChatPlace(chatId))
              : null;
          const traced = await finalAnswerText(webchatRepo, chatId, final);
          const finalText = traced ? answerBody(traced) || null : null;
          const finalPart = finalText ? answerPart(finalText, from) : null;
          const finalId = final?.answer?.id;
          const finalShown =
            finalId !== undefined && said.some((message) => message.id === finalId);
          const taskStatus = row ? (await tasks.statusOf([row])).get(chatId) : undefined;
          const running = service.dashboard.chats.isRunning(chatId);
          const plan = running ? service.dashboard.chats.turnPlan(chatId) : null;
          // A message keeps its writer's name, except the guardian's.
          const profile = await service.owners.profileOf(GUARDIAN_OWNER);
          const guardian = profile.name ?? profile.email ?? profile.role;
          const writerOf = (message: SaidMessage) =>
            message.senderName ??
            (message.saidBy?.account.id === GUARDIAN_OWNER ? guardian : undefined);
          return {
            chatId,
            title: chat.name,
            kind:
              chat.triggerKind === TASK_CHAT_TRIGGER_KIND
                ? "task chat"
                : isMainConciergeChat(chat)
                  ? "main chat"
                  : isAppMainChat(chat)
                    ? "app main chat"
                    : isConciergeChat(chat)
                      ? "topic chat"
                      : "dashboard chat",
            status: statusOf(running, await findListEntry(chatId)),
            ...(plan ? { plan: planForRead(plan) } : {}),
            ...(taskStatus
              ? {
                  taskStatus: taskStatus.status,
                  ...(taskStatus.endReason ? { endReason: taskStatus.endReason } : {}),
                }
              : {}),
            ...(finalText && !finalShown
              ? { answer: { text: finalPart?.text ?? "", chars: finalPart?.total ?? 0 } }
              : {}),
            messages: said.map((message) => {
              // A long message comes a part at a time, so one read never
              // floods the context. The task's final answer is the text its
              // task event gave, read from the trace, so `from` counts the
              // same characters the event did.
              const isFinal = finalText !== null && message.id === finalId;
              const part = isFinal && finalPart ? finalPart : answerPart(message.body.text, from);
              return {
                id: message.id,
                role: message.direction === "fromRome" ? "assistant" : "user",
                from: writerOf(message),
                text: part.text,
                ...(part.total > ANSWER_MAX_CHARS || from > 0 ? { chars: part.total } : {}),
                // A task chat's card is its message, and its id is the one
                // `card_forward` takes.
                ...(message.card && chat.triggerKind === TASK_CHAT_TRIGGER_KIND
                  ? { cardId: message.id }
                  : {}),
                at: message.at.toISOString(),
              };
            }),
          };
        }),
    },
    {
      name: "chat_stop",
      description:
        'Stop a task chat\'s work: its running work stops, its checks and schedule go, and the task ends stopped. The only way to stop a task. Only when the guardian clearly calls the task off ("never mind", "算了", "不用了"). A follow-up or a side question is not a reason.',
      inputSchema: {
        type: "object",
        required: ["chatId"],
        properties: { chatId: { type: "string" } },
      },
      handler: (input) =>
        runTool("chat_stop", input, async (args) => {
          const chatId = requireString(args, "chatId");
          await taskChatHere(chatId);
          // The task ends stopped, whether or not it was running.
          return { stopped: await stopTask(chatId) };
        }),
    },
    {
      name: "chat_update",
      description:
        "Change a task chat you started. name renames the chat, which is the task's name. note is what you keep for your later self about it: links, ids, what to check next (null clears it); the guardian never sees it. archived archives the chat, which stops its work if it is still open, or brings it back. schedule adds, changes or removes (null) its repeating schedule. depth moves it without sending it anything; pass one with a new schedule. putOff: true when the guardian put off the question it waits on: no follow-up names it until it asks something new. Fields you leave out stay. To stop a task, use chat_stop.",
      inputSchema: {
        type: "object",
        required: ["chatId"],
        properties: {
          chatId: { type: "string" },
          name: {
            type: "string",
            description: `A few words naming the task: at most ${CONVERSATION_TITLE_MAX_LENGTH} characters. A longer one is refused and changes nothing.`,
          },
          note: {
            type: ["string", "null"],
            description:
              "What you keep for your later self about the task. The guardian never sees it.",
          },
          archived: { type: "boolean", description: "Archive the task chat, or bring it back." },
          putOffUntil: {
            type: "string",
            description:
              "Only with putOff true and only when the guardian named when to resume: an ISO date and time with timezone. Never invent a three-day delay.",
          },
          putOff: {
            type: "boolean",
            description:
              'True when the guardian put off the question the task waits on ("later", "先放着"): <follow_up_due> leaves it out until the task asks something new.',
          },
          schedule: {
            ...SCHEDULE_PARAMETER,
            description:
              "Add, change or remove (null) the task's repeating schedule. Only a task that is not stopped.",
          },
          depth: { type: "string", enum: TASK_DEPTHS, description: "As chat_send's depth." },
        },
      },
      handler: (input) =>
        runTool("chat_update", input, async (args) => {
          // Read now: the turn may end while a write below waits.
          const entryChatId = currentTurn().chatId;
          const chatId = requireString(args, "chatId");
          await requireOwnTaskChat(chatId);
          const name = args.name === undefined ? undefined : requireChatName(args, "name");
          let note: string | null | undefined;
          if (args.note !== undefined) {
            if (args.note !== null && typeof args.note !== "string") {
              throw new Error("note must be a string or null");
            }
            note = args.note === null ? null : args.note.trim() || null;
          }
          if (args.archived !== undefined && typeof args.archived !== "boolean") {
            throw new Error("archived must be a boolean");
          }
          if (args.putOff !== undefined && args.putOff !== true) {
            throw new Error("putOff must be true");
          }
          const depth = optionalEnum(args, "depth", TASK_DEPTHS);
          const row = await tasks.repo.findBySession(chatId);
          if (!row)
            throw new Error(`No task chat ${chatId}. Use chat_list to find your task chats.`);
          // Checked before anything is written, so a refusal changes nothing.
          let schedule: ReturnType<typeof parseTaskSchedule> | undefined;
          if (args.schedule !== undefined) {
            if (row.stoppedAt) {
              throw new Error(
                `Task chat ${chatId} is stopped. Take it up again with chat_send first.`,
              );
            }
            if (args.archived === true) {
              throw new Error("A task chat cannot both be archived and scheduled");
            }
            if (!service.deps.schedules) throw new Error("Rome cannot schedule tasks here");
            const kept = args.schedule === null ? null : await service.deps.schedules.of(chatId);
            schedule = parseTaskSchedule(args.schedule, kept?.brief, kept?.tzid);
            // A changed schedule keeps the skill its runs were started with.
            if (schedule && kept?.skill) schedule.skill = kept.skill;
          }
          // Checked before anything is written too, so a refused put-off changes nothing.
          if (args.putOffUntil !== undefined && args.putOff !== true)
            throw new Error("putOffUntil requires putOff true");
          let putOff: { waitingSince: number | null; date: Date | null } | undefined;
          if (args.putOff === true) {
            const until = optionalString(args, "putOffUntil");
            const date = until ? new Date(until) : null;
            if (
              date &&
              (!Number.isFinite(date.getTime()) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(until as string))
            )
              throw new Error("putOffUntil must be an ISO date with a timezone");
            const before = await tasks.repo.getWithChat(chatId);
            const waiting = before ? (await tasks.statusOf([before.row])).get(chatId) : undefined;
            if (waiting?.status !== "needs_you") {
              throw new Error(`Task chat ${chatId} waits on no answer: nothing to put off.`);
            }
            putOff = { waitingSince: waiting.waitingSince ?? null, date };
          }
          // A rename is the chat's: one name.
          if (name !== undefined) await webchatRepo.updateSessionName(chatId, name);
          // Touched even with only a rename, so the Tasks view hears the new name.
          await tasks.repo.write(chatId, note === undefined ? {} : { note });
          if (schedule !== undefined) {
            if (schedule === null) await service.deps.schedules?.remove(chatId);
            else {
              await service.deps.schedules?.set(
                { id: chatId, title: name ?? row.title, owner: ownerOf(row) },
                schedule,
              );
            }
          } else if (name !== undefined) {
            // A schedule shows its task's name on the Routines page.
            await service.deps.schedules?.rename?.(chatId, name);
          }
          if (depth) {
            const moved = await service.setTaskDepth(chatId, depth);
            log.info("concierge.task_depth", {
              chatId: entryChatId,
              taskChatId: chatId,
              via: "chat_update",
              depth,
              asked: depth,
              model: moved.model,
              effort: moved.effort,
            });
          }
          if (args.archived === true) {
            // Archiving a task that is still open stops it, so nothing runs
            // hidden; an archived task has nothing left to check on.
            await service.endTaskChat(chatId, "archived");
          } else if (args.archived === false) {
            await webchatRepo.unarchiveSession(chatId);
          }
          const now = (await tasks.repo.getWithChat(chatId)) ?? null;
          const status = now ? (await tasks.statusOf([now.row])).get(chatId) : undefined;
          if (putOff) await service.putOff(chatId, putOff.waitingSince, putOff.date);
          return {
            chatId,
            title: now?.chat.name ?? name ?? row.title,
            link: taskLink(now?.chat.name ?? name ?? row.title, chatId),
            ...(status ? { status: status.status } : {}),
            ...(status?.endReason ? { endReason: status.endReason } : {}),
          };
        }),
    },
    {
      name: "chat_list",
      description:
        'List your other chats, each with its kind: the main chat and your topic chats (kind main chat or topic chat), then the task chats you started (kind task chat), each with its chatId, title, link, the id of the Concierge chat it came from (from), and its status, which Rome keeps: needs_you, active, later, or ended (with endReason done, failed, stopped or no_response). Only the task chats that have not ended, unless you pass includeEnded, recentlyEnded or a status; an ended one says when (endedAt). A task chat that delivered a result gives the opening of its latest answer as result, and one running a turn with a plan gives plan, the step it is on out of all steps, such as "3/7: writing tests", and one that reported a milestone gives the latest as milestone. Pass here for only the task chats started from the chat you are in. chat_read reads any of them.' +
        (onConnection
          ? " Here it lists only the task chats started from this chat unless you pass here: false; then it lists every member's chats: each person's main and topic chats with whose they are (owner), the other dashboard chats (kind dashboard chat), and every task chat."
          : ""),
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: [...CONCIERGE_TASK_STATUSES] },
          includeEnded: {
            type: "boolean",
            description:
              "Also list the task chats that ended, such as one to send a follow-up into.",
          },
          details: {
            type: "boolean",
            description:
              "Also answer each task chat's note, the one you wrote for your later self, its schedule's brief, and when it last changed.",
          },
          recentlyEnded: {
            type: "boolean",
            description: `Also list the task chats that ended in the last ${RECENTLY_ENDED_HOURS} hours, as a progress overview does.`,
          },
          here: {
            type: "boolean",
            description: onConnection
              ? "List only the task chats started from this chat (their from is this chat), and no other chats. The default here; pass false for every chat."
              : "List only the task chats started from the chat you are in (their from is this chat), and no other chats.",
          },
        },
      },
      handler: (input) =>
        runTool("chat_list", input, async (args) => {
          // A turn with limited tools lists only the tasks this chat started,
          // and so does a turn on a connection unless it asks for every chat.
          const onlyHere = args.here === true || limited() || (onConnection && args.here !== false);
          const wanted = CONCIERGE_TASK_STATUSES.find((status) => status === args.status);
          const { chatId: here } = currentTurn();
          const owner = await ownerHere();
          const allEnded = wanted !== undefined || args.includeEnded === true;
          const endedSince =
            !allEnded && args.recentlyEnded === true
              ? Date.now() - RECENTLY_ENDED_HOURS * 60 * 60 * 1000
              : null;
          const rows = await ownRows(allEnded || endedSince !== null);
          // Filter first, so a schedule is read only for a task that is listed.
          const listed = rows
            .filter((task) => !wanted || task.status?.status === wanted)
            .filter((task) => !onlyHere || task.conciergeChat.id === here)
            // An ended task counts as recent by when it ended, else when it last changed.
            .filter(
              (task) =>
                endedSince === null ||
                task.status?.status !== "ended" ||
                (task.row.endedAt ?? task.row.updatedAt).getTime() >= endedSince,
            );
          const schedules = await Promise.all(
            listed.map((task) => service.deps.schedules?.of(task.row.id) ?? null),
          );
          // What a task delivered costs a read of its chat: only for tasks
          // that have not ended or ended recently, the newest first, capped.
          const recentSince = Date.now() - RECENTLY_ENDED_HOURS * 60 * 60 * 1000;
          const readable = new Set(
            listed
              .filter(
                (task) =>
                  task.status?.status !== "ended" ||
                  (task.row.endedAt ?? task.row.updatedAt).getTime() >= recentSince,
              )
              .sort((a, b) => b.row.updatedAt.getTime() - a.row.updatedAt.getTime())
              .slice(0, LIST_DELIVERED_MAX)
              .map((task) => task.row.id),
          );
          const delivered = await Promise.all(
            listed.map(async (task) =>
              task.row.sessionId && readable.has(task.row.id)
                ? lastDelivered(task.row.sessionId)
                : null,
            ),
          );
          const taskChats = listed
            .map((task, index) => {
              const chatId = task.row.sessionId;
              const running = chatId ? service.dashboard.chats.isRunning(chatId) : false;
              const plan = running ? service.dashboard.chats.turnPlan(chatId) : null;
              const milestone = service.milestoneOf(task.row.id);
              return compactTask(task, task.status, args.details === true, schedules[index], {
                delivered: delivered[index],
                plan: plan ? planLine(plan) : null,
                milestone: milestone ? `${milestone.kind}: ${milestone.text}` : null,
              });
            })
            .sort((a, b) => a.chatId.localeCompare(b.chatId));
          const conciergeChats =
            wanted || onlyHere
              ? []
              : onConnection
                ? await everyChat(here)
                : (await service.listChats(owner))
                    .filter((chat) => chat.id !== here)
                    .map((chat) => ({
                      chatId: chat.id,
                      title: chat.name,
                      kind: chat.main ? "main chat" : chat.appMain ? "app main chat" : "topic chat",
                    }));
          return [...conciergeChats, ...taskChats];
        }),
    },
    {
      name: "topic_start",
      description:
        "Start a topic chat: another Concierge chat for one topic, such as the calendar or a project, beside the main chat. Only when the guardian asks for one. " +
        "You talk there too, with the same memory, follows and tasks. Returns its chatId and the link that opens it.",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", description: "A short name for the chat, shown in the sidebar." },
        },
      },
      handler: (input) =>
        runTool("topic_start", input, async (args) => {
          currentTurn();
          const chat = await service.startTopicChat(await ownerHere(), requireString(args, "name"));
          const link = onConnection
            ? dashboardLink(`/chat/${encodeURIComponent(chat.id)}`)
            : `/chat/${chat.id}`;
          return { chatId: chat.id, name: chat.name, ...(link ? { link } : {}) };
        }),
    },
    {
      name: "topic_update",
      description:
        "Change a Concierge chat's settings, the same ones its Settings dialog shows, in the main chat, a topic chat or a chat on a connection. Its instructions: the rules, decisions and authorizations for the work started in that chat, which its <chat_instructions> header shows and its tasks follow. notes replaces the notes, in the words of the guardian or the member who gave them (empty clears them); addDecisions records an authorization or a lasting correction; removeDecisions takes one out by its id. " +
        "Its working folders, the places its tasks can work in, each a Rome project or a folder on one of the guardian's devices: addWorkingFolders and removeWorkingFolders change them, only when the guardian asks, such as 'add ~/code/rome on my Mac to this chat'. Name only the folders to add or remove: the rest of the list stays as it is, whatever this chat's header shows, so a folder someone added meanwhile is kept. To remove one, name it as the chat's <working_folders> header lists it. " +
        "In a topic chat only: name renames it. The main chat keeps its name, and a chat on a connection keeps its platform's. " +
        "A device folder must be on a device that is online and allows remote execution when you add it. Fields you leave out stay. Answers the settings as they now are.",
      inputSchema: {
        type: "object",
        properties: {
          chatId: {
            type: "string",
            description:
              "The Concierge chat, the main chat, a topic chat or a chat on a connection. Defaults to the chat you are in.",
          },
          name: { type: "string", description: "A short name for the chat, shown in the sidebar." },
          addWorkingFolders: {
            type: "array",
            description: "Folders to add at the end of the list. One already there stays once.",
            items: WORKING_FOLDER_PARAMETER,
          },
          removeWorkingFolders: {
            type: "array",
            description:
              "Folders to take out of the list, by kind, path and, for a device folder, deviceId.",
            items: WORKING_FOLDER_PARAMETER,
          },
          notes: {
            type: "string",
            description:
              "The notes for this chat's work, in the words of the guardian or member who gave them, such as 'discuss with me before changing code' or 'tell me less'. Replaces the notes: keep what still holds.",
          },
          addDecisions: {
            type: "array",
            description: `Decisions to record, at most ${CHAT_DECISIONS_MAX} in all: an authorization ("you can merge my PRs when CI is green") or a lasting correction ("always metric").`,
            items: {
              type: "object",
              required: ["text", "source"],
              properties: {
                text: { type: "string", description: "What was decided, in one line." },
                source: {
                  type: "string",
                  description: "The words of whoever gave it, guardian or member, briefly quoted.",
                },
                scope: {
                  type: "string",
                  description:
                    'What kind of decision: "authorization" for something they let you or the tasks decide; leave out for a correction.',
                },
                taskId: { type: "string", description: "The task it came up in, if any." },
              },
            },
          },
          removeDecisions: {
            type: "array",
            description:
              "Ids of decisions to take out, as the <chat_instructions> header lists them.",
            items: { type: "string" },
          },
        },
      },
      handler: (input) =>
        runTool("topic_update", input, async (args) => {
          // Read before any await: a message merged into the turn may change
          // who it acts for.
          const actor = context.getTurnActor?.();
          const { chatId: here } = currentTurn();
          const chatId = optionalString(args, "chatId") ?? here;
          const owner = await ownerHere();
          // Whether the chat it changes is a chat on a connection, whose
          // settings its keeper holds (found below).
          const targetOnConnection =
            chatId === here
              ? onConnection
              : (await webchatRepo.getSession(chatId))?.type === "channel";
          // A chat's instructions are its team's words, as its Settings are
          // (docs/domains/chats.md#chat-settings): only a turn a member of
          // this Rome started with their own message changes them, the
          // guardian or a member, whatever a decision's scope. A task event's,
          // a community account's or a stranger's turn never does, so text a
          // task read or someone outside wrote can never become a lasting rule.
          // The guardian's seat through loopback, which is both Rome's own
          // work and the guardian's own words carried on (a continuation, the
          // first sign-in message), reaches only the chats it reached before:
          // the guardian's own and every chat on a connection.
          const changesInstructions =
            args.notes !== undefined ||
            args.addDecisions !== undefined ||
            args.removeDecisions !== undefined;
          // Several team members' messages in one turn act for no one, but
          // are still the team's own words (docs/design/access.md).
          const byTeam = isPerson(actor) || (actor === undefined && turnTier() === "team");
          const loopback = actor?.kind === "guardian" && actor.via === "loopback";
          if (
            changesInstructions &&
            (!byTeam ||
              (loopback &&
                !targetOnConnection &&
                (chatId === here ? owner : await service.ownerOfConciergeChat(chatId)) !==
                  GUARDIAN_OWNER))
          ) {
            throw new Error(
              "Not recorded: only members of this Rome, in their own message, can change this chat's instructions. Nothing was changed.",
            );
          }
          // On a connection anyone in the chat may write, and a working
          // folder is where its tasks work: only a member of this Rome, in a
          // message of their own, changes the folders there, as only members
          // change them on the dashboard.
          if (
            onConnection &&
            (args.addWorkingFolders !== undefined || args.removeWorkingFolders !== undefined) &&
            !byTeam
          ) {
            throw new Error(
              "Not changed: on a connection, only a member of this Rome, in their own message, can change the working folders. Nothing was changed.",
            );
          }
          if (
            args.notes === undefined &&
            args.addDecisions === undefined &&
            args.removeDecisions === undefined &&
            args.name === undefined &&
            args.addWorkingFolders === undefined &&
            args.removeWorkingFolders === undefined
          ) {
            throw new Error(
              "Pass notes, addDecisions, removeDecisions, addWorkingFolders or removeWorkingFolders, or for a topic chat name.",
            );
          }
          // A direct message on a connection is kept by the person who wrote
          // there, while the guardian's Concierge answers in it: its settings
          // are found by its keeper. From another chat, the guardian reaches
          // any chat on a connection, and a member only one they keep.
          const kept = targetOnConnection ? await service.ownerOfConciergeChat(chatId) : null;
          const keeper =
            kept !== null && (chatId === here || owner === GUARDIAN_OWNER || kept === owner)
              ? kept
              : owner;
          if (!(await service.chatSettings(chatId, keeper))) {
            throw new Error(
              `No Concierge chat ${chatId} of yours. chat_list lists your main chat and topic chats.`,
            );
          }
          const updated = await service.updateChatSettings(chatId, keeper, {
            name: args.name,
            addWorkingFolders: args.addWorkingFolders,
            removeWorkingFolders: args.removeWorkingFolders,
            notes: args.notes,
            addDecisions: args.addDecisions,
            removeDecisions: args.removeDecisions,
          });
          return { chatId, ...updated };
        }),
    },
    {
      name: "card_forward",
      description:
        "Send the guardian one card a task chat showed, as it is, by its id: Rome copies the card, so you pass no content. The id is the `id` of a `card id=…` line in a task event, or the `cardId` of a message chat_read shows. Where this chat cannot show cards, the card's plain-text line goes instead. " +
        "A task's question card, connect card or approval goes as the card itself: the guardian answers, connects or decides it here or in the task chat, and both show the one outcome. Only the guardian's tap on the card decides an approval, and a vault approval still asks for their PIN there; you never decide one. An approval already decided, or one this chat cannot show as a card, is refused and nothing is sent. " +
        "To send several cards, call it once for each: every card is a message of its own. Any card of a task chat started from this Concierge chat can go, from any turn. " +
        "An id that names no such card is refused and nothing is sent: then tell the result yourself with say, replying to the task's start message. " +
        "The message replies to the task's start message, or to the message replyTo names, and leaves the task's start where it is, so several cards all reply to the same one.",
      inputSchema: {
        type: "object",
        required: ["cardId"],
        properties: { cardId: { type: "string" }, replyTo: REPLY_TO_PARAMETER },
      },
      handler: (input) =>
        runTool("card_forward", input, async (args) => {
          assertPublication();
          const cardId = requireString(args, "cardId");
          currentTurn();
          const replyTo = await replyTargetOf(optionalString(args, "replyTo"));
          const found = await messages.cardIn(cardId);
          const holder = found ? await webchatRepo.getSession(found.chatId) : undefined;
          // A task's question card or approval goes as itself: the same card,
          // answered or decided wherever it is.
          if (!found) {
            const question = await questionCardIn(cardId);
            if (question) {
              const chat = await cardTaskHere(cardId, question.chatId);
              // A connect card connects only where it is pressed.
              if (question.kind === "connect" && context.widgets !== "card") {
                throw new Error(
                  "This chat cannot show cards, so the connect card stays in its task chat. Nothing was sent. Ask them, in one short line with the task's link, to connect it in Settings → Connections, and once they say it is, tell the task with chat_send to go on.",
                );
              }
              const waitedOn = {
                kind: "question" as const,
                id: question.toolUseId,
                messageId: cardId,
              };
              const messageId = await forwardAsk(
                question.chatId,
                waitedOn,
                cardId,
                chat.name,
                question.line,
                replyTo,
              );
              return { forwarded: context.widgets === "card" ? "card" : "card_text", messageId };
            }
            const approval = await approvalIn(cardId);
            if (approval) {
              const chat = await cardTaskHere(cardId, approval.chatId);
              if (!approval.pending) {
                throw new Error(
                  `Approval ${cardId} is already decided. Nothing was sent; its outcome reaches you as a task event.`,
                );
              }
              // Nothing here writes the approval: only the guardian's tap on the card decides it.
              if (context.widgets !== "card") {
                throw new Error(
                  "This chat cannot show cards, so the approval stays in its task chat. Nothing was sent. Say once, in one short line with the task's link, what it asks to do and that they decide it in the task chat.",
                );
              }
              const messageId = await forwardAsk(
                approval.chatId,
                { kind: "approval", id: cardId },
                cardId,
                chat.name,
                approval.line,
                replyTo,
              );
              return { forwarded: "card", messageId };
            }
          }
          // Everything that can refuse comes before anything is said.
          if (!found || holder?.triggerKind !== TASK_CHAT_TRIGGER_KIND) throw noCard(cardId);
          const chat = await cardTaskHere(cardId, found.chatId);
          const messageId = await forwardCard(
            found.card,
            cardId,
            { chatId: found.chatId, title: chat.name },
            replyTo,
          );
          return { forwarded: context.widgets === "card" ? "card" : "card_text", messageId };
        }),
    },
    {
      name: CONNECT_SERVICE_TOOL,
      formerNames: CONNECT_SERVICE_FORMER_NAMES,
      endsTurn: context.widgets === "card",
      description:
        "Show the guardian a card that connects a service, or a capability of one of their devices, so they do not have to find Settings. " +
        "`kind` names the service as the `<connections>` header, a `connection_required` answer or `core:concierge_following_list` gives it: its kind, such as `google`, its name, such as Gmail, or a connector toolkit's slug. " +
        "A service that already works shows no card and the answer says so. " +
        "When the guardian connects it, a `<service_connected/>` input arrives in this chat. " +
        NOT_A_DEVICE,
      inputSchema: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: {
            type: "string",
            description: kindDescription(
              context.connectDeviceKinds ?? [],
              ", or a connector toolkit's slug, such as linear",
            ),
          },
        },
      },
      handler: async (input) => {
        // A device kind's card is the one every agent shows: it waits on the guardian.
        const kind = (input as { kind?: unknown; service?: unknown } | undefined)?.kind;
        if (typeof kind === "string" && context.connectDevice) {
          const device = await context.connectDevice(kind);
          if (device) return device;
        }
        return runTool(CONNECT_SERVICE_TOOL, input, async (args) => {
          assertPublication();
          // A thread that called `connect_card` before passed `service`.
          const wanted = (optionalString(args, "kind") ?? requireString(args, "service")).trim();
          const { chatId, turnId } = currentTurn();
          const owner = await ownerHere();
          const lower = wanted.toLowerCase();
          // Read fresh, as Settings does: a toolkit connected or disconnected
          // elsewhere since the header was read gets the right answer. It
          // costs a read of the providers only when a card is asked for.
          const { connectors } = await service.following.list(owner);
          // An agent may name a service as the guardian reads it: "slack" for
          // the entry labelled Slack, whose service is slack_app. Only a label
          // one service carries names it. A connector toolkit names Rome's own
          // Gmail and Outlook by their mail.
          const named = connectors.filter((entry) => entry.label.toLowerCase() === lower);
          // Where Rome's own connection and a Composio toolkit share a name
          // (Notion), the one not yet working is the one to connect, Rome's own
          // first: following Notion still needs the toolkit once Rome's works.
          const byService = connectors.filter(
            (entry) =>
              entry.service === wanted ||
              entry.service === lower ||
              entry.service === KIND_ALIASES[lower],
          );
          const asked =
            byService.find((entry) => entry.origin === "connection" && entry.state !== "working") ??
            byService.find((entry) => entry.state !== "working") ??
            byService[0] ??
            (named.length === 1 ? named[0] : undefined);
          // GitHub connects through Rome's GitHub App, as Settings offers it
          // first, unless Rome's OAuth app is the GitHub connection already there.
          const githubApp = connectors.find((entry) => entry.service === "github_app");
          const connector =
            asked?.service === "github" &&
            githubConnectKind({
              oauthConnected: asked.state !== null,
              appOffered: githubApp !== undefined,
            }) === "github_app"
              ? githubApp
              : asked;
          if (!connector) {
            throw new Error(
              named.length > 0
                ? `No service ${wanted}. Services labelled ${named[0].label}: ${named
                    .map((entry) => `${entry.service} (${entry.state ?? "not connected"})`)
                    .join(", ")}. Pass one of those.`
                : `No service ${wanted}. Use core:concierge_following_list for the service names.`,
            );
          }
          if (connector.state === "working") {
            return { connected: true, note: "Already connected; no card shown." };
          }
          // GitHub's GitHub App is named as Settings shows it, "GitHub", on the
          // card and where no card shows. Only the shown name changes: the
          // service, and the list's names that a later call looks services up
          // by, stay as they are.
          const label =
            connector.service === "github_app" ? connectCardLabel("github_app") : connector.label;
          if (context.widgets !== "card") {
            const settings = dashboardLink("/settings/connections");
            throw new Error(
              `This chat cannot show cards. Nothing was shown: tell them to connect ${label} in Settings → Connections${settings ? ` (${settings})` : ""}, and go on once they say it is.`,
            );
          }
          const id = await service.addCard(chatId, turnId, {
            type: "connect_card",
            service: connector.service,
            label,
            icon: connector.icon,
            ...(connector.iconUrl ? { iconUrl: connector.iconUrl } : {}),
            ...(connector.iconDarkUrl ? { iconDarkUrl: connector.iconDarkUrl } : {}),
            // A service with no entry can only be connected from Settings.
            connect: connector.connect ?? { kind: "dashboard" },
          });
          said(chatId, turnId, `Connect ${label}`);
          return { sent: "Shown; the guardian sees the card.", messageId: id };
        });
      },
    },
    {
      name: SHOW_CARD_TOOL,
      description: showCardDescription("say the content with `say`"),
      inputSchema: SHOW_CARD_INPUT_SCHEMA,
      handler: (input, call) =>
        runTool(SHOW_CARD_TOOL, input, async (args) => {
          const { chatId, turnId } = currentTurn();
          if (context.widgets !== "card") {
            throw new Error(
              "This chat cannot show cards. Nothing was shown: say the content with say instead.",
            );
          }
          const card = agentCardPart(args.ui, args.text, call?.toolUseId ?? `card-${randomUUID()}`);
          if ("problems" in card) {
            throw new Error(
              `The card was not shown: ${card.problems.join("; ")}. Fix it and call show_card once more, or say the content with say instead.`,
            );
          }
          const { id } = await postMessage(chatId, turnId, [card.part]);
          said(chatId, turnId, card.part.text);
          await settleAnswered(undefined, undefined);
          return {
            sent: "Shown; the guardian sees the card. Send nothing that repeats it: at most one short line that adds what the card does not hold, or nothing.",
            messageId: id,
          };
        }),
    },
  ];
  // An account that takes no reaction gets no `react`: the Concierge answers
  // such a message in one short line instead (docs/domains/chats.md#reaction).
  return reacts ? tools : tools.filter((tool) => tool.name !== "react");
}
