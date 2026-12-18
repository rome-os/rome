package cc.romeos.mobile.chat

import cc.romeos.mobile.settings.SettingsPage

/**
 * A screen on the shell's back stack, bottom to top: the Concierge chat, the Agent page over it,
 * a task chat over either, a chat's Settings, and the app's Settings with the pages they opened.
 * A chat's key holds its store, so a screen that leaves keeps drawing its own chat while it
 * animates away. The stack lives as long as the open Rome, as the stores do: nothing of it is
 * saved for after the app's process ends.
 */
sealed interface Screen {
    data class Chat(val store: ChatStore) : Screen

    data object Agent : Screen

    data class Task(val store: ChatStore) : Screen

    /** A chat's Settings; the session holds what they show and the unsaved edits. */
    data class ChatSettings(val session: ChatSettingsSession) : Screen

    /** A page of the app's Settings: Settings itself, or a page it opened. */
    data class Settings(val page: SettingsPage) : Screen

    companion object {
        /**
         * The back stack the workspace's state stands for. Before a chat opens it holds only
         * Settings, if they are open (a wide window's pinned list opens them with no chat).
         */
        fun stack(
            current: ChatStore?,
            agentPage: Boolean,
            task: ChatStore?,
            chatSettings: ChatSettingsSession? = null,
            settings: List<SettingsPage> = emptyList(),
        ): List<Screen> {
            val chat = current?.let { listOfNotNull(Chat(it), Agent.takeIf { agentPage }, task?.let(::Task), chatSettings?.let(::ChatSettings)) }
            return chat.orEmpty() + settings.map(::Settings)
        }
    }
}
