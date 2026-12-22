package cc.romeos.mobile.chat

import android.content.Context
import android.content.SharedPreferences
import cc.romeos.mobile.net.ConciergeChat

/**
 * The drawer's topic chats, as iOS `TopicChatsStore` groups them: the list in the order Rome
 * sends it (pinned chats first), split into the current chats, Channels and Older.
 */
object TopicList {
    /** The drawer's groups of topic chats, each in the list's order. */
    data class Groups(
        val current: List<ConciergeChat>,
        /** Chats on connections, as the instance marks them `channels`. */
        val channels: List<ConciergeChat>,
        val older: List<ConciergeChat>,
    )

    /**
     * The current chats, Channels and Older, in the list's order. The open chat stays in its
     * group: [held] is one kept out of Channels and Older, [heldChannel] one kept in Channels once
     * it is older.
     */
    fun groups(chats: List<ConciergeChat>, held: String? = null, heldChannel: String? = null): Groups {
        val current = mutableListOf<ConciergeChat>()
        val channels = mutableListOf<ConciergeChat>()
        val older = mutableListOf<ConciergeChat>()
        for (chat in chats) {
            when {
                chat.id == held -> current += chat
                chat.channels || (chat.id == heldChannel && chat.older) -> channels += chat
                chat.older -> older += chat
                else -> current += chat
            }
        }
        return Groups(current, channels, older)
    }

    /** The topic chats a message can go to, in the list's order. A chat on a connection reads only. */
    fun sendable(chats: List<ConciergeChat>): List<ConciergeChat> = chats.filter { !it.main && !it.archived && !it.channels && it.connection == null }

    /** A folded list keeps only the open chat, so it stays reachable. */
    fun foldedRows(chats: List<ConciergeChat>, openId: String?): List<ConciergeChat> = chats.filter { it.id == openId }

    /**
     * The list once [id] is pinned or unpinned here, ahead of the server's order: a pinned chat
     * goes to the top as the latest pin, an unpinned one under the pinned chats. [at] is the
     * pin's time. The main chat stays first.
     */
    fun repinned(chats: List<ConciergeChat>, id: String, pinned: Boolean, at: String): List<ConciergeChat> {
        val (main, topics) = chats.partition { it.main }
        val chat = topics.firstOrNull { it.id == id } ?: return chats
        val moved = chat.copy(pinnedAt = if (pinned) at else null, older = false, channels = false)
        val rest = topics.filter { it.id != id }
        val place = if (pinned) 0 else rest.indexOfFirst { it.pinnedAt == null }.let { if (it < 0) rest.size else it }
        return main + rest.subList(0, place) + moved + rest.subList(place, rest.size)
    }

    /** The list once pinned chat [id] is moved right under the pinned chat [after], or on top when null; the same list when either is not pinned. */
    fun moved(chats: List<ConciergeChat>, id: String, after: String?): List<ConciergeChat> {
        val (pinned, others) = chats.partition { !it.main && it.pinnedAt != null }
        val chat = pinned.firstOrNull { it.id == id } ?: return chats
        val rest = pinned - chat
        val place = if (after == null) 0 else rest.indexOfFirst { it.id == after } + 1
        if (after != null && place == 0) return chats
        val (main, topics) = others.partition { it.main }
        return main + rest.subList(0, place) + chat + rest.subList(place, rest.size) + topics
    }

    /** The list with its pinned chats in the order of [ids]; one not in it, just pinned, goes on top. */
    fun pinnedAs(chats: List<ConciergeChat>, ids: List<String>): List<ConciergeChat> {
        val (pinned, others) = chats.partition { !it.main && it.pinnedAt != null }
        val (main, topics) = others.partition { it.main }
        return main + pinned.sortedBy { ids.indexOf(it.id) } + topics
    }

    /** A chat just started here, listed ahead of the next read: under the pinned chats, where the newest chat goes. */
    fun added(chats: List<ConciergeChat>, chat: ConciergeChat): List<ConciergeChat> {
        val rest = chats.filter { it.id != chat.id }
        val place = rest.indexOfFirst { !it.main && it.pinnedAt == null }.let { if (it < 0) rest.size else it }
        return rest.subList(0, place) + chat + rest.subList(place, rest.size)
    }

    /** Replies waiting unread in a chat of the list other than [chatId], the main chat included: the drawer button's dot. */
    fun hasUnread(chats: List<ConciergeChat>, besides: String?): Boolean = chats.any { it.id != besides && (it.unread ?: 0) > 0 }
}

/**
 * Whether the drawer folds the topic chats away, and whether Channels, Older and Archived are
 * open, kept on this phone per Rome, as on iOS (`TopicChatsFold`). The list starts open, the
 * groups closed.
 */
class TopicFold(private val prefs: SharedPreferences, private val host: String) {
    var folded: Boolean
        get() = prefs.getBoolean(FOLDED + host, false)
        set(value) = put(FOLDED + host, value)

    var channelsOpen: Boolean
        get() = prefs.getBoolean(CHANNELS + host, false)
        set(value) = put(CHANNELS + host, value)

    var olderOpen: Boolean
        get() = prefs.getBoolean(OLDER + host, false)
        set(value) = put(OLDER + host, value)

    var archivedOpen: Boolean
        get() = prefs.getBoolean(ARCHIVED + host, false)
        set(value) = put(ARCHIVED + host, value)

    private fun put(key: String, on: Boolean) {
        prefs.edit().apply { if (on) putBoolean(key, true) else remove(key) }.apply()
    }

    companion object {
        private const val FILE = "drawer"
        private const val FOLDED = "topicChatsFolded."
        private const val CHANNELS = "channelChatsExpanded."
        private const val OLDER = "olderTopicChatsExpanded."
        private const val ARCHIVED = "archivedTopicChatsExpanded."

        fun of(context: Context, host: String) = TopicFold(context.getSharedPreferences(FILE, Context.MODE_PRIVATE), host)

        /** Sign-out: every Rome's choices go. */
        fun removeAll(context: Context) {
            context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().clear().apply()
        }
    }
}
