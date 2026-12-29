package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The turns share mode picks, and what an image shows of them. */
class ShareTurnsTest {
    private fun message(id: String, role: String, text: String, turn: String?, minute: Int) = ChatMessage(
        id = id,
        sessionId = "c",
        turnId = turn,
        role = role,
        content = """[{"type":"text","content":"$text"}]""",
        createdAt = "2026-12-28T06:%02d:00Z".format(minute),
    )

    private val messages = listOf(
        message("u1", "user", "Plan the trip", "t1", 0),
        message("a1", "assistant", "Here is a plan", "t1", 1),
        message("a2", "assistant", "Shall I book it?", "t1", 2),
        message("a3", "assistant", "The weather changed", "t2", 3),
        message("old", "user", "From before turns", null, 4),
    )
    private val rows = Transcript.rows(messages, listOf(PendingSend("p", "Not sent")))
    private val turns = ShareTurns.of(messages, rows)

    @Test
    fun `a turn is the question and its replies, or a message the Agent started`() {
        assertEquals(mapOf("u1:0" to "t1", "a1:0" to "t1", "a2:0" to "t1", "a3:0" to "t2"), turns.turnOfRow)
        assertEquals(setOf("u1:0", "a3:0"), turns.leadRows)
        assertEquals(listOf("t1", "t2"), turns.inOrder(setOf("t2", "t1", "gone")))
    }

    @Test
    fun `rows of no stored turn cannot be picked`() {
        assertNull(turns.turnOfRow["old:0"])
        assertNull(turns.turnOfRow["pending-p"])
        assertNull(turns.turnOfRow[rows.first().key])
    }

    @Test
    fun `an image shows the picked turns in the chat's order, without quotes, marks and send errors`() {
        val quote = Quote("x", "agent", null, "not picked")
        val marked = rows.map { row ->
            when (row) {
                is Row.UserText -> row.copy(quote = quote, mark = "👀", state = SendState.Unknown)
                is Row.AgentText -> row.copy(quote = quote)
                else -> row
            }
        }
        val drawn = turns.imageRows(marked, setOf("t2", "t1"))
        assertEquals(listOf("u1:0", "a1:0", "a2:0", "a3:0"), drawn.map { it.key })
        assertEquals(rows.filter { it.key in turns.turnOfRow }, drawn)
        assertEquals(listOf("a3:0"), turns.imageRows(rows, setOf("t2")).map { it.key })
        assertEquals(emptyList<Row>(), turns.imageRows(rows, emptySet()))
    }
}
