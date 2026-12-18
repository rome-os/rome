// What is new in the Outlook inbox since it was last read, stored as events.
// Rome Cloud's Microsoft gateway deposits each of Graph's notifications here,
// and a deposit says only that the mailbox changed. So every deposit, and
// every check of the watch, reads the inbox's message delta from where this
// Rome last stopped (through core's `core:outlook_read`: the token stays in
// core) and stores each message new in the inbox as one event, once. Reading
// from the last point is what makes a dropped or repeated notification
// harmless: the next one reads what the lost one would have.
// https://learn.microsoft.com/en-us/graph/delta-query-messages

import { outlookMessage } from "../../../api/mail-events.js";
import type { z } from "@rome-os/app-runtime";
import { randomBytes } from "node:crypto";
import type { RomeAppContext } from "@rome-os/app-runtime";
import { EventsRepo } from "../../../api/events-repo.js";
import { publishPendingEvents } from "../../../api/process-webhook.js";
import { SettingsStore } from "../../../api/settings-store.js";
import {
  MICROSOFT_PROVIDER,
  OUTLOOK_NEW_MESSAGE_TYPE,
  OUTLOOK_NEW_MESSAGE_EVENT,
} from "../../../api/topic.js";

export { MICROSOFT_PROVIDER, OUTLOOK_NEW_MESSAGE_TYPE, OUTLOOK_NEW_MESSAGE_EVENT };
export const OUTLOOK_READ_ACTION = "core:outlook_read";
export const OUTLOOK_WATCH_ACTION = "core:outlook_watch";
export const INBOX_DELTA_PATH = "/v1.0/me/mailFolders/inbox/messages/delta";
/** Pages read in one sync. The rest waits for the next notification or check. */
export const MAX_PAGES = 50;
/**
 * Mail received this long before the watch began still counts as new: the
 * subscription is made a moment before the first read, and a message that
 * arrived between them would otherwise be missed.
 */
const BASELINE_SLACK_MS = 60_000;
/**
 * Once a read ends a round, every message received before it began has been
 * read. Later reads skip mail received over an hour before that, which covers
 * clocks that disagree and mail Graph lists late, and keeps out messages only
 * marked read, whose events the event store may have dropped by then.
 */
const FLOOR_SLACK_MS = 60 * 60_000;

export type SyncContext = Pick<RomeAppContext, "db" | "log" | "runAction">;

/**
 * The state of Graph's delta a link carries: its `$deltatoken` or `$skiptoken`
 * (a delta link may carry either), and whether the round it belongs to ended
 * (`delta`) or stopped short (`next`).
 */
interface DeltaLink {
  round: "next" | "delta";
  state: Record<string, string>;
}

/**
 * Where one mailbox's inbox was last read: the last delta link, or none yet.
 * `since` (the watch's start) and `floor` (an hour before the last read that
 * ended a round began) keep changes to older mail out: a delta also reports a
 * message that was only marked read.
 */
interface Cursor {
  link: DeltaLink | null;
  since: string;
  floor?: string;
  connectionId: string;
  emailAddress: string;
}

/** The secret the gateway signs this Rome's deposits with, made on first use. */
export async function ensureMicrosoftWebhookSecret(ctx: Pick<SyncContext, "db">): Promise<string> {
  const settings = new SettingsStore(ctx.db);
  let secret = await settings.get("microsoftWebhookSecret");
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    await settings.set("microsoftWebhookSecret", secret);
  }
  return secret;
}

const mailboxKey = (mailboxId: string) => mailboxId.trim().toLowerCase();

async function readCursors(ctx: Pick<SyncContext, "db">): Promise<Record<string, Cursor>> {
  const raw = await new SettingsStore(ctx.db).get("microsoftDelta");
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, Cursor>) : {};
  } catch {
    return {};
  }
}

/** One Outlook mailbox is connected at a time: an older one's cursor goes. */
async function writeCursor(
  ctx: Pick<SyncContext, "db">,
  mailboxId: string,
  cursor: Cursor,
): Promise<void> {
  await new SettingsStore(ctx.db).set(
    "microsoftDelta",
    JSON.stringify({ [mailboxKey(mailboxId)]: cursor }),
  );
}

/**
 * Start reading the mailbox from now, unless it is already read through this
 * connection. Returns whether it is new. The first read then ends Graph's
 * first delta round, which holds only mail received since now.
 */
