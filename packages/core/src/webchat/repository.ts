import { canonicalModelSelection } from "@rome/api-types/models";
import type { StoredDeviceFolder } from "@rome/api-types/devices";
import { assertWidgetAlone, assertWidgetAloneInContent } from "./widget-message.js";
import type { TranscriptPart } from "@rome/api-types/chat";
import type {
  ChatInstructions,
  MessageReactionEvent,
  WorkingFolder,
} from "@rome/api-types/concierge";
import {
  CONCIERGE_AGENT_ID,
  PRIVATE_CHILD_TRIGGER_KIND,
  privateChildren,
  shownSql,
} from "./privacy.js";
import {
  ChatOutputsRepository,
  OutputCalls,
  recordTraceOutputs,
} from "../chats/outputs/repository.js";
import { createHash, randomUUID } from "node:crypto";
import { posix as pathPosix } from "node:path";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  ne,
  notInArray,
  isNotNull,
  isNull,
  like,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  approvals,
  ARCHIVE_KEEP_BLOCK_TYPES,
  sharedChats,
  webchatProjects,
  romeSessions,
  romeAgentMessagePlatformIds,
  romeAgentMessages,
  romeAgentTraceBlocks,
  romeSystemPrompts,
  sessions,
  webchatTurnFeedback,
  webchatWorkspaceLayouts,
  type ModelSelectionBy,
} from "../db/schema.js";
import type { DrizzleDb, DrizzleTx } from "../db/index.js";
import { removeSharedCopy } from "./shared-files.js";
import { traceSessionActivitySql } from "../db/repositories/trace-activity.js";
import {
  channelChatId,
  isChannelConversation,
  isWebchatChat,
  romeSessionKind,
  storedSessionType,
  withSessionKind,
} from "../db/session-kind.js";
import { DEFAULT_WEBCHAT_PROJECT_NAME } from "./constants.js";
import {
  isSessionTraceArchived,
  sessionTraceCutoff,
  TRACE_ACTIVITY_ROLES,
} from "./trace-retention.js";
import type {
  TraceSubagentResultEvent,
  TraceSubagentStartEvent,
  TurnFeedbackRating,
} from "@rome/api-types/trace-segments";
import type { Account } from "@rome-os/app-runtime";
import type { MessagePart } from "../types.js";
import { sessionTaskEnded } from "./chat-read-model.js";
import { agentMessageOutbound } from "../chats/history/messages-agent.js";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import {
  advanceSessionActivitySet,
  type EnsureRomeSessionInput,
  type RomeAgentTraceTriggerMetadata,
  SessionRecords,
} from "../sessions/session-records.js";

export type { EnsureRomeSessionInput, RomeAgentTraceTriggerMetadata };

export interface StoredTurnFeedback {
  rating: TurnFeedbackRating;
  comment: string | null;
  updatedAt: Date;
}

export interface StoredWebchatMessage {
  id: string;
  sessionId: string;
  turnId: string | null;
  inputState?: import("@rome-os/app-runtime").AgentInputState | null;
  role: string;
  content: string;
  platformMessageId?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  replyToPlatformMessageId?: string | null;
  contextInjectedTurnId?: string | null;
  /** The key of the root of the chat thread the message is in
   *  (docs/domains/chats.md#chat-thread). Absent for a line kept outside Chats. */
  chatThreadId?: string | null;
  /** The emoji the message was reacted to with (docs/domains/chats.md#reaction), when it has one. */
  reaction?: string | null;
  createdAt: Date;
}

/** What a share link opens: turns of a chat, or one of its outputs. */
export type SharedChatKind = "chat" | "file";

export interface StoredSharedChat {
  id: string;
  sessionId: string;
  title: string;
  snapshot: string;
  layout: string;
  projectPath: string | null;
  kind: SharedChatKind;
  /** How the link reads what it opens: today always the copy it holds. */
  mode: "snapshot";
  createdAt: Date;
  revokedAt: Date | null;
}

export interface StoredSharedChatSummary {
  id: string;
  title: string;
  kind: SharedChatKind;
  createdAt: Date;
}

/** A live share with the chat it was made from, for the owner's list of all their links. */
export interface StoredOwnerSharedChat extends StoredSharedChatSummary {
  sessionId: string;
  chatName: string;
  chatAgentName: string | null;
  chatOwnerKey: string | null;
}

export interface StoredWebchatHistoryMessage extends StoredWebchatMessage {
  sessionName: string;
  sessionAgentName: string | null;
}

export interface StoredWebchatProject {
  archivedAt: Date | null;
  createdAt: Date;
  id: string;
  name: string;
  path: string;
  updatedAt: Date;
}

export interface StoredWebchatSessionRef {
  agentName: string | null;
  id: string;
  type: string;
  largeModelSelection: string | null;
  projectPath: string | null;
}

interface TraceAccountingTotals {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  hasAccounting: boolean;
  hasCost: boolean;
}

interface ProjectSessionCursor {
  activityAt: number;
  createdAt: number;
  id: string;
}

interface ProjectUsageDayRange {
  date: string;
  end: Date;
  start: Date;
}

interface ProjectUsageTotalsOptions {
  dayRanges?: ProjectUsageDayRange[];
  dayStart?: Date;
  monthStart: Date;
}

interface ProviderUsageAmounts {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

const UNKNOWN_USAGE_PROVIDER = "unknown";

function providerUsageAmountsSql(condition = sql`1`) {
  const sum = (path: string) =>
    sql`COALESCE(SUM(CASE WHEN ${condition} AND json_type(block, ${path}) IN ('integer', 'real') THEN json_extract(block, ${path}) ELSE 0 END), 0)`;
  return {
    cacheReadTokens: sum("$.accounting.usage.cacheReadTokens"),
    cacheWriteTokens: sum("$.accounting.usage.cacheWriteTokens"),
    costUsd: sum("$.accounting.costUsd"),
    inputTokens: sum("$.accounting.usage.inputTokens"),
    outputTokens: sum("$.accounting.usage.outputTokens"),
  };
}

function readProviderUsageAmounts(
  row: Record<string, unknown>,
  prefix: string,
): ProviderUsageAmounts {
  return {
    cacheReadTokens: Number(row[`${prefix}CacheReadTokens`] ?? 0),
    cacheWriteTokens: Number(row[`${prefix}CacheWriteTokens`] ?? 0),
    costUsd: Number(row[`${prefix}CostUsd`] ?? 0),
    inputTokens: Number(row[`${prefix}InputTokens`] ?? 0),
    outputTokens: Number(row[`${prefix}OutputTokens`] ?? 0),
  };
}

/**
 * Every terminal block carrying accounting, with its trace row's `created_at`
 * for bucketing. A trace's stored accounting columns are summed from these
 * same blocks, so per-provider sums reconcile with the row totals while still
 * splitting a turn that ran on more than one provider. Block-store traces read
 * through the terminal-block partial index; legacy traces still hold their
 * blocks inline, and `mergeTraceContent` ignores that copy once block rows
 * exist. `rowFilter` sees `session_id` and `created_at` unambiguously.
 */
function terminalAccountingBlocksSql(rowFilter: SQL) {
  return sql`
    SELECT m.created_at AS created_at, terminal.content AS block
    FROM rome_agent_messages m
    JOIN (
      SELECT message_id, content
      FROM rome_agent_trace_blocks
      WHERE json_extract(content, '$.type') IN ('result', 'error')
    ) terminal ON terminal.message_id = m.id
    WHERE m.role = 'trace'
      ${rowFilter}
    UNION ALL
    SELECT m.created_at AS created_at, inline_block.value AS block
    FROM rome_agent_messages m, json_each(m.content) inline_block
    WHERE m.role = 'trace'
      AND m.content <> '[]'
      AND json_valid(m.content)
      AND json_type(m.content) = 'array'
      AND NOT EXISTS (
        SELECT 1 FROM rome_agent_trace_blocks stored WHERE stored.message_id = m.id
      )
      AND json_extract(inline_block.value, '$.type') IN ('result', 'error')
      ${rowFilter}
  `;
}

const terminalBlockProviderSql = sql`COALESCE(NULLIF(TRIM(json_extract(block, '$.accounting.provider')), ''), ${UNKNOWN_USAGE_PROVIDER})`;

function usageDayRangeSql(dayRanges: ProjectUsageDayRange[]) {
  const dateCase = sql`CASE ${sql.join(
    dayRanges.map(
      (range) =>
        sql`WHEN created_at >= ${Math.floor(range.start.getTime() / 1000)}
            AND created_at < ${Math.floor(range.end.getTime() / 1000)}
            THEN ${range.date}`,
    ),
    sql.raw(" "),
  )} END`;
  const dateFilter = sql.join(
    dayRanges.map(
      (range) =>
        sql`(created_at >= ${Math.floor(range.start.getTime() / 1000)}
            AND created_at < ${Math.floor(range.end.getTime() / 1000)})`,
    ),
    sql.raw(" OR "),
  );
  return { dateCase, dateFilter };
}

export interface AddTurnRecapMessageInput {
  sessionId: string;
  turnId: string;
  content: string;
  audioUrl?: string;
  audioMimeType?: string;
  audioDurationMs?: number;
}

export interface RomeAgentTranscriptMessageInput {
  id: string;
  sessionId: string;
  turnId: string | null;
  role: "user" | "assistant";
  content: string;
}

/** A batch of a turn's trace blocks, with the transcript lines it carries. */
export interface TraceBatch {
  messageId: string;
  sessionId: string;
  turnId: string | null;
  /** 0-based index of the first block in `blocks` within the whole trace. */
  startSeq: number;
  /** Pre-shaped trace blocks (already passed through toTraceEvent). */
  blocks: unknown[];
  trigger?: RomeAgentTraceTriggerMetadata;
  transcriptMessages?: RomeAgentTranscriptMessageInput[];
}

export type WebchatMessageInsertedListener = (message: StoredWebchatMessage) => void;
export type MessageReactionListener = (event: MessageReactionEvent) => void;
export type WebchatSessionNameChangedListener = (event: {
  sessionId: string;
  name: string;
}) => void;

interface TraceReadOptions {
  /** Dashboard reads hide all traces in sessions whose last message is at or before this cutoff. */
  sessionActivityCutoff?: Date;
  /** Reads only these trace messages (stub and blocks). Other traces of the session stay unread. */
  messageIds?: readonly string[];
  /**
   * A trace with a summary stored by this version comes back with it as
   * `summary` and none of its blocks, which only a read that needs its summary
   * may ask for. One stored by another version counts as none.
   */
  storedSummaryVersion?: number;
}

/**
 * Where a message page ends: the oldest message it holds, by the position the
 * transcript draws it at, which is when it was said, then the order it was
 * recorded in.
 */
export interface MessagePageCursor {
  /** `created_at` of the message, in epoch seconds. */
  at: number;
  /** The order the message was recorded in. */
  seq: number;
}

export interface MessagePageOptions {
  /** Messages per page. A turn's trace rows ride along and are not counted. */
  limit: number;
  /** Return only messages strictly older than this cursor. */
  before?: MessagePageCursor | null;
  /**
   * A message the page must reach: the page holds every message down to it,
   * and a few older ones, so one read lands on it however far back it is. A
   * message the chat does not hold changes nothing.
   */
  through?: string;
}

/** Which part of a reply chain a thread page holds, around or beside a message. */
export interface ThreadPageOptions {
  /** Messages per side of the anchor, or on the one side asked for. */
  limit: number;
  /** Return only chain messages strictly older than this message id. */
  before?: string;
  /** Return only chain messages strictly newer than this message id. */
  after?: string;
}

/**
 * A page of one reply chain, oldest first, with the trace rows of its
 * messages' turns placed as in {@link MessagePageOptions}'s pages. `hasOlder`
 * and `hasNewer` count within the chain. Or why there is none: the message
 * is none of the session's, or a cursor is in another chain.
 */
export type ThreadPageResult =
  | {
      rows: Awaited<ReturnType<WebChatRepository["getMessages"]>>;
      hasOlder: boolean;
      hasNewer: boolean;
    }
  | { error: "message_not_found" | "not_in_thread" };

/**
 * `rows` of a page, which stand in the order they were said, with a trace that
 * is older than every message on the page moved to stand right after the
 * oldest message. A page then starts with a message, so a client can place it
 * by that message alone.
 */
export function pageStartingWithAMessage<T extends { role: string }>(rows: T[]): T[] {
  const first = rows.findIndex((row) => row.role !== "trace");
  if (first <= 0) return rows;
  return [rows[first] as T, ...rows.slice(0, first), ...rows.slice(first + 1)];
}

/** How many messages older than a `through` message a page holds, so it opens with some context. */
export const THROUGH_CONTEXT_MESSAGES = 5;

/**
 * The summary JSON stored by `version` (see {@link WebChatRepository.storeTraceSummary}),
 * or null: none asked for, none stored, or one stored by another version.
 */
function storedTraceSummary(version: number | undefined) {
  if (version === undefined) return sql<string | null>`NULL`;
  const stored = romeAgentMessages.traceSummary;
  return sql<string | null>`CASE WHEN json_valid(${stored})
    AND json_extract(${stored}, '$.version') = ${version}
    THEN json_extract(${stored}, '$.summary') END`;
}

function traceReadFields(archivedSessionIds: string[], summaryVersion?: number) {
  const idle = archivedSessionIds.length
    ? sql<boolean>`${romeAgentMessages.role} = 'trace' AND ${inArray(romeAgentMessages.sessionId, archivedSessionIds)}`.mapWith(
        Boolean,
      )
    : sql<boolean>`0`.mapWith(Boolean);
  const archived =
    sql<boolean>`${romeAgentMessages.role} = 'trace' AND (${idle} OR ${romeAgentMessages.traceArchiveId} IS NOT NULL)`.mapWith(
      Boolean,
    );
  return {
    id: romeAgentMessages.id,
    traceArchived: archived,
    content: sql<string>`CASE WHEN ${archived} THEN '[]' ELSE ${romeAgentMessages.content} END`,
    traceSummary: storedTraceSummary(summaryVersion),
  };
}

/**
 * A trace as a read returns it. A read with stored summaries also returns the
 * stored `summary`, or `blockCount`, how many block rows `content` was merged
 * from, which {@link WebChatRepository.storeTraceSummary} checks.
 */
function traceContentResult(
  row: { id: string; content: string; traceArchived: boolean; traceSummary: string | null },
  blocks: readonly string[] = [],
  withStoredSummaries = false,
): { id: string; content: string; summary?: string; blockCount?: number; traceArchived?: true } {
  const summary = withStoredSummaries && !row.traceArchived ? row.traceSummary : null;
  return {
    id: row.id,
    content: summary === null ? mergeTraceContent(row.content, blocks) : "[]",
    ...(summary !== null ? { summary } : withStoredSummaries ? { blockCount: blocks.length } : {}),
    ...(row.traceArchived ? { traceArchived: true } : {}),
  };
}

/** Whether a read leaves out the blocks of this trace: archived, or summed up already. */
function skipsTraceBlocks(
  stub: { traceArchived: boolean; traceSummary: string | null },
  withStoredSummaries = false,
): boolean {
  return stub.traceArchived || (withStoredSummaries && stub.traceSummary !== null);
}

const webchatMessageSelectFields = {
  id: romeAgentMessages.id,
  sessionId: romeAgentMessages.sessionId,
  turnId: romeAgentMessages.turnId,
  role: romeAgentMessages.role,
  content: romeAgentMessages.content,
  createdAt: romeAgentMessages.createdAt,
};

const sessionSelectFields = {
  id: romeSessions.id,
  name: romeSessions.name,
  personaId: romeSessions.personaId,
  largeModelSelection: romeSessions.largeModelSelection,
  largeModelSelectionBy: romeSessions.largeModelSelectionBy,
  reasoningEffort: romeSessions.reasoningEffort,
  projectName: romeSessions.projectName,
  projectPath: romeSessions.projectPath,
  // The sidebar groups a device-folder chat under its folder, not its project.
  deviceFolder: romeSessions.deviceFolder,
  // A topic chat's working folders, which its Concierge turns list.
  workingFolders: romeSessions.workingFolders,
  // A Concierge chat's instructions, which its turns and its tasks read.
  chatInstructions: romeSessions.chatInstructions,
  agentName: romeSessions.agentName,
  // Read to keep a Concierge or task chat from everyone but its owner.
  ownerKey: romeSessions.ownerKey,
  triggerKind: romeSessions.triggerKind,
  // A promoted fork keeps its parent, which makes it a fork chat.
  parentSessionId: romeSessions.parentSessionId,
  archivedAt: romeSessions.archivedAt,
  pinnedAt: romeSessions.pinnedAt,
  appId: romeSessions.appId,
  createdAt: romeSessions.createdAt,
  activityAt: sql<number>`cast(${romeSessions.activityAt} as integer)`.mapWith(Number),
  lastSeenActivityAt: romeSessions.lastSeenActivityAt,
  unread:
    sql<boolean>`case when ${romeSessions.lastSeenActivityAt} is not null and ${romeSessions.activityAt} > ${romeSessions.lastSeenActivityAt} then 1 else 0 end`.mapWith(
      Boolean,
    ),
  messageCount:
    sql<number>`(select count(*) from "rome_agent_messages" where "rome_agent_messages"."session_id" = "rome_sessions"."id")`.mapWith(
      Number,
    ),
};

const sessionActivityAt = sql<number>`cast(${romeSessions.activityAt} as integer)`;

/** The chats a list shows `owner`; no condition when the caller does not filter. */
const visibleTo = (owner: string | null | undefined) =>
  owner === undefined ? undefined : shownSql(romeSessions, owner);

// Whether the session's latest turn ended in an error, read from the
// `turn_end` block of its newest trace. A turn still running has no
// `turn_end` yet and a stopped turn ends `interrupted`, so neither counts.
// `created_at` has one-second precision, so rowid (insertion order) breaks
// ties between turns that start in the same second.
export const sessionLastTurnFailed = sql<boolean>`coalesce((
  select json_extract(b."content", '$.status') = 'error'
  from "rome_agent_trace_blocks" b
  where b."message_id" = (
    select m."id" from "rome_agent_messages" m
    where m."session_id" = "rome_sessions"."id" and m."role" = 'trace'
    order by m."created_at" desc, m."rowid" desc
    limit 1
  )
  and json_extract(b."content", '$.type') = 'turn_end'
  order by b."seq" desc
  limit 1
), 0)`.mapWith(Boolean);
// Whether the session waits on the guardian: a card (question, connect-AI,
// app component) posted since their last message, or an approval still
// pending in this chat. Any answer to a card is saved as a user message, so a
// card after the last one is still open. rowid is insertion order. Every reply
// adds an auto-approved row to `approvals`, so the pending thread ids are
// collected once per list rather than scanned per chat. json_valid and the
// object check skip rows that aren't block arrays (non-JSON, or legacy plain
// text), which would otherwise fail the whole list.
export const sessionAwaitingGuardian = sql<boolean>`(not ${sessionTaskEnded} and (exists (
  select 1 from "rome_agent_messages" m, json_each(m."content") part
  where m."session_id" = "rome_sessions"."id" and m."role" = 'assistant'
  and json_valid(m."content")
  and m."rowid" > coalesce((
    select max(u."rowid") from "rome_agent_messages" u
    where u."session_id" = "rome_sessions"."id" and u."role" = 'user'
  ), 0)
  and case when part."type" = 'object' then json_extract(part."value", '$.type') end = 'pending_interaction'
) or "rome_sessions"."id" in (
  select json_extract(a."payload", '$.channelContext.threadId') from "approvals" a
  where a."status" = 'pending'
  and json_extract(a."payload", '$.channelContext.threadId') is not null
)))`.mapWith(Boolean);
// The session's open cards, as a JSON array of { id, messageId, render, at }:
// the cards after its last prompt that `sessionAwaitingGuardian` counts open,
// each with its tool use id and how it renders, `at` in unix seconds. Pending
// approvals are read apart, once per call, by `openWaitsOf`.
export const sessionOpenCards = sql<string | null>`(
    select json_group_array(json_object(
      'id', json_extract(part."value", '$.toolUseId'),
      'messageId', m."id",
      'render', json(json_extract(part."value", '$.render')),
      'at', cast(m."created_at" as integer)
    ))
    from "rome_agent_messages" m, json_each(m."content") part
    where m."session_id" = "rome_sessions"."id" and m."role" = 'assistant'
    and json_valid(m."content")
    and m."rowid" > coalesce((
      select max(u."rowid") from "rome_agent_messages" u
      where u."session_id" = "rome_sessions"."id" and u."role" = 'user'
    ), 0)
    and case when part."type" = 'object' then json_extract(part."value", '$.type') end = 'pending_interaction'
)`;
// Every card the session asked and every answer sent to one, as a JSON array
// of { type, id, messageId, render, output, at }, oldest first: the task
// cards a Concierge chat shows read their question and outcome from it.
export const sessionInteractions = sql<string | null>`(
    select json_group_array(json_object(
      'type', json_extract(part."value", '$.type'),
      'id', json_extract(part."value", '$.toolUseId'),
      'messageId', m."id",
      'render', json(json_extract(part."value", '$.render')),
      'output', json(json_extract(part."value", '$.output')),
      'at', cast(m."created_at" as integer)
    ))
    from "rome_agent_messages" m, json_each(m."content") part
    where m."session_id" = "rome_sessions"."id"
    -- A cheap look before any JSON parsing: most messages hold no interaction.
    and instr(m."content", 'interaction') > 0 and json_valid(m."content")
    and case when part."type" = 'object' then json_extract(part."value", '$.type') end
      in ('pending_interaction', 'interaction_result')
)`;
// When the guardian last said something in the session, unix seconds, or null.
export const sessionOwnerSpokeAt = sql<number | null>`(
  select max(cast(u."created_at" as integer)) from "rome_agent_messages" u
  where u."session_id" = "rome_sessions"."id" and u."role" = 'user'
)`;
const SESSION_DELETE_CHUNK_SIZE = 500;
const SQL_LIKE_ESCAPE = "\\";

// Transcript search: how many LIKE-prefiltered message rows the JS confirm
// pass scans at most, and the shape of the snippet cut around the first hit.
const SEARCH_MESSAGE_SCAN_LIMIT = 400;
const SEARCH_SNIPPET_CONTEXT = 40;
const SEARCH_SNIPPET_LENGTH = 160;

export { channelChatId };

/** The row id a recorded outbound message takes when the provider named it.
 *  Derived rather than random so a caller that knows the provider's id can
 *  predict the timeline `ref` the message will carry. */
export function conversationPlatformMessageId(
  sessionId: string,
  platformMessageId: string,
): string {
  const digest = createHash("sha256")
    .update(sessionId)
    .update("\0")
    .update(platformMessageId)
    .digest("hex");
  return `channel-message:${digest}`;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `${SQL_LIKE_ESCAPE}${character}`);
}

