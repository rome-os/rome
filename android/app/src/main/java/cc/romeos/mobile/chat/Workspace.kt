package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** One open Rome: its Concierge chats, the chat on screen, and the live socket they share. */
class Workspace(
    val name: String,
    val api: InstanceApi,
    private val scope: CoroutineScope,
    /** Whether this Rome takes dictation: the composer shows its microphone. */
    val voiceInput: Boolean = false,
) {
    val live = LiveEvents(api, scope)

    private val _chats = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The main Chat first, then the topic chats, newest first. */
    val chats: StateFlow<List<ConciergeChat>> = _chats.asStateFlow()

    private val _current = MutableStateFlow<ChatStore?>(null)
    /** The Concierge chat on screen. */
    val current: StateFlow<ChatStore?> = _current.asStateFlow()

    private val _task = MutableStateFlow<ChatStore?>(null)
    /** A task chat opened from a task card, over the Concierge chat; null when none is open. */
    val task: StateFlow<ChatStore?> = _task.asStateFlow()

    private val _sessions = MutableStateFlow<Map<String, ChatSession>>(emptyMap())
    /** Every chat by id, which a task card reads its state (Working, Needs you) and name from. */
    val sessions: StateFlow<Map<String, ChatSession>> = _sessions.asStateFlow()

    private var sessionsRead: Job? = null

    /** Reads the chats; opens the main Chat when no chat is on screen. Throws when the instance cannot answer. */
    suspend fun load() {
        setChats(api.conciergeChats())
        if (_current.value == null) _chats.value.firstOrNull { it.main }?.let { open(it.id) }
        live.subscribe(LiveTopic.STATUS) { event ->
            when (event) {
                // A chat started or stopped: a task card's state may have changed.
                is LiveEvent.Running -> readSessions()
                LiveEvent.Reconnected -> readSessions()
                else -> Unit
            }
        }
        readSessions()
    }

    fun refreshChats() {
        scope.launch { runCatching { setChats(api.conciergeChats()) } }
    }

    fun open(chatId: String) {
        closeTask()
        if (_current.value?.sessionId == chatId) return
        _current.value?.stop()
        _current.value = ChatStore(chatId, api, live, scope).also { it.start() }
    }

    fun openTask(chatId: String) {
        if (_task.value?.sessionId == chatId) return
        _task.value?.stop()
        _task.value = ChatStore(chatId, api, live, scope, concierge = false).also { it.start() }
    }

    fun closeTask() {
        _task.value?.stop()
        _task.value = null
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
        _task.value?.stop()
        live.close()
    }

    /** Reads the chat list once a burst of changes settles. */
    private fun readSessions() {
        sessionsRead?.cancel()
        sessionsRead = scope.launch {
            delay(300)
            runCatching { api.sessions() }.onSuccess { list -> _sessions.value = list.associateBy { it.id } }
        }
    }

    private fun setChats(chats: List<ConciergeChat>) {
        val (main, topics) = chats.partition { it.main }
        // Newest first, as the drawers of the web and iOS list them.
        _chats.value = main + topics.sortedByDescending { it.activityAt ?: "" }
    }
}
