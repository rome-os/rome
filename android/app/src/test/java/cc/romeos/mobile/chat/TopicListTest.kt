package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.ui.AppTile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TopicListTest {
    private val main = ConciergeChat("main", main = true)
    private fun topic(id: String, pinned: Boolean = false, older: Boolean = false, unread: Int = 0, channels: Boolean = false) =
        ConciergeChat(id, name = id, pinnedAt = if (pinned) "2026-12-16T00:00:00Z" else null, older = older, unread = unread, channels = channels)

    @Test fun olderChatsGroupApartInTheListsOrder() {
        val groups = TopicList.groups(listOf(topic("a"), topic("o1", older = true), topic("b"), topic("o2", older = true)))
        assertEquals(listOf("a", "b"), groups.current.map { it.id })
        assertTrue(groups.channels.isEmpty())
        assertEquals(listOf("o1", "o2"), groups.older.map { it.id })
    }

    @Test fun theHeldOpenChatStaysOutOfOlder() {
        val groups = TopicList.groups(listOf(topic("a"), topic("o1", older = true)), held = "o1")
        assertEquals(listOf("a", "o1"), groups.current.map { it.id })
        assertTrue(groups.older.isEmpty())
    }

    @Test fun chatsOnConnectionsGroupInChannelsAndOldOnesInOlder() {
        // Rome marks a quiet chat on a connection `older`, not `channels`: the list has one Older.
        val list = listOf(topic("p", pinned = true), topic("c1", channels = true), topic("a"), topic("c2", channels = true), topic("o", older = true))
        val groups = TopicList.groups(list)
        assertEquals(listOf("p", "a"), groups.current.map { it.id })
        assertEquals(listOf("c1", "c2"), groups.channels.map { it.id })
        assertEquals(listOf("o"), groups.older.map { it.id })
    }

    @Test fun theOpenChannelChatStaysInChannelsOnceOlder() {
        val groups = TopicList.groups(listOf(topic("a"), topic("c", older = true)), heldChannel = "c")
        assertEquals(listOf("c"), groups.channels.map { it.id })
        assertTrue(groups.older.isEmpty())
    }

    @Test fun aChannelChatPinnedHereLeavesChannels() {
        val list = listOf(main, topic("a"), topic("c", channels = true))
        val after = TopicList.repinned(list, "c", pinned = true, at = "2026-12-16T01:00:00Z")
        assertEquals(listOf("c", "a"), TopicList.groups(after.drop(1)).current.map { it.id })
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

    @Test fun aPinnedChatMovesUnderAnotherOrToTheTop() {
        val list = listOf(main, topic("p1", pinned = true), topic("p2", pinned = true), topic("p3", pinned = true), topic("a"))
        assertEquals(listOf("main", "p2", "p3", "p1", "a"), TopicList.moved(list, "p1", after = "p3").map { it.id })
        assertEquals(listOf("main", "p3", "p1", "p2", "a"), TopicList.moved(list, "p3", after = null).map { it.id })
        for ((id, after) in listOf("a" to "p1", "p1" to "a", "p1" to "gone")) assertEquals(list, TopicList.moved(list, id, after))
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
