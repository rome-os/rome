// The dashboard's read model of a chat: what the guardian sees when they open
// a chat or a session, search their chats, or glance at a badge. Nothing here
// writes. Vocabulary: docs/domains/chats.md.
//
// It has two renders over one shape, a column of turns with the words around
// them. A chat transcript is Chats' one read (`MessageRepository.read`) with
// Agents' turn link attached to each message (`TurnLinks.turnsOf`). A session
// with no chat (a subagent, a fork, a handoff) keeps its turns' prompts and
// answers itself, and its transcript reads them.
// Either way each turn's trace is read apart, as a record whose blocks load
// only when the guardian opens the turn.
//
// The dashboard addresses a chat by the id of the agent's `rome_sessions` row
// it opened, as every dashboard route does today, and the session row names
// its chat. For a dashboard chat that is the chat's own id. For a chat on a
// messaging platform it is one of Rome's speakers there, and the transcript shows
// the whole place: every line said in it, every turn any of Rome's agents
// took there, once.
//
// Nothing reads through it yet: the dashboard still reads its legacy tables
// until the Chats switch moves it here.

import { shownSql, TASK_CHAT_TRIGGER_KIND } from "./privacy.js";
import { type SQL, sql } from "drizzle-orm";
import { automatedSource } from "./automated-source.js";
import type { AgentInputState, ChatId } from "@rome-os/app-runtime";
import { CHAT_MESSAGES, CHATS } from "../chats/storage/messages-sql.js";
import type { SaidMessage } from "../chats/storage/message.js";
import { MessageRepository } from "../chats/storage/message-repository.js";
import { placeIn, type Place } from "../chats/storage/place.js";
import type { DrizzleDb } from "../db/index.js";
import { TurnLinks, type TurnLink } from "../sessions/turn-links.js";

/** How the dashboard draws a line. A line from Rome names the agent that said
 *  it; a line that prompted a turn is the guardian's (or a visitor's) input;
 *  anything else said in the place is a notification the agent catches up on. */
export type TranscriptRole = "user" | "assistant" | "notification";

export interface TranscriptLine {
  /** The line's id outside Rome: a chat line's adapter key, unique in its
   *  chat, or the session's own line id. */
  id: string;
  /** The agent session the line's turn ran in, or the opened session when the
   *  line belongs to no turn. */
  sessionId: string;
  turnId: string | null;
  inputState: AgentInputState | null;
  role: TranscriptRole;
  /** The line's parts as JSON. */
  content: string;
  /** Who said it, by account (`guardian`, `visitor:<id>`, a platform account),
   *  with the name the line gave. Null on a line that kept no sender. */
  senderAccountId: string | null;
  senderName: string | null;
  createdAt: Date;
}

/** One agent turn, by the agent session it ran in. */
export interface TurnRef {
  sessionId: string;
  turnId: string;
}

/** The record of what a turn did. Its blocks are read on their own, by `id`,
 *  when the dashboard summarizes or opens it. */
export interface TurnTrace extends TurnRef {
  id: string;
  createdAt: Date;
}

/** Lines oldest first, and the trace of each turn they show. */
export interface Transcript {
  lines: TranscriptLine[];
  traces: TurnTrace[];
}

export interface ChatSearchHit {
  chatId: string;
  messageId: string;
  role: TranscriptRole;
  snippet: string;
  createdAt: Date;
  /** What matched: a line, or only the chat's name, when the line is the
   *  chat's latest. */
  matched: "line" | "name";
}

interface SearchRow {
  line: number;
  id: string;
  chat_id: string;
  from_rome: number;
  text: string;
  said_at: number;
}

// A task chat whose task ended waits on no one: its open cards are closed
// (concierge/task-cards.ts), and the list, the task card and the Concierge's
// activity must not say it waits. The session index makes it one lookup.
export const sessionTaskEnded = sql`exists (
  select 1 from "task_chats" t
  where t."session_id" = "rome_sessions"."id" and t."ended_at" is not null
)`;

