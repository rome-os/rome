package cc.romeos.mobile.chat

/**
 * A screen on the shell's back stack, bottom to top: the Concierge chat, the Agent page or the
 * Search page over it, and a task chat over any of them. A chat's key holds its store, so a screen that leaves keeps
 * drawing its own chat while it animates away. The stack lives as long as the open Rome, as the
 * stores do: nothing of it is saved for after the app's process ends.
 */
sealed interface Screen {
    data class Chat(val store: ChatStore) : Screen

    data object Agent : Screen

    /** The drawer's Search page; the chat it covers is the one back returns to. */
    data class Search(val search: MessageSearch) : Screen

    data class Task(val store: ChatStore) : Screen

    companion object {
        /** The back stack the workspace's state stands for; empty before a chat opens. */
        fun stack(current: ChatStore?, agentPage: Boolean, task: ChatStore?, search: MessageSearch? = null): List<Screen> {
            if (current == null) return emptyList()
            return listOfNotNull(Chat(current), Agent.takeIf { agentPage }, search?.let(::Search), task?.let(::Task))
        }
    }
}
