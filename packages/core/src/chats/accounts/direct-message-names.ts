// What a direct message on a connection is called where its platform gives it
// no name of its own, as Slack and Discord do
// (docs/domains/chats.md#chat-on-a-connection): the name of the person it is
// with, read each time, so a person who renames themselves renames it.

import type { ChatId } from "@rome-os/app-runtime";
import { sql } from "drizzle-orm";
import { nameOnPlatform } from "./account-names.js";
import type { DrizzleDb } from "../../db/index.js";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import { chatKey, otherEndOf } from "../../connections/chat-ids.js";

/**
 * The name on its platform of the person each of the chats `sessionIds` is
 * with. None for a chat that is no direct message, and for a person known only
 * by an account id, which tells a reader nothing.
 */
export async function directMessageNames(
  db: DrizzleDb,
  sessionIds: readonly string[],
): Promise<Map<string, string>> {
  const rows = db.all<{ id: string; chatId: number; platform: string; key: ChatId }>(sql`
    SELECT s."id" AS "id", c."id" AS "chatId", c."platform" AS "platform", c."key" AS "key"
    FROM "rome_sessions" s JOIN "chats" c ON c."id" = s."chat_id"
    WHERE c."kind" = 'dm'
      AND s."id" IN (SELECT value FROM json_each(${JSON.stringify(sessionIds)}))
  `);
  // Read from the chat, not from who spoke: Rome may have written first.
  const partners = rows.flatMap((row) => {
    const accountId = otherEndOf(chatKey(row.platform, row.key));
    return accountId ? [{ ...row, accountId }] : [];
  });
  const profiles = await new AccountProfilesRepository(db).profilesOf(
    partners.map(({ platform, accountId }) => ({ platform, id: accountId })),
  );
  const names = new Map<string, string>();
  partners.forEach(({ id, chatId, platform, accountId }, i) => {
    // A channel that knew no name for a sender recorded the account's id. A
    // direct message has no threads, and saying so lets the page index answer
    // from the newest line instead of reading the whole chat.
    const [shown] = db.all<{ name: string }>(sql`
      SELECT "sender_name" AS "name" FROM "chat_messages"
      WHERE "chat_id" = ${chatId} AND "thread_id" IS NULL AND "sender_account_id" = ${accountId}
        AND trim("sender_name") NOT IN ('', ${accountId})
      ORDER BY "said_at" DESC, "id" DESC LIMIT 1
    `);
    const name = nameOnPlatform(platform, shown?.name ?? null, profiles[i])?.trim();
    if (name) names.set(id, name);
  });
  return names;
}