/**
 * Whether the session in the current `rome_sessions` row waits on the
 * guardian, read from Chats: a card (question, connect-AI, app component) in
 * a line from Rome after the last prompt where the session's speaker stands,
 * or an approval still pending in this chat. Any answer to a card is a line
 * prompting a turn, the guardian's own or one Concierge relays for them, so a
 * card after the last one is still open. `seq` is the order Chats recorded
 * lines in. The last prompt is found once per session (`last`) rather than
 * once per line from Rome, which walked the place again for each line. The
 * pending approvals' chats are collected once per list rather than scanned
 * per chat.
 * json_valid and the object check skip lines whose parts are not a block
 * array, which would otherwise fail the whole list. The Chats version of the
 * legacy `sessionAwaitingGuardian` (webchat/repository.ts), for a
 * select over `rome_sessions`.
 */
export const chatsSessionAwaitingGuardian = sql<boolean>`(not ${sessionTaskEnded} and (exists (
  select 1 from (
    select coalesce(max(u."seq"), 0) as "cut" from ${CHAT_MESSAGES} u
    where u."chat_id" = "rome_sessions"."chat_id" and u."thread_id" is "rome_sessions"."thread_id"
    and exists (select 1 from "agent_turn_messages" ul where ul."message_id" = u."id" and ul."role" = 'prompt')
  ) last
  cross join ${CHAT_MESSAGES} m
  cross join json_each(m."parts") part
  where m."chat_id" = "rome_sessions"."chat_id" and m."thread_id" is "rome_sessions"."thread_id"
  and m."seq" > last."cut"
  and m."sender_agent" is not null and json_valid(m."parts")
  and case when part."type" = 'object' then json_extract(part."value", '$.type') end = 'pending_interaction'
) or "rome_sessions"."id" in (
  select json_extract(a."payload", '$.channelContext.threadId') from "approvals" a
  where a."status" = 'pending'
  and json_extract(a."payload", '$.channelContext.threadId') is not null
)))`.mapWith(Boolean);

/**
 * The session's open cards, as a JSON array of { id, messageId, render, at }:
 * the cards after its last prompt that `chatsSessionAwaitingGuardian` counts
 * open, `at` in unix seconds. Pending approvals are read apart.
 */
export const chatsSessionOpenCards = sql<string | null>`(
  select json_group_array(json_object(
    'id', json_extract(part."value", '$.toolUseId'),
    'messageId', m."key",
    'render', json(json_extract(part."value", '$.render')),
    'at', m."said_at"
  )) from (
    select coalesce(max(u."seq"), 0) as "cut" from ${CHAT_MESSAGES} u
    where u."chat_id" = "rome_sessions"."chat_id" and u."thread_id" is "rome_sessions"."thread_id"
    and exists (select 1 from "agent_turn_messages" ul where ul."message_id" = u."id" and ul."role" = 'prompt')
  ) last
  cross join ${CHAT_MESSAGES} m
  cross join json_each(m."parts") part
  where m."chat_id" = "rome_sessions"."chat_id" and m."thread_id" is "rome_sessions"."thread_id"
  and m."seq" > last."cut"
  and m."sender_agent" is not null and json_valid(m."parts")
  and case when part."type" = 'object' then json_extract(part."value", '$.type') end = 'pending_interaction'
)`;

/**
 * Every card the session asked and every answer sent to one, as a JSON array
 * of { type, id, messageId, render, output, at }: the Chats version of the
 * legacy `sessionInteractions`.
 */
export const chatsSessionInteractions = sql<string | null>`(
  select json_group_array(json_object(
    'type', json_extract(part."value", '$.type'),
    'id', json_extract(part."value", '$.toolUseId'),
    'messageId', m."key",
    'render', json(json_extract(part."value", '$.render')),
    'output', json(json_extract(part."value", '$.output')),
    'at', m."said_at"
  ))
  from ${CHAT_MESSAGES} m
  cross join json_each(m."parts") part
  where m."chat_id" = "rome_sessions"."chat_id" and m."thread_id" is "rome_sessions"."thread_id"
  and json_valid(m."parts")
  and case when part."type" = 'object' then json_extract(part."value", '$.type') end
    in ('pending_interaction', 'interaction_result')
)`;

