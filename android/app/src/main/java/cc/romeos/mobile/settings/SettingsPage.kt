package cc.romeos.mobile.settings

/** A page of the app's Settings, on its own back stack: Settings itself, and the pages it opens. */
enum class SettingsPage {
    Main,

    /** Switch instance: every Rome on the account, the open one ticked. */
    Instances,

    /** Send feedback. */
    Feedback,

    /** AI Tools: the accounts chats run on, their logins and the default. */
    AiTools,

    /** Log in to ChatGPT with a device code, over AI Tools. */
    ChatGptLogin,
}
