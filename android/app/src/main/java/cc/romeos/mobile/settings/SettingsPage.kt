package cc.romeos.mobile.settings

/** A page of the app's Settings, on its own back stack: Settings itself, and the pages it opens. */
sealed interface SettingsPage {
    data object Main : SettingsPage

    /** Switch instance: every Rome on the account, the open one ticked. */
    data object Instances : SettingsPage

    /** Send feedback. */
    data object Feedback : SettingsPage

    /** AI Tools: the accounts chats run on, their logins and the default. */
    data object AiTools : SettingsPage

    /** Log in to ChatGPT with a device code, over AI Tools. */
    data object ChatGptLogin : SettingsPage

    /** Log in to Claude: its sign-in page, then the code it shows, over AI Tools. */
    data object ClaudeLogin : SettingsPage

    /** Connections: this phone's own, then the Rome's accounts and services. */
    data object Connections : SettingsPage

    /** One of this phone's connections, by its capability's id. */
    data class PhoneConnection(val id: String) : SettingsPage

    /** The live reads one of this phone's connections answered. */
    data class LiveReads(val id: String) : SettingsPage

    /** Its syncs with the open Rome, and Delete uploaded data. */
    data class SyncHistory(val id: String) : SettingsPage

    /** One service's page, by its key: a kind's id, or `kind#account` for one account of several. */
    data class Service(val key: String) : SettingsPage

    /** The page of the service or account a tapped link names, by its kind or its account's id: Settings' first page then. */
    data class LinkedConnection(val name: String) : SettingsPage

    /** Team: who else uses this Rome. */
    data object Team : SettingsPage

    /** Voice: the microphone, and the voice and speed Rome speaks with in a voice conversation. */
    data object Voice : SettingsPage

    /** Shared links: every link the guardian shared from a chat. */
    data object SharedLinks : SettingsPage

    /** AI and your data: what goes to the AI companies, and to whom. */
    data object AiData : SettingsPage
}
