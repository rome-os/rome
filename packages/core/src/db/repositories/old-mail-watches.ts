// What a version before new mail came through Connections kept of a watched mailbox: a row
// of `watch_state` for each kind, or, where the Connector app read the mail, settings.

import { and, eq, sql } from "drizzle-orm";
import type { Subscription } from "../../connections/connection-layer/following.js";
import { mailStateOf } from "../../connections/mail-events.js";
import type { DrizzleDb } from "../index.js";
import {
  connectionSyncStates,
  events,
  eventSubscriptions,
  settings,
  watchState,
} from "../schema.js";

type MailKind = "google" | "microsoft";

/** The settings that hold the oldest watches, with the secrets the gateways sign with. */
export const OLD_MAIL_WATCH_KEYS = { google: "gmailWatches", microsoft: "outlookWatches" } as const;

export interface OldMailWatch {
  connectionId: string;
  /** How the gateway names the mailbox, in lower case. */
  mailbox: string;
  emailAddress: string;
  secret: string;
  /** Where the mail was read to, as the service's adapter keeps it. */
  position: unknown;
  /** What the service needs to renew its part. */
  subscription?: Record<string, string>;
}

const rowOf = (kind: MailKind) => and(eq(watchState.kind, kind), eq(watchState.key, "mailbox"));

/**
 * Hands the watch of `kind` over to Connections, once: `to.subscription`, and as the
 * connection's `syncState` where reading goes on. Without a connection the watch only
 * goes. Mail told of in the last days gets the event ids it would have now, so that none
 * is told twice. Call it before Connections follows.
 */
export function takeOverMailWatch(
  db: DrizzleDb,
  kind: MailKind,
  to: { connectionId: string; subscription: Subscription } | undefined,
): void {
  const watch =
    (db.select({ value: watchState.value }).from(watchState).where(rowOf(kind)).get()?.value as
      | OldMailWatch
      | undefined) ?? connectorWatch(db, kind);
  db.transaction(() => {
    db.delete(settings).where(eq(settings.key, OLD_MAIL_WATCH_KEYS[kind])).run();
    db.delete(watchState).where(rowOf(kind)).run();
    if (!watch || watch.connectionId !== to?.connectionId) return;
    const { connectionId, subscription } = to;
    const { mailbox, emailAddress, secret, position: place, subscription: renewal } = watch;
    const state = mailStateOf({
      mailbox,
      emailAddress,
      secret,
      place,
      ...(renewal ? { renewal } : {}),
    });
    db.insert(connectionSyncStates)
      .values({ connectionId, state })
      .onConflictDoUpdate({ target: connectionSyncStates.connectionId, set: { state } })
      .run();
    db.insert(eventSubscriptions).values(subscription).onConflictDoNothing().run();
    const { service, account, event } = subscription;
    const before = `${kind}:${mailbox}:`;
    db.update(events)
      .set({
        eventId: sql`${`${service}:${account}:`} || substr(${events.eventId}, ${before.length + 1})`,
      })
      .where(
        and(
          eq(events.topic, `provider:event:${service}.${event}`),
          sql`substr(${events.eventId}, 1, ${before.length}) = ${before}`,
        ),
      )
      .run();
  });
}

type ConnectorWatch = Record<string, string> & { depositSecret: string; emailAddress: string };

/** The watch of an instance whose Connector app read the mail. */
function connectorWatch(db: DrizzleDb, kind: MailKind): OldMailWatch | undefined {
  const watches = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, OLD_MAIL_WATCH_KEYS[kind]))
    .get()?.value as ConnectorWatch[] | undefined;
  const [old] = Array.isArray(watches) ? watches : [];
  if (!old) return undefined;
  const mailbox = (kind === "google" ? old.emailAddress : old.mailboxId).toLowerCase();
  const position = connectorPlaces(db, kind === "google" ? "googleHistory" : "microsoftDelta")[
    mailbox
  ];
  if (!position?.connectionId) return undefined;
  const { subscriptionId, clientState, notificationUrl } = old;
  const { historyId, link, since, floor } = position;
  return {
    connectionId: position.connectionId,
    mailbox,
    emailAddress: old.emailAddress.toLowerCase(),
    secret: old.depositSecret,
    ...(kind === "google"
      ? { position: { historyId } }
      : {
          position: {
            link: (link as { state: unknown } | null)?.state ?? null,
            since,
            ...(floor ? { floor } : {}),
          },
          subscription: JSON.parse(
            JSON.stringify({ subscriptionId, clientState, notificationUrl }),
          ),
        }),
  };
}

/** One of the Connector's settings by mailbox, or nothing where the app never ran. */
function connectorPlaces(
  db: DrizzleDb,
  key: string,
): Record<string, Record<string, unknown> & { connectionId: string }> {
  const table = sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector__settings'`;
  if (!db.get(table)) return {};
  const row = db.get<{ value: string } | undefined>(
    sql`SELECT value FROM connector__settings WHERE key = ${key}`,
  );
  return row ? JSON.parse(row.value) : {};
}