/**
 * When the session's owner last said something in it, unix seconds, or null:
 * the newest line said by a person, not by Rome's agents or on an app's,
 * routine's or agent's behalf.
 */
export const chatsSessionOwnerSpokeAt = sql<number | null>`(
  select max(m."said_at") from ${CHAT_MESSAGES} m
  where m."chat_id" = "rome_sessions"."chat_id" and m."thread_id" is "rome_sessions"."thread_id"
  and m."sender_agent" is null
  and coalesce(m."sender_account_id", '') not like 'automated::%'
)`;

const SNIPPET_CONTEXT = 40;
const SNIPPET_LENGTH = 160;
const LIKE_ESCAPE = "\\";

export class ChatReadModel {
  private readonly messages: Pick<MessageRepository, "read">;
  private readonly links: Pick<TurnLinks, "turnsOf">;

  constructor(
    private readonly db: DrizzleDb,
    deps: {
      messages?: Pick<MessageRepository, "read">;
      links?: Pick<TurnLinks, "turnsOf">;
    } = {},
  ) {
    this.messages = deps.messages ?? new MessageRepository(db);
    this.links = deps.links ?? new TurnLinks(db);
  }

  /**
   * The chat the session stands in, as the dashboard draws it, oldest first:
   * every message said in the place, in the order it was said, each with the
   * turn it prompted or answered. A message two of Rome's agents both took a
   * turn on is drawn under the first link, so it is never drawn twice. Every
   * message recorded in the place is drawn, so where each of Rome's accounts
   * holds its own copy of one (#1670), each copy is. Null when the session
   * stands in no chat.
   */
  async chatTranscript(sessionId: string): Promise<Transcript | null> {
    const speaker = await this.speakerOf(sessionId);
    if (!speaker) return null;
    const { place, since } = speaker;
    // A speaker sees what was said where it stands from when it joined: a line
    // said in a group before Rome's account was there never reached it.
    const read = await this.messages.read(place);
    return this.transcriptOf(
      sessionId,
      read.messages.filter((message) => message.at >= since),
    );
  }

  private async transcriptOf(
    sessionId: string,
    messages: readonly SaidMessage[],
  ): Promise<Transcript> {
    const ids = messages.map((message) => message.id);
    const links = this.links.turnsOf(ids);
    const lines = messages.map((message) => chatLine(message, links.get(message.id), sessionId));
    // Every turn a shown line prompted or answered has its trace shown, also
    // one whose lines are drawn under another agent's turn.
    const turns = await this.turnsAt(ids);
    return { lines, traces: await this.tracesOf(turns) };
  }

  /** Every turn that prompted on or answered with one of `messageIds`. */
  private async turnsAt(messageIds: readonly number[]): Promise<TurnRef[]> {
    if (messageIds.length === 0) return [];
    return (
      await this.db.all<{ session_id: string; turn_id: string }>(sql`
        SELECT DISTINCT session_id, turn_id FROM agent_turn_messages
        WHERE message_id IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))
          AND role IN ('prompt', 'answer') AND turn_id IS NOT NULL
      `)
    ).map((row) => ({ sessionId: row.session_id, turnId: row.turn_id }));
  }

