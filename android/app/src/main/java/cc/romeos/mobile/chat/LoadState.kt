package cc.romeos.mobile.chat

/** Why the chat's newest page could not be read (iOS `TranscriptStore.loadError`). */
enum class LoadError {
    /** The phone has no network. */
    Offline,
    /** The Rome did not answer, or answered with an error. */
    Failed,
}

/** The bar over a chat whose newest page could not be read (iOS `LoadBar` and `TranscriptBanners`). */
sealed interface LoadBar {
    /** "No network connection", with no button: the store tries again by itself. */
    data object Offline : LoadBar

    /** "Couldn't load this chat" with Retry; `busy` while a retry runs, its button a spinner. */
    data class Failed(val busy: Boolean) : LoadBar

    companion object {
        /** The bar the state shows; null for none. A retry keeps the bar up until it ends. */
        fun of(state: ChatState): LoadBar? = when {
            state.loadError == LoadError.Offline -> Offline
            state.retrying -> Failed(busy = true)
            state.loadError == LoadError.Failed -> Failed(busy = false)
            else -> null
        }
    }
}