export async function baseline(
  ctx: Pick<SyncContext, "db">,
  input: { mailboxId: string; emailAddress: string; connectionId: string },
  now = new Date(),
): Promise<boolean> {
  const current = (await readCursors(ctx))[mailboxKey(input.mailboxId)];
  if (current?.connectionId === input.connectionId) return false;
  await writeCursor(ctx, input.mailboxId, {
    link: null,
    since: new Date(now.getTime() - BASELINE_SLACK_MS).toISOString(),
    connectionId: input.connectionId,
    emailAddress: input.emailAddress.toLowerCase(),
  });
  return true;
}

type Read = { status: string; data?: unknown; error?: string };

/** The body Graph answered, and the connection that read it. */
function replyOf(result: Read): { data: Record<string, unknown>; connectionId: string } | null {
  if (result.status !== "ok") return null;
  const reply = (result.data ?? {}) as { data?: unknown; connectionId?: unknown };
  return {
    data: (reply.data ?? {}) as Record<string, unknown>,
    connectionId: typeof reply.connectionId === "string" ? reply.connectionId : "",
  };
}

const STATE_KEYS = ["$deltatoken", "$skiptoken"] as const;

/**
 * The state tokens of a Graph `@odata.nextLink` or `@odata.deltaLink`, or null
 * when it is not one of Graph's own or carries none. Only the tokens are kept:
 * the path is the inbox's, and every other option is encoded in them.
 */
function stateOf(link: unknown): Record<string, string> | null {
  if (typeof link !== "string") return null;
  try {
    const url = new URL(link);
    if (url.origin !== "https://graph.microsoft.com") return null;
    const state: Record<string, string> = {};
    for (const key of STATE_KEYS) {
      const value = url.searchParams.get(key);
      if (value) state[key] = value;
    }
    return Object.keys(state).length > 0 ? state : null;
  } catch {
    return null;
  }
}

/** The query of one delta call: the last link's tokens, or the first round's. */
function deltaQuery(cursor: Cursor): Record<string, string> {
  if (cursor.link) return { ...cursor.link.state };
  // Only what was received since the watch began, and only messages new in
  // the inbox: the first round would list the whole inbox otherwise.
  return {
    changeType: "created",
    $select: "id,receivedDateTime",
    $filter: `receivedDateTime ge ${cursor.since}`,
  };
}

/**
 * Whether Graph refused the delta's state token: Outlook answers an expired or
 * evicted one with a 40X-series error, such as 410 or `syncStateNotFound`, and
 * a new round is the way on.
 * https://learn.microsoft.com/en-us/graph/delta-query-overview#synchronization-reset
 */
function tokenRefused(error: string | undefined, withToken: boolean): boolean {
  const status = /HTTP (\d{3})\b/.exec(error ?? "")?.[1];
  if (status === "410" || /\(\w*syncState\w*\)/i.test(error ?? "")) return true;
  return withToken && (status === "400" || status === "404");
}

export type SyncOutcome =
  | { kind: "read"; stored: number }
  /** No cursor for this mailbox: nothing is watched here. */
  | { kind: "not_watched" }
  /** Outlook is not connected, or needs reconnecting: nothing can be read until it is. */
  | { kind: "no_connection" }
  /** Graph no longer knows where this Rome stopped; a new round reads from where it had got to. */
  | { kind: "restarted" };

/**
 * Store the messages new in the mailbox's inbox since its cursor, move the
 * cursor, and publish what was stored. Throws when Graph could not be read, so
 * a deposit is delivered again.
 */
