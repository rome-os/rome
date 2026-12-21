package cc.romeos.mobile.chat

import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.net.InstalledApp

/**
 * A screen on the shell's back stack, bottom to top: the Concierge chat, the Agent page or the
 * Search page over it, then the pages opened from there, each over the one it was opened from
 * (`Workspace.pages`): the Apps page, task chats, apps and dashboard pages full screen, and an
 * app's main chat. A chat's key holds its store, so a screen that leaves keeps drawing its own
 * chat while it animates away. The stack lives as long as the open Rome, as the stores do:
 * nothing of it is saved for after the app's process ends.
 */
sealed interface Screen {
    data class Chat(val store: ChatStore) : Screen

    data object Agent : Screen

    /** The drawer's Search page; the chat it covers is the one back returns to. */
    data class Search(val search: MessageSearch) : Screen

    /** The drawer's Apps page; the chat it covers is the one back returns to. */
    data object Apps : Screen

    data class Task(val store: ChatStore) : Screen

    /** An app or a dashboard page, full screen. */
    data class Web(val page: AppPage) : Screen

    /** An app's main chat, over the app its chat button or Ask Rome opened it from. */
    data class AppChat(val store: ChatStore, val app: InstalledApp) : Screen

    /** The chat this screen shows, if it shows one. */
    val chat: ChatStore?
        get() = when (this) {
            is Chat -> store
            is Task -> store
            is AppChat -> store
            else -> null
        }

    companion object {
        /** The back stack the workspace's state stands for; empty before a chat opens. */
        fun stack(current: ChatStore?, agentPage: Boolean, search: MessageSearch? = null, pages: List<Screen> = emptyList()): List<Screen> {
            if (current == null) return emptyList()
            return listOfNotNull(Chat(current), Agent.takeIf { agentPage }, search?.let(::Search)) + pages
        }
    }
}
