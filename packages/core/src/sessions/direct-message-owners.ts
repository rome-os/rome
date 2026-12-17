// A direct message on a connection is the person's who wrote to Rome there
// (docs/domains/chats.md#chat-on-a-connection). Rome records that owner when it
// first hears a person of this Rome there; a row stored before it did gets
// one here, by the same rule, from the first line in it whose sender is a
// person. It runs at startup, after the members' backfill, until one run
// finishes: a `settings` key records that, and every row from then on gets
// its owner as its lines are heard.

import { sql } from "drizzle-orm";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import type { DrizzleDb } from "../db/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("direct-message-owners");

/** Set in `settings` once a run has finished. */
export const DIRECT_MESSAGE_OWNERS_DONE_KEY = "backfill.directMessageOwners";

/** Who an account on a platform is, as a message from it is let in: a person
 *  of this Rome, or null for anyone else. */
export type PersonOfAccount = (account: {
  platform: string;
  id: string;
}) => Promise<SessionActor | null>;

/**
 * Give each direct message on a connection that records no owner the person
 * who first wrote there, unless a run has finished before. A row whose lines
 * name no person stays as it is, the guardian's. Answers how many rows
 * changed.
 */
export async function backfillDirectMessageOwners(
  db: DrizzleDb,
  personOf: PersonOfAccount,
): Promise<number> {
  const [done] = db.all<{ n: number }>(
    sql`SELECT count(*) AS "n" FROM "settings" WHERE "key" = ${DIRECT_MESSAGE_OWNERS_DONE_KEY}`,
  );
  if (done && done.n > 0) return 0;
  // The direct messages' rows on connections, by the chat they stand in: a
  // thread is never a direct message's, and a dashboard chat, also stored as
  // a direct message, keeps the owner it has.
  const rows = db.all<{ id: string; chatId: number; platform: string }>(
    sql`SELECT s."id" AS "id", s."chat_id" AS "chatId", c."platform" AS "platform"
      FROM "rome_sessions" s JOIN "chats" c ON c."id" = s."chat_id"
      WHERE s."type" = 'channel' AND s."owner_key" IS NULL AND s."thread_id" IS NULL
        AND c."kind" = 'dm' AND c."platform" <> 'webchat'`,
  );
  // One answer for each account, however many chats it wrote in.
  const known = new Map<string, Promise<string | null>>();
  const ownerKeyOf = (platform: string, id: string) => {
    const key = `${platform}\0${id}`;
    let found = known.get(key);
    if (!found) {
      found = personOf({ platform, id }).then((person) => sessionOwnerKey(person ?? undefined));
      known.set(key, found);
    }
    return found;
  };
  let changed = 0;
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
  db.run(
    sql`INSERT INTO "settings" ("key", "value", "updated_at")
      VALUES (${DIRECT_MESSAGE_OWNERS_DONE_KEY}, 'true', ${Math.floor(Date.now() / 1000)})
      ON CONFLICT ("key") DO NOTHING`,
  );
  if (changed > 0) log.info("direct messages given their owner", { count: changed });
  return changed;
}
