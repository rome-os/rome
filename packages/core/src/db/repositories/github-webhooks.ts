import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { GithubEventStore, OwedGithubEvent } from "../../connections/github/watch.js";
import type { DrizzleDb } from "../index.js";
import { watchState } from "../schema.js";

const kind = "github";
const key = "webhook";
const row = and(eq(watchState.kind, kind), eq(watchState.key, key));

/** An older version gave up on an event after a day, or five failed tries. */
const OWED_FOR_SECONDS = 24 * 60 * 60;
const TRIES = 5;

export class GithubWebhooks implements GithubEventStore {
  constructor(private readonly db: DrizzleDb) {}

  /**
   * What GitHub's deliveries are signed with, or undefined before the first
   * subscription. The one the Connector app made is taken over at the first
   * read, so that the webhooks it is registered on keep verifying.
   */
  secret(): string | undefined {
    const kept = this.db.select({ value: watchState.value }).from(watchState).where(row).get()
      ?.value as { secret: string } | undefined;
    if (kept) return kept.secret;
    if (!this.hasTable("connector__settings")) return undefined;
    const old = this.db.get<{ value: string } | undefined>(
      sql`SELECT value FROM connector__settings WHERE key = 'githubWebhookSecret'`,
    );
    return old && this.keep(old.value);
  }

  ensureSecret(): string {
    return this.secret() ?? this.keep(randomBytes(32).toString("hex"));
  }

  /** GitHub's events that the Connector app took and had not published, oldest first. */
  owed(now: Date): OwedGithubEvent[] {
    // The Connector's table from before it could owe an event, kept by a Rome
    // where the app was off since, has no such column.
    if (!this.hasColumn("connector__emitted_events", "published_at")) return [];
    const since = Math.floor(now.getTime() / 1000) - OWED_FOR_SECONDS;
    return this.db
      .all<{ id: string; topic: string; payload: string }>(
        sql`SELECT event_id AS id, topic, payload_json AS payload
            FROM connector__emitted_events
            WHERE provider = 'github' AND published_at IS NULL
              AND publish_attempts < ${TRIES} AND received_at > ${since}
            ORDER BY received_at, rowid`,
      )
      .map(({ id, topic, payload }) => ({
        id,
        topic,
        payload: JSON.parse(payload) as Record<string, unknown>,
      }));
  }

  private keep(secret: string): string {
    this.db.insert(watchState).values({ kind, key, value: { secret } }).run();
    return secret;
  }

  private hasColumn(table: string, name: string): boolean {
    return Boolean(
      this.db.get(sql`SELECT 1 FROM pragma_table_info(${table}) WHERE name = ${name}`),
    );
  }

  private hasTable(name: string): boolean {
    return Boolean(
      this.db.get(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`),
    );
  }
}
