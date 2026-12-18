// What changed in the Google mailbox since it was last read, stored as events.
// Rome Cloud's Google gateway deposits each of Gmail's announcements here, and
// an announcement says only that the mailbox changed. So every announcement,
// and every check of the watch, reads Gmail's history from where this Rome last
// stopped (`users.history.list`, through core's `core:gmail_read`: the token
// stays in core) and stores each message new in the inbox as one event, once.
// Reading from the last point is what makes a dropped or repeated announcement
// harmless: the next one reads what the lost one would have.

import { gmailMessage } from "../../../api/mail-events.js";
import type { z } from "@rome-os/app-runtime";
import { randomBytes } from "node:crypto";
import type { RomeAppContext } from "@rome-os/app-runtime";
import { EventsRepo } from "../../../api/events-repo.js";
import { publishPendingEvents } from "../../../api/process-webhook.js";
import { SettingsStore } from "../../../api/settings-store.js";
import {
  GOOGLE_PROVIDER,
  GMAIL_NEW_MESSAGE_TYPE,
  GMAIL_NEW_MESSAGE_EVENT,
} from "../../../api/topic.js";

export { GOOGLE_PROVIDER, GMAIL_NEW_MESSAGE_TYPE, GMAIL_NEW_MESSAGE_EVENT };
export const GMAIL_READ_ACTION = "core:gmail_read";
export const GMAIL_WATCH_ACTION = "core:gmail_watch";
/** A history page as large as Gmail gives. */
const PAGE_SIZE = 500;
/** Pages read in one sync: 10,000 changes. The rest waits for the next announcement. */
export const MAX_PAGES = 20;

export type SyncContext = Pick<RomeAppContext, "db" | "log" | "runAction">;

/** Where one mailbox's history was last read, and through which connection. */
interface Cursor {
  historyId: string;
  connectionId: string;
}

/** The secret the gateway signs this Rome's deposits with, made on first use. */
export async function ensureGoogleWebhookSecret(ctx: Pick<SyncContext, "db">): Promise<string> {
  const settings = new SettingsStore(ctx.db);
  let secret = await settings.get("googleWebhookSecret");
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    await settings.set("googleWebhookSecret", secret);
  }
  return secret;
}

const mailboxKey = (emailAddress: string) => emailAddress.trim().toLowerCase();

async function readCursors(ctx: Pick<SyncContext, "db">): Promise<Record<string, Cursor>> {
  const raw = await new SettingsStore(ctx.db).get("googleHistory");
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, Cursor>) : {};
  } catch {
    return {};
  }
}

/** Gmail's history ids only grow; a later read never moves a cursor back. */
const later = (a: string, b: string) =>
  a.length !== b.length ? a.length > b.length : a.localeCompare(b) > 0;

async function writeCursor(
  ctx: Pick<SyncContext, "db">,
  emailAddress: string,
  cursor: Cursor,
  options: { replace?: boolean } = {},
): Promise<void> {
  const cursors = await readCursors(ctx);
  const key = mailboxKey(emailAddress);
  const current = cursors[key];
  if (
    !options.replace &&
    current?.connectionId === cursor.connectionId &&
    !later(cursor.historyId, current.historyId)
  )
    return;
  // One Google mailbox is connected at a time: an older one's cursor goes.
  await new SettingsStore(ctx.db).set("googleHistory", JSON.stringify({ [key]: cursor }));
}

/**
 * Start reading the mailbox from `historyId`, the point Gmail's watch began,
 * unless it is already read through this connection. Returns whether it is new.
 */
export async function baseline(
  ctx: Pick<SyncContext, "db">,
  input: { emailAddress: string; historyId: string; connectionId: string },
): Promise<boolean> {
  const current = (await readCursors(ctx))[mailboxKey(input.emailAddress)];
  if (current?.connectionId === input.connectionId) return false;
  await writeCursor(
    ctx,
    input.emailAddress,
    { historyId: input.historyId, connectionId: input.connectionId },
    { replace: true },
  );
  return true;
}

type Read = { status: string; data?: unknown; error?: string };

async function gmailRead(ctx: SyncContext, path: string, query?: Record<string, unknown>) {
  return (await ctx.runAction(GMAIL_READ_ACTION, {
    path,
    ...(query ? { query } : {}),
  })) as Read;
}

/** The body Gmail answered, and the connection that read it. */
function replyOf(result: Read): { data: Record<string, unknown>; connectionId: string } | null {
  if (result.status !== "ok") return null;
  const reply = (result.data ?? {}) as { data?: unknown; connectionId?: unknown };
  return {
    data: (reply.data ?? {}) as Record<string, unknown>,
    connectionId: typeof reply.connectionId === "string" ? reply.connectionId : "",
  };
}

interface AddedMessage {
  id: string;
  threadId?: string;
  labelIds: string[];
}

/** The messages a history page added to the inbox, in order. */
function addedMessages(page: Record<string, unknown>): { message: AddedMessage; at: string }[] {
  const out: { message: AddedMessage; at: string }[] = [];
  for (const record of Array.isArray(page.history) ? page.history : []) {
    const { id: at, messagesAdded } = (record ?? {}) as { id?: unknown; messagesAdded?: unknown };
    for (const added of Array.isArray(messagesAdded) ? messagesAdded : []) {
      const message = ((added ?? {}) as { message?: Record<string, unknown> }).message ?? {};
      const labelIds = Array.isArray(message.labelIds)
        ? message.labelIds.filter((label): label is string => typeof label === "string")
        : [];
      if (typeof message.id !== "string" || !labelIds.includes("INBOX")) continue;
      out.push({
        message: {
          id: message.id,
          ...(typeof message.threadId === "string" ? { threadId: message.threadId } : {}),
          labelIds,
        },
        at: String(at ?? ""),
      });
    }
  }
  return out;
}

