import { and, eq, sql } from "drizzle-orm";
import type { MailKind, MailWatchState, MailWatchStore } from "../../connections/mail-watch.js";
import type { DrizzleDb } from "../index.js";
import { settings, watchState } from "../schema.js";

/** The key of a kind's one mailbox, from before a kind had several. */
const OLD_KEY = "mailbox";
const of = (kind: MailKind, key: string) => and(eq(watchState.kind, kind), eq(watchState.key, key));

/** The settings that hold the watches from before `watch_state` did, with their signing secrets. */
export const OLD_MAIL_WATCH_KEYS = { google: "gmailWatches", microsoft: "outlookWatches" } as const;

type OldWatch = Record<string, string> & { depositSecret: string; emailAddress: string };
type OldPosition = Record<string, unknown> & { connectionId: string };

export class MailWatches implements MailWatchStore {
  constructor(private readonly db: DrizzleDb) {}

  list(kind: MailKind): MailWatchState[] {
    return this.db
      .select({ value: watchState.value })
      .from(watchState)
      .where(eq(watchState.kind, kind))
      .all()
      .map(({ value }) => value as MailWatchState);
  }

  put(kind: MailKind, state: MailWatchState): void {
    this.db
      .insert(watchState)
      .values({ kind, key: state.connectionId, value: state })
      .onConflictDoUpdate({ target: [watchState.kind, watchState.key], set: { value: state } })
      .run();
  }

  /** The old watch goes too, or the next boot would adopt it again. */
  remove(kind: MailKind, connectionId: string): void {
    this.db.delete(settings).where(eq(settings.key, OLD_MAIL_WATCH_KEYS[kind])).run();
    this.db.delete(watchState).where(of(kind, connectionId)).run();
  }

  /**
   * Gives a watch kept for its kind to the connection it was of. Then
   * takes over the watch of an instance whose Connector app read the mail, so
   * that reading goes on from where it stopped. The old rows stay as they are:
   * an instance that goes back to an older version reads on from them, and
   * Events drops what it publishes again.
   */
  adopt(kind: MailKind): void {
    const [watched] = this.list(kind);
    if (watched) {
      this.db.update(watchState).set({ key: watched.connectionId }).where(of(kind, OLD_KEY)).run();
      return;
    }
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
