package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage

/**
 * A chat's turns as share mode picks them: a guardian's message and the replies to it, by the
 * `turnId` its messages carry (iOS `ShareTurns`). Rows of no stored message (a time line, a
 * pending send) belong to no turn.
 */
class ShareTurns private constructor(
    /** The turn of each row that has one, by row key. */
    val turnOfRow: Map<String, String>,
    /** The first row of each turn, where its check circle sits. */
    val leadRows: Set<String>,
) {
    /** The rows of the `picked` turns an image shows, in the chat's order: what was said, without quotes, marks and send errors. */
    fun imageRows(rows: List<Row>, picked: Set<String>): List<Row> = rows.mapNotNull { row ->
        when {
            turnOfRow[row.key] !in picked -> null
            row is Row.UserText -> row.copy(quote = null, mark = null, state = SendState.Sent).takeIf { row.text.isNotBlank() || row.uploads.isNotEmpty() }
            row is Row.AgentText -> row.copy(quote = null)
            else -> null
        }
    }

    /** The `picked` turns in the chat's order. */
    fun inOrder(picked: Set<String>): List<String> = turnOfRow.values.distinct().filter { it in picked }

    companion object {
        fun of(messages: List<ChatMessage>, rows: List<Row>): ShareTurns {
            val turnOfMessage = messages.mapNotNull { message -> message.turnId?.takeIf { it.isNotEmpty() }?.let { message.id to it } }.toMap()
            val turnOfRow = mutableMapOf<String, String>()
            val leads = mutableSetOf<String>()
            val seen = mutableSetOf<String>()
            for (row in rows) {
                val turn = messageOf(row)?.let(turnOfMessage::get) ?: continue
                turnOfRow[row.key] = turn
                if (seen.add(turn)) leads += row.key
            }
            return ShareTurns(turnOfRow, leads)
        }

        /** The stored message a row was drawn from, by the row's key. */
        private fun messageOf(row: Row): String? = when {
            row is Row.Time || row == Row.UnreadDivider -> null
            row.key.startsWith("failed-") -> row.key.removePrefix("failed-")
            else -> row.key.substringBeforeLast(':', "").ifEmpty { null }
        }
    }
}
