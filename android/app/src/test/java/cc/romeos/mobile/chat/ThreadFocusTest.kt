package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ThreadPage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadFocusTest {
    private fun msg(id: String, thread: String? = null, role: String = "assistant", turn: String? = null, text: String = id) =
        ChatMessage(id = id, sessionId = "c1", turnId = turn, role = role, content = """[{"type":"text","content":"$text"}]""", createdAt = "2026-12-16T10:00:00Z", chatThreadId = thread)

    private fun trace(id: String, turn: String) = ChatMessage(id = id, sessionId = "c1", turnId = turn, role = "trace", content = "[]", createdAt = "2026-12-16T10:00:00Z")

    private fun ids(focus: ThreadFocus) = focus.messages.map { it.id }

    @Test fun memoryHoldsTheChainAndItsTurnsTraces() {
        val chat = listOf(msg("a", "a", turn = "t1"), msg("x", "x"), trace("tr1", "t1"), msg("b", "a", "user", "t2"), trace("tr2", "t2"), trace("tr3", "t3"), msg("c", "a", turn = "t2"))
        assertEquals(listOf("a", "tr1", "b", "tr2", "c"), ThreadFocus.memory(chat, "a", "b").map { it.id })
    }

    @Test fun theFirstReadFillsAroundWhatIsHeldAndLiveChangesWin() {
        val focus = ThreadFocus("c", "b", "a", "c:0", listOf(msg("b", "a"), msg("c", "a")))
        assertEquals(ThreadRead.Loading, focus.read)
        // A status on a held message comes while the read is on its way.
        val edited = msg("c", "a").copy(status = "working")
        focus.receive(edited)
        focus.hydrate(ThreadPage(listOf(msg("a", "a"), msg("b", "a"), msg("c", "a")), hasOlder = false, hasNewer = true))
        assertNull(focus.read)
        assertEquals(listOf("a", "b", "c"), ids(focus))
        assertEquals("working", focus.messages.last().status)
        assertFalse(focus.hasOlder)
        assertTrue(focus.hasNewer)
    }

    @Test fun editsDuringTheFirstReadOnlyReplaceMessagesInTheWindow() {
        val anchor = msg("anchor", "a")
        val older = msg("older", "a").copy(reaction = "👍", status = "working")
        val focus = ThreadFocus("anchor", "a", "a", "anchor:0", listOf(anchor))
        focus.receive(msg("absent"), rewritten = true)
        val revision = msg("older", text = "edited")
        focus.receive(revision, rewritten = true)
        focus.receive(msg("new", "a"))
        val edited = msg("new", text = "updated")
        focus.receive(edited, rewritten = true)
        focus.hydrate(ThreadPage(listOf(older, anchor), hasOlder = false, hasNewer = false))
        assertEquals(listOf(older.copy(content = revision.content), anchor, edited.copy(chatThreadId = "a")), focus.messages)
        assertFalse(focus.receive(msg("missing"), rewritten = true))
        assertTrue(focus.receive(msg("older", text = "again"), rewritten = true))
        assertEquals("a", focus.messages.first().chatThreadId)
        assertEquals("working", focus.messages.first().status)
        assertEquals(listOf("older", "anchor", "new"), ids(focus))
    }

    @Test fun retryKeepsQueuedRepliesButReadsOldEditsAfresh() {
        val anchor = msg("anchor", "a")
        val focus = ThreadFocus("anchor", "a", "a", "anchor:0", listOf(anchor))
        focus.receive(msg("older", text = "stale"), rewritten = true)
        focus.receive(msg("new", "a"))
        focus.failed()
        focus.receive(msg("new", text = "updated"), rewritten = true)
        focus.retry()
        val latest = msg("older", "a", text = "latest")
        focus.hydrate(ThreadPage(listOf(latest, anchor), hasOlder = false, hasNewer = false))
        assertEquals(listOf(latest, anchor, msg("new", "a", text = "updated")), focus.messages)
    }

    @Test fun aLiveMessageJoinsOnlyWhileTheWindowHoldsTheEnd() {
        val focus = ThreadFocus("b", "a", "a", "b:0", listOf(msg("a", "a"), msg("b", "a")))
        focus.hydrate(ThreadPage(listOf(msg("a", "a"), msg("b", "a")), hasOlder = false, hasNewer = true))
        assertFalse(focus.receive(msg("c", "a")))
        focus.hydrate(ThreadPage(listOf(msg("a", "a"), msg("b", "a")), hasOlder = false, hasNewer = false))
        assertFalse(focus.receive(msg("other", "z")))
        assertTrue(focus.receive(msg("c", "a")))
        assertEquals(listOf("a", "b", "c"), ids(focus))
    }

    @Test fun pagesGoAboveAndBelow() {
        val focus = ThreadFocus("c", "b", "a", "c:0", listOf(msg("c", "a")))
        focus.hydrate(ThreadPage(listOf(msg("b", "a"), msg("c", "a")), hasOlder = true, hasNewer = true))
        assertEquals("b", focus.cursor(ThreadFocus.Side.Before))
        focus.take(ThreadFocus.Side.Before, "b", ThreadPage(listOf(msg("a", "a")), hasOlder = false))
        assertEquals("c", focus.cursor(ThreadFocus.Side.After))
        focus.take(ThreadFocus.Side.After, "c", ThreadPage(listOf(msg("d", "a")), hasNewer = false))
        assertEquals(listOf("a", "b", "c", "d"), ids(focus))
        assertNull(focus.cursor(ThreadFocus.Side.Before))
        assertNull(focus.cursor(ThreadFocus.Side.After))
    }

    @Test fun aSendInTheChainAnswersItsLastMessageWithWords() {
        val focus = ThreadFocus("b", "a", "a", "b:0", listOf(msg("a", "a"), msg("b", "a", "user"), trace("tr", "t1")))
        assertEquals("b", focus.reply?.id)
    }

    @Test fun theNewestPageBringsTheGuardiansSendBeyondASharedMessage() {
        val focus = ThreadFocus("b", "a", "a", "b:0", listOf(msg("a", "a"), msg("b", "a")))
        focus.hydrate(ThreadPage(listOf(msg("a", "a"), msg("b", "a")), hasOlder = false, hasNewer = false))
        assertFalse(focus.catchUp(listOf(msg("b", "a"), msg("x", "x"), msg("mine", "a", "user"))))
        assertEquals(listOf("a", "b", "mine"), ids(focus))
        // A chain message the page holds above the last shared one leaves a gap: read on instead.
        assertTrue(focus.catchUp(listOf(msg("gap", "a"), msg("mine", "a", "user"))))
    }
}