  /**
   * The lines of a session that stands in no chat (a subagent, a fork, a
   * handoff), from the prompts, answers and traces it keeps itself, oldest
   * first, in the order they were said.
   */
  async sessionTranscript(sessionId: string): Promise<Transcript> {
    const rows = await this.db.all<{
      id: string;
      turn_id: string | null;
      input_state: AgentInputState | null;
      role: TranscriptRole | "trace";
      content: string;
      sender_name: string | null;
      at: number;
    }>(sql`
      SELECT id, turn_id, input_state, role,
        -- A trace's blocks load only when the guardian opens it.
        CASE WHEN role = 'trace' THEN '[]' ELSE content END AS content,
        json_extract(actor, '$.email') AS sender_name,
        created_at AS at
      FROM rome_agent_messages WHERE session_id = ${sessionId}
      ORDER BY created_at, rowid`);
    const lines: TranscriptLine[] = [];
    const traces: TurnTrace[] = [];
    for (const row of rows) {
      const createdAt = new Date(row.at * 1000);
      if (row.role !== "trace") {
        lines.push({
          id: row.id,
          sessionId,
          turnId: row.turn_id,
          inputState: row.input_state,
          role: row.role,
          content: row.content,
          senderAccountId: null,
          senderName: row.sender_name,
          createdAt,
        });
      } else if (row.turn_id !== null) {
        traces.push({ id: row.id, sessionId, turnId: row.turn_id, createdAt });
      }
    }
    return { lines, traces };
  }

  /** The place the session stands in, its chat and its thread, and when the
   *  speaker joined it. */
  private async speakerOf(sessionId: string): Promise<{ place: Place; since: Date } | null> {
    const [row] = await this.db.all<{
      platform: string;
      chat_id: number;
      thread_id: string | null;
      created_at: number;
    }>(sql`
      SELECT c.platform, c.id AS chat_id, r.thread_id, r.created_at
      FROM rome_sessions r JOIN ${CHATS} c ON c.id = r.chat_id
      WHERE r.id = ${sessionId}
    `);
    if (!row) return null;
    return {
      place: placeIn(
        { platform: row.platform, id: row.chat_id },
        (row.thread_id ?? undefined) as ChatId | undefined,
      ),
      since: new Date(row.created_at * 1000),
    };
  }

