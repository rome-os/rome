package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import java.time.ZoneOffset
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UnreadTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After fun stop() = scope.cancel()

    private fun at(second: Int) = "2026-12-15T10:00:%02dZ".format(second)
    private fun msg(id: String, role: String, second: Int, content: String = """[{"type":"text","content":"$id"}]""") =
        ChatMessage(id = id, sessionId = "c1", turnId = "t1", role = role, content = content, createdAt = at(second))
    private fun mark(second: Int) = UnreadAtOpen.second(at(second))!!

    @Test fun repliesAfterTheMarkAndUpToTheOpenAreUnread() {
        val messages = listOf(msg("u1", "user", 1), msg("a1", "assistant", 2), msg("a2", "assistant", 5), msg("u2", "user", 6), msg("a3", "assistant", 7), msg("a4", "assistant", 9))
        val open = UnreadAtOpen.Snapshot(mark = mark(2), through = UnreadAtOpen.newest(messages.dropLast(1)))
        // a1 is in the mark's own second: read. a4 came after the open: never unread.
        assertEquals(UnreadSummary(firstId = "a2", count = 2, more = false), UnreadAtOpen.summary(messages, open, hasOlder = false))
    }

    @Test fun onlyRepliesCount() {
        val error = """[{"type":"error","content":"Something failed"}]"""
        val messages = listOf(msg("a1", "assistant", 5, error), msg("t1", "trace", 5, "[]"), msg("a2", "assistant", 6))
        val open = UnreadAtOpen.Snapshot(mark(1), mark(9))
        assertEquals(UnreadSummary("a2", 1, false), UnreadAtOpen.summary(messages, open, hasOlder = false))
        assertNull(UnreadAtOpen.summary(messages.take(2), open, hasOlder = false))
    }

    @Test fun aRunThatMayStartOnAnOlderPageHasNoFirstYet() {
        val messages = listOf(msg("a1", "assistant", 5), msg("a2", "assistant", 6))
        val open = UnreadAtOpen.Snapshot(mark(1), mark(9))
        assertEquals(UnreadSummary(null, 2, true), UnreadAtOpen.summary(messages, open, hasOlder = true))
        // The oldest loaded message was read: the run starts on this page.
        val withRead = listOf(msg("u0", "user", 1)) + messages
        assertEquals(UnreadSummary("a1", 2, false), UnreadAtOpen.summary(withRead, open, hasOlder = true))
    }

    @Test fun theLineGoesAboveTheFirstUnreadMessageUnderItsTimeLine() {
        val messages = listOf(msg("u1", "user", 1), msg("a1", "assistant", 2), msg("a2", "assistant", 3))
        val rows = Transcript.rows(messages, emptyList(), zone = ZoneOffset.UTC, unreadFrom = "a1")
        assertEquals(listOf("time-u1", "u1:0", "unread-divider", "a1:0", "a2:0"), rows.map { it.key })
    }

    @Test fun thePillShowsWhileTheLineIsAboveAndGoesForGoodOnceItComesIntoView() = runBlocking {
        val pill = UnreadPill(scope, settleDelay = 50)
        pill.dividerAbove(true)
        assertEquals(UnreadPill.Phase.Shown, pill.phase.value)
        pill.dividerAbove(false)
        assertEquals(UnreadPill.Phase.Done, pill.phase.value)
        pill.dividerAbove(true)
        assertEquals(UnreadPill.Phase.Done, pill.phase.value)
        pill.reset()
        assertEquals(UnreadPill.Phase.Waiting, pill.phase.value)
    }

    @Test fun aLineInViewFromTheOpenNeverShowsThePillButALateOneStillCan() = runBlocking {
        val settled = UnreadPill(scope, settleDelay = 50)
        settled.dividerAbove(false)
        delay(200)
        assertEquals(UnreadPill.Phase.Done, settled.phase.value)

        // A card that loads late pushes the line up before the delay ends.
        val pushed = UnreadPill(scope, settleDelay = 200)
        pushed.dividerAbove(false)
        pushed.dividerAbove(true)
        delay(300)
        assertEquals(UnreadPill.Phase.Shown, pushed.phase.value)
        pushed.tapped()
        assertEquals(UnreadPill.Phase.Done, pushed.phase.value)
    }
}