/**
 * Flattens a stored message's JSON block array into the transcript text a
 * guardian actually sees: `text` block contents joined, whitespace collapsed.
 * Non-text blocks (tool calls, attachments, …) never contribute, so JSON keys
 * and tool payloads can't produce phantom search hits.
 */
function extractTranscriptText(content: string): string {
  let blocks: unknown;
  try {
    blocks = JSON.parse(content);
  } catch {
    return "";
  }
  if (!Array.isArray(blocks)) return "";
  const texts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const type = (block as { type?: unknown }).type;
    const text = (block as { content?: unknown }).content;
    if (type === "text" && typeof text === "string" && text.trim()) texts.push(text);
  }
  return texts.join("\n").replace(/\s+/g, " ").trim();
}

/**
 * Confirms every lowercased `term` occurs in `text` (case-insensitive) and
 * returns a single-line snippet cut around the earliest hit, ellipsized on
 * clipped ends. Returns null when any term is missing — the SQL LIKE prefilter
 * matches raw JSON, so this is the authoritative check.
 */
function buildTranscriptSnippet(text: string, terms: string[]): string | null {
  const lowered = text.toLocaleLowerCase();
  let firstHit = Number.POSITIVE_INFINITY;
  for (const term of terms) {
    const at = lowered.indexOf(term);
    if (at === -1) return null;
    if (at < firstHit) firstHit = at;
  }
  if (!Number.isFinite(firstHit)) return null;

  let start = Math.max(0, firstHit - SEARCH_SNIPPET_CONTEXT);
  if (start > 0) {
    // Snap the left edge forward to a word boundary when one sits before the hit.
    const boundary = text.indexOf(" ", start);
    if (boundary !== -1 && boundary < firstHit) start = boundary + 1;
  }
  const end = Math.min(text.length, start + SEARCH_SNIPPET_LENGTH);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

function projectPathChildCondition(
  column: typeof webchatProjects.path | typeof romeSessions.projectPath,
  projectPath: string,
) {
  return sql`${column} LIKE ${`${escapeSqlLikePattern(projectPath)}/%`} ESCAPE ${SQL_LIKE_ESCAPE}`;
}

function projectPathPrefixCondition(projectPath: string) {
  return sql`(
    ${romeSessions.projectPath} = ${projectPath}
    OR ${projectPathChildCondition(romeSessions.projectPath, projectPath)}
  )`;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function parseNumeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function emptyTraceAccountingTotals(): TraceAccountingTotals {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    hasAccounting: false,
    hasCost: false,
  };
}

function accumulateBlockAccounting(totals: TraceAccountingTotals, block: unknown): void {
  if (!block || typeof block !== "object") return;
  const type = (block as { type?: unknown }).type;
  if (type !== "result" && type !== "error") return;
  const accounting = (block as { accounting?: unknown }).accounting;
  if (!accounting || typeof accounting !== "object") return;
  totals.hasAccounting = true;
  const usage = (accounting as { usage?: unknown }).usage;
  if (usage && typeof usage === "object") {
    totals.cacheReadTokens += parseNumeric(
      (usage as { cacheReadTokens?: unknown }).cacheReadTokens,
    );
    totals.cacheWriteTokens += parseNumeric(
      (usage as { cacheWriteTokens?: unknown }).cacheWriteTokens,
    );
    totals.inputTokens += parseNumeric((usage as { inputTokens?: unknown }).inputTokens);
    totals.outputTokens += parseNumeric((usage as { outputTokens?: unknown }).outputTokens);
  }
  const costUsd = (accounting as { costUsd?: unknown }).costUsd;
  if (typeof costUsd === "number" && Number.isFinite(costUsd)) {
    totals.hasCost = true;
    totals.costUsd += costUsd;
  }
}

function extractTraceAccountingTotals(content: string): TraceAccountingTotals {
  const totals = emptyTraceAccountingTotals();

  let blocks: unknown;
  try {
    blocks = JSON.parse(content);
  } catch {
    return totals;
  }

  if (!Array.isArray(blocks)) return totals;

  for (const block of blocks) {
    accumulateBlockAccounting(totals, block);
  }

  return totals;
}

/**
 * Reassemble the legacy JSON-array trace content from append-only block rows.
 * Block rows store one serialized block each, so the merge is pure string
 * concatenation — no parse of previously persisted blocks. When a trace has
 * no block rows (persisted before `rome_agent_trace_blocks` existed) the stub
 * content — the full legacy array — is returned untouched.
 */
function mergeTraceContent(stubContent: string, blockContents: readonly string[]): string {
  if (blockContents.length === 0) return stubContent;
  return `[${blockContents.join(",")}]`;
}

/** Block contents by trace message, in the order the rows come. */
function groupTraceBlocks(rows: readonly { messageId: string; content: string }[]) {
  const byMessage = new Map<string, string[]>();
  for (const row of rows) {
    const list = byMessage.get(row.messageId);
    if (list) list.push(row.content);
    else byMessage.set(row.messageId, [row.content]);
  }
  return byMessage;
}

/**
 * `block` as it is stored, and the hash its system prompt is stored by. A
 * session_init block's prompt goes to rome_system_prompts, once per content,
 * added to `prompts` by its hash, and the block keeps the rest.
 */
function storedTraceBlock(
  block: unknown,
  prompts: Map<string, string>,
): { block: unknown; systemPromptRef: string | null } {
  if (!block || typeof block !== "object") return { block, systemPromptRef: null };
  const { systemPrompt, ...rest } = block as Record<string, unknown>;
  if (rest.type !== "session_init" || typeof systemPrompt !== "string") {
    return { block, systemPromptRef: null };
  }
  const hash = createHash("sha256").update(systemPrompt).digest("hex");
  prompts.set(hash, systemPrompt);
  return { block: rest, systemPromptRef: hash };
}

/**
 * The SQL for the content of a block row of `table`, as readers see it: a
 * block that names a stored system prompt gets it back as `systemPrompt`.
 * trace-archive-worker.ts repeats this, as the worker imports no other module.
 */
export function traceBlockContentSql(table: string): string {
  return `CASE WHEN ${table}.system_prompt_ref IS NULL THEN ${table}.content
    ELSE json_set(${table}.content, '$.systemPrompt',
      (SELECT p.content FROM rome_system_prompts p WHERE p.hash = ${table}.system_prompt_ref)) END`;
}

/** {@link traceBlockContentSql} for a select from `romeAgentTraceBlocks`. */
const traceBlockContent = sql<string>`${sql.raw(traceBlockContentSql('"rome_agent_trace_blocks"'))}`;

/**
 * Deletes, inside `tx`, the stored system prompts among `hashes` that no
 * trace block names any more. Run after deleting blocks that named them.
 */
export function forgetUnusedSystemPrompts(tx: DrizzleTx, hashes: readonly string[]): void {
  for (const hash of new Set(hashes)) {
    tx.run(sql`
      DELETE FROM ${romeSystemPrompts} WHERE hash = ${hash}
        AND NOT EXISTS (SELECT 1 FROM ${romeAgentTraceBlocks} WHERE system_prompt_ref = ${hash})
    `);
  }
}

/** The system prompts the blocks of sessions `ids` name. */
function systemPromptRefsOf(tx: DrizzleTx, ids: readonly string[]): string[] {
  return tx
    .all<{ ref: string }>(sql`
      SELECT DISTINCT system_prompt_ref AS ref FROM ${romeAgentTraceBlocks}
      WHERE session_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
        AND system_prompt_ref IS NOT NULL
    `)
    .map((row) => row.ref);
}

/** Max rows per INSERT batch, keeping bound parameters well under SQLite limits. */
const TRACE_BLOCK_INSERT_CHUNK = 200;
export interface InterruptedTurn {
  agentName: string;
  messageId: string;
  sessionId: string;
  turnId: string;
  runtimeSessionId: string | null;
  prompt: string;
}

export const INTERRUPTED_TURN_ERROR =
  "Rome restarted while this was running. The task did not finish.";

function traceAccountingColumns(role: string, content: string): TraceAccountingTotals | null {
  if (role !== "trace") return null;
  const totals = extractTraceAccountingTotals(content);
  return totals.hasAccounting ? totals : null;
}

function isAllowedProjectAssetPathname(pathname: string): boolean {
  const matchesRoute = (basePath: string) => {
    if (pathname === basePath) return true;
    if (!pathname.startsWith(`${basePath}/`)) return false;
    const fileName = pathname.slice(basePath.length + 1);
    return fileName.length > 0 && !fileName.includes("/");
  };
  return matchesRoute("/projects/asset") || matchesRoute("/api/projects/asset");
}

function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function validateTurnRecapAudioUrl(audioUrl: string): string {
  if (audioUrl.length === 0 || audioUrl.trim() !== audioUrl) {
    throw new Error("Recap audioUrl must be a non-empty relative URL");
  }
  if (!audioUrl.startsWith("/")) {
    throw new Error("Recap audioUrl must be root-relative");
  }
  if (audioUrl.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(audioUrl)) {
    throw new Error("Recap audioUrl must not be absolute or protocol-prefixed");
  }
  if (audioUrl.includes("\\")) {
    throw new Error("Recap audioUrl must not contain backslashes");
  }

  let parsed: URL;
  try {
    parsed = new URL(audioUrl, "http://rome.local");
  } catch {
    throw new Error("Recap audioUrl is not a valid URL");
  }

  const decodedPathname = decodePathname(parsed.pathname);
  if (decodedPathname.includes("\\")) {
    throw new Error("Recap audioUrl pathname must not contain backslashes");
  }
  if (!isAllowedProjectAssetPathname(decodedPathname)) {
    throw new Error("Recap audioUrl must use the projects asset route");
  }

  const logicalPath = parsed.searchParams.get("path");
  if (!logicalPath) {
    throw new Error("Recap audioUrl must include a path query parameter");
  }
  if (
    logicalPath.includes("\\") ||
    logicalPath.startsWith("/") ||
    logicalPath.startsWith("//") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(logicalPath)
  ) {
    throw new Error("Recap audioUrl path must be a relative projects logical path");
  }

  const segments = logicalPath.split("/");
  if (
    segments.length < 2 ||
    segments[0] !== "projects" ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..") ||
    pathPosix.normalize(logicalPath) !== logicalPath
  ) {
    throw new Error("Recap audioUrl path must stay inside the projects logical root");
  }

  return audioUrl;
}

function isVisibleChatRole(role: string): boolean {
  return role === "user" || role === "assistant" || role === "notification";
}

function encodeProjectSessionCursor(row: {
  activityAt: number;
  createdAt: Date;
  id: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      activityAt: row.activityAt,
      createdAt: Math.floor(row.createdAt.getTime() / 1000),
      id: row.id,
    } satisfies ProjectSessionCursor),
    "utf8",
  ).toString("base64url");
}