  /** The trace of each of `refs` that has one. */
  private async tracesOf(refs: readonly TurnRef[]): Promise<TurnTrace[]> {
    const turns = new Map<string, TurnRef>();
    for (const ref of refs) turns.set(JSON.stringify([ref.sessionId, ref.turnId]), ref);
    if (turns.size === 0) return [];
    // The turns go in as one JSON value, so a long history binds one
    // parameter however many turns it shows.
    const wanted = JSON.stringify([...turns.values()].map((turn) => [turn.sessionId, turn.turnId]));
    const rows = await this.db.all<{
      id: string;
      session_id: string;
      turn_id: string;
      created_at: number;
    }>(sql`
      WITH wanted(session_id, turn_id) AS (
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${wanted})
      )
      SELECT t.id, t.session_id, t.turn_id, t.created_at
      -- CROSS JOIN keeps the wanted turns outside, so each finds its trace
      -- by turn id. Left to choose, SQLite walks every trace in the database
      -- and scans the wanted list for each.
      FROM wanted w
      CROSS JOIN rome_agent_messages t
        ON t.session_id = w.session_id AND t.turn_id = w.turn_id AND t.role = 'trace'
      ORDER BY t.created_at, t.rowid
    `);
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      createdAt: new Date(row.created_at * 1000),
    }));
  }

  /**
   * The dashboard chats whose lines hold every whitespace-separated term of
   * `query`, case-insensitive, each with its most recent matching line and a
   * snippet around the first hit, most recent first. Task chats and the other
   * chats each get up to `limit`, so the many task chats never crowd the main
   * chat and topic chats out.
   *
   * With `nameLimit`, up to that many more chats of each kind follow whose
   * name holds every term but whose hit is not among those, each with its
   * latest line from Rome (else its latest line) as the snippet, most recent
   * activity first. `visibleTo` keeps only the chats a search shows that
   * owner, and `installedApps` only the chats with no app or one of those
   * apps, before the limits.
   */
  async search(
    query: string,
    limit: number,
    visibleTo?: string | null,
    installedApps?: readonly string[],
    nameLimit = 0,
  ): Promise<ChatSearchHit[]> {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const shown =
      visibleTo === undefined
        ? sql``
        : sql`AND ${shownSql(
            {
              id: sql`s.id`,
              agentName: sql`s.agent_name`,
              ownerKey: sql`s.owner_key`,
              triggerKind: sql`s.trigger_kind`,
            },
            visibleTo,
          )}`;
    const ofInstalledApp =
      installedApps === undefined
        ? sql``
        : installedApps.length === 0
          ? sql`AND s.app_id IS NULL`
          : sql`AND (s.app_id IS NULL OR s.app_id IN (${sql.join(
              installedApps.map((id) => sql`${id}`),
              sql`, `,
            )}))`;
    const isTask = sql`coalesce(s.trigger_kind, '') = ${TASK_CHAT_TRIGGER_KIND}`;
    const rows = await this.db.all<SearchRow>(sql`
      SELECT m.id AS line, m.key AS id, hit.chat_id,
        m.sender_agent IS NOT NULL AS from_rome, m.text, m.said_at
      FROM (
        -- Each kind ranks its chats by their latest matching line.
        SELECT line, chat_id,
          row_number() OVER (PARTITION BY task ORDER BY said_at DESC, line DESC) AS rank
        FROM (
          SELECT m.id AS line, s.id AS chat_id, m.said_at, ${isTask} AS task,
            row_number() OVER (PARTITION BY s.id ORDER BY m.said_at DESC, m.id DESC) AS nth
          -- CROSS JOIN keeps the lines outside: one pass over them, which the
          -- match needs anyway, and the joins only for the lines that match.
          -- Left to choose, SQLite reaches every line through each chat's index.
          FROM ${CHAT_MESSAGES} m
          CROSS JOIN ${CHATS} c ON c.id = m.chat_id AND c.platform = 'webchat'
          -- A speaker finds what its transcript draws: its own thread, from
          -- when it joined.
          CROSS JOIN rome_sessions s ON s.chat_id = c.id AND m.thread_id IS s.thread_id
            AND m.said_at >= s.created_at
          WHERE ${termsIn(sql`m.text`, terms)} ${shown} ${ofInstalledApp}
        ) WHERE nth = 1
      ) hit
      -- Only the lines that are shown carry their text out of the ranking.
      CROSS JOIN ${CHAT_MESSAGES} m ON m.id = hit.line
      WHERE hit.rank <= ${limit}
      ORDER BY m.said_at DESC, m.id DESC
    `);
    const found = rows.map((row) => row.chat_id);
    const named =
      nameLimit > 0
        ? await this.db.all<SearchRow>(sql`
      SELECT m.id AS line, m.key AS id, named.chat_id,
        m.sender_agent IS NOT NULL AS from_rome, m.text, m.said_at
      FROM (
        SELECT s.id AS chat_id, s.chat_id AS place, s.thread_id, s.created_at AS since,
          row_number() OVER (PARTITION BY ${isTask} ORDER BY s.activity_at DESC, s.id DESC) AS rank
        FROM rome_sessions s
        CROSS JOIN ${CHATS} c ON c.id = s.chat_id AND c.platform = 'webchat'
        WHERE ${termsIn(sql`s.name`, terms)} ${shown} ${ofInstalledApp}
          AND s.id NOT IN (SELECT value FROM json_each(${JSON.stringify(found)}))
      ) named
      -- The chat's latest line from Rome says where it got to; a chat Rome
      -- has not answered yet shows its latest line.
      CROSS JOIN ${CHAT_MESSAGES} m ON m.id = coalesce(
        (${latestLine(sql`AND l.sender_agent IS NOT NULL`)}),
        (${latestLine(sql``)})
      )
      WHERE named.rank <= ${nameLimit}
      ORDER BY m.said_at DESC, m.id DESC
    `)
        : [];
    // A hit draws as its line does in the transcript, under the line's
    // first turn link whichever speaker holds it.
    const links = this.links.turnsOf([...rows, ...named].map((row) => row.line));
    const hit = (row: SearchRow, snippet: string | null, matched: ChatSearchHit["matched"]) =>
      snippet
        ? [
            {
              chatId: row.chat_id,
              messageId: row.id,
              role: row.from_rome
                ? ("assistant" as const)
                : links.get(row.line)?.role === "prompt"
                  ? ("user" as const)
                  : ("notification" as const),
              snippet,
              createdAt: new Date(row.said_at * 1000),
              matched,
            },
          ]
        : [];
    return [
      ...rows.flatMap((row) => hit(row, snippetAround(flatten(row.text), terms), "line")),
      ...named.flatMap((row) => hit(row, snippetFromStart(flatten(row.text)), "name")),
    ];
  }

  /**
   * The lines from Rome the chat got since the guardian last read it that
   * count as unread (see `countsAsUnread`), counting at most `cap`, and the
   * oldest one's id. A chat never marked read has none. Times have
   * one-second precision, so a line in the same second as the mark is read.
   */
  async unread(sessionId: string, cap: number): Promise<{ count: number; firstId: string | null }> {
    const none = { count: 0, firstId: null };
    const speaker = await this.speakerOf(sessionId);
    const [mark] = await this.db.all<{ at: number | null }>(sql`
      SELECT last_seen_activity_at AS at FROM rome_sessions WHERE id = ${sessionId}
    `);
    if (!speaker || mark?.at == null) return none;
    const { place } = speaker;
    // A line an agent posted as a turn's prompt reads as the guardian's, not
    // as a reply. Lines are read in batches until `cap` replies are found.
    let count = 0;
    let firstId: string | null = null;
    let after: { at: number; seq: number } | null = null;
    for (;;) {
      const from = after
        ? sql`(m.said_at, m.seq) > (${after.at}, ${after.seq})`
        : sql`m.said_at > ${mark.at}`;
      const lines: UnreadLine[] = await this.db.all<UnreadLine>(sql`
        SELECT m.key, m.parts, m.said_at AS at, m.seq FROM ${CHAT_MESSAGES} m
        WHERE m.chat_id = ${place.chat.id} AND m.thread_id IS ${place.threadId ?? null}
          AND m.sender_agent IS NOT NULL
          AND ${from}
          AND NOT EXISTS (SELECT 1 FROM agent_turn_messages l
            WHERE l.message_id = m.id AND l.role = 'prompt')
        ORDER BY m.said_at, m.seq LIMIT ${UNREAD_BATCH}
      `);
      for (const line of lines) {
        if (!countsAsUnread(line.parts)) continue;
        firstId ??= line.key;
        if (++count >= cap) return { count, firstId };
      }
      const last = lines.at(-1);
      if (!last || lines.length < UNREAD_BATCH) break;
      after = { at: last.at, seq: last.seq };
    }
    return { count, firstId };
  }

  /** How many lines from Rome count as unread in the chat, at most `cap`. */
  async unreadCount(sessionId: string, cap: number): Promise<number> {
    return (await this.unread(sessionId, cap)).count;
  }
}

