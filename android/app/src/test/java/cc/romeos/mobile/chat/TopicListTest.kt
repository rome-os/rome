package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.ui.AppTile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TopicListTest {
    private val main = ConciergeChat("main", main = true)
    private fun topic(id: String, pinned: Boolean = false, older: Boolean = false, unread: Int = 0) =
        ConciergeChat(id, name = id, pinnedAt = if (pinned) "2026-12-16T00:00:00Z" else null, older = older, unread = unread)

    @Test fun olderChatsGroupApartInTheListsOrder() {
        val (current, older) = TopicList.groups(listOf(topic("a"), topic("o1", older = true), topic("b"), topic("o2", older = true)))
        assertEquals(listOf("a", "b"), current.map { it.id })
        assertEquals(listOf("o1", "o2"), older.map { it.id })
    }

    @Test fun theHeldOpenChatStaysOutOfOlder() {
        val (current, older) = TopicList.groups(listOf(topic("a"), topic("o1", older = true)), held = "o1")
        assertEquals(listOf("a", "o1"), current.map { it.id })
        assertTrue(older.isEmpty())
    }

    @Test fun aRestoredTopicOnlyAppearsInTheActiveListEvenWithAnOldArchiveResponse() {
        val archived = listOf("first", "restored", "last").map { topic(it).copy(archived = true) }
        val visible = TopicList.archivedRows(listOf(main, topic("restored", pinned = true)), archived)
        assertEquals(listOf("first", "last"), visible.map { it.id })
        assertTrue(TopicList.foldedRows(visible, "restored").isEmpty())
    }

    @Test fun aFoldedListKeepsOnlyTheOpenChat() {
        assertEquals(listOf("b"), TopicList.foldedRows(listOf(topic("a"), topic("b")), "b").map { it.id })
        assertTrue(TopicList.foldedRows(listOf(topic("a")), null).isEmpty())
    }

    @Test fun aPinnedChatGoesToTheTopUnderTheMainChat() {
        val list = listOf(main, topic("p", pinned = true), topic("a"), topic("b", older = true))
        val after = TopicList.repinned(list, "b", pinned = true, at = "2026-12-16T01:00:00Z")
        assertEquals(listOf("main", "b", "p", "a"), after.map { it.id })
        assertEquals("2026-12-16T01:00:00Z", after[1].pinnedAt)
        assertFalse(after[1].older)
    }

    @Test fun anUnpinnedChatGoesUnderThePinnedChats() {
        val list = listOf(main, topic("p1", pinned = true), topic("p2", pinned = true), topic("a"))
        assertEquals(listOf("main", "p2", "p1", "a"), TopicList.repinned(list, "p1", pinned = false, at = "").map { it.id })
        assertEquals(listOf("main", "p1", "p2", "a"), TopicList.repinned(list, "p2", pinned = false, at = "").map { it.id })
    }

    @Test fun aNewChatGoesUnderThePinnedChats() {
        val list = listOf(main, topic("p", pinned = true), topic("a"))
        assertEquals(listOf("main", "p", "n", "a"), TopicList.added(list, topic("n")).map { it.id })
        assertEquals(listOf("main", "n"), TopicList.added(listOf(main), topic("n")).map { it.id })
    }

    @Test fun theDotCountsEveryOtherChatTheMainChatIncluded() {
        val list = listOf(main.copy(unread = 2), topic("a"), topic("b", unread = 1))
        assertTrue(TopicList.hasUnread(list, besides = "a"))
        assertTrue(TopicList.hasUnread(list, besides = "b"))
        assertFalse(TopicList.hasUnread(listOf(main, topic("b", unread = 1)), besides = "b"))
    }

    @Test fun anAppsTileColorIsIosOwn() {
        // iOS `AppTile.colorIndex`: FNV-1a over the lower-cased name.
        assertEquals(3, AppTile.index("Habit tracker"))
        assertEquals(5, AppTile.index("skills"))
        assertEquals(4, AppTile.index("Reading notes"))
    }
}