function decodeProjectSessionCursor(cursor: string | undefined): ProjectSessionCursor | null {
  if (!cursor) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as Partial<ProjectSessionCursor>;
    if (
      typeof parsed.activityAt === "number" &&
      Number.isFinite(parsed.activityAt) &&
      typeof parsed.createdAt === "number" &&
      Number.isFinite(parsed.createdAt) &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0
    ) {
      return {
        activityAt: parsed.activityAt,
        createdAt: parsed.createdAt,
        id: parsed.id,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/** Who said a message on a chat on a connection's platform: their account
 *  there, as the platform and its own id, and the name the message showed. */
export interface ConnectionSpeaker {
  platform: string;
  accountId: string;
  name: string | null;
}

export class WebChatRepository {
  private readonly backendMessageWrites = new Map<string, Promise<StoredWebchatMessage>>();
  private messageInsertedListeners = new Set<WebchatMessageInsertedListener>();
  private sessionNameChangedListeners = new Set<WebchatSessionNameChangedListener>();

  constructor(
    protected readonly db: DrizzleDb,
    /** The session records the dashboard reads and writes, shared with the
     *  contexts that write them for other platforms. */
    protected readonly records: SessionRecords = new SessionRecords(db, privateChildren),
  ) {}

  /** The ids of the apps installed now, once Rome's app catalog is wired in. */
  private installedApps: (() => readonly string[]) | null = null;

  /**
   * From now on, every list of chats leaves out a chat with an app that is not
   * installed (docs/domains/chats.md#app-chat): the app's main chat and its
   * app chats. They come back when the app does. A chat read by its id is
   * still found, so what reports to it still lands there.
   */
  hideChatsOfUninstalledApps(installed: () => readonly string[]): void {
    this.installedApps = installed;
  }

  /** The apps {@link hideChatsOfUninstalledApps} keeps chats of, or undefined for every chat. */
  protected installedAppIds(): readonly string[] | undefined {
    return this.installedApps ? [...this.installedApps()] : undefined;
  }

  /** The condition {@link hideChatsOfUninstalledApps} puts on a list of chats. */
  protected appInstalledSql(): SQL | undefined {
    const installed = this.installedAppIds();
    if (!installed) return undefined;
    return installed.length === 0
      ? isNull(romeSessions.appId)
      : or(isNull(romeSessions.appId), inArray(romeSessions.appId, installed));
  }

  /**
   * @deprecated Renames the agent of every chat saved under an agent's old
   * bare name, such as `coding`, to its app-prefixed name, such as
   * `coding:coding`. Goes once no instance has a chat saved under an old name.
   */
  deprecatedRenameAgents(newNameOf: Readonly<Record<string, string>>): number {
    return this.db.transaction((tx) => {
      let renamed = 0;
      for (const [oldName, newName] of Object.entries(newNameOf)) {
        renamed += tx
          .update(romeSessions)
          .set({ agentName: newName })
          .where(eq(romeSessions.agentName, oldName))
          .run().changes;
      }
      return renamed;
    });
  }

  /** How many lines a listed session holds, as a column of its row. */
  protected readonly messageCountColumn: SQL<number> = sessionSelectFields.messageCount;
  /** Whether a listed session waits on the guardian, as a column of its row. */
  protected readonly awaitingGuardianColumn: SQL<boolean> = sessionAwaitingGuardian;

  /** A session's open cards, as a JSON array (`sessionOpenCards`). */
  protected readonly openCardsColumn: SQL<string | null> = sessionOpenCards;
  /** A session's cards and their answers, as a JSON array (`sessionInteractions`). */
  protected readonly interactionsColumn: SQL<string | null> = sessionInteractions;
  /** When the session's owner last said something in it, unix seconds, or null. */
  protected readonly ownerSpokeAtColumn: SQL<number | null> = sessionOwnerSpokeAt;

  /** The columns a listed session is read with. */
  protected sessionFields() {
    return { ...sessionSelectFields, messageCount: this.messageCountColumn };
  }

  onMessageInserted(listener: WebchatMessageInsertedListener): () => void {
    this.messageInsertedListeners.add(listener);
    return () => {
      this.messageInsertedListeners.delete(listener);
    };
  }

  private messageUpdatedListeners = new Set<WebchatMessageInsertedListener>();

  /**
   * Told when a stored message's content is rewritten in place, as a provider
   * failure card is when it settles, with the message as it now reads. Not
   * told of new messages.
   */
  onMessageUpdated(listener: WebchatMessageInsertedListener): () => void {
    this.messageUpdatedListeners.add(listener);
    return () => {
      this.messageUpdatedListeners.delete(listener);
    };
  }

  private outputsRecordedListeners = new Set<(sessionId: string) => void>();

  /**
   * Told with a session's id once a trace stretch it stored recorded outputs,
   * after the stretch commits (docs/domains/chats.md#outputs).
   */
  onOutputsRecorded(listener: (sessionId: string) => void): () => void {
    this.outputsRecordedListeners.add(listener);
    return () => {
      this.outputsRecordedListeners.delete(listener);
    };
  }

  protected emitMessageUpdated(message: StoredWebchatMessage): void {
    for (const listener of this.messageUpdatedListeners) listener(message);
  }

  protected emitMessageInserted(message: StoredWebchatMessage): void {
    for (const listener of this.messageInsertedListeners) {
      listener(message);
    }
  }

  private messageReactionListeners = new Set<MessageReactionListener>();

  /** Told when a message's reaction is set, replaced or cleared. */
  onMessageReaction(listener: MessageReactionListener): () => void {
    this.messageReactionListeners.add(listener);
    return () => {
      this.messageReactionListeners.delete(listener);
    };
  }

  protected emitMessageReaction(event: MessageReactionEvent): void {
    for (const listener of this.messageReactionListeners) listener(event);
  }

  /**
   * Sets message `messageId` of chat `sessionId` to react with `reaction`, or
   * clears it with null. Answers false when the chat holds no such message or
   * keeps no reactions. Reactions live in Chats, so this repository keeps none.
   */
  async setMessageReaction(
    _sessionId: string,
    _messageId: string,
    _reaction: string | null,
  ): Promise<boolean> {
    return false;
  }

  /** Told when a session is renamed, from the dashboard or by its channel. */
  onSessionNameChanged(listener: WebchatSessionNameChangedListener): () => void {
    this.sessionNameChangedListeners.add(listener);
    const unsubscribe = this.records.onNameChanged(listener);
    return () => {
      this.sessionNameChangedListeners.delete(listener);
      unsubscribe();
    };
  }

  private emitSessionNameChanged(sessionId: string, name: string): void {
    for (const listener of this.sessionNameChangedListeners) {
      listener({ sessionId, name });
    }
  }

  async createProject(
    name: string,
    projectPath: string,
    options: { id?: string; now?: Date } = {},
  ): Promise<StoredWebchatProject> {
    const now = options.now ?? new Date();
    const rows = await this.db
      .insert(webchatProjects)
      .values({
        id: options.id ?? randomUUID(),
        name,
        path: projectPath,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      .returning();
    if (!rows[0]) throw new Error("Failed to create webchat project");
    return rows[0];
  }

  async ensureProject(
    projectPath: string,
    name: string,
    options: { id?: string; now?: Date } = {},
  ): Promise<StoredWebchatProject> {
    const now = options.now ?? new Date();
    const rows = await this.db
      .insert(webchatProjects)
      .values({
        id: options.id ?? randomUUID(),
        name,
        path: projectPath,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      .onConflictDoUpdate({
        target: webchatProjects.path,
        set: {
          name,
          updatedAt: now,
          archivedAt: null,
        },
      })
      .returning();
    if (!rows[0]) throw new Error("Failed to ensure webchat project");
    return rows[0];
  }

  async getProjectByPath(projectPath: string): Promise<StoredWebchatProject | null> {
    const rows = await this.db
      .select()
      .from(webchatProjects)
      .where(and(eq(webchatProjects.path, projectPath), isNull(webchatProjects.archivedAt)))
      .limit(1);
    return rows[0] ?? null;
  }

  async getProjectRecordByPath(projectPath: string): Promise<StoredWebchatProject | null> {
    const rows = await this.db
      .select()
      .from(webchatProjects)
      .where(eq(webchatProjects.path, projectPath))
      .limit(1);
    return rows[0] ?? null;
  }

  async archiveProjectsByPathPrefix(
    projectPath: string,
    options: { now?: Date } = {},
  ): Promise<string[]> {
    const now = options.now ?? new Date();
    const rows = await this.db
      .update(webchatProjects)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          isNull(webchatProjects.archivedAt),
          sql`(${webchatProjects.path} = ${projectPath} OR ${projectPathChildCondition(webchatProjects.path, projectPath)})`,
        ),
      )
      .returning({ path: webchatProjects.path });
    return rows.map((row) => row.path);
  }

  async unarchiveProjectsByPaths(
    projectPaths: string[],
    options: { now?: Date } = {},
  ): Promise<void> {
    if (projectPaths.length === 0) return;
    const now = options.now ?? new Date();
    await this.db
      .update(webchatProjects)
      .set({ archivedAt: null, updatedAt: now })
      .where(inArray(webchatProjects.path, projectPaths));
  }

  async deleteArchivedProjectsByPathPrefix(projectPath: string): Promise<number> {
    const rows = await this.db
      .delete(webchatProjects)
      .where(
        and(
          sql`(${webchatProjects.path} = ${projectPath} OR ${projectPathChildCondition(webchatProjects.path, projectPath)})`,
          isNotNull(webchatProjects.archivedAt),
        ),
      )
      .returning({ path: webchatProjects.path });
    return rows.length;
  }

  async listSessionRefsByProjectPathPrefix(
    projectPath: string,
  ): Promise<StoredWebchatSessionRef[]> {
    return this.db
      .select({
        agentName: romeSessions.agentName,
        id: romeSessions.id,
        type: romeSessionKind,
        largeModelSelection: romeSessions.largeModelSelection,
        projectPath: romeSessions.projectPath,
      })
      .from(romeSessions)
      .where(projectPathPrefixCondition(projectPath))
      .orderBy(asc(romeSessions.createdAt), asc(romeSessions.id));
  }

  async deleteSessionsByProjectPathPrefix(projectPath: string): Promise<number> {
    // The id read belongs in the same transaction as the deletes it drives.
    // Reading first and awaiting leaves a window where a session created for
    // the project lands after the list is taken: it isn't in the id list, so
    // it survives the delete and is left pointing at a project that no longer
    // exists. `.all()` is the synchronous terminal the better-sqlite3
    // transaction scope requires (the same shape the deletes' `.run()` uses).
    return this.db.transaction((tx) => {
      const sessionIds = tx
        .select({ id: romeSessions.id })
        .from(romeSessions)
        .where(projectPathPrefixCondition(projectPath))
        .orderBy(asc(romeSessions.createdAt), asc(romeSessions.id))
        .all()
        .map((row) => row.id);
      if (sessionIds.length === 0) return 0;

      // Same persistence contract as deleteSession(), but batched for project
      // deletion and all session kinds (top-level chats plus handoff children).
      for (const chunk of chunkArray(sessionIds, SESSION_DELETE_CHUNK_SIZE)) {
        this.deleteSessionRows(tx, chunk);
      }

      return sessionIds.length;
    });
  }

  async listProjects(): Promise<StoredWebchatProject[]> {
    return this.db
      .select()
      .from(webchatProjects)
      .where(isNull(webchatProjects.archivedAt))
      .orderBy(
        sql`CASE WHEN ${webchatProjects.path} = ${DEFAULT_WEBCHAT_PROJECT_NAME} THEN 0 ELSE 1 END`,
        asc(webchatProjects.path),
      );
  }

  async createSession(
    id: string,
    name: string,
    personaId?: string,
    projectName: string = DEFAULT_WEBCHAT_PROJECT_NAME,
    largeModelSelection?: string | null,
    projectPath: string | null = projectName,
    agentName: string | null = null,
    // 'webchat_handoff' mints a handoff sub-conversation that stays out of the
    // sidebar; the default 'webchat' covers every top-level guardian chat.
    type: "webchat" | "webchat_handoff" = "webchat",
    // JSON handback contract for a 'webchat_handoff' session (see schema comment).
    handoffSpec: string | null = null,
    ownership: { ownerKey?: string | null; inheritOwnerFrom?: string } = {},
    // Set only here: a chat's device folder never changes after creation.
    deviceFolder: StoredDeviceFolder | null = null,
    // Who chose largeModelSelection: its owner, or Rome; null when unknown.
    largeModelSelectionBy: ModelSelectionBy | null = "owner",
    // The app a Concierge topic chat is with; set only here, it never changes.
    appId: string | null = null,
  ) {
    const now = new Date();
    if (projectPath?.trim()) {
      await this.ensureProject(projectPath, projectName);
    }

    await this.db.insert(romeSessions).values({
      id,
      ownerKey:
        ownership.ownerKey !== undefined
          ? ownership.ownerKey
          : await this.getSessionOwnerKey(ownership.inheritOwnerFrom),
      name,
      personaId: personaId ?? null,
      projectName,
      projectPath,
      deviceFolder,
      largeModelSelection:
        canonicalModelSelection(largeModelSelection) ?? largeModelSelection ?? null,
      largeModelSelectionBy: largeModelSelection ? largeModelSelectionBy : null,
      agentName,
      type: storedSessionType(type),
      sourceChannel: "webchat",
      sourceThreadId: id,
      sourceThreadName: name,
      sourceThreadType: "private",
      handoffSpec,
      appId,
      createdAt: now,
      activityAt: now,
      lastSeenActivityAt: type === "webchat" ? now : null,
    });
  }

  async ensureRomeSession(input: EnsureRomeSessionInput): Promise<void> {
    await this.records.ensureRomeSession(input);
  }

  async ensureChannelChat(
    input: Parameters<SessionRecords["ensureChannelChat"]>[0],
  ): Promise<{ id: string; agentName: string | null }> {
    return await this.records.ensureChannelChat(input);
  }

  async addConversationMessage(input: {
    sessionId: string;
    role: "user" | "notification";
    content: string;
    platformMessageId: string;
    senderId?: string;
    senderName?: string;
    replyToPlatformMessageId?: string;
    createdAt?: Date;
  }): Promise<{ inserted: boolean }> {
    const createdAt = input.createdAt ?? new Date();
    // The row and the session activity it advances are one fact. Splitting them
    // across two writes lets a failure in between store the message against
    // stale activity, which sorts the conversation by the wrong timestamp.
    return this.db.transaction((tx) => {
      const rows = tx
        .insert(romeAgentMessages)
        .values({
          id: conversationPlatformMessageId(input.sessionId, input.platformMessageId),
          sessionId: input.sessionId,
          turnId: null,
          role: input.role,
          content: input.content,
          platformMessageId: input.platformMessageId,
          senderId: input.senderId ?? null,
          senderName: input.senderName ?? null,
          replyToPlatformMessageId: input.replyToPlatformMessageId ?? null,
          contextInjectedTurnId: null,
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: romeAgentMessages.id })
        .all();
      // A platform message id we already stored is a redelivery, not new
      // activity — leave the session's timestamp where it is.
      if (rows.length === 0) return { inserted: false };
      tx.update(romeSessions)
        .set(advanceSessionActivitySet(createdAt))
        .where(eq(romeSessions.id, input.sessionId))
        .run();
      return { inserted: true };
    });
  }

  /** Move session `sessionId`'s activity up to `at`, never back. */
  advanceSessionActivity(sessionId: string, at: Date): void {
    this.db
      .update(romeSessions)
      .set(advanceSessionActivitySet(at))
      .where(eq(romeSessions.id, sessionId))
      .run();
  }

  async promoteConversationMessageToUser(
    sessionId: string,
    platformMessageId: string,
  ): Promise<void> {
    await this.db
      .update(romeAgentMessages)
      .set({ role: "user" })
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.platformMessageId, platformMessageId),
          eq(romeAgentMessages.role, "notification"),
        ),
      );
  }

  async assignConversationMessageTurn(
    sessionId: string,
    platformMessageId: string,
    turnId: string,
  ): Promise<void> {
    await this.db
      .update(romeAgentMessages)
      .set({ turnId })
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.platformMessageId, platformMessageId),
          eq(romeAgentMessages.role, "user"),
        ),
      );
  }

  /** The id of the conversation a channel address names, by the id
   *  {@link channelChatId} gives it, or null when none exists yet. A webchat
   *  conversation's address is its own id. Only conversation types match. */
  async findChatIdByAddress(channel: string, threadId: string): Promise<string | null> {
    const rows = await this.db
      .select({ id: romeSessions.id })
      .from(romeSessions)
      .where(
        and(
          eq(romeSessions.id, channelChatId(channel, threadId)),
          inArray(romeSessions.type, ["webchat_handoff", "channel"]),
        ),
      )
      .limit(1);
    return rows[0]?.id ?? null;
  }

  async deleteSession(id: string) {
    // One transaction so a crash mid-cascade can't leave orphan messages or
    // feedback rows behind. `webchat_turn_feedback` also cascades via its FK,
    // but we still issue the explicit delete so the contract holds even if a
    // future migration drops the constraint. `await` matters here: on the
    // better-sqlite3 driver `transaction()` is synchronous and `await`
    // resolves on the same tick, but the postgres adapter returns a real
    // Promise — dropping the await would silently turn this into a fire-
    // and-forget delete.
    await this.db.transaction((tx) => this.deleteSessionIn(tx, id));
  }

  /** {@link deleteSession} inside `tx`, so the delete lands with the writes that go with it. */
  deleteSessionIn(tx: DrizzleTx, id: string): void {
    this.deleteSessionRows(tx, [id]);
  }

  /**
   * Delete sessions `ids` and the rows that are theirs alone, inside `tx`.
   * A subclass that keeps more of a session's rows elsewhere deletes them
   * here too, so they go in the same transaction.
   */
  protected deleteSessionRows(tx: DrizzleTx, ids: string[]): void {
    const prompts = systemPromptRefsOf(tx, ids);
    tx.delete(romeAgentTraceBlocks).where(inArray(romeAgentTraceBlocks.sessionId, ids)).run();
    forgetUnusedSystemPrompts(tx, prompts);
    tx.delete(romeAgentMessages).where(inArray(romeAgentMessages.sessionId, ids)).run();
    tx.delete(romeAgentMessagePlatformIds)
      .where(inArray(romeAgentMessagePlatformIds.sessionId, ids))
      .run();
    tx.delete(webchatTurnFeedback).where(inArray(webchatTurnFeedback.sessionId, ids)).run();
    ChatOutputsRepository.deleteIn(tx, ids);
    tx.delete(webchatWorkspaceLayouts).where(inArray(webchatWorkspaceLayouts.sessionId, ids)).run();
    // Kill the chat's public shares too. They're keyed by sessionId and only
    // discoverable via listSharedChatsBySession, so leaving them behind would
    // strand live, unrevokable links once the source chat is gone. Deleting
    // the chat must take its public copies with it.
    const fileLinks = tx
      .select({ id: sharedChats.id, snapshot: sharedChats.snapshot })
      .from(sharedChats)
      .where(and(inArray(sharedChats.sessionId, ids), eq(sharedChats.kind, "file")))
      .all();
    tx.delete(sharedChats).where(inArray(sharedChats.sessionId, ids)).run();
    // A file link's copy is its own: it goes once the delete has committed.
    if (fileLinks.length > 0) setImmediate(() => void this.removeFileLinkCopies(fileLinks));
    tx.delete(romeSessions).where(inArray(romeSessions.id, ids)).run();
  }

  /** Deletes the copies of file links `links`, unless their rows are still there. */
  private async removeFileLinkCopies(links: { id: string; snapshot: string }[]): Promise<void> {
    const kept = new Set(
      (
        await this.db
          .select({ id: sharedChats.id })
          .from(sharedChats)
          .where(
            inArray(
              sharedChats.id,
              links.map((link) => link.id),
            ),
          )
      ).map((row) => row.id),
    );
    for (const link of links) {
      if (!kept.has(link.id)) await removeSharedCopy(link.snapshot);
    }
  }

  async getSessionOwnerKey(sessionId?: string | null): Promise<string | null> {
    if (!sessionId) return null;
    const [row] = await this.db
      .select({ ownerKey: romeSessions.ownerKey })
      .from(romeSessions)
      .where(eq(romeSessions.id, sessionId))
      .limit(1);
    return row?.ownerKey ?? null;
  }

  /**
   * Attributes a person-created fork and its opening input without changing
   * agent context. A fork of a Concierge or task chat keeps that chat's owner.
   */
  async attributePersonFork(sessionId: string, turnId: string, actor: SessionActor | undefined) {
    await this.db.transaction((tx) => {
      tx.update(romeSessions)
        .set({ ownerKey: sessionOwnerKey(actor) })
        .where(
          and(
            eq(romeSessions.id, sessionId),
            sql`coalesce(${romeSessions.triggerKind}, '') <> ${PRIVATE_CHILD_TRIGGER_KIND}`,
          ),
        )
        .run();
      tx.update(romeAgentMessages)
        .set({ actor: actor ?? null })
        .where(
          and(
            eq(romeAgentMessages.sessionId, sessionId),
            eq(romeAgentMessages.turnId, turnId),
            eq(romeAgentMessages.role, "user"),
          ),
        )
        .run();
    });
  }

  /**
   * The state a listed chat carries beside its stored row, for chat `id`
   * alone: whether its latest turn failed and whether it waits on the
   * guardian, read as {@link listSessions} reads them. Null when no chat has
   * that id.
   */
  async listedStateOf(
    id: string,
  ): Promise<{ lastTurnFailed: boolean; awaitingGuardian: boolean } | null> {
    const [row] = await this.db
      .select({
        lastTurnFailed: sessionLastTurnFailed,
        awaitingGuardian: this.awaitingGuardianColumn,
      })
      .from(romeSessions)
      .where(eq(romeSessions.id, id));
    return row ?? null;
  }

  /**
   * Which of `sessionIds` wait on the guardian, by the same rule as the
   * `awaitingGuardian` of a listed chat: a card after the last prompt, or a
   * pending approval in the chat, unless its task ended. Ids that name no
   * chat are left out.
   */
  async awaitingGuardianOf(sessionIds: readonly string[]): Promise<Set<string>> {
    if (sessionIds.length === 0) return new Set();
    const rows = await this.db
      .select({ id: romeSessions.id, awaiting: this.awaitingGuardianColumn })
      .from(romeSessions)
      .where(inArray(romeSessions.id, [...sessionIds]));
    return new Set(rows.filter((row) => row.awaiting).map((row) => row.id));
  }

  /**
   * When each of `sessionIds` that waits on the guardian began its newest
   * wait, epoch milliseconds: its newest open card or newest pending
   * approval. Sessions that wait on nothing, or name no chat, are left out.
   */
  async awaitingGuardianSince(sessionIds: readonly string[]): Promise<Map<string, number>> {
    // The same chats as `awaitingGuardian`: one whose task ended waits on no one.
    const [waits, awaiting] = await Promise.all([
      this.openWaitsOf(sessionIds),
      this.awaitingGuardianOf(sessionIds),
    ]);
    const since = new Map<string, number>();
    for (const [id, items] of waits) {
      if (awaiting.has(id)) since.set(id, Math.max(...items.map((item) => item.since)));
    }
    return since;
  }

  /**
   * What each of `sessionIds` waits on the guardian for, by the same rule as
   * `awaitingGuardianOf`: every card after its last prompt and every pending
   * approval in it, oldest first. Sessions that wait on nothing, or name no
   * chat, are left out.
   */
  async openWaitsOf(sessionIds: readonly string[]): Promise<Map<string, OpenWaitItem[]>> {
    if (sessionIds.length === 0) return new Map();
    const ids = [...sessionIds];
    const cards = await this.db
      .select({ id: romeSessions.id, cards: this.openCardsColumn })
      .from(romeSessions)
      .where(inArray(romeSessions.id, ids));
    // The pending approvals are read once for all the chats, as
    // `sessionAwaitingGuardian` does, rather than once per chat: the
    // approvals table keeps every resolved row and has no index to find a
    // chat's.
    const threadId = sql<
      string | null
    >`json_extract(${approvals.payload}, '$.channelContext.threadId')`;
    const pending = await this.db
      .select({
        chatId: threadId,
        id: approvals.id,
        since: sql<number>`cast(${approvals.createdAt} as integer)`,
      })
      .from(approvals)
      .where(and(eq(approvals.status, "pending"), inArray(threadId, ids)));
    const open = new Map<string, OpenWaitItem[]>();
    const add = (chatId: string, item: OpenWaitItem) =>
      open.set(chatId, [...(open.get(chatId) ?? []), item]);
    for (const row of cards) {
      for (const card of parseOpenCards(row.cards)) add(row.id, card);
    }
    for (const row of pending) {
      if (!row.chatId) continue;
      add(row.chatId, { kind: "approval", id: row.id, since: Number(row.since) * 1000 });
    }
    for (const items of open.values()) items.sort((a, b) => a.since - b.since);
    return open;
  }

  /**
   * The cards each of `sessionIds` asked, with the answer each got, if any,
   * and every approval asked in it whatever became of it: what the task cards
   * of a Concierge chat show. One read of each kind for all of them.
   */
  async taskCardsOf(sessionIds: readonly string[]): Promise<Map<string, TaskChatCards>> {
    const out = new Map<string, TaskChatCards>();
    if (sessionIds.length === 0) return out;
    const ids = [...new Set(sessionIds)];
    for (const id of ids) out.set(id, { questions: [], approvals: [] });
    const rows = await this.db
      .select({ id: romeSessions.id, parts: this.interactionsColumn })
      .from(romeSessions)
      .where(inArray(romeSessions.id, ids));
    for (const row of rows) {
      const chat = out.get(row.id) as TaskChatCards;
      chat.questions = questionsOf(row.parts);
    }
    const threadId = sql<
      string | null
    >`json_extract(${approvals.payload}, '$.channelContext.threadId')`;
    const asked = await this.db
      .select({
        chatId: threadId,
        id: approvals.id,
        status: approvals.status,
        executionState: approvals.executionState,
        resolvedBy: approvals.resolvedBy,
        description: approvals.description,
        payload: approvals.payload,
        since: sql<number>`cast(${approvals.createdAt} as integer)`,
      })
      .from(approvals)
      .where(inArray(threadId, ids));
    for (const row of asked) {
      if (!row.chatId) continue;
      out.get(row.chatId)?.approvals.push({
        id: row.id,
        status: row.status,
        executionState: row.executionState,
        resolvedBy: row.resolvedBy,
        description: row.description,
        payload: row.payload,
        since: Number(row.since) * 1000,
      });
    }
    return out;
  }

  /** When the session's owner last said something in it, epoch milliseconds, or null. */
  async ownerSpokeAt(sessionId: string): Promise<number | null> {
    const [row] = await this.db
      .select({ at: this.ownerSpokeAtColumn })
      .from(romeSessions)
      .where(eq(romeSessions.id, sessionId));
    return row?.at == null ? null : Number(row.at) * 1000;
  }

  /**
   * The chats on connections a Concierge session ran in, not archived, the
   * latest activity first: what a Concierge chat list may show of them
   * (docs/domains/chats.md#chat-on-a-connection). A row no Concierge session
   * ran in, such as the row of a channel a platform thread's row was made
   * under, is not one. Which Concierge answers each now is the caller's to ask.
   * With `id`, only that chat, when it is one.
   */
  async listConciergeConnectionChats(options: { id?: string } = {}) {
    const { messageCount: _count, ...fields } = sessionSelectFields;
    return this.db
      .select({
        ...fields,
        type: romeSessions.type,
        sourceChannel: romeSessions.sourceChannel,
        sourceThreadId: romeSessions.sourceThreadId,
        sourceThreadName: romeSessions.sourceThreadName,
        sourceThreadType: romeSessions.sourceThreadType,
        parentSessionId: romeSessions.parentSessionId,
      })
      .from(romeSessions)
      .where(
        and(
          options.id === undefined ? undefined : eq(romeSessions.id, options.id),
          isChannelConversation,
          isNull(romeSessions.archivedAt),
          isNotNull(romeSessions.sourceChannel),
          isNotNull(romeSessions.sourceThreadId),
          sql`exists (select 1 from ${sessions} where ${sessions.chatId} = ${romeSessions.id} and ${sessions.agentName} in (${CONCIERGE_AGENT_ID}, 'concierge'))`,
        ),
      )
      .orderBy(desc(romeSessions.activityAt), desc(romeSessions.createdAt), desc(romeSessions.id));
  }

  /** Omit ownerKey to list all owners. NULL matches none, and the guardian includes NULL-owned sessions. */
  /** `visibleTo` keeps only the chats a list shows that owner. */
  async listSessions(
    status: "active" | "archived" | "all" = "active",
    ownerKey?: string | null,
    visibleToOwner?: string | null,
  ) {
    // Only top-level guardian chats. Handoff child sessions are reached through
    // their parent's handoff card, not the sidebar. `status` filters on the
    // reversible archive flag: "active" (default, preserves prior behavior)
    // shows only un-archived chats, "archived" only archived, "all" both.
    const archivePredicate =
      status === "active"
        ? isNull(romeSessions.archivedAt)
        : status === "archived"
          ? isNotNull(romeSessions.archivedAt)
          : undefined;
    return this.db
      .select({
        ...this.sessionFields(),
        lastTurnFailed: sessionLastTurnFailed,
        awaitingGuardian: this.awaitingGuardianColumn,
      })
      .from(romeSessions)
      .where(
        and(
          visibleTo(visibleToOwner),
          isWebchatChat,
          this.appInstalledSql(),
          archivePredicate,
          ownerKey === undefined
            ? undefined
            : ownerKey === null
              ? sql`0`
              : ownerKey === "guardian"
                ? or(eq(romeSessions.ownerKey, ownerKey), isNull(romeSessions.ownerKey))
                : eq(romeSessions.ownerKey, ownerKey),
        ),
      )
      .orderBy(desc(romeSessions.activityAt), desc(romeSessions.createdAt), desc(romeSessions.id));
  }

  /**
   * Searches the guardian-visible transcript (user + assistant messages) of
   * top-level webchat sessions. Matching is case-insensitive and every
   * whitespace-separated term of `query` must occur in the same message's
   * text. Returns at most one match per session — its most recent matching
   * message — ordered by message recency, capped at `sessionLimit` sessions.
   */
  /** `visibleTo` keeps only the chats a list shows that owner, before the limit.
   *  These tables find lines only, so `nameLimit` adds no chat here. */
  async searchSessionMessages(
    query: string,
    options: { sessionLimit?: number; nameLimit?: number; visibleTo?: string | null } = {},
  ) {
    return this.searchSessionRows(query, options, ["user", "assistant", "notification"]);
  }

  /** {@link searchSessionMessages} over the sessions' own rows of `roles`. */
  protected async searchSessionRows(
    query: string,
    options: { sessionLimit?: number; visibleTo?: string | null },
    roles: readonly ("user" | "assistant" | "notification")[],
  ) {
    const sessionLimit = Math.max(1, options.sessionLimit ?? 20);
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];

    // Cheap SQL prefilter over the raw JSON content; buildTranscriptSnippet
    // re-checks against extracted text so JSON structure can't match.
    const likePredicates = terms.map(
      (term) =>
        sql`lower(${romeAgentMessages.content}) LIKE ${`%${escapeSqlLikePattern(term)}%`} ESCAPE ${SQL_LIKE_ESCAPE}`,
    );
    const rows = await this.db
      .select({ message: webchatMessageSelectFields, session: this.sessionFields() })
      .from(romeAgentMessages)
      .innerJoin(romeSessions, eq(romeAgentMessages.sessionId, romeSessions.id))
      .where(
        and(
          isWebchatChat,
          visibleTo(options.visibleTo),
          this.appInstalledSql(),
          inArray(romeAgentMessages.role, [...roles]),
          ...likePredicates,
        ),
      )
      .orderBy(desc(romeAgentMessages.createdAt), desc(romeAgentMessages.id))
      .limit(SEARCH_MESSAGE_SCAN_LIMIT);

    const matches: {
      session: (typeof rows)[number]["session"];
      message: {
        id: string;
        role: "user" | "assistant" | "notification";
        createdAt: Date;
        snippet: string;
        matched: "line" | "name";
      };
    }[] = [];
    const seenSessions = new Set<string>();
    for (const row of rows) {
      if (seenSessions.has(row.session.id)) continue;
      const text = extractTranscriptText(row.message.content);
      if (!text) continue;
      const snippet = buildTranscriptSnippet(text, terms);
      if (!snippet) continue;
      seenSessions.add(row.session.id);
      matches.push({
        session: row.session,
        message: {
          id: row.message.id,
          role: row.message.role as "user" | "assistant" | "notification",
          createdAt: row.message.createdAt,
          snippet,
          matched: "line",
        },
      });
      if (matches.length >= sessionLimit) break;
    }
    return matches;
  }

  async archiveSession(id: string, options: { now?: Date } = {}) {
    await this.db.transaction((tx) => this.archiveSessionIn(tx, id, options.now));
  }

  /** {@link archiveSession} inside `tx`, so the archive lands with the writes that go with it. */
  archiveSessionIn(tx: DrizzleTx, id: string, now = new Date()): void {
    // Scoped to top-level webchat rows: no other session type ever carries the
    // archive flag, so the type guard lives in the WHERE.
    tx.update(romeSessions)
      .set({ archivedAt: now })
      .where(and(eq(romeSessions.id, id), isWebchatChat))
      .run();
  }

  async unarchiveSession(id: string, _options: { now?: Date } = {}) {
    await this.db
      .update(romeSessions)
      .set({ archivedAt: null })
      .where(and(eq(romeSessions.id, id), isWebchatChat));
  }

  async pinSession(id: string, options: { now?: Date } = {}) {
    const now = options.now ?? new Date();
    await this.db
      .update(romeSessions)
      .set({ pinnedAt: now })
      .where(and(eq(romeSessions.id, id), isWebchatChat));
  }

  async unpinSession(id: string) {
    await this.db
      .update(romeSessions)
      .set({ pinnedAt: null })
      .where(and(eq(romeSessions.id, id), isWebchatChat));
  }

  /**
   * Pins or unpins a chat on a connection, whose row is a channel's rather
   * than a dashboard chat's (docs/domains/chats.md#chat-on-a-connection). The
   * caller checks that it is one.
   */
  async setConnectionChatPinned(id: string, pinned: boolean, options: { now?: Date } = {}) {
    await this.db
      .update(romeSessions)
      .set({ pinnedAt: pinned ? (options.now ?? new Date()) : null })
      .where(and(eq(romeSessions.id, id), isChannelConversation));
  }

  /**
   * Stores new pin times for chats already pinned, dashboard chats and chats
   * on connections alike, together. One unpinned meanwhile stays unpinned.
   */
  async setPinTimes(pins: readonly { id: string; pinnedAt: number }[]): Promise<void> {
    await this.db.transaction((tx) => {
      for (const { id, pinnedAt } of pins) {
        tx.update(romeSessions)
          .set({ pinnedAt: new Date(pinnedAt) })
          .where(and(eq(romeSessions.id, id), isNotNull(romeSessions.pinnedAt)))
          .run();
      }
    });
  }

  async listProjectPaths() {
    const rows = await this.listProjects();
    return rows.map((row) => row.path);
  }

  async listSessionsByProjectPath(
    projectPath: string,
    options: { cursor?: string; limit?: number; visibleTo?: string | null } = {},
  ) {
    const limit = Math.max(1, options.limit ?? 50);
    const cursor = decodeProjectSessionCursor(options.cursor);
    const cursorPredicate = cursor
      ? sql`(
          ${sessionActivityAt} < ${cursor.activityAt}
          OR (
            ${sessionActivityAt} = ${cursor.activityAt}
            AND (
              ${romeSessions.createdAt} < ${cursor.createdAt}
              OR (
                ${romeSessions.createdAt} = ${cursor.createdAt}
                AND ${romeSessions.id} < ${cursor.id}
              )
            )
          )
        )`
      : undefined;
    const visible = and(visibleTo(options.visibleTo), this.appInstalledSql());
    const predicates = [
      eq(romeSessions.projectPath, projectPath),
      isWebchatChat,
      visible,
      cursorPredicate,
    ];

    const rows = await this.db
      .select(this.sessionFields())
      .from(romeSessions)
      .where(and(...predicates))
      .orderBy(desc(romeSessions.activityAt), desc(romeSessions.createdAt), desc(romeSessions.id))
      .limit(limit + 1);

    const sessions = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit && sessions.length > 0
        ? encodeProjectSessionCursor(sessions[sessions.length - 1])
        : null;
    const countRows = await this.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(romeSessions)
      .where(and(eq(romeSessions.projectPath, projectPath), isWebchatChat, visible));

    return {
      nextCursor,
      sessions,
      total: countRows[0]?.count ?? 0,
    };
  }

  async listSessionsPage(
    options: { cursor?: string; limit?: number; visibleTo?: string | null } = {},
  ) {
    const limit = Math.max(1, options.limit ?? 50);
    const cursor = decodeProjectSessionCursor(options.cursor);
    const cursorPredicate = cursor
      ? sql`(
          ${sessionActivityAt} < ${cursor.activityAt}
          OR (
            ${sessionActivityAt} = ${cursor.activityAt}
            AND (
              ${romeSessions.createdAt} < ${cursor.createdAt}
              OR (
                ${romeSessions.createdAt} = ${cursor.createdAt}
                AND ${romeSessions.id} < ${cursor.id}
              )
            )
          )
        )`
      : undefined;
    const visible = and(visibleTo(options.visibleTo), this.appInstalledSql());
    const predicates = [isWebchatChat, visible, cursorPredicate];

    const rows = await this.db
      .select(this.sessionFields())
      .from(romeSessions)
      .where(and(...predicates))
      .orderBy(desc(romeSessions.activityAt), desc(romeSessions.createdAt), desc(romeSessions.id))
      .limit(limit + 1);

    const sessions = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit && sessions.length > 0
        ? encodeProjectSessionCursor(sessions[sessions.length - 1])
        : null;
    const countRows = await this.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(romeSessions)
      .where(and(isWebchatChat, visible));

    return {
      nextCursor,
      sessions,
      total: countRows[0]?.count ?? 0,
    };
  }

  async getSession(id: string) {
    return await this.records.getSession(id);
  }

  /**
   * The chat an agent session is in, by the session's id: the one its stored
   * row names, while that chat still exists. A deleted chat leaves its id on
   * the row, and recording under that id would recreate it.
   */
  async chatOfSession(sessionId: string) {
    return this.boundChat(sessionId);
  }

  /** The chat an agent session is in, read at once. */
  boundChat(sessionId: string) {
    const row = this.db
      .select({ chat: romeSessions })
      .from(sessions)
      .innerJoin(romeSessions, eq(romeSessions.id, sessions.chatId))
      .where(eq(sessions.id, sessionId))
      .get();
    return row ? withSessionKind(row.chat) : null;
  }

  /** The channel that opened chat `chatId`, or null for a chat no channel opened. */
  channelOfChat(chatId: string): string | null {
    return (
      this.db
        .select({ channel: romeSessions.sourceChannel })
        .from(romeSessions)
        .where(eq(romeSessions.id, chatId))
        .get()?.channel ?? null
    );
  }

  /** The continuity key an agent session's stored row holds, or null when no row has the id or it holds none. */
  async continuityKeyOfSession(sessionId: string): Promise<string | null> {
    const rows = await this.db
      .select({ key: sessions.channelThreadKey })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    return rows[0]?.key ?? null;
  }

  recordSessionInChat(
    sessionId: string,
    chatId: string,
    options: { replace?: boolean } = {},
  ): Promise<string | null> {
    return this.records.recordSessionInChat(sessionId, chatId, options);
  }

  async markSessionRead(id: string) {
    const rows = await this.db
      .update(romeSessions)
      .set({ lastSeenActivityAt: sql`${romeSessions.activityAt}` })
      .where(eq(romeSessions.id, id))
      .returning();
    return rows[0] ?? null;
  }

  /**
   * How many agent messages the chat got since it was last read, counting at
   * most `cap`. A chat with no read mark has none. `created_at` has one-second
   * precision, so a message in the same second as the read mark counts as read.
   */
  async countUnreadAgentMessages(id: string, cap: number): Promise<number> {
    const rows = await this.db.all<{ count: number }>(sql`
      select count(*) as "count" from (
        select 1 from ${romeAgentMessages}
        join ${romeSessions} on ${romeSessions.id} = ${romeAgentMessages.sessionId}
        where ${romeAgentMessages.sessionId} = ${id}
          and ${romeAgentMessages.role} = 'assistant'
          and ${romeSessions.lastSeenActivityAt} is not null
          and ${romeAgentMessages.createdAt} > ${romeSessions.lastSeenActivityAt}
        limit ${cap}
      )`);
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * What was unread when the guardian opened the chat: how many messages,
   * at most `cap`, and the oldest one's id, where this store knows it.
   */
  async unreadAtOpen(id: string, cap: number): Promise<{ count: number; firstId: string | null }> {
    return { count: await this.countUnreadAgentMessages(id, cap), firstId: null };
  }

  /**
   * A branch whose first answer completed on its own model thread stops
   * being special: it becomes an ordinary chat, listed and managed like any
   * other. It takes its own address in place of the parent's it copied, and
   * the unread clock starts; lineage stays in `parent_session_id` and the
   * trigger columns. Guarded on the current type so a double call, or a call
   * racing a delete, is a no-op.
   */
  async promoteForkToChat(id: string): Promise<void> {
    await this.db
      .update(romeSessions)
      .set({
        type: storedSessionType("webchat"),
        // A fork carries its parent's address. As a chat it answers at its own.
        sourceChannel: "webchat",
        sourceThreadId: sql`${romeSessions.id}`,
        lastSeenActivityAt: sql`${romeSessions.activityAt}`,
      })
      .where(and(eq(romeSessions.id, id), eq(romeSessions.type, "fork")));
  }

  /** Marks why a chat exists. Read by the sessions explorer and the chat list. */
  async setSessionTrigger(
    id: string,
    trigger: { triggerKind: string; triggerName: string | null },
  ): Promise<void> {
    await this.db
      .update(romeSessions)
      .set({ triggerKind: trigger.triggerKind, triggerName: trigger.triggerName })
      .where(eq(romeSessions.id, id));
  }

  /** The device the guardian asked from when this task chat was last handed work, or null. */
  async askingDeviceOf(id: string): Promise<string | null> {
    const row = await this.db
      .select({ askingDeviceId: romeSessions.askingDeviceId })
      .from(romeSessions)
      .where(eq(romeSessions.id, id))
      .get();
    return row?.askingDeviceId ?? null;
  }

  /**
   * Replaces a topic chat's working folders; an empty list stores none. With
   * `ifCurrent`, only while the stored list is still that one, as it was
   * read: the check and the write are one statement, so a change made in
   * between is never overwritten. Answers whether it wrote.
   */
  async setWorkingFolders(
    id: string,
    folders: readonly WorkingFolder[],
    ifCurrent?: readonly WorkingFolder[],
  ): Promise<boolean> {
    const current =
      ifCurrent === undefined
        ? undefined
        : ifCurrent.length === 0
          ? isNull(romeSessions.workingFolders)
          : // Stored as JSON.stringify writes it, and a list read back
            // stringifies to the same text.
            sql`${romeSessions.workingFolders} = ${JSON.stringify(ifCurrent)}`;
    const rows = await this.db
      .update(romeSessions)
      .set({ workingFolders: folders.length > 0 ? [...folders] : null })
      .where(and(eq(romeSessions.id, id), current))
      .returning({ id: romeSessions.id });
    return rows.length > 0;
  }

  /** Keeps the device a task chat's live reads ask; null asks none in particular. */
  async setAskingDevice(id: string, deviceId: string | null): Promise<void> {
    await this.db
      .update(romeSessions)
      .set({ askingDeviceId: deviceId })
      .where(eq(romeSessions.id, id));
  }

  /**
   * Writes a chat's working folders and instructions together, in one
   * conditional update: only while each field given in `ifCurrent` is still
   * stored as it says, so a save that would overwrite a change made meanwhile
   * writes neither. Answers whether it wrote.
   */
  async setChatSettings(
    id: string,
    next: { workingFolders?: readonly WorkingFolder[]; instructions?: ChatInstructions },
    ifCurrent: { workingFolders?: readonly WorkingFolder[]; instructions?: ChatInstructions },
  ): Promise<boolean> {
    const emptyInstructions = (value: ChatInstructions) =>
      !value.notes && value.decisions.length === 0;
    const set: {
      workingFolders?: WorkingFolder[] | null;
      chatInstructions?: ChatInstructions | null;
    } = {};
    if (next.workingFolders !== undefined) {
      set.workingFolders = next.workingFolders.length > 0 ? [...next.workingFolders] : null;
    }
    if (next.instructions !== undefined) {
      set.chatInstructions = emptyInstructions(next.instructions) ? null : next.instructions;
    }
    if (Object.keys(set).length === 0) return true;
    const folders = ifCurrent.workingFolders;
    const instructions = ifCurrent.instructions;
    const rows = await this.db
      .update(romeSessions)
      .set(set)
      .where(
        and(
          eq(romeSessions.id, id),
          folders === undefined
            ? undefined
            : folders.length === 0
              ? isNull(romeSessions.workingFolders)
              : sql`${romeSessions.workingFolders} = ${JSON.stringify(folders)}`,
          instructions === undefined
            ? undefined
            : emptyInstructions(instructions)
              ? isNull(romeSessions.chatInstructions)
              : sql`${romeSessions.chatInstructions} = ${JSON.stringify(instructions)}`,
        ),
      )
      .returning({ id: romeSessions.id });
    return rows.length > 0;
  }

  async updateSessionName(id: string, name: string) {
    if (await this.renameSession(id, name)) this.emitSessionNameChanged(id, name);
  }

  async updateSessionNameIfCurrent(id: string, currentName: string, name: string) {
    const renamed = await this.renameSession(id, name, currentName);
    if (renamed) this.emitSessionNameChanged(id, name);
    return renamed;
  }

  /**
   * Name session `id` `name`, when it is named `currentName` if that is
   * given. A subclass that keeps the name elsewhere too renames it here.
   * Returns whether the session was renamed.
   */
  protected async renameSession(id: string, name: string, currentName?: string): Promise<boolean> {
    const rows = await this.db
      .update(romeSessions)
      .set({ name })
      .where(
        and(
          eq(romeSessions.id, id),
          currentName === undefined ? undefined : eq(romeSessions.name, currentName),
        ),
      )
      .returning({ id: romeSessions.id });
    return rows.length > 0;
  }

  async updateSessionProject(
    id: string,
    projectName: string,
    projectPath: string | null = projectName,
  ) {
    if (projectPath?.trim()) {
      await this.ensureProject(projectPath, projectName);
    }

    await this.db
      .update(romeSessions)
      .set({ projectName, projectPath })
      .where(eq(romeSessions.id, id));
  }

  /**
   * Stores the chat's model, with who chose it: its owner, or Rome. `kept` is
   * Rome's choice that a change of the default does not move: the chat stays
   * on that model's provider (docs/domains/agents.md#pinned-chat).
   */
  async updateSessionLargeModelSelection(
    id: string,
    largeModelSelection: string | null,
    by: ModelSelectionBy,
  ) {
    await this.db
      .update(romeSessions)
      .set({
        largeModelSelection: canonicalModelSelection(largeModelSelection) ?? largeModelSelection,
        largeModelSelectionBy: largeModelSelection ? by : null,
      })
      .where(eq(romeSessions.id, id));
  }

  /**
   * The top-level dashboard chats that follow the default provider and have
   * said something: no model stored, or one Rome chose. A change of the
   * default moves them, unless the guardian keeps them where they are.
   */
  async followingChats(): Promise<Array<{ id: string; largeModelSelection: string | null }>> {
    return await this.db
      .select({ id: romeSessions.id, largeModelSelection: romeSessions.largeModelSelection })
      .from(romeSessions)
      .where(
        and(
          isWebchatChat,
          isNull(romeSessions.parentSessionId),
          or(
            isNull(romeSessions.largeModelSelection),
            eq(romeSessions.largeModelSelectionBy, "auto"),
          ),
          // Qualified by hand: inside the subquery an interpolated column
          // renders unqualified and would name the message's own id.
          sql`exists (select 1 from ${romeAgentMessages} m where m.session_id = "rome_sessions"."id")`,
        ),
      );
  }

  /**
   * The chats among `ids` that exist, with the model each stored and who
   * chose it, in one read.
   */
  async modelSelectionsOf(ids: readonly string[]): Promise<
    Map<
      string,
      {
        agentName: string | null;
        largeModelSelection: string | null;
        largeModelSelectionBy: ModelSelectionBy | null;
      }
    >
  > {
    const out = new Map<
      string,
      {
        agentName: string | null;
        largeModelSelection: string | null;
        largeModelSelectionBy: ModelSelectionBy | null;
      }
    >();
    if (ids.length === 0) return out;
    const rows = await this.db
      .select({
        id: romeSessions.id,
        agentName: romeSessions.agentName,
        largeModelSelection: romeSessions.largeModelSelection,
        largeModelSelectionBy: romeSessions.largeModelSelectionBy,
      })
      .from(romeSessions)
      .where(inArray(romeSessions.id, [...new Set(ids)]));
    for (const { id, ...row } of rows) out.set(id, row);
    return out;
  }

  /**
   * The kept chats: a change of the default that moves existing chats lets
   * them follow it again.
   */
  async keptChats(): Promise<string[]> {
    const rows = await this.db
      .select({ id: romeSessions.id })
      .from(romeSessions)
      .where(eq(romeSessions.largeModelSelectionBy, "kept"));
    return rows.map((row) => row.id);
  }

  /**
   * Lets every kept chat follow the default again, from its next run. Returns
   * the chats it released.
   */
  async releaseKeptChats(): Promise<
    Array<{ id: string; agentName: string | null; largeModelSelection: string | null }>
  > {
    return await this.db
      .update(romeSessions)
      .set({ largeModelSelectionBy: "auto" })
      .where(eq(romeSessions.largeModelSelectionBy, "kept"))
      .returning({
        id: romeSessions.id,
        agentName: romeSessions.agentName,
        largeModelSelection: romeSessions.largeModelSelection,
      });
  }

  /** The effort a message to the chat runs at when it names none; null takes the dashboard's. */
  async updateSessionReasoningEffort(id: string, reasoningEffort: string | null) {
    await this.db.update(romeSessions).set({ reasoningEffort }).where(eq(romeSessions.id, id));
  }

  async getMessageCount(sessionId: string) {
    const rows = await this.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.sessionId, sessionId));
    return rows[0]?.count ?? 0;
  }

  /**
   * Record a dashboard input. `saidBy` records the sending agent account or
   * tagged automation source, independently of the accountable actor.
   */
  async recordUserInput(
    id: string,
    sessionId: string,
    content: string,
    actor?: SessionActor,
    saidBy?: Account,
    _replyTo?: string,
  ): Promise<boolean> {
    return this.db.transaction((tx) => {
      const createdAt = new Date();
      const inserted = tx
        .insert(romeAgentMessages)
        .values({
          id,
          sessionId,
          content,
          role: "user",
          inputState: "queued",
          actor: actor ?? null,
          senderId: saidBy?.id ?? null,
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: romeAgentMessages.id })
        .all();
      if (inserted.length)
        tx.update(romeSessions)
          .set(advanceSessionActivitySet(createdAt))
          .where(eq(romeSessions.id, sessionId))
          .run();
      return inserted.length > 0;
    });
  }

  async recoverInterruptedInputs(): Promise<void> {
    // A process crash can occur between the durable dispatch marker and the
    // provider acknowledgement. Preserve the message without replaying it.
    await this.db
      .update(romeAgentMessages)
      .set({ inputState: "unknown" })
      .where(inArray(romeAgentMessages.inputState, ["queued", "submitted", "accepted"]));
  }

  /**
   * End the turns a stopped Rome process left open. A crash writes no
   * `turn_end`, so the turn would look unfinished forever. Each trace started
   * within `windowMs` of the newest trace whose last `turn_start` has no later
   * `turn_end` gets an `error` block and a `turn_end` with status `error`.
   * Before them, each `subagent_start` in that turn with no `subagent_result`
   * gets a `subagent_result` with status `failed` and the same error, since no
   * process is left to finish that subagent.
   * Counting from the newest trace, not from now, keeps the stopped process's
   * turns in range however long Rome was down. Older traces stay as they are.
   * Returns only the turns ended by this call, never historical restart notices.
   */
  async endInterruptedTurns(windowMs: number): Promise<InterruptedTurn[]> {
    const newest = await this.db
      .select({ createdAt: sql<number | null>`max(${romeAgentMessages.createdAt})` })
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.role, "trace"))
      .get();
    if (newest?.createdAt == null) return [];
    // `created_at` is stored in seconds.
    const since = new Date(newest.createdAt * 1000 - windowMs);
    const blockSeq = (type: string) => sql<number | null>`(
      select max(b."seq") from "rome_agent_trace_blocks" b
      where b."message_id" = ${romeAgentMessages.id}
        and json_extract(b."content", '$.type') = ${type}
    )`;
    const traces = await this.db
      .select({
        agentName: romeSessions.agentName,
        id: romeAgentMessages.id,
        sessionId: romeAgentMessages.sessionId,
        turnId: romeAgentMessages.turnId,
        lastStart: blockSeq("turn_start"),
        lastEnd: blockSeq("turn_end"),
        lastSeq: sql<number>`(
          select max(b."seq") from "rome_agent_trace_blocks" b
          where b."message_id" = ${romeAgentMessages.id}
        )`,
      })
      .from(romeAgentMessages)
      .leftJoin(romeSessions, eq(romeSessions.id, romeAgentMessages.sessionId))
      .where(and(eq(romeAgentMessages.role, "trace"), gte(romeAgentMessages.createdAt, since)));

    const ended: InterruptedTurn[] = [];
    for (const trace of traces) {
      if (trace.lastStart === null || (trace.lastEnd !== null && trace.lastEnd > trace.lastStart)) {
        continue;
      }
      const start = await this.db
        .select({ content: romeAgentTraceBlocks.content })
        .from(romeAgentTraceBlocks)
        .where(
          and(
            eq(romeAgentTraceBlocks.messageId, trace.id),
            eq(romeAgentTraceBlocks.seq, trace.lastStart),
          ),
        )
        .get();
      const turnStart = start
        ? (JSON.parse(start.content) as {
            turnId?: string;
            agent?: string;
            sessionId?: string;
            userPrompt?: string;
          })
        : {};
      const agent = turnStart.agent ? { agent: turnStart.agent } : {};
      const delegations = await this.db
        .select({ content: romeAgentTraceBlocks.content })
        .from(romeAgentTraceBlocks)
        .where(
          and(
            eq(romeAgentTraceBlocks.messageId, trace.id),
            gt(romeAgentTraceBlocks.seq, trace.lastStart),
            inArray(sql`json_extract(${romeAgentTraceBlocks.content}, '$.type')`, [
              "subagent_start",
              "subagent_result",
            ]),
          ),
        )
        .orderBy(asc(romeAgentTraceBlocks.seq));
      const running = new Map<string, TraceSubagentStartEvent>();
      for (const row of delegations) {
        const block = JSON.parse(row.content) as TraceSubagentStartEvent | TraceSubagentResultEvent;
        if (block.type === "subagent_start") running.set(block.toolUseId, block);
        else running.delete(block.toolUseId);
      }
      // No `endedAt`: the subagent's real end is unknown, and now would count the downtime.
      const subagentEnds: TraceSubagentResultEvent[] = [...running.values()].map((call) => ({
        type: "subagent_result",
        toolUseId: call.toolUseId,
        agentName: call.agentName,
        sessionId: call.sessionId,
        turnId: call.turnId,
        status: "failed",
        error: { message: INTERRUPTED_TURN_ERROR },
        ...(call.agent ? { agent: call.agent } : {}),
      }));
      await this.appendTraceBlocks({
        messageId: trace.id,
        sessionId: trace.sessionId,
        turnId: trace.turnId,
        startSeq: trace.lastSeq + 1,
        blocks: [
          ...subagentEnds,
          { type: "error", error: INTERRUPTED_TURN_ERROR, ...agent },
          {
            type: "turn_end",
            turnId: turnStart.turnId ?? trace.turnId,
            status: "error",
            // The turn's real duration is unknown; elapsed time would count the downtime.
            durationMs: 0,
            ...agent,
          },
        ],
      });
      ended.push({
        agentName: trace.agentName ?? turnStart.agent ?? "main",
        messageId: trace.id,
        sessionId: trace.sessionId,
        turnId: turnStart.turnId ?? trace.turnId ?? "",
        runtimeSessionId: turnStart.sessionId ?? null,
        prompt: turnStart.userPrompt ?? "",
      });
    }
    return ended;
  }

  async getUserInput(sessionId: string, inputId: string) {
    return this.db
      .select({ turnId: romeAgentMessages.turnId, inputState: romeAgentMessages.inputState })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.id, inputId),
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "user"),
        ),
      )
      .get();
  }

  /** Only a queued input may fail before admission. Never changes a submitted or consumed input. */
  async failQueuedUserInput(sessionId: string, inputId: string): Promise<void> {
    await this.db
      .update(romeAgentMessages)
      .set({ inputState: "failed" })
      .where(
        and(
          eq(romeAgentMessages.id, inputId),
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "user"),
          eq(romeAgentMessages.inputState, "queued"),
        ),
      );
  }

  async updateUserInput(
    sessionId: string,
    status: import("@rome-os/app-runtime").InputStatusEvent,
  ): Promise<void> {
    await this.db
      .update(romeAgentMessages)
      .set({ inputState: status.state, turnId: status.turnId ?? null })
      .where(
        and(
          eq(romeAgentMessages.id, status.inputId),
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "user"),
        ),
      );
  }

  async addMessage(
    id: string,
    sessionId: string,
    role: string,
    content: string,
    turnId: string | null = null,
  ) {
    assertWidgetAloneInContent(content);
    const accounting = traceAccountingColumns(role, content);
    await this.db.transaction((tx) => {
      const createdAt = new Date();
      tx.insert(romeAgentMessages)
        .values({
          id,
          sessionId,
          turnId,
          role,
          content,
          cacheReadTokens: accounting?.hasAccounting ? accounting.cacheReadTokens : null,
          cacheWriteTokens: accounting?.hasAccounting ? accounting.cacheWriteTokens : null,
          costUsd: accounting?.hasCost ? accounting.costUsd : null,
          inputTokens: accounting?.hasAccounting ? accounting.inputTokens : null,
          outputTokens: accounting?.hasAccounting ? accounting.outputTokens : null,
          createdAt,
        })
        .run();
      if (isVisibleChatRole(role)) {
        tx.update(romeSessions)
          .set(advanceSessionActivitySet(createdAt))
          .where(eq(romeSessions.id, sessionId))
          .run();
      }
    });
  }

  /**
   * Persist a backend-initiated message and notify subscribers.
   *
   * Backend-initiated messages — turn recaps, approval-continuation replies,
   * any agent output produced outside a foreground user turn — have no
   * per-turn SSE stream the browser is attached to, so the `message_inserted`
   * push is the only path by which the session view learns the row exists.
   * User-initiated turns deliberately do NOT notify on insert (their content
   * renders live off the per-turn stream and would otherwise double with the
   * pushed row) — that's why `addMessage` stays silent and this is separate.
   *
   * Callers own how the message is constructed (the parts); this owns the
   * shared persist-and-notify tail.
   */
  protected async insertBackendMessage(
    sessionId: string,
    turnId: string | null,
    role: string,
    parts: TranscriptPart[],
    id: string = randomUUID(),
    _replyTo?: string,
  ): Promise<StoredWebchatMessage> {
    assertWidgetAlone(parts);
    const message = await this.db.transaction((tx) => {
      const createdAt = new Date();
      const rows = tx
        .insert(romeAgentMessages)
        .values({
          id,
          sessionId,
          turnId,
          role,
          content: JSON.stringify(parts),
          cacheReadTokens: null,
          cacheWriteTokens: null,
          costUsd: null,
          inputTokens: null,
          outputTokens: null,
          createdAt,
        })
        .returning(webchatMessageSelectFields)
        .all();
      if (isVisibleChatRole(role)) {
        tx.update(romeSessions)
          .set(advanceSessionActivitySet(createdAt))
          .where(eq(romeSessions.id, sessionId))
          .run();
      }
      return rows[0];
    });
    if (!message) {
      throw new Error("Failed to insert backend-initiated message");
    }
    this.emitMessageInserted(message);
    return message;
  }

  /**
   * Persist an assistant message a channel sends into a chat and notify
   * subscribers, like {@link insertBackendMessage}.
   */
  async addSentMessage(
    id: string,
    sessionId: string,
    parts: MessagePart[],
    turnId: string | null,
  ): Promise<void> {
    await this.insertBackendMessage(sessionId, turnId, "assistant", parts, id);
  }

  async addTurnRecapMessage(input: AddTurnRecapMessageInput): Promise<StoredWebchatMessage> {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Recap content is required");
    }
    if (!(await this.hasTurnInSession(input.sessionId, input.turnId))) {
      throw new Error("Turn not found in session");
    }

    const audioUrl =
      input.audioUrl !== undefined ? validateTurnRecapAudioUrl(input.audioUrl) : undefined;
    if (input.audioMimeType !== undefined) {
      if (!/^audio\/[-+.\w]+$/i.test(input.audioMimeType)) {
        throw new Error("Recap audioMimeType must be an audio MIME type");
      }
    }
    if (input.audioDurationMs !== undefined) {
      if (
        !Number.isFinite(input.audioDurationMs) ||
        input.audioDurationMs < 0 ||
        !Number.isInteger(input.audioDurationMs)
      ) {
        throw new Error("Recap audioDurationMs must be a non-negative integer");
      }
    }
    const part: Extract<MessagePart, { type: "turn_recap" }> = {
      type: "turn_recap",
      turnId: input.turnId,
      content,
      ...(audioUrl !== undefined ? { audioUrl } : {}),
      ...(input.audioMimeType !== undefined ? { audioMimeType: input.audioMimeType } : {}),
      ...(input.audioDurationMs !== undefined ? { audioDurationMs: input.audioDurationMs } : {}),
    };

    return this.insertBackendMessage(input.sessionId, input.turnId, "assistant", [part]);
  }

  /**
   * Persist an agent reply produced by a backend-initiated turn (e.g. an
   * approval continuation) as an ordinary assistant chat bubble. See
   * {@link insertBackendMessage} for why backend messages push live.
   */
  async addBackendReplyMessage(
    sessionId: string,
    turnId: string,
    text: string,
  ): Promise<StoredWebchatMessage> {
    const part: Extract<MessagePart, { type: "text" }> = { type: "text", content: text };
    return this.insertBackendMessage(sessionId, turnId, "assistant", [part]);
  }

  /**
   * Persist a backend-initiated assistant message from arbitrary parts, pushed
   * live via message_insert. Used for in-turn commentary blocks and suspension
   * cards that must appear in the transcript as the turn streams (not only on
   * the post-turn reload). See {@link insertBackendMessage}.
   */
  async addBackendMessage(
    sessionId: string,
    turnId: string,
    parts: TranscriptPart[],
    options: { replyTo?: string; id?: string } = {},
  ): Promise<StoredWebchatMessage> {
    const insert = () =>
      this.insertBackendMessage(sessionId, turnId, "assistant", parts, options.id, options.replyTo);
    if (!options.id) return insert();
    const key = JSON.stringify([sessionId, options.id]);
    const content = JSON.stringify(parts);
    const check = (message: StoredWebchatMessage) => {
      if (
        message.role !== "assistant" ||
        message.content !== content ||
        message.sessionId !== sessionId
      ) {
        throw new Error("Backend message id already belongs to different content");
      }
      return message;
    };
    const pending = this.backendMessageWrites.get(key);
    if (pending) return check(await pending);
    const write = (async () => {
      const previous = await this.getReplyTarget(sessionId, options.id as string);
      return previous ? check(previous) : insert();
    })();
    this.backendMessageWrites.set(key, write);
    try {
      return await write;
    } finally {
      if (this.backendMessageWrites.get(key) === write) this.backendMessageWrites.delete(key);
    }
  }

  /**
   * Append-only trace persistence (the hot path during an agent turn).
   *
   * Writes only each turn's new block tail rather than re-serializing and
   * rewriting the full accumulated trace on every event — a full-row rewrite
   * is O(N²) per turn on the main event loop and visibly stalls the web UI
   * once traces reach megabytes. Each block becomes one
   * `rome_agent_trace_blocks` row, and the trace message row is a
   * constant-size stub whose accounting columns are bumped incrementally so
   * usage rollups keep working unchanged.
   *
   * The stub insert (first batch only), block inserts, and accounting bump
   * commit in one transaction: a failed append leaves no partial state, so
   * the caller's `persistedTraceEventCount` cursor stays truthful and a
   * retry re-appends the same `startSeq` without double-counting. A replay
   * that *would* double-write trips the (message_id, seq) primary key and
   * fails loudly instead.
   */
  async appendTraceBlocks(input: TraceBatch): Promise<void> {
    if (input.blocks.length === 0) return;
    // `await` matters: better-sqlite3 transactions are synchronous, but the
    // call must stay awaited so a future async driver can't turn this into a
    // fire-and-forget write (same contract as deleteSession).
    const recorded = await this.writeTraceBatch(input);
    // Told once the stretch has committed, so a list read on it holds them.
    if (recorded > 0) {
      for (const listener of this.outputsRecordedListeners) listener(input.sessionId);
    }
  }

  /** The output calls of the turns being written, until each ends. */
  private readonly outputCalls = new OutputCalls();

  /**
   * Write a trace batch in one transaction, its transcript lines stamped
   * against `now`. A subclass that writes more with the batch calls this
   * inside its own transaction, so the batch commits with it or not at all.
   * Answers how many outputs the batch recorded.
   */
  protected writeTraceBatch(input: TraceBatch, now = new Date()): number {
    const totals = emptyTraceAccountingTotals();
    const prompts = new Map<string, string>();
    const blockRows = input.blocks.map((block, i) => {
      accumulateBlockAccounting(totals, block);
      const stored = storedTraceBlock(block, prompts);
      return {
        messageId: input.messageId,
        seq: input.startSeq + i,
        sessionId: input.sessionId,
        content: JSON.stringify(stored.block),
        systemPromptRef: stored.systemPromptRef,
      };
    });
    const hasProjectionDelta = totals.hasAccounting;

    return this.db.transaction((tx) => {
      const insertTranscriptMessages = (messages: RomeAgentTranscriptMessageInput[]) => {
        for (const message of messages) {
          const accounting = traceAccountingColumns(message.role, message.content);
          const createdAt = message.role === "user" ? now : new Date(now.getTime() + 2);
          const result = tx
            .insert(romeAgentMessages)
            .values({
              id: message.id,
              sessionId: message.sessionId,
              turnId: message.turnId,
              role: message.role,
              content: message.content,
              cacheReadTokens: accounting?.hasAccounting ? accounting.cacheReadTokens : null,
              cacheWriteTokens: accounting?.hasAccounting ? accounting.cacheWriteTokens : null,
              costUsd: accounting?.hasCost ? accounting.costUsd : null,
              inputTokens: accounting?.hasAccounting ? accounting.inputTokens : null,
              outputTokens: accounting?.hasAccounting ? accounting.outputTokens : null,
              createdAt,
            })
            .onConflictDoNothing({ target: romeAgentMessages.id })
            .run();
          if (result.changes > 0) {
            tx.update(romeSessions)
              .set(advanceSessionActivitySet(createdAt))
              .where(eq(romeSessions.id, message.sessionId))
              .run();
          }
        }
      };
      const transcriptMessages = input.transcriptMessages ?? [];
      insertTranscriptMessages(transcriptMessages.filter((message) => message.role === "user"));

      if (input.startSeq === 0) {
        // Stub trace message row: identity, ordering, and accounting columns
        // live here; content stays a constant '[]'. DO NOTHING keeps a retry
        // of a failed *first* batch from erroring before the PK check below
        // gets its say on the block rows themselves.
        tx.insert(romeAgentMessages)
          .values({
            id: input.messageId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            role: "trace",
            content: "[]",
            triggerKind: input.trigger?.triggerKind ?? null,
            triggerName: input.trigger?.triggerName ?? null,
            triggerActionName: input.trigger?.triggerActionName ?? null,
            triggerExecutionId: input.trigger?.triggerExecutionId ?? null,
            rootActionExecutionId: input.trigger?.rootActionExecutionId ?? null,
            parentActionExecutionId: input.trigger?.parentActionExecutionId ?? null,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: null,
            inputTokens: 0,
            outputTokens: 0,
            createdAt: new Date(now.getTime() + 1),
          })
          .onConflictDoNothing({ target: romeAgentMessages.id })
          .run();
      }
      for (const [hash, content] of prompts) {
        tx.insert(romeSystemPrompts)
          .values({ hash, content, createdAt: now })
          .onConflictDoNothing({ target: romeSystemPrompts.hash })
          .run();
      }
      for (let i = 0; i < blockRows.length; i += TRACE_BLOCK_INSERT_CHUNK) {
        tx.insert(romeAgentTraceBlocks)
          .values(blockRows.slice(i, i + TRACE_BLOCK_INSERT_CHUNK))
          .run();
      }
      // The trace changed, so its stored summary no longer says what it holds.
      tx.update(romeAgentMessages)
        .set({ traceSummary: null })
        .where(
          and(eq(romeAgentMessages.id, input.messageId), isNotNull(romeAgentMessages.traceSummary)),
        )
        .run();
      if (hasProjectionDelta) {
        tx.update(romeAgentMessages)
          .set({
            ...(totals.hasAccounting
              ? {
                  cacheReadTokens: sql`COALESCE(${romeAgentMessages.cacheReadTokens}, 0) + ${totals.cacheReadTokens}`,
                  cacheWriteTokens: sql`COALESCE(${romeAgentMessages.cacheWriteTokens}, 0) + ${totals.cacheWriteTokens}`,
                  ...(totals.hasCost
                    ? {
                        costUsd: sql`COALESCE(${romeAgentMessages.costUsd}, 0) + ${totals.costUsd}`,
                      }
                    : {}),
                  inputTokens: sql`COALESCE(${romeAgentMessages.inputTokens}, 0) + ${totals.inputTokens}`,
                  outputTokens: sql`COALESCE(${romeAgentMessages.outputTokens}, 0) + ${totals.outputTokens}`,
                }
              : {}),
          })
          .where(eq(romeAgentMessages.id, input.messageId))
          .run();
      }
      insertTranscriptMessages(
        transcriptMessages.filter((message) => message.role === "assistant"),
      );
      return recordTraceOutputs(
        tx,
        this.outputCalls,
        { sessionId: input.sessionId, turnId: input.turnId ?? null, messageId: input.messageId },
        input.blocks,
        now,
      );
    });
  }

  /**
   * The newest message of session `sessionId` that holds approval
   * `approvalId`'s card, with its content, or null.
   */
  async findApprovalCard(
    sessionId: string,
    approvalId: string,
  ): Promise<{ id: string; content: string } | null> {
    const [row] = await this.db
      .select({ id: romeAgentMessages.id, content: romeAgentMessages.content })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          sql`instr(${romeAgentMessages.content}, ${approvalCardNeedle(approvalId)}) > 0`,
        ),
      )
      .orderBy(desc(romeAgentMessages.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** Rewrites a message's content. False when no message has the id: nothing was written. */
  async updateMessageContent(id: string, content: string): Promise<boolean> {
    assertWidgetAloneInContent(content);
    const rows = await this.db
      .select({ role: romeAgentMessages.role })
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.id, id))
      .limit(1);
    if (!rows[0]) return false;
    const accounting = traceAccountingColumns(rows[0].role, content);

    await this.db
      .update(romeAgentMessages)
      .set({
        content,
        // A rewritten trace is summed up again on its next read.
        traceSummary: null,
        cacheReadTokens: accounting?.hasAccounting ? accounting.cacheReadTokens : null,
        cacheWriteTokens: accounting?.hasAccounting ? accounting.cacheWriteTokens : null,
        costUsd: accounting?.hasCost ? accounting.costUsd : null,
        inputTokens: accounting?.hasAccounting ? accounting.inputTokens : null,
        outputTokens: accounting?.hasAccounting ? accounting.outputTokens : null,
      })
      .where(eq(romeAgentMessages.id, id));
    return true;
  }

  async getMessages(sessionId: string) {
    return this.selectMessages(eq(romeAgentMessages.sessionId, sessionId));
  }

  /**
   * The newest `limit` messages of a session, before `options.before`, in the
   * order `getMessages` returns them, plus the cursor for the older ones (null
   * when none remain). The trace rows of the turns those messages belong to
   * come with them, in the order they were said, and do not count toward the
   * limit, so a turn's trace shows on every page that holds one of its
   * messages. A trace older than the page's oldest message stands right after
   * it ({@link pageStartingWithAMessage}). Pages are disjoint while
   * messages arrive, because the cursor is a position in the order they are
   * said in.
   */
  async getMessagesPage(sessionId: string, options: MessagePageOptions) {
    const before = options.before;
    const limit = options.through
      ? Math.max(options.limit, await this.messagesThrough(sessionId, before, options.through))
      : options.limit;
    const position = sql`(${romeAgentMessages.createdAt}, rowid)`;
    const found = await this.db.all<{ at: number; seq: number; turn_id: string | null }>(sql`
      SELECT created_at AS at, rowid AS seq, turn_id
      FROM ${romeAgentMessages}
      WHERE session_id = ${sessionId} AND role != 'trace'
      ${before ? sql`AND ${position} < (${before.at}, ${before.seq})` : sql``}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${limit + 1}
    `);
    const page = found.slice(0, limit);
    const oldest = page[page.length - 1];
    if (!oldest) return { rows: [], nextCursor: null };
    const turnIds = [
      ...new Set(page.flatMap((message) => (message.turn_id ? [message.turn_id] : []))),
    ];
    const rows = pageStartingWithAMessage(
      await this.selectMessages(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          or(
            and(
              ne(romeAgentMessages.role, "trace"),
              sql`${position} >= (${oldest.at}, ${oldest.seq})`,
              before ? sql`${position} < (${before.at}, ${before.seq})` : undefined,
            ),
            turnIds.length > 0
              ? and(eq(romeAgentMessages.role, "trace"), inArray(romeAgentMessages.turnId, turnIds))
              : undefined,
          ),
        ),
      ),
    );
    return {
      rows,
      nextCursor:
        found.length > limit
          ? ({ at: oldest.at, seq: oldest.seq } satisfies MessagePageCursor)
          : null,
    };
  }

  /** The chain of message `messageId` as a page. A session in no chat has no chains. */
  async getThreadPage(
    _sessionId: string,
    _messageId: string,
    _options: ThreadPageOptions,
  ): Promise<ThreadPageResult> {
    return { error: "message_not_found" };
  }

  /**
   * How many messages a page from `before` must hold to reach message
   * `through`, with {@link THROUGH_CONTEXT_MESSAGES} older ones. Zero when the
   * chat does not hold that message, or it is not older than `before`.
   */
  protected async messagesThrough(
    sessionId: string,
    before: MessagePageCursor | null | undefined,
    through: string,
  ): Promise<number> {
    const [row] = await this.db.all<{ n: number }>(sql`
      SELECT count(*) AS n FROM rome_agent_messages m,
        (SELECT created_at, rowid AS seq FROM rome_agent_messages
          WHERE session_id = ${sessionId} AND id = ${through} AND role != 'trace') t
      WHERE m.session_id = ${sessionId} AND m.role != 'trace'
        AND (m.created_at, m.rowid) >= (t.created_at, t.seq)
        ${before ? sql`AND (m.created_at, m.rowid) < (${before.at}, ${before.seq})` : sql``}
    `);
    const n = row?.n ?? 0;
    return n === 0 ? 0 : n + THROUGH_CONTEXT_MESSAGES;
  }

  private selectMessages(where: SQL | undefined) {
    // In the order the rows were said, whichever turn they belong to.
    return this.db
      .select({
        id: romeAgentMessages.id,
        sessionId: romeAgentMessages.sessionId,
        turnId: romeAgentMessages.turnId,
        inputState: romeAgentMessages.inputState,
        role: romeAgentMessages.role,
        content:
          sql<string>`CASE WHEN ${romeAgentMessages.role} = 'trace' THEN '[]' ELSE ${romeAgentMessages.content} END`.as(
            "content",
          ),
        createdAt: romeAgentMessages.createdAt,
      })
      .from(romeAgentMessages)
      .where(where)
      .orderBy(asc(romeAgentMessages.createdAt), sql`rowid`);
  }

  /** The sender id of each user message in a session, or of each of `ids`, for messages that
   * recorded one. */
  async getUserMessageSources(
    sessionId: string,
    ids?: readonly string[],
  ): Promise<Map<string, string>> {
    const rows = await this.db
      .select({ id: romeAgentMessages.id, senderId: romeAgentMessages.senderId })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "user"),
          isNotNull(romeAgentMessages.senderId),
          ids ? inArray(romeAgentMessages.id, [...ids]) : undefined,
        ),
      );
    return new Map(rows.flatMap((row) => (row.senderId ? [[row.id, row.senderId] as const] : [])));
  }

  /** The person who sent each user message in a session, or each of `ids`, for messages that
   * recorded one. */
  async getUserMessageActors(
    sessionId: string,
    ids?: readonly string[],
  ): Promise<Map<string, SessionActor>> {
    const rows = await this.db
      .select({ id: romeAgentMessages.id, actor: romeAgentMessages.actor })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "user"),
          isNotNull(romeAgentMessages.actor),
          ids ? inArray(romeAgentMessages.id, [...ids]) : undefined,
        ),
      );
    return new Map(rows.flatMap((row) => (row.actor ? [[row.id, row.actor] as const] : [])));
  }

  /**
   * Who said each of `ids` that a person said on the platform of chat on a
   * connection `sessionId`: their account there and the name the platform
   * gave. None for a dashboard chat, and for a session kept outside Chats.
   */
  async getConnectionSpeakers(
    _sessionId: string,
    _ids: readonly string[],
  ): Promise<Map<string, ConnectionSpeaker>> {
    return new Map();
  }

  /** The account that said each message of a session, or each of `ids`, in a
   * chat on a connection: none of Rome's own. A session kept outside Chats
   * records no account. */
  async getMessageAccounts(
    _sessionId: string,
    _ids?: readonly string[],
  ): Promise<Map<string, Account>> {
    return new Map();
  }

  /** One user or assistant row of the session, with the actor that sent it, or null when the
   * id is not a chat message of this session. */
  async getReplyTarget(
    sessionId: string,
    messageId: string,
  ): Promise<
    (StoredWebchatMessage & { role: "user" | "assistant"; actor: SessionActor | null }) | null
  > {
    const [row] = await this.db
      .select({
        ...webchatMessageSelectFields,
        actor: romeAgentMessages.actor,
        senderId: romeAgentMessages.senderId,
      })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.id, messageId),
          eq(romeAgentMessages.sessionId, sessionId),
          inArray(romeAgentMessages.role, ["user", "assistant"]),
        ),
      )
      .limit(1);
    return row ? { ...row, role: row.role as "user" | "assistant" } : null;
  }

  async getHistoryMessages(
    threadId: string | null,
    since: Date,
  ): Promise<StoredWebchatHistoryMessage[]> {
    const predicates = [
      gte(romeAgentMessages.createdAt, since),
      inArray(romeAgentMessages.role, ["user", "assistant"]),
    ];
    if (threadId !== null) {
      predicates.push(eq(romeAgentMessages.sessionId, threadId));
    } else {
      predicates.push(isWebchatChat);
    }

    return this.db
      .select({
        ...webchatMessageSelectFields,
        sessionName: romeSessions.name,
        sessionAgentName: romeSessions.agentName,
      })
      .from(romeAgentMessages)
      .innerJoin(romeSessions, eq(romeSessions.id, romeAgentMessages.sessionId))
      .where(and(...predicates))
      .orderBy(
        sql`MIN(${romeAgentMessages.createdAt}) OVER (PARTITION BY ${romeAgentMessages.sessionId}, COALESCE(${romeAgentMessages.turnId}, ${romeAgentMessages.id}))`,
        asc(romeAgentMessages.createdAt),
        sql`CASE WHEN ${romeAgentMessages.role} = 'user' THEN 0 WHEN ${romeAgentMessages.role} = 'assistant' THEN 1 ELSE 2 END`,
        asc(romeAgentMessages.id),
      );
  }

  async getMessagesBatch(sessionIds: string[]) {
    if (sessionIds.length === 0) return [];

    return this.db
      .select({
        id: romeAgentMessages.id,
        sessionId: romeAgentMessages.sessionId,
        turnId: romeAgentMessages.turnId,
        role: romeAgentMessages.role,
        content:
          sql<string>`CASE WHEN ${romeAgentMessages.role} = 'trace' THEN '[]' ELSE ${romeAgentMessages.content} END`.as(
            "content",
          ),
        createdAt: romeAgentMessages.createdAt,
      })
      .from(romeAgentMessages)
      .where(inArray(romeAgentMessages.sessionId, sessionIds))
      .orderBy(
        asc(romeAgentMessages.sessionId),
        sql`MIN(${romeAgentMessages.createdAt}) OVER (PARTITION BY ${romeAgentMessages.sessionId}, COALESCE(${romeAgentMessages.turnId}, ${romeAgentMessages.id}))`,
        asc(romeAgentMessages.turnId),
        asc(romeAgentMessages.createdAt),
      );
  }

  /** A session stays visible while it or any ancestor has recent conversation activity. */
  async getTraceArchivedSessionIds(
    sessionIds: readonly string[],
    cutoff = sessionTraceCutoff(),
  ): Promise<string[]> {
    if (sessionIds.length === 0) return [];
    const rows = await this.db.all<{ sessionId: string; lastMessageAt: number }>(
      traceSessionActivitySql(sessionIds),
    );
    return rows
      .filter((row) => isSessionTraceArchived(new Date(row.lastMessageAt * 1000), cutoff))
      .map((row) => row.sessionId);
  }

  async getTraceContents(sessionId: string, options: TraceReadOptions = {}) {
    const archivedSessionIds = options.sessionActivityCutoff
      ? await this.getTraceArchivedSessionIds([sessionId], options.sessionActivityCutoff)
      : [];
    const onlyIds = options.messageIds;
    if (onlyIds && onlyIds.length === 0) return [];
    const withSummaries = options.storedSummaryVersion !== undefined;
    const stubs = await this.db
      .select(traceReadFields(archivedSessionIds, options.storedSummaryVersion))
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.role, "trace"),
          onlyIds ? inArray(romeAgentMessages.id, [...onlyIds]) : undefined,
        ),
      );
    const unread = stubs.filter((stub) => !skipsTraceBlocks(stub, withSummaries));
    const result = (blocksByMessage: Map<string, string[]>) =>
      stubs.map((stub) =>
        traceContentResult(stub, blocksByMessage.get(stub.id) ?? [], withSummaries),
      );
    if (unread.length === 0) return result(new Map());
    const readIds = onlyIds || withSummaries ? unread.map((stub) => stub.id) : undefined;
    const blockRows = await this.db
      .select({ messageId: romeAgentTraceBlocks.messageId, content: traceBlockContent })
      .from(romeAgentTraceBlocks)
      .innerJoin(romeAgentMessages, eq(romeAgentMessages.id, romeAgentTraceBlocks.messageId))
      .where(
        and(
          eq(romeAgentTraceBlocks.sessionId, sessionId),
          isNull(romeAgentMessages.traceArchiveId),
          readIds ? inArray(romeAgentTraceBlocks.messageId, readIds) : undefined,
        ),
      )
      .orderBy(asc(romeAgentTraceBlocks.messageId), asc(romeAgentTraceBlocks.seq));
    return result(groupTraceBlocks(blockRows));
  }

  async getTraceContentsByTurns(
    refs: readonly { sessionId: string; turnId: string }[],
    options: TraceReadOptions = {},
  ) {
    return this.readTraceTurns(refs, options);
  }

  /** Accounting/lifecycle only: retained blocks are never a displayable trace. Includes archived turns. */
  async getTraceAccountingByTurns(refs: readonly { sessionId: string; turnId: string }[]) {
    return this.readTraceTurns(refs, {}, true);
  }

  private async readTraceTurns(
    refs: readonly { sessionId: string; turnId: string }[],
    options: TraceReadOptions,
    accountingOnly = false,
  ) {
    const traceTurnKey = (sessionId: string, turnId: string): string =>
      JSON.stringify([sessionId, turnId]);
    const refsByKey = new Map(
      refs.map((ref) => [traceTurnKey(ref.sessionId, ref.turnId), ref] as const),
    );
    const uniqueRefs = [...refsByKey.values()];
    if (uniqueRefs.length === 0) return [];
    const requestedSessionIds = [...new Set(uniqueRefs.map((ref) => ref.sessionId))];
    const archivedSessionIds = new Set(
      options.sessionActivityCutoff
        ? await this.getTraceArchivedSessionIds(requestedSessionIds, options.sessionActivityCutoff)
        : [],
    );
    const sessionIds = accountingOnly
      ? requestedSessionIds
      : requestedSessionIds.filter((id) => !archivedSessionIds.has(id));
    if (sessionIds.length === 0) return [];
    const turnIds = [...new Set(uniqueRefs.map((ref) => ref.turnId))];

    const candidateStubs = await this.db
      .select({
        id: romeAgentMessages.id,
        sessionId: romeAgentMessages.sessionId,
        turnId: romeAgentMessages.turnId,
        content: romeAgentMessages.content,
        traceSummary: storedTraceSummary(accountingOnly ? undefined : options.storedSummaryVersion),
      })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.role, "trace"),
          inArray(romeAgentMessages.sessionId, sessionIds),
          inArray(romeAgentMessages.turnId, turnIds),
          accountingOnly ? undefined : isNull(romeAgentMessages.traceArchiveId),
        ),
      )
      .orderBy(
        asc(romeAgentMessages.sessionId),
        asc(romeAgentMessages.turnId),
        asc(romeAgentMessages.id),
      );
    const stubs = candidateStubs.filter(
      (stub): stub is typeof stub & { turnId: string } =>
        stub.turnId !== null && refsByKey.has(traceTurnKey(stub.sessionId, stub.turnId)),
    );
    if (stubs.length === 0) return [];
    // Archived stubs are filtered out above, so only a stored summary skips blocks.
    const withSummaries = !accountingOnly && options.storedSummaryVersion !== undefined;
    const unread = stubs.filter(
      (stub) => !skipsTraceBlocks({ ...stub, traceArchived: false }, withSummaries),
    );

    const blockRows =
      unread.length === 0
        ? []
        : await this.db
            .select({
              messageId: romeAgentTraceBlocks.messageId,
              content: traceBlockContent,
            })
            .from(romeAgentTraceBlocks)
            .where(
              and(
                inArray(
                  romeAgentTraceBlocks.messageId,
                  unread.map((stub) => stub.id),
                ),
                accountingOnly
                  ? inArray(
                      sql`json_extract(${romeAgentTraceBlocks.content}, '$.type')`,
                      ARCHIVE_KEEP_BLOCK_TYPES,
                    )
                  : undefined,
              ),
            )
            .orderBy(asc(romeAgentTraceBlocks.messageId), asc(romeAgentTraceBlocks.seq));
    const blocksByMessage = groupTraceBlocks(blockRows);

    return stubs.map((stub) => ({
      ...traceContentResult(
        { ...stub, traceArchived: false },
        blocksByMessage.get(stub.id) ?? [],
        withSummaries,
      ),
      sessionId: stub.sessionId,
      turnId: stub.turnId,
    }));
  }

  /**
   * Keeps the summary JSON of trace `messageId`, made by `version` from its
   * `blockCount` blocks, so a read of it reads no blocks. Kept only while the
   * trace still has those blocks: one written since the read makes the summary
   * out of date.
   */
  async storeTraceSummary(
    messageId: string,
    summary: string,
    blockCount: number,
    version: number,
  ): Promise<void> {
    await this.db.run(sql`
      UPDATE ${romeAgentMessages}
      SET trace_summary = json_object('version', ${version}, 'summary', json(${summary}))
      WHERE id = ${messageId} AND role = 'trace'
        AND (SELECT count(*) FROM ${romeAgentTraceBlocks} WHERE message_id = ${messageId}) = ${blockCount}
    `);
  }

  /** Ordered block contents for one trace message; empty for legacy traces. */
  private async getTraceBlockContents(messageId: string): Promise<string[]> {
    const rows = await this.db
      .select({ content: traceBlockContent })
      .from(romeAgentTraceBlocks)
      .where(eq(romeAgentTraceBlocks.messageId, messageId))
      .orderBy(asc(romeAgentTraceBlocks.seq));
    return rows.map((row) => row.content);
  }

  private async getUsageTotalsForScope(
    options: ProjectUsageTotalsOptions,
    sessionScopeFilter = sql``,
  ) {
    const totalsRows = (await this.db.all(sql`
      SELECT
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS totalInputTokens,
        COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS totalCacheReadTokens,
        COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS totalCacheWriteTokens,
        COALESCE(SUM(
          COALESCE(input_tokens, 0)
          + COALESCE(output_tokens, 0)
          + COALESCE(cache_read_tokens, 0)
          + COALESCE(cache_write_tokens, 0)
        ), 0) AS totalTokens,
        COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS totalCostUsd,
        COALESCE(SUM(
          CASE
            WHEN created_at >= ${Math.floor(options.monthStart.getTime() / 1000)} THEN COALESCE(cost_usd, 0)
            ELSE 0
          END
        ), 0) AS monthCostUsd,
        COALESCE(SUM(
          CASE
            WHEN created_at >= ${Math.floor(options.monthStart.getTime() / 1000)} THEN
              COALESCE(input_tokens, 0)
              + COALESCE(output_tokens, 0)
              + COALESCE(cache_read_tokens, 0)
              + COALESCE(cache_write_tokens, 0)
            ELSE 0
          END
        ), 0) AS monthTokens
      FROM rome_agent_messages
      WHERE role = 'trace'
        ${sessionScopeFilter}
    `)) as Array<{
      monthCostUsd: number | null;
      monthTokens: number | null;
      totalCacheReadTokens: number | null;
      totalCacheWriteTokens: number | null;
      totalCostUsd: number | null;
      totalInputTokens: number | null;
      totalTokens: number | null;
    }>;

    const dayStart = options.dayStart;
    const dailyRows = options.dayRanges
      ? await this.getUsageDayRangeTotals(options.dayRanges, sessionScopeFilter)
      : dayStart
        ? ((await this.db.all(sql`
          SELECT
            strftime('%Y-%m-%d', created_at, 'unixepoch', 'localtime') AS date,
            COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS inputTokens,
            COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS outputTokens,
            COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cacheReadTokens,
            COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cacheWriteTokens,
            COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS costUsd
          FROM rome_agent_messages
          WHERE role = 'trace'
            AND created_at >= ${Math.floor(dayStart.getTime() / 1000)}
            ${sessionScopeFilter}
          GROUP BY date
          ORDER BY date ASC
        `)) as Array<{
            cacheReadTokens: number | null;
            cacheWriteTokens: number | null;
            costUsd: number | null;
            date: string;
            inputTokens: number | null;
            outputTokens: number | null;
          }>)
        : [];

    const providerTotals = await this.getProviderUsageTotals(
      options.monthStart,
      sessionScopeFilter,
    );
    const providerDays = options.dayRanges
      ? await this.getProviderUsageDayRangeTotals(options.dayRanges, sessionScopeFilter)
      : [];

    const totals = totalsRows[0];
    return {
      providerDays,
      providerTotals,
      days: dailyRows.map((row) => ({
        cacheReadTokens: Number(row.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(row.cacheWriteTokens ?? 0),
        costUsd: Number(row.costUsd ?? 0),
        date: row.date,
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
      })),
      monthCostUsd: Number(totals?.monthCostUsd ?? 0),
      monthTokens: Number(totals?.monthTokens ?? 0),
      totalCacheReadTokens: Number(totals?.totalCacheReadTokens ?? 0),
      totalCacheWriteTokens: Number(totals?.totalCacheWriteTokens ?? 0),
      totalCostUsd: Number(totals?.totalCostUsd ?? 0),
      totalInputTokens: Number(totals?.totalInputTokens ?? 0),
      totalTokens: Number(totals?.totalTokens ?? 0),
    };
  }

  private async getUsageDayRangeTotals(dayRanges: ProjectUsageDayRange[], sessionScopeFilter: SQL) {
    if (dayRanges.length === 0) return [];

    const { dateCase, dateFilter } = usageDayRangeSql(dayRanges);
    return (await this.db.all(sql`
      SELECT
        ${dateCase} AS date,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS inputTokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS outputTokens,
        COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cacheReadTokens,
        COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cacheWriteTokens,
        COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS costUsd
      FROM rome_agent_messages
      WHERE role = 'trace'
        AND (${dateFilter})
        ${sessionScopeFilter}
      GROUP BY 1
      ORDER BY 1 ASC
    `)) as Array<{
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      costUsd: number | null;
      date: string;
      inputTokens: number | null;
      outputTokens: number | null;
    }>;
  }

  private async getProviderUsageTotals(monthStart: Date, sessionScopeFilter: SQL) {
    const isThisMonth = sql`created_at >= ${Math.floor(monthStart.getTime() / 1000)}`;
    const total = providerUsageAmountsSql();
    const month = providerUsageAmountsSql(isThisMonth);
    const rows = (await this.db.all(sql`
      SELECT
        ${terminalBlockProviderSql} AS provider,
        ${total.inputTokens} AS totalInputTokens,
        ${total.outputTokens} AS totalOutputTokens,
        ${total.cacheReadTokens} AS totalCacheReadTokens,
        ${total.cacheWriteTokens} AS totalCacheWriteTokens,
        ${total.costUsd} AS totalCostUsd,
        ${month.inputTokens} AS monthInputTokens,
        ${month.outputTokens} AS monthOutputTokens,
        ${month.cacheReadTokens} AS monthCacheReadTokens,
        ${month.cacheWriteTokens} AS monthCacheWriteTokens,
        ${month.costUsd} AS monthCostUsd
      FROM (${terminalAccountingBlocksSql(sessionScopeFilter)})
      WHERE json_type(block, '$.accounting') = 'object'
      GROUP BY 1
      ORDER BY 1 ASC
    `)) as Array<Record<string, unknown> & { provider: string }>;

    return rows.map((row) => ({
      month: readProviderUsageAmounts(row, "month"),
      provider: row.provider,
      total: readProviderUsageAmounts(row, "total"),
    }));
  }

  private async getProviderUsageDayRangeTotals(
    dayRanges: ProjectUsageDayRange[],
    sessionScopeFilter: SQL,
  ) {
    if (dayRanges.length === 0) return [];

    const { dateCase, dateFilter } = usageDayRangeSql(dayRanges);
    const amounts = providerUsageAmountsSql();
    const rows = (await this.db.all(sql`
      SELECT
        ${dateCase} AS date,
        ${terminalBlockProviderSql} AS provider,
        ${amounts.inputTokens} AS dayInputTokens,
        ${amounts.outputTokens} AS dayOutputTokens,
        ${amounts.cacheReadTokens} AS dayCacheReadTokens,
        ${amounts.cacheWriteTokens} AS dayCacheWriteTokens,
        ${amounts.costUsd} AS dayCostUsd
      FROM (${terminalAccountingBlocksSql(sql`AND (${dateFilter}) ${sessionScopeFilter}`)})
      WHERE json_type(block, '$.accounting') = 'object'
      GROUP BY 1, 2
      ORDER BY 1 ASC, 2 ASC
    `)) as Array<Record<string, unknown> & { date: string; provider: string }>;

    return rows.map((row) => ({
      ...readProviderUsageAmounts(row, "day"),
      date: row.date,
      provider: row.provider,
    }));
  }

  async getUsageTotals(options: ProjectUsageTotalsOptions) {
    return this.getUsageTotalsForScope(options);
  }

  async getProjectUsageTotals(projectPath: string, options: ProjectUsageTotalsOptions) {
    return this.getUsageTotalsForScope(
      options,
      sql`AND session_id IN (
        SELECT id FROM rome_sessions WHERE project_path = ${projectPath}
      )`,
    );
  }

  /** The chat a turn ran in, by any of its stored messages; null when none is stored yet. */
  async sessionIdOfTurn(turnId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ sessionId: romeAgentMessages.sessionId })
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.turnId, turnId))
      .limit(1);
    return row?.sessionId ?? null;
  }

  /** A message that holds a widget, by the id clients know it by: its chat and
   *  its parts, read from one row, or null when no row or more than one has
   *  that id. */
  async widgetMessage(id: string): Promise<{ chatId: string; content: string } | null> {
    const [row] = await this.db
      .select({ sessionId: romeAgentMessages.sessionId, content: romeAgentMessages.content })
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.id, id))
      .limit(1);
    return row ? { chatId: row.sessionId, content: row.content } : null;
  }

  async hasTurnInSession(sessionId: string, turnId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: romeAgentMessages.id })
      .from(romeAgentMessages)
      .where(and(eq(romeAgentMessages.sessionId, sessionId), eq(romeAgentMessages.turnId, turnId)))
      .limit(1);
    return rows.length > 0;
  }

  /** The rated exchange's visible chat rows (user prompt + assistant reply),
   * excluding trace rows, in insertion order. `created_at` has one-second
   * precision, so rowid orders the rows of one second. */
  async getTurnChatMessages(sessionId: string, turnId: string) {
    return this.db
      .select({
        id: romeAgentMessages.id,
        role: romeAgentMessages.role,
        content: romeAgentMessages.content,
        senderId: romeAgentMessages.senderId,
        // `queued` for an input linked to the turn that has not reached it:
        // a later turn takes it.
        inputState: romeAgentMessages.inputState,
      })
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.turnId, turnId),
          inArray(romeAgentMessages.role, ["user", "assistant"]),
        ),
      )
      .orderBy(asc(romeAgentMessages.createdAt), sql`${romeAgentMessages}.rowid`);
  }

  async getTraceContentByTurn(sessionId: string, turnId: string, options: TraceReadOptions = {}) {
    const archivedSessionIds = options.sessionActivityCutoff
      ? await this.getTraceArchivedSessionIds([sessionId], options.sessionActivityCutoff)
      : [];
    const rows = await this.db
      .select(traceReadFields(archivedSessionIds))
      .from(romeAgentMessages)
      .where(
        and(
          eq(romeAgentMessages.sessionId, sessionId),
          eq(romeAgentMessages.turnId, turnId),
          eq(romeAgentMessages.role, "trace"),
        ),
      )
      .limit(1);
    const stub = rows[0];
    if (!stub) return null;
    if (stub.traceArchived) return traceContentResult(stub);
    return {
      ...traceContentResult(stub),
      content: mergeTraceContent(stub.content, await this.getTraceBlockContents(stub.id)),
    };
  }

  async getMessageContent(id: string) {
    return (await this.getMessageContentForDisplay(id))?.content ?? null;
  }

  async getMessageContentForDisplay(id: string, options: TraceReadOptions = {}) {
    if (options.sessionActivityCutoff) {
      const [message] = await this.db
        .select({ sessionId: romeAgentMessages.sessionId, role: romeAgentMessages.role })
        .from(romeAgentMessages)
        .where(eq(romeAgentMessages.id, id));
      if (!message) return null;
      if (message.role === "trace") {
        const archivedSessionIds = await this.getTraceArchivedSessionIds(
          [message.sessionId],
          options.sessionActivityCutoff,
        );
        if (archivedSessionIds.length) return { id, content: "[]", traceArchived: true };
      }
    }
    const rows = await this.db
      .select(traceReadFields([]))
      .from(romeAgentMessages)
      .where(eq(romeAgentMessages.id, id));
    const stub = rows[0];
    if (!stub) return null;
    if (stub.traceArchived) return traceContentResult(stub);
    return {
      ...traceContentResult(stub),
      content: mergeTraceContent(stub.content, await this.getTraceBlockContents(id)),
    };
  }

  async getLayout(sessionId: string): Promise<unknown[] | null> {
    const rows = await this.db
      .select({ layout: webchatWorkspaceLayouts.layout })
      .from(webchatWorkspaceLayouts)
      .where(eq(webchatWorkspaceLayouts.sessionId, sessionId))
      .limit(1);
    if (!rows[0]) return null;
    try {
      const parsed = JSON.parse(rows[0].layout);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async saveLayout(sessionId: string, layout: unknown[]): Promise<void> {
    await this.db
      .insert(webchatWorkspaceLayouts)
      .values({
        sessionId,
        layout: JSON.stringify(layout),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: webchatWorkspaceLayouts.sessionId,
        set: {
          layout: JSON.stringify(layout),
          updatedAt: new Date(),
        },
      });
  }

  /**
   * Saves a new link. False, and nothing saved, when `sourceKey` names a file
   * that already has a live link.
   */
  async createSharedChat(input: {
    id: string;
    sessionId: string;
    title: string;
    snapshot: string;
    layout: string;
    projectPath?: string | null;
    kind?: SharedChatKind;
    sourceKey?: string | null;
  }): Promise<boolean> {
    const rows = await this.db
      .insert(sharedChats)
      .values({
        id: input.id,
        sessionId: input.sessionId,
        title: input.title,
        snapshot: input.snapshot,
        layout: input.layout,
        projectPath: input.projectPath ?? null,
        kind: input.kind ?? "chat",
        sourceKey: input.sourceKey ?? null,
        createdAt: new Date(),
        revokedAt: null,
      })
      .onConflictDoNothing()
      .returning({ id: sharedChats.id });
    return rows.length > 0;
  }

  /** The live link of the file `sourceKey` names, or null. */
  async getLiveSharedFile(sourceKey: string): Promise<StoredSharedChat | null> {
    const rows = await this.db
      .select()
      .from(sharedChats)
      .where(and(eq(sharedChats.sourceKey, sourceKey), isNull(sharedChats.revokedAt)))
      .limit(1);
    return rows[0] ?? null;
  }

  /** The live links of the files `sourceKeys` name. */
  async liveSharedFiles(
    sourceKeys: readonly string[],
  ): Promise<{ id: string; sourceKey: string; snapshot: string }[]> {
    if (sourceKeys.length === 0) return [];
    const rows = await this.db
      .select({
        id: sharedChats.id,
        sourceKey: sharedChats.sourceKey,
        snapshot: sharedChats.snapshot,
      })
      .from(sharedChats)
      .where(and(inArray(sharedChats.sourceKey, [...sourceKeys]), isNull(sharedChats.revokedAt)));
    return rows.flatMap((row) => (row.sourceKey ? [{ ...row, sourceKey: row.sourceKey }] : []));
  }

  /**
   * Gives live file link `id` a new copy to open, keeping its token. Answers
   * the copy it opened before, or null when the link is no longer live.
   */
  async updateSharedFile(
    id: string,
    input: { title: string; snapshot: string },
  ): Promise<{ snapshot: string } | null> {
    return this.db.transaction((tx) => {
      const before = tx
        .select({ snapshot: sharedChats.snapshot })
        .from(sharedChats)
        .where(
          and(eq(sharedChats.id, id), eq(sharedChats.kind, "file"), isNull(sharedChats.revokedAt)),
        )
        .get();
      if (!before) return null;
      tx.update(sharedChats)
        .set({ title: input.title, snapshot: input.snapshot })
        .where(eq(sharedChats.id, id))
        .run();
      return before;
    });
  }

  /** A live (non-revoked) share by token, or null if missing/revoked. */
  async getSharedChat(id: string): Promise<StoredSharedChat | null> {
    const rows = await this.db
      .select({
        id: sharedChats.id,
        sessionId: sharedChats.sessionId,
        title: sharedChats.title,
        snapshot: sharedChats.snapshot,
        layout: sharedChats.layout,
        projectPath: sharedChats.projectPath,
        kind: sharedChats.kind,
        mode: sharedChats.mode,
        createdAt: sharedChats.createdAt,
        revokedAt: sharedChats.revokedAt,
      })
      .from(sharedChats)
      .where(eq(sharedChats.id, id))
      .limit(1);
    const row = rows[0];
    if (!row || row.revokedAt) return null;
    return row;
  }

  /** All non-revoked shares for a session, newest first (management list). */
  async listSharedChatsBySession(sessionId: string): Promise<StoredSharedChatSummary[]> {
    return this.db
      .select({
        id: sharedChats.id,
        title: sharedChats.title,
        kind: sharedChats.kind,
        createdAt: sharedChats.createdAt,
      })
      .from(sharedChats)
      .where(and(eq(sharedChats.sessionId, sessionId), isNull(sharedChats.revokedAt)))
      .orderBy(desc(sharedChats.createdAt));
  }

  /**
   * Every live share of the chats `ownerKey` owns, newest first. A chat with
   * no owner is the guardian's; a null owner (no one signed in) owns none.
   */
  async listSharedChatsByOwner(ownerKey: string | null): Promise<StoredOwnerSharedChat[]> {
    if (ownerKey === null) return [];
    return this.db
      .select({
        id: sharedChats.id,
        title: sharedChats.title,
        kind: sharedChats.kind,
        createdAt: sharedChats.createdAt,
        sessionId: sharedChats.sessionId,
        chatName: romeSessions.name,
        chatAgentName: romeSessions.agentName,
        chatOwnerKey: romeSessions.ownerKey,
      })
      .from(sharedChats)
      .innerJoin(romeSessions, eq(romeSessions.id, sharedChats.sessionId))
      .where(
        and(
          isNull(sharedChats.revokedAt),
          ownerKey === "guardian"
            ? or(eq(romeSessions.ownerKey, ownerKey), isNull(romeSessions.ownerKey))
            : eq(romeSessions.ownerKey, ownerKey),
        ),
      )
      .orderBy(desc(sharedChats.createdAt), desc(sharedChats.id));
  }

  /**
   * Soft-delete (revoke) a share. Answers the live row it revoked, its kind
   * and what it held, or null when there was none.
   */
  async revokeSharedChat(id: string): Promise<{ kind: SharedChatKind; snapshot: string } | null> {
    const rows = await this.db
      .update(sharedChats)
      .set({ revokedAt: new Date() })
      .where(and(eq(sharedChats.id, id), isNull(sharedChats.revokedAt)))
      .returning({ kind: sharedChats.kind, snapshot: sharedChats.snapshot });
    return rows[0] ?? null;
  }

  async deleteMessagesBySession(sessionId: string) {
    // One transaction so trace block rows can't outlive (or orphan) their
    // stub message rows — same crash-safety contract as deleteSession.
    await this.db.transaction((tx) => {
      const prompts = systemPromptRefsOf(tx, [sessionId]);
      tx.delete(romeAgentTraceBlocks).where(eq(romeAgentTraceBlocks.sessionId, sessionId)).run();
      forgetUnusedSystemPrompts(tx, prompts);
      tx.delete(romeAgentMessages).where(eq(romeAgentMessages.sessionId, sessionId)).run();
      tx.delete(romeAgentMessagePlatformIds)
        .where(eq(romeAgentMessagePlatformIds.sessionId, sessionId))
        .run();
      ChatOutputsRepository.deleteIn(tx, [sessionId]);
    });
  }

  async getTurnFeedback(sessionId: string, turnId: string): Promise<StoredTurnFeedback | null> {
    const rows = await this.db
      .select({
        rating: webchatTurnFeedback.rating,
        comment: webchatTurnFeedback.comment,
        updatedAt: webchatTurnFeedback.updatedAt,
      })
      .from(webchatTurnFeedback)
      .where(
        and(eq(webchatTurnFeedback.sessionId, sessionId), eq(webchatTurnFeedback.turnId, turnId)),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** Every feedback row of the session, by turn id. A session has at most one per turn. */
  async listTurnFeedback(sessionId: string): Promise<Map<string, StoredTurnFeedback>> {
    const rows = await this.db
      .select({
        turnId: webchatTurnFeedback.turnId,
        rating: webchatTurnFeedback.rating,
        comment: webchatTurnFeedback.comment,
        updatedAt: webchatTurnFeedback.updatedAt,
      })
      .from(webchatTurnFeedback)
      .where(eq(webchatTurnFeedback.sessionId, sessionId));
    return new Map(rows.map(({ turnId, ...row }) => [turnId, row]));
  }

  /**
   * Write-once insert: atomically commit a feedback row for (sessionId, turnId)
   * via INSERT ... ON CONFLICT DO NOTHING. Returns the stored row on success,
   * or `null` if the composite PK already exists. The route turns `null` into
   * a 409 so a racing second POST cannot silently overwrite the first.
   */
  async insertTurnFeedback(
    sessionId: string,
    turnId: string,
    rating: TurnFeedbackRating,
    comment: string | null,
  ): Promise<StoredTurnFeedback | null> {
    const now = new Date();
    const inserted = await this.db
      .insert(webchatTurnFeedback)
      .values({
        sessionId,
        turnId,
        rating,
        comment,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [webchatTurnFeedback.sessionId, webchatTurnFeedback.turnId],
      })
      .returning({
        rating: webchatTurnFeedback.rating,
        comment: webchatTurnFeedback.comment,
        updatedAt: webchatTurnFeedback.updatedAt,
      });
    return inserted[0] ?? null;
  }
}

/** One card or pending approval a chat waits on its owner for; `since` is when it was said, epoch milliseconds. */
export type OpenWaitItem =
  | {
      kind: "card";
      id: string;
      messageId: string;
      render: { builtin?: boolean; componentId: string; props?: Record<string, unknown> } | null;
      since: number;
    }
  | { kind: "approval"; id: string; since: number };

/** The open cards of a `sessionOpenCards` column; a malformed one is left out. */
function parseOpenCards(json: string | null): OpenWaitItem[] {
  if (!json) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): OpenWaitItem[] => {
    const { id, messageId, render, at } = (row ?? {}) as Record<string, unknown>;
    if (typeof at !== "number") return [];
    const rendered = cardRender(render);
    // A card with no tool use id is named by its message.
    const named = typeof id === "string" ? id : String(messageId);
    return [
      { kind: "card", id: named, messageId: String(messageId), render: rendered, since: at * 1000 },
    ];
  });
}

/** A card a chat asked, with the answer sent to it, if one was. */
export interface AskedQuestion {
  id: string;
  messageId: string;
  render: { builtin?: boolean; componentId: string; props?: Record<string, unknown> } | null;
  since: number;
  /** What the answer sent, `{ dismissed: true }` for a dismissal; absent while unanswered. */
  output?: Record<string, unknown>;
}

/** An approval a chat asked for, whatever became of it. */
export interface AskedApproval {
  id: string;
  status: string;
  executionState?: string | null;
  resolvedBy: string | null;
  description: string;
  payload: unknown;
  since: number;
}

/** What a task chat asked its owner: its cards, oldest first, and its approvals. */
export interface TaskChatCards {
  questions: AskedQuestion[];
  approvals: AskedApproval[];
}

/**
 * The cards of a `sessionInteractions` column, each with the answer sent to
 * it: an answer closes the newest card of its id asked before it, since a
 * later turn can ask again under the same id.
 */
function questionsOf(json: string | null): AskedQuestion[] {
  if (!json) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const asked: AskedQuestion[] = [];
  const open = new Map<string, AskedQuestion>();
  const parsed = rows
    .map((row) => (row ?? {}) as Record<string, unknown>)
    .filter((row) => typeof row.id === "string" && typeof row.at === "number")
    .sort((a, b) => (a.at as number) - (b.at as number));
  for (const row of parsed) {
    const id = row.id as string;
    if (row.type === "pending_interaction") {
      const render = cardRender(row.render);
      const question: AskedQuestion = {
        id,
        messageId: String(row.messageId),
        render,
        since: (row.at as number) * 1000,
      };
      asked.push(question);
      open.set(id, question);
    } else {
      const question = open.get(id);
      if (!question) continue;
      open.delete(id);
      question.output =
        row.output && typeof row.output === "object" ? (row.output as Record<string, unknown>) : {};
    }
  }
  return asked;
}

/** How a card renders, when its column holds a usable one. */
export function cardRender(
  render: unknown,
): { builtin?: boolean; componentId: string; props?: Record<string, unknown> } | null {
  return render &&
    typeof render === "object" &&
    typeof (render as { componentId?: unknown }).componentId === "string"
    ? (render as { builtin?: boolean; componentId: string; props?: Record<string, unknown> })
    : null;
}

/** The text a message's stored parts hold when one is approval `approvalId`'s card. */
export function approvalCardNeedle(approvalId: string): string {
  return JSON.stringify({ approvalId }).slice(1, -1);
}
