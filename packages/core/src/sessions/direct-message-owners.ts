// A direct message with one of Rome's own accounts is the person's who wrote
// to Rome there (docs/domains/chats.md#chat-on-a-connection). Rome records that
// owner when it first hears a person of this Rome there; a row stored before
// it did gets one here, by the same rule, from the first line in it whose
// sender is a person. It runs at startup, after the members' backfill, until
// a run finishes that could tell who every sender it asked about is: a
// `settings` key records that, and every row from then on gets its owner as
// its lines are heard.

import { sql } from "drizzle-orm";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import type { DrizzleDb } from "../db/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("direct-message-owners");

/** Set in `settings` once a run has finished. */
export const DIRECT_MESSAGE_OWNERS_DONE_KEY = "backfill.directMessageOwners";

/** Who an account on a platform is, as a message from it is let in: a person
 *  of this Rome, null for anyone else, or "unsure" when that could not be
 *  told, as when the lookup failed. */
export type PersonOfAccount = (account: {
  platform: string;
  id: string;
}) => Promise<SessionActor | null | "unsure">;

export interface DirectMessageOwnersDeps {
  personOf: PersonOfAccount;
  /** Whether `channel` speaks as one of Rome's own accounts, not as a
   *  person's own account. */
  ownAccount: (channel: string) => boolean;
}

/**
 * Give each direct message with one of Rome's own accounts that records no
 * owner the person who first wrote there, unless a run has finished before.
 * A row whose lines name no person stays as it is, the guardian's. A row with
 * a sender that could not be told is left for the next run, and keeps this
 * run from finishing. Answers how many rows changed.
 */
export async function backfillDirectMessageOwners(
  db: DrizzleDb,
  { personOf, ownAccount }: DirectMessageOwnersDeps,
): Promise<number> {
  const [done] = db.all<{ n: number }>(
    sql`SELECT count(*) AS "n" FROM "settings" WHERE "key" = ${DIRECT_MESSAGE_OWNERS_DONE_KEY}`,
  );
  if (done && done.n > 0) return 0;
  // The direct messages' rows on connections, by the chat they stand in: a
  // thread is never a direct message's, and a dashboard chat, also stored as
  // a direct message, keeps the owner it has.
  const rows = db
    .all<{ id: string; chatId: number; platform: string; channel: string | null }>(
      sql`SELECT s."id" AS "id", s."chat_id" AS "chatId", c."platform" AS "platform",
          s."source_channel" AS "channel"
        FROM "rome_sessions" s JOIN "chats" c ON c."id" = s."chat_id"
        WHERE s."type" = 'channel' AND s."owner_key" IS NULL AND s."thread_id" IS NULL
          AND c."kind" = 'dm' AND c."platform" <> 'webchat'`,
    )
    // A direct message on a person's own account, such as the guardian's
    // Telegram, stays theirs.
    .filter((row) => row.channel !== null && ownAccount(row.channel));
  // One answer for each account, however many chats it wrote in.
  const known = new Map<string, Promise<string | null | "unsure">>();
  const ownerKeyOf = (platform: string, id: string) => {
    const key = `${platform}\0${id}`;
    let found = known.get(key);
    if (!found) {
      found = personOf({ platform, id }).then((person) =>
        person === "unsure" ? person : sessionOwnerKey(person ?? undefined),
      );
      known.set(key, found);
    }
    return found;
  };
  let changed = 0;
  let unsure = false;
  for (const row of rows) {
    // The people's lines in the order they were said; Rome's own carry an agent.
    const senders = db.all<{ sender: string }>(
      sql`SELECT "sender_account_id" AS "sender" FROM "chat_messages"
        WHERE "chat_id" = ${row.chatId} AND "thread_id" IS NULL
          AND "sender_agent" IS NULL AND "sender_account_id" IS NOT NULL
        ORDER BY "said_at", "id"`,
    );
    const asked = new Set<string>();
    for (const { sender } of senders) {
      if (asked.has(sender)) continue;
      asked.add(sender);
      const owner = await ownerKeyOf(row.platform, sender);
      if (owner === "unsure") {
        // An earlier sender may be its person: ask again next run.
        unsure = true;
        break;
      }
      if (!owner) continue;
      // A line heard since this run started may have given it its owner.
      db.run(
        sql`UPDATE "rome_sessions" SET "owner_key" = ${owner}
          WHERE "id" = ${row.id} AND "owner_key" IS NULL`,
      );
      changed += 1;
      break;
    }
  }
  if (unsure) {
    log.info("some senders could not be told; direct message owners run again at the next start");
  } else {
    db.run(
      sql`INSERT INTO "settings" ("key", "value", "updated_at")
      VALUES (${DIRECT_MESSAGE_OWNERS_DONE_KEY}, 'true', ${Math.floor(Date.now() / 1000)})
      ON CONFLICT ("key") DO NOTHING`,
    );
  }
  if (changed > 0) log.info("direct messages given their owner", { count: changed });
  return changed;
}
