package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentLists
import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.net.InstalledApp

/**
 * A screen on the shell's back stack, bottom to top: the Concierge chat, the Agent page or the
 * Search page over it, then the pages opened from there, each over the one it was opened from
 * (`Workspace.pages`): the Apps page, task chats, apps and dashboard pages full screen, and an
 * app's main chat with its Agent page. A chat's key holds its store, so a screen that leaves keeps drawing its own
 * chat while it animates away. A page's key is also its own `layer`: the same chat or app can be
 * on the stack more than once, each time its own entry, with its own saved state. The stack
 * lives as long as the open Rome, as the stores do: nothing of it is saved for after the app's
 * process ends.
 */
sealed interface Screen {
    data class Chat(val store: ChatStore) : Screen

    data object Agent : Screen

    /** The drawer's Search page; the chat it covers is the one back returns to. */
    data class Search(val search: MessageSearch) : Screen

    /** The drawer's Apps page; the chat it covers is the one back returns to. */
    data object Apps : Screen

    data class Task(val store: ChatStore, val layer: Long = nextLayer()) : Screen

    /** An app or a dashboard page, full screen. */
    data class Web(val page: AppPage, val layer: Long = nextLayer()) : Screen

    /** An app's main chat, over the app its chat button or Ask Rome opened it from. */
    data class AppChat(val store: ChatStore, val app: InstalledApp, val lists: AgentLists, val layer: Long = nextLayer()) : Screen

    /** The Agent page of an app's main chat, over that chat ([AppChat]). */
    data class AppAgent(val over: AppChat, val layer: Long = nextLayer()) : Screen

    /** The chat this screen shows, if it shows one. */
    val chat: ChatStore?
        get() = when (this) {
            is Chat -> store
            is Task -> store
            is AppChat -> store
            else -> null
        }

    companion object {
        private val layers = java.util.concurrent.atomic.AtomicLong()

        /** A new page's own number, which tells it from any other entry of the same chat or app. */
        fun nextLayer(): Long = layers.incrementAndGet()

        /** The back stack the workspace's state stands for; empty before a chat opens. */
        fun stack(current: ChatStore?, agentPage: Boolean, search: MessageSearch? = null, pages: List<Screen> = emptyList()): List<Screen> {
            if (current == null) return emptyList()
            return listOfNotNull(Chat(current), Agent.takeIf { agentPage }, search?.let(::Search)) + pages
        }
    }
}