export type SyncOutcome =
  | { kind: "read"; stored: number }
  /** No cursor for this mailbox through this connection: nothing is watched here. */
  | { kind: "not_watched" }
  /** Google is not connected, or needs reconnecting: nothing can be read until it is. */
  | { kind: "no_connection" }
  /** Gmail no longer keeps history that old; reading starts again from now. */
  | { kind: "restarted" };

/**
 * Store the messages new in `emailAddress`'s inbox since its cursor, move the
 * cursor, and publish what was stored. Throws when Gmail could not be read, so
 * a deposit is delivered again.
 */
export async function syncMailbox(ctx: SyncContext, emailAddress: string): Promise<SyncOutcome> {
  const key = mailboxKey(emailAddress);
  const cursor = (await readCursors(ctx))[key];
  if (!cursor) return { kind: "not_watched" };
  const events = new EventsRepo(ctx.db);
  let pageToken: string | undefined;
  let newest = cursor.historyId;
  let stored = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await gmailRead(ctx, "/gmail/v1/users/me/history", {
      startHistoryId: cursor.historyId,
      historyTypes: "messageAdded",
      labelId: "INBOX",
      maxResults: PAGE_SIZE,
      ...(pageToken ? { pageToken } : {}),
    });
    const reply = replyOf(result);
    if (!reply) {
      // https://developers.google.com/workspace/gmail/api/guides/sync#limitations
      if (result.error?.includes("HTTP 404")) return restart(ctx, emailAddress);
      // Asking again within seconds cannot help: the guardian has to connect Google again.
      if (/^gmail_(not_connected|connection_broken):/.test(result.error ?? ""))
        return { kind: "no_connection" };
      throw new Error(`Gmail history could not be read: ${result.error ?? result.status}`);
    }
    // Google was connected again since the cursor was set. Only the same mailbox
    // carries on, from now: another account's history ids mean nothing here.
    if (reply.connectionId && reply.connectionId !== cursor.connectionId)
      return restart(ctx, emailAddress, "google was connected again; reading from now on");
    const receivedAt = new Date();
    for (const { message, at } of addedMessages(reply.data)) {
      const inserted = await events.insertEventIfAbsent({
        eventId: `google:${key}:${message.id}`,
        topic: GMAIL_NEW_MESSAGE_EVENT,
        provider: GOOGLE_PROVIDER,
        eventType: GMAIL_NEW_MESSAGE_TYPE,
        receivedAt,
        // Ids only: the follower reads the message when it needs it.
        payloadJson: JSON.stringify({
          emailAddress: key,
          messageId: message.id,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          labelIds: message.labelIds,
          historyId: at,
        } satisfies z.input<typeof gmailMessage>),
      });
      if (inserted) stored++;
    }
    pageToken = typeof reply.data.nextPageToken === "string" ? reply.data.nextPageToken : undefined;
    // The reply's `historyId` is the mailbox's newest point, so it is where to
    // read from next only once every page is read. Stopped short, reading goes
    // on after the last record read.
    const last = lastRecordId(reply.data);
    if (pageToken) {
      if (last) newest = last;
    } else if (
      typeof reply.data.historyId === "string" ||
      typeof reply.data.historyId === "number"
    ) {
      newest = String(reply.data.historyId);
    }
    if (!pageToken) break;
  }
  if (stored > 0) await events.pruneRingBuffer();
  await writeCursor(ctx, emailAddress, {
    historyId: newest,
    connectionId: cursor.connectionId,
  });
  // Every read also publishes what an earlier publish left owed, as GitHub's
  // and Composio's deliveries do: an announcement that adds nothing is still a
  // chance to retry.
  publishPendingEvents(events, (name, args) => ctx.runAction(name, args), ctx.log).catch(
    (error: unknown) =>
      ctx.log.error("event outbox drain failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  return { kind: "read", stored };
}

/** The id of a history page's last record, of any kind. */
function lastRecordId(page: Record<string, unknown>): string | undefined {
  const records = Array.isArray(page.history) ? page.history : [];
  const id = (records.at(-1) as { id?: unknown } | undefined)?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

/**
 * Start again from the mailbox's newest point: its history is older than Gmail
 * keeps, or Google was connected again. Only while the connection still reads
 * `emailAddress`; another mailbox is not watched until a follow watches it.
 */
async function restart(
  ctx: SyncContext,
  emailAddress: string,
  why = "gmail history too old to read; reading from now on",
): Promise<SyncOutcome> {
  const reply = replyOf(await gmailRead(ctx, "/gmail/v1/users/me/profile"));
  const historyId = reply?.data.historyId;
  const address = reply?.data.emailAddress;
  if (!reply || (typeof historyId !== "string" && typeof historyId !== "number"))
    throw new Error("Gmail did not say where its history starts.");
  if (typeof address !== "string" || mailboxKey(address) !== mailboxKey(emailAddress))
    return { kind: "not_watched" };
  ctx.log.warn(why, {});
  await writeCursor(
    ctx,
    emailAddress,
    { historyId: String(historyId), connectionId: reply.connectionId },
    { replace: true },
  );
  return { kind: "restarted" };
}
