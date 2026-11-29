import { inArray, sql } from "drizzle-orm";
import { romeAgentMessages, romeSessions } from "../schema.js";
import { TRACE_ACTIVITY_ROLES } from "../../webchat/trace-retention.js";

/**
 * Latest conversation activity across each session and its ancestors, from both
 * agent messages and Chats lines. Omit ids only for the daily archive scan.
 * UNION also terminates cyclic lineages.
 */
export function traceSessionActivitySql(sessionIds?: readonly string[]) {
  return sql`
    WITH RECURSIVE ancestors(session_id, ancestor_id, parent_id) AS (
      SELECT id, id, parent_session_id FROM ${romeSessions}
      ${sessionIds ? sql`WHERE ${inArray(romeSessions.id, [...new Set(sessionIds)])}` : sql``}
      UNION
      SELECT ancestors.session_id, parent.id, parent.parent_session_id
      FROM ancestors JOIN ${romeSessions} AS parent ON parent.id = ancestors.parent_id
    ),
    activity AS MATERIALIZED (
      SELECT session_id, max(created_at) AS last_message_at FROM ${romeAgentMessages}
      WHERE session_id IN (SELECT ancestor_id FROM ancestors)
        AND ${inArray(romeAgentMessages.role, TRACE_ACTIVITY_ROLES)}
      GROUP BY session_id
      UNION ALL
      -- Chats stores a chat's user and assistant lines in chat_messages.
      SELECT s.id, max(m.said_at) FROM ${romeSessions} s
      JOIN chat_messages m ON m.chat_id = s.chat_id AND m.thread_id IS s.thread_id
        AND m.said_at >= s.created_at
      WHERE s.id IN (SELECT ancestor_id FROM ancestors)
      GROUP BY s.id
    )
    SELECT ancestors.session_id AS sessionId, max(activity.last_message_at) AS lastMessageAt
    FROM ancestors JOIN activity ON activity.session_id = ancestors.ancestor_id
    GROUP BY ancestors.session_id
  `;
}