export async function syncMailbox(ctx: SyncContext, mailboxId: string): Promise<SyncOutcome> {
  const key = mailboxKey(mailboxId);
  const cursor = (await readCursors(ctx))[key];
  if (!cursor) return { kind: "not_watched" };
  const events = new EventsRepo(ctx.db);
  const startedAt = Date.now();
  const since = Math.max(Date.parse(cursor.since), Date.parse(cursor.floor ?? cursor.since));
  let link = cursor.link;
  let ended = false;
  let stored = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = (await ctx.runAction(OUTLOOK_READ_ACTION, {
      path: INBOX_DELTA_PATH,
      query: deltaQuery({ ...cursor, link }),
    })) as Read;
    const reply = replyOf(result);
    if (!reply) {
      if (tokenRefused(result.error, link !== null)) return restart(ctx, key, cursor);
      // Asking again within seconds cannot help: the guardian has to connect Outlook again.
      if (/^outlook_(not_connected|connection_broken):/.test(result.error ?? ""))
        return { kind: "no_connection" };
      throw new Error(`Outlook inbox could not be read: ${result.error ?? result.status}`);
    }
    // Outlook was connected again since the cursor was set: another account's
    // state token means nothing here, so a new round starts.
    if (reply.connectionId && reply.connectionId !== cursor.connectionId)
      return restart(ctx, key, cursor, "outlook was connected again; starting a new round");
    const receivedAt = new Date();
    for (const item of Array.isArray(reply.data.value) ? reply.data.value : []) {
      const message = (item ?? {}) as Record<string, unknown>;
      // Gone from the inbox, or a change to a message read before.
      if (message["@removed"] !== undefined || typeof message.id !== "string") continue;
      const received = Date.parse(String(message.receivedDateTime ?? ""));
      if (!Number.isFinite(received) || received < since) continue;
      const inserted = await events.insertEventIfAbsent({
        eventId: `microsoft:${key}:${message.id}`,
        topic: OUTLOOK_NEW_MESSAGE_EVENT,
        provider: MICROSOFT_PROVIDER,
        eventType: OUTLOOK_NEW_MESSAGE_TYPE,
        receivedAt,
        // Ids only: the follower reads the message when it needs it.
        payloadJson: JSON.stringify({
          mailboxId: key,
          emailAddress: cursor.emailAddress,
          messageId: message.id,
        } satisfies z.input<typeof outlookMessage>),
      });
      if (inserted) stored++;
    }
    const next = stateOf(reply.data["@odata.nextLink"]);
    if (next) {
      link = { round: "next", state: next };
      continue;
    }
    const delta = stateOf(reply.data["@odata.deltaLink"]);
    if (delta) {
      link = { round: "delta", state: delta };
      ended = true;
    } else ctx.log.warn("outlook delta page named neither a next nor a delta link", {});
    break;
  }
  if (stored > 0) await events.pruneRingBuffer();
  // A read that ran alongside may have moved the cursor already, or a restart
  // or a new connection replaced it: only an unchanged cursor moves on.
  const latest = (await readCursors(ctx))[key];
  if (
    latest?.connectionId === cursor.connectionId &&
    latest.since === cursor.since &&
    latest.floor === cursor.floor &&
    JSON.stringify(latest.link) === JSON.stringify(cursor.link)
  )
    await writeCursor(ctx, key, {
      ...latest,
      link,
      ...(ended ? { floor: new Date(startedAt - FLOOR_SLACK_MS).toISOString() } : {}),
    });
  // Every read also publishes what an earlier publish left owed, as GitHub's
  // and Composio's deliveries do: a notification that adds nothing is still a
  // chance to retry.
  publishPendingEvents(events, (name, args) => ctx.runAction(name, args), ctx.log).catch(
    (error: unknown) =>
      ctx.log.error("event outbox drain failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  return { kind: "read", stored };
}

/** How far back a restarted round reads: mail a missed day may hold, no more. */
const RESTART_REACH_MS = 24 * 60 * 60_000;

/**
 * Start a new round: Graph forgot the state token, or Outlook was connected
 * again. It reads from where the last ended round left off, or where the watch
 * began when none has, at most a day back, so mail that arrived in between is
 * still told.
 */
async function restart(
  ctx: SyncContext,
  key: string,
  cursor: Cursor,
  why = "outlook delta token refused; starting a new round",
): Promise<SyncOutcome> {
  ctx.log.warn(why, {});
  const reply = replyOf((await ctx.runAction(OUTLOOK_READ_ACTION, { path: "/v1.0/me" })) as Read);
  if (!reply) throw new Error("Outlook did not say which mailbox is connected.");
  // Another mailbox is not watched until a follow watches it.
  if (typeof reply.data.id !== "string" || mailboxKey(reply.data.id) !== key)
    return { kind: "not_watched" };
  const now = Date.now();
  // Where reading had got to: the last ended round, or else where the watch began.
  const from = Math.max(Date.parse(cursor.since), Date.parse(cursor.floor ?? cursor.since));
  await writeCursor(ctx, key, {
    link: null,
    since: new Date(
      Number.isFinite(from) ? Math.max(from, now - RESTART_REACH_MS) : now - BASELINE_SLACK_MS,
    ).toISOString(),
    connectionId: reply.connectionId || cursor.connectionId,
    emailAddress: cursor.emailAddress,
  });
  return { kind: "restarted" };
}
