package cc.romeos.mobile.chat

import android.content.Context
import android.content.SharedPreferences
import cc.romeos.mobile.net.ConciergeChat

/**
 * The drawer's topic chats, as iOS `TopicChatsStore` groups them: the list in the order Rome
 * sends it (pinned chats first), split into the current chats and Older.
 */
object TopicList {
    /** The current chats and Older, in the list's order. [held] stays out of Older while it is open. */
    fun groups(chats: List<ConciergeChat>, held: String? = null): Pair<List<ConciergeChat>, List<ConciergeChat>> =
        chats.partition { it.id == held || !it.older }

    /** A topic restored elsewhere can reach the active list before Archived refreshes. */
    fun archivedRows(chats: List<ConciergeChat>, archived: List<ConciergeChat>): List<ConciergeChat> {
        if (archived.isEmpty()) return archived
        val active = chats.mapTo(mutableSetOf()) { it.id }
        return archived.filterNot { it.id in active }
    }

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
        val moved = chat.copy(pinnedAt = if (pinned) at else null, older = false)
        val rest = topics.filter { it.id != id }
        val place = if (pinned) 0 else rest.indexOfFirst { it.pinnedAt == null }.let { if (it < 0) rest.size else it }
        return main + rest.subList(0, place) + moved + rest.subList(place, rest.size)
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
 * Whether the drawer folds the topic chats away, and whether Older and Archived are open,
 * kept on this phone per Rome, as on iOS (`TopicChatsFold`). The list starts open, Older and
 * Archived closed.
 */
class TopicFold(private val prefs: SharedPreferences, private val host: String) {
    var folded: Boolean
        get() = prefs.getBoolean(FOLDED + host, false)
        set(value) = put(FOLDED + host, value)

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
        private const val OLDER = "olderTopicChatsExpanded."
        private const val ARCHIVED = "archivedTopicChatsExpanded."

        fun of(context: Context, host: String) = TopicFold(context.getSharedPreferences(FILE, Context.MODE_PRIVATE), host)

        /** Sign-out: every Rome's choices go. */
        fun removeAll(context: Context) {
            context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().clear().apply()
        }
    }
}
