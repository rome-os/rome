package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What the chat on screen shows. */
data class ChatState(
    val rows: List<Row> = emptyList(),
    val loaded: Boolean = false,
    val failed: Boolean = false,
    val hasOlder: Boolean = false,
    val loadingOlder: Boolean = false,
    /** A turn runs: the composer offers Stop. */
    val running: Boolean = false,
    /** The running turn is writing its reply. */
    val writing: Boolean = false,
)

/**
 * One chat's transcript: its pages, its sends, and its live events. The server
 * sends every list in its final order, and the store never sorts (TranscriptStore
 * on iOS). The server never announces the guardian's own message on the socket,
 * so a send reloads the newest page when its POST returns.
 */
class ChatStore(
    val sessionId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> = _state.asStateFlow()

    private var messages: List<ChatMessage> = emptyList()
    private var pending: List<PendingSend> = emptyList()
    private var cursor: String? = null
    private var subscription: Any? = null
    /** Only one read of the newest page is in flight; a request during it runs once after it. */
    private var refreshing: Job? = null
    private var refreshAgain = false

    fun start() {
        subscription = live.subscribe(LiveTopic.chat(sessionId), ::handle)
        refresh()
    }

    fun stop() {
        subscription?.let(live::unsubscribe)
        subscription = null
    }

    /** Reads the newest page and whether a turn runs. */
    fun refresh() {
        if (refreshing?.isActive == true) {
            refreshAgain = true
            return
        }
        refreshing = scope.launch {
            do {
                refreshAgain = false
                try {
                    val page = api.messages(sessionId)
                    val merged = Transcript.mergeLatest(messages, page.messages, page.nextCursor != null)
                    if (merged.restarted || !_state.value.loaded) cursor = page.nextCursor
                    messages = merged.messages
                    val running = api.activeTurns(sessionId).any { it.quiet != true }
                    publish { it.copy(loaded = true, failed = false, hasOlder = cursor != null, running = running, writing = running && it.writing) }
                    markRead()
                } catch (e: Exception) {
                    if (e is kotlinx.coroutines.CancellationException) throw e
                    publish { it.copy(failed = !it.loaded) }
                }
            } while (refreshAgain)
        }
    }

    fun loadOlder() {
        val before = cursor ?: return
        if (_state.value.loadingOlder) return
        _state.update { it.copy(loadingOlder = true) }
        scope.launch {
            try {
                val page = api.messages(sessionId, before = before)
                messages = Transcript.prepend(messages, page.messages)
                cursor = page.nextCursor
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
            }
            publish { it.copy(loadingOlder = false, hasOlder = cursor != null) }
        }
    }

    fun send(text: String, retryOf: String? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val send = PendingSend(UUID.randomUUID().toString(), trimmed)
        pending = pending.filter { it.id != retryOf } + send
        publish { it.copy(running = true) }
        scope.launch {
            try {
                api.send(sessionId, trimmed, send.id)
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                pending = pending.map { if (it.id == send.id) it.copy(failed = true) else it }
                publish { it }
                return@launch
            }
            refresh()
        }
    }

    /** Stops every running turn of the chat. */
    fun stopTurn() {
        scope.launch {
            runCatching { api.activeTurns(sessionId).forEach { api.interrupt(it.turnId) } }
            refresh()
        }
    }

    private fun markRead() {
        scope.launch { runCatching { api.markRead(sessionId) } }
    }

    private fun handle(event: LiveEvent) {
        when (event) {
            is LiveEvent.MessageInsert -> if (event.message.sessionId == sessionId) {
                messages = Transcript.mergeLive(messages, event.message)
                publish { it }
                if (!event.message.isUser) markRead()
            }
            is LiveEvent.Writing -> if (event.sessionId == sessionId) publish { it.copy(writing = event.writing) }
            is LiveEvent.Running -> if (event.sessionId == sessionId) {
                publish { it.copy(running = event.running, writing = event.running && it.writing) }
                // The turn's reply and trace are final now.
                if (!event.running) refresh()
            }
            LiveEvent.Reconnected -> refresh()
        }
    }

    private fun publish(change: (ChatState) -> ChatState) {
        val stored = messages.map { it.id }.toSet()
        pending = pending.filter { it.id !in stored }
        _state.update { change(it).copy(rows = Transcript.rows(messages, pending)) }
    }

}