function chatLine(
  message: SaidMessage,
  link: TurnLink | undefined,
  openedSessionId: string,
): TranscriptLine {
  const prompt = link?.role === "prompt";
  const accountId = message.saidBy?.account.id;
  // A dashboard source account is attribution, not a person an app can address.
  const sourceId =
    message.saidBy?.agent ??
    (accountId?.startsWith("automated::")
      ? accountId
      : accountId?.startsWith("agent:")
        ? accountId.slice(6)
        : undefined);
  const source =
    prompt && message.place.chat.platform === "webchat" ? automatedSource(sourceId) : null;
  return {
    id: message.key,
    sessionId: link?.sessionId ?? openedSessionId,
    turnId: link?.turnId ?? null,
    inputState: link?.inputState ?? null,
    role:
      message.direction === "fromRome" && !source ? "assistant" : prompt ? "user" : "notification",
    content: message.parts,
    senderAccountId: source ? null : (accountId ?? null),
    senderName: source ? "Automation" : (message.senderName ?? null),
    createdAt: message.at,
  };
}

type UnreadLine = { key: string; parts: string; at: number; seq: number };

/** How many lines since the read mark an unread count reads at a time. */
const UNREAD_BATCH = 500;

/**
 * The parts that make a line from Rome a reply the guardian has not read, and
 * the fields each needs to be drawn: words, a task card, an approval or
 * question, a widget, a routine draft, a connect card. Apps can store parts
 * as given, and a client drops one without these fields (the web's
 * `parse-entries.ts`), so such a part is no reply. Errors, provider and model
 * notices, reply marks, comments, turn recaps and the record of an answered
 * question are not replies. A card counts by its arrival, whether or not it
 * was settled since, so settling one elsewhere changes no count. Every client
 * shows this one count, so the sidebar and the chat agree.
 */
