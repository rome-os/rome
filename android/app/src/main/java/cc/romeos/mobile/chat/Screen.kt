package cc.romeos.mobile.chat

import cc.romeos.mobile.apps.AppPage

/**
 * A screen on the shell's back stack, bottom to top: the Concierge chat, the Agent page, the
 * Search page or the Apps page over it, a task chat over any of them, and an app or a dashboard
 * page full screen over everything, with its app's main chat over it. A task chat opened from an
 * app's chat goes over the app instead. A chat's key holds its store, so a screen that leaves keeps
 * drawing its own chat while it animates away. The stack lives as long as the open Rome, as the
 * stores do: nothing of it is saved for after the app's process ends.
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

    /** The app's main chat, over the app its chat button opened it from. */
    data class AppChat(val store: ChatStore) : Screen

    companion object {
        /** The back stack the workspace's state stands for; empty before a chat opens. */
        fun stack(
            current: ChatStore?,
            agentPage: Boolean,
            task: ChatStore?,
            search: MessageSearch? = null,
            apps: Boolean = false,
            web: AppPage? = null,
            appChat: ChatStore? = null,
            taskOverWeb: Boolean = false,
        ): List<Screen> {
            if (current == null) return emptyList()
            val over = taskOverWeb && web != null
            return listOfNotNull(
                Chat(current),
                Agent.takeIf { agentPage },
                search?.let(::Search),
                Apps.takeIf { apps },
                task?.takeIf { !over }?.let(::Task),
                web?.let(::Web),
                appChat?.takeIf { web != null }?.let(::AppChat),
                task?.takeIf { over }?.let(::Task),
            )
        }
    }
}
