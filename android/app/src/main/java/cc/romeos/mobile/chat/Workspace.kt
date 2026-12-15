package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvents
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** One open Rome: its Concierge chats, the chat on screen, and the live socket they share. */
class Workspace(
    val name: String,
    val api: InstanceApi,
    private val scope: CoroutineScope,
) {
    val live = LiveEvents(api, scope)

    private val _chats = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The main Chat first, then the topic chats, newest first. */
    val chats: StateFlow<List<ConciergeChat>> = _chats.asStateFlow()

    private val _current = MutableStateFlow<ChatStore?>(null)
    val current: StateFlow<ChatStore?> = _current.asStateFlow()

    /** Reads the chats; opens the main Chat when no chat is on screen. Throws when the instance cannot answer. */
    suspend fun load() {
        setChats(api.conciergeChats())
        if (_current.value == null) _chats.value.firstOrNull { it.main }?.let { open(it.id) }
    }

    fun refreshChats() {
        scope.launch { runCatching { setChats(api.conciergeChats()) } }
    }

    fun open(chatId: String) {
        if (_current.value?.sessionId == chatId) return
        _current.value?.stop()
        _current.value = ChatStore(chatId, api, live, scope).also { it.start() }
    }

    fun newChat() {
        scope.launch {
            runCatching { api.startTopicChat() }.onSuccess { chat ->
                setChats(listOf(chat) + _chats.value.filter { it.id != chat.id })
                open(chat.id)
            }
        }
    }

    fun foreground(on: Boolean) {
        if (on) {
            live.resume()
            refreshChats()
        } else {
            live.pause()
        }
    }

    fun close() {
        _current.value?.stop()
        live.close()
    }

    private fun setChats(chats: List<ConciergeChat>) {
        val (main, topics) = chats.partition { it.main }
        // Newest first, as the drawers of the web and iOS list them.
        _chats.value = main + topics.sortedByDescending { it.activityAt ?: "" }
    }
}
