import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../../db/index.js";
import {
  LinkedInStoreRepository,
  linkedInHistoryJson,
  linkedInHistoryRow,
} from "../../db/repositories/linkedin-store.js";
import { accountOfChannel } from "../../db/repositories/channel-records.js";
import { linkedInHistoryMessage } from "./linkedin-history.js";
import { channelMessageDetail, queryPage, readQueryWindow, type Messages } from "./messages.js";
import { inList, keysIn, sqlMessages } from "./messages-sql.js";

/**
 * `Messages` over the LinkedIn inbox mirror (`linkedin_messages`).
 *
 * `query` reads every thread, with the thread's name joined from
 * `linkedin_threads`.
 *
 * A LinkedIn message hangs off a thread rather than off a member, so a member's
 * history is reached through the thread's membership: it is the messages of the
 * threads they are on, restricted to the threads that are a conversation
 * between two people. Both conditions are needed for that — LinkedIn's own
 * group flag is null until a thread has been snapshotted, so the membership
 * decides the threads it has not answered for yet.
 *
 * Under the account scope a message is answered once for each scoped member of
 * its thread, and the read above folds those together. That is what makes a
 * person holding two member ids on one thread read one history rather than the
 * same messages twice — and, unlike picking a single member per thread, it
 * holds however many members of however many people the scope names at once,
 * which a read grouping a whole directory into one pass depends on.
 *
 * `query` reads what the account of `channel` synced, or, while its record
 * knows none, the rows Rome knows no account of. The account reads are of a
 * contact, whichever of Rome's accounts talked with them. A message that two
 * accounts' mirrors hold is one message there, as the later mirror has it.
 *
 * Both reads describe a message through the same row mapper, so a line reads
 * the same sender and thread through either. The sender's id is the member id
 * in the profile URL the mirror keeps.
 */
export function linkedInMessages(db: DrizzleDb, channel = "linkedin"): Messages {
  const store = new LinkedInStoreRepository(db);
  return {
    async query({ chatId, since, after, limit }) {
      const mirror = store.mirrorOf(accountOfChannel(db, channel)?.id ?? "");
      const chat = chatId ?? null;
      const rows = await readQueryWindow(
        (from, count, until) => mirror.fetchHistory(chat, from, count, until),
        { since, after, limit },
      );
      const messages = rows.map((row) => ({ ...linkedInHistoryMessage(row), channel }));
      return queryPage(messages, { after, limit });
    },
    byAccount: sqlMessages({
      channel: "linkedin",
      db,
      view(scope) {
        const members = inList(sql`tp.participant_id`, keysIn(scope.keys));
        if (members === null) return null;
        return sql`
          SELECT
            'linkedin' AS source,
            tp.participant_id AS key,
            coalesce(m.sent_at, m.created_at) AS at,
            CASE WHEN m.sender_is_self THEN 1 ELSE 0 END AS outbound,
            m.thread_id || ':' || m.message_id AS ref,
            m.text AS body,
            m.rowid AS detail_key
          FROM linkedin_messages m
          JOIN linkedin_threads t ON t.account = m.account AND t.thread_id = m.thread_id
          JOIN linkedin_thread_participants tp
            ON tp.account = m.account AND tp.thread_id = m.thread_id AND ${members}
          WHERE coalesce(t.is_group, 0) = 0
            AND (
              SELECT count(*) FROM linkedin_thread_participants x
              WHERE x.account = m.account AND x.thread_id = m.thread_id
            ) <= 2
            AND NOT EXISTS (
              SELECT 1 FROM linkedin_participants p
              WHERE p.participant_id = tp.participant_id AND p.account = tp.account AND p.is_self
            )
            AND NOT EXISTS (
              SELECT 1 FROM linkedin_messages o
              JOIN linkedin_thread_participants op
                ON op.thread_id = o.thread_id AND op.participant_id = tp.participant_id
                  AND op.account = o.account
              WHERE o.thread_id = m.thread_id AND o.message_id = m.message_id
                AND o.sender_is_self = m.sender_is_self AND o.rowid > m.rowid
            )`;
      },
      detail: {
        of: (key) => sql`(
          SELECT ${linkedInHistoryJson()}
          FROM linkedin_messages m
          LEFT JOIN linkedin_threads t ON t.account = m.account AND t.thread_id = m.thread_id
          WHERE m.rowid = ${key}
        )`,
        map: (raw) => channelMessageDetail(linkedInHistoryMessage(linkedInHistoryRow(raw))),
      },
    }),
  };
}