const UNREAD_PARTS: Readonly<Record<string, Record<string, "string" | "object">>> = {
  text: { content: "string" },
  task_chat: { chatId: "string", title: "string" },
  approval_card: {
    approvalId: "string",
    actionName: "string",
    preview: "object",
    status: "string",
  },
  pending_interaction: { toolUseId: "string", appId: "string", render: "object" },
  widget: { toolUseId: "string", appId: "string", text: "string" },
  routine_draft_card: { toolUseId: "string", draft: "object" },
  connect_card: { service: "string", label: "string", connect: "object" },
};

function isReply(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const p = part as Record<string, unknown>;
  const required = typeof p.type === "string" ? UNREAD_PARTS[p.type] : undefined;
  if (!required || !Object.hasOwn(UNREAD_PARTS, p.type as string)) return false;
  for (const [field, kind] of Object.entries(required)) {
    const value = p[field];
    if (kind === "object" ? !value || typeof value !== "object" : typeof value !== kind)
      return false;
  }
  if (p.type === "text") return (p.content as string).trim() !== "";
  // A widget is one of the app's components or a card described as data.
  if (p.type === "widget")
    return typeof p.componentId === "string" || (!!p.ui && typeof p.ui === "object");
  return true;
}

/** Whether a line from Rome with `parts` (JSON) counts as unread. */
export function countsAsUnread(parts: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(parts);
  } catch {
    return false;
  }
  return Array.isArray(parsed) && parsed.some(isReply);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `${LIKE_ESCAPE}${character}`);
}

/** Whether `column` holds every one of `terms`, which are lower case. */
function termsIn(column: SQL, terms: readonly string[]): SQL {
  return sql.join(
    terms.map(
      (term) => sql`lower(${column}) LIKE ${`%${escapeLike(term)}%`} ESCAPE ${LIKE_ESCAPE}`,
    ),
    sql` AND `,
  );
}

/** The id of the `named` chat's latest line with words, narrowed by `where`. */
function latestLine(where: SQL): SQL {
  return sql`SELECT l.id FROM ${CHAT_MESSAGES} l
    WHERE l.chat_id = named.place AND l.thread_id IS named.thread_id
      AND l.said_at >= named.since AND l.text <> '' ${where}
    ORDER BY l.said_at DESC, l.id DESC LIMIT 1`;
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function snippetAround(text: string, terms: string[]): string | null {
  const lowered = text.toLocaleLowerCase();
  let firstHit = Number.POSITIVE_INFINITY;
  for (const term of terms) {
    const at = lowered.indexOf(term);
    if (at === -1) return null;
    if (at < firstHit) firstHit = at;
  }
  let start = Math.max(0, firstHit - SNIPPET_CONTEXT);
  if (start > 0) {
    const boundary = text.indexOf(" ", start);
    if (boundary !== -1 && boundary < firstHit) start = boundary + 1;
  }
  const end = Math.min(text.length, start + SNIPPET_LENGTH);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

/** The start of `text`, up to {@link SNIPPET_LENGTH} characters, or null
 *  when it has no words. */
function snippetFromStart(text: string): string | null {
  if (!text) return null;
  return text.length > SNIPPET_LENGTH ? `${text.slice(0, SNIPPET_LENGTH).trim()}…` : text;
}
