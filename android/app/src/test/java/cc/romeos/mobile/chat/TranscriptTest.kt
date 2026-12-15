package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.MessageSender
import cc.romeos.mobile.net.TraceSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TranscriptTest {
    private fun msg(id: String, role: String, content: String, turn: String? = "t1", trace: TraceSummary? = null, sender: MessageSender? = null, inputState: String? = null) =
        ChatMessage(id = id, sessionId = "c1", turnId = turn, role = role, content = content, createdAt = "2026-12-15T00:00:00Z", traceSummary = trace, sender = sender, inputState = inputState)

    private fun text(value: String) = """[{"type":"text","content":"$value"}]"""

    @Test fun drawsTextErrorAndWebOnlyParts() {
        val rows = Transcript.rows(
            listOf(
                msg("u1", "user", text("hi")),
                msg("a1", "assistant", """[{"type":"text","content":"hello"},{"type":"task_chat","chatId":"x"},{"type":"approval_card","approvalId":"y"},{"type":"error","error":"boom"}]"""),
            ),
            emptyList(),
        )
        assertEquals(
            listOf(
                Row.UserText("u1:0", "hi", SendState.Sent),
                Row.AgentText("a1:0", "hello"),
                Row.WebOnly("a1:1"),
                Row.Error("a1:3", "boom"),
            ),
            rows,
        )
    }

    @Test fun oldPlainTextRowsAreText() {
        assertEquals(listOf(Row.AgentText("a1:0", "plain")), Transcript.rows(listOf(msg("a1", "assistant", "plain")), emptyList()))
    }

    @Test fun aTurnThatFailedMidRunShowsItsTraceOnce() {
        val failed = TraceSummary(turnStatus = "error", terminalError = "limit")
        val alone = Transcript.rows(listOf(msg("u1", "user", text("hi")), msg("tr", "trace", "[]", trace = failed)), emptyList())
        assertEquals(Row.Error("failed-tr", "limit"), alone.last())
        val withStoredError = Transcript.rows(
            listOf(msg("u1", "user", text("hi")), msg("e1", "assistant", """[{"type":"error","error":"limit"}]"""), msg("tr", "trace", "[]", trace = failed)),
            emptyList(),
        )
        assertEquals(1, withStoredError.count { it is Row.Error })
    }

    @Test fun automatedMessagesDrawNothing() {
        val automated = msg("r1", "user", text("digest"), sender = MessageSender(kind = "automated", sourceType = "routine"))
        assertEquals(emptyList<Row>(), Transcript.rows(listOf(automated), emptyList()))
    }

    @Test fun pendingSendsGoLastUntilStored() {
        val pending = listOf(PendingSend("p1", "on its way"), PendingSend("p2", "lost", failed = true))
        val rows = Transcript.rows(listOf(msg("p1", "user", text("on its way"))), pending)
        assertEquals(listOf(Row.UserText("p1:0", "on its way", SendState.Sent), Row.UserText("pending-p2", "lost", SendState.Failed)), rows)
    }

    @Test fun storedInputStatesShow() {
        val rows = Transcript.rows(listOf(msg("u1", "user", text("a"), inputState = "unknown")), emptyList())
        assertEquals(SendState.Unknown, (rows.single() as Row.UserText).state)
    }

    @Test fun newestPageReplacesFromItsFirstHeldMessage() {
        val a = msg("a", "user", text("a"))
        val b = msg("b", "assistant", text("b"))
        val live = msg("live", "assistant", text("early"))
        val c = msg("c", "assistant", text("c"))
        val merged = Transcript.mergeLatest(listOf(a, b, live), listOf(b, c), pageHasOlder = true)
        assertEquals(listOf("a", "b", "c", "live"), merged.messages.map { it.id })
    }

    @Test fun aPageWithNothingHeldStartsOverWhenOlderRemain() {
        val held = listOf(msg("a", "user", text("a")))
        val page = listOf(msg("x", "user", text("x")))
        assertTrue(Transcript.mergeLatest(held, page, pageHasOlder = true).restarted)
        assertEquals(listOf("x", "a"), Transcript.mergeLatest(held, page, pageHasOlder = false).messages.map { it.id })
    }

    @Test fun liveAndOlderMerges() {
        val a = msg("a", "user", text("a"))
        val b = msg("b", "assistant", text("b"))
        val b2 = msg("b", "assistant", text("b2"))
        assertEquals(listOf(a, b2), Transcript.mergeLive(listOf(a, b), b2))
        assertEquals(listOf("a", "b"), Transcript.mergeLive(listOf(a), b).map { it.id })
        val z = msg("z", "user", text("z"))
        assertEquals(listOf("z", "a", "b"), Transcript.prepend(listOf(a, b), listOf(z, a)).map { it.id })
    }
}
