import { and, eq, sql } from "drizzle-orm";
import type { MailKind, MailWatchState, MailWatchStore } from "../../connections/mail-watch.js";
import type { Subscription } from "../../connections/connection-layer/following.js";
import type { DrizzleDb } from "../index.js";
import {
  connectionSyncStates,
  events,
  eventSubscriptions,
  settings,
  watchState,
} from "../schema.js";

/** A kind has one mailbox connected at a time. */
const KEY = "mailbox";
const of = (kind: MailKind) => and(eq(watchState.kind, kind), eq(watchState.key, KEY));

/** The settings that hold the watches from before `watch_state` did, with their signing secrets. */
export const OLD_MAIL_WATCH_KEYS = { google: "gmailWatches", microsoft: "outlookWatches" } as const;

type OldWatch = Record<string, string> & { depositSecret: string; emailAddress: string };
type OldPosition = Record<string, unknown> & { connectionId: string };

export class MailWatches implements MailWatchStore {
  constructor(private readonly db: DrizzleDb) {}

  get(kind: MailKind): MailWatchState | undefined {
    return this.db.select({ value: watchState.value }).from(watchState).where(of(kind)).get()
      ?.value as MailWatchState | undefined;
  }

  put(kind: MailKind, state: MailWatchState): void {
    this.db
      .insert(watchState)
      .values({ kind, key: KEY, value: state })
      .onConflictDoUpdate({ target: [watchState.kind, watchState.key], set: { value: state } })
      .run();
  }

  /** The old watch goes too, or the next boot would adopt it again. */
  remove(kind: MailKind): void {
    this.db.delete(settings).where(eq(settings.key, OLD_MAIL_WATCH_KEYS[kind])).run();
    this.db.delete(watchState).where(of(kind)).run();
  }

  /**
   * Takes over the watch of an instance whose Connector app read the mail, so
   * that reading goes on from where it stopped. The old rows stay as they are:
   * an instance that goes back to an older version reads on from them, and
   * Events drops what it publishes again.
   */
  adopt(kind: MailKind): void {
    if (this.get(kind)) return;
    const watch = this.db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, OLD_MAIL_WATCH_KEYS[kind]))
      .get()?.value as OldWatch[] | undefined;
    const [old] = Array.isArray(watch) ? watch : [];
    if (!old) return;
    const mailbox = (kind === "google" ? old.emailAddress : old.mailboxId).toLowerCase();
    const kept = this.connectorSetting(kind === "google" ? "googleHistory" : "microsoftDelta");
    const position = kept[mailbox];
    if (!position?.connectionId) return;
    const { subscriptionId, clientState, notificationUrl } = old;
    const { historyId, link, since, floor } = position;
    this.put(kind, {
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
    });
  }

  /**
   * Hands the watch of `kind` over to Connections, once: `to.subscription` and, as what
   * `syncStateOf` makes of it, where reading goes on. Without a connection the watch only
   * goes. Mail told of in the last days gets the event ids it would have now, so that none
   * is told twice. Call it before Connections follows.
   */
  handOver(
    kind: MailKind,
    to:
      | {
          connectionId: string;
          subscription: Subscription;
          syncStateOf(watch: MailWatchState): unknown;
        }
      | undefined,
  ): void {
    this.adopt(kind);
    const watch = this.get(kind);
    this.db.transaction(() => {
      this.remove(kind);
      if (!watch || watch.connectionId !== to?.connectionId) return;
      const { connectionId, subscription, syncStateOf } = to;
      const state = syncStateOf(watch);
      this.db
        .insert(connectionSyncStates)
        .values({ connectionId, state })
        .onConflictDoUpdate({ target: connectionSyncStates.connectionId, set: { state } })
        .run();
      this.db.insert(eventSubscriptions).values(subscription).onConflictDoNothing().run();
      const { service, account, event } = subscription;
      const before = `${kind}:${watch.mailbox}:`;
      this.db
        .update(events)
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

  /** One of the Connector's settings by mailbox, or nothing where the app never ran. */
  private connectorSetting(key: string): Record<string, OldPosition> {
    const table = sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector__settings'`;
    if (!this.db.get(table)) return {};
    const row = this.db.get<{ value: string } | undefined>(
      sql`SELECT value FROM connector__settings WHERE key = ${key}`,
    );
    return row ? (JSON.parse(row.value) as Record<string, OldPosition>) : {};
  }
}
