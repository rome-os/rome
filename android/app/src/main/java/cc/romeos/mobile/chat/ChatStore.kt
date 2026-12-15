package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApprovalRecord
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.RomeJson
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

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

/** A file picked for the next message, with its local address for the bubble while it uploads. */
class PickedFile(val file: OutgoingFile, val localUri: String)

/**
 * One chat's transcript: its pages, its sends, and its live events. The server sends
 * every list in its final order, and the store never sorts (TranscriptStore on iOS). The
 * server never announces the guardian's own message on the socket, so a send reloads the
 * newest page when its POST returns.
 *
 * `concierge`: a Concierge chat (the main Chat or a topic chat), whose sends take the turn
 * now and whose guardian messages carry the Concierge's marks. A task chat's sends join
 * its running turn.
 */
class ChatStore(
    val sessionId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
    val concierge: Boolean = true,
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
                    if (e is CancellationException) throw e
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
                if (e is CancellationException) throw e
            }
            publish { it.copy(loadingOlder = false, hasOlder = cursor != null) }
        }
    }

    /**
     * Makes sure `messageId` is held, reading the history down from it when it is not, and
     * says whether it is. A quote's tap goes to the message it quotes.
     */
    suspend fun reveal(messageId: String): Boolean {
        if (messages.any { it.id == messageId }) return true
        val page = runCatching { api.messagesThrough(sessionId, messageId) }.getOrNull() ?: return false
        messages = Transcript.mergeLatest(messages, page.messages, page.nextCursor != null).messages.let { merged ->
            // The page reaches down to the newest message: it holds everything below the quote.
            if (merged.none { it.id == messageId }) page.messages else merged
        }
        cursor = page.nextCursor
        publish { it.copy(hasOlder = cursor != null) }
        return messages.any { it.id == messageId }
    }

    fun send(text: String, files: List<PickedFile> = emptyList(), replyTo: Quote? = null, retryOf: String? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && files.isEmpty()) return
        val send = PendingSend(
            id = UUID.randomUUID().toString(),
            text = trimmed,
            uploads = files.map { Upload(it.file.name, it.localUri) },
            replyTo = replyTo,
        )
        pending = pending.filter { it.id != retryOf } + send
        publish { it.copy(running = true) }
        scope.launch {
            try {
                api.send(
                    sessionId,
                    trimmed,
                    send.id,
                    priority = if (concierge) "now" else "next",
                    replyTo = replyTo?.messageId,
                    files = files.map { it.file },
                )
            } catch (e: Exception) {
                if (e is CancellationException) throw e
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

    /**
     * Fires a card's event: on a card the agent waits on, core takes it as the answer;
     * else it goes to the app's own API. Says whether it went through.
     */
    suspend fun cardEvent(widgetId: String, part: WidgetPart, name: String, context: JsonObject?): Boolean = try {
        if (part.waits) {
            api.widgetEvent(widgetId, name, context)
        } else {
            api.appCall(part.appId, name, "POST", context ?: JsonObject(emptyMap()))
        }
        refresh()
        true
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        // Answered already, by another device: the card is done all the same.
        val done = e.message?.contains("already answered") == true
        if (done) refresh()
        done
    }

    /** Approves or rejects, then reads the page again so the card shows the outcome. */
    suspend fun resolveApproval(id: String, approve: Boolean): Boolean = try {
        api.resolveApproval(id, approve)
        refresh()
        true
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        false
    }

    /** Whether an approval is answered; null when the instance cannot say now. */
    suspend fun approval(id: String): ApprovalRecord? = runCatching { api.approval(id) }.getOrNull()

    /** A card's `bind`: a GET in the app's own API, as JSON. */
    suspend fun appRead(appId: String, path: String): JsonElement? =
        runCatching { RomeJson.parseToJsonElement(api.appCall(appId, path)) }.getOrNull()

    private fun markRead() {
        scope.launch { runCatching { api.markRead(sessionId) } }
    }

    private fun handle(event: LiveEvent) {
        when (event) {
            is LiveEvent.MessageInsert -> if (event.message.sessionId == sessionId) {
                val held = messages.firstOrNull { it.id == event.message.id }
                // A live insert leaves the marks out: keep the ones already known.
                val message = event.message.copy(
                    reaction = event.message.reaction ?: held?.reaction,
                    status = event.message.status ?: held?.status,
                )
                messages = Transcript.mergeLive(messages, message)
                publish { it }
                if (!message.isUser) markRead()
            }
            is LiveEvent.Writing -> if (event.sessionId == sessionId) publish { it.copy(writing = event.writing) }
            is LiveEvent.Running -> if (event.sessionId == sessionId) {
                publish { it.copy(running = event.running, writing = event.running && it.writing) }
                // The turn's reply and trace are final now.
                if (!event.running) refresh()
            }
            is LiveEvent.Reaction -> if (event.sessionId == sessionId) {
                messages = messages.map { if (it.id == event.messageId) it.copy(reaction = event.reaction) else it }
                publish { it }
            }
            is LiveEvent.Status -> if (event.sessionId == sessionId) {
                messages = messages.map { if (it.id == event.messageId) it.copy(status = event.status) else it }
                publish { it }
            }
            // The server fills each task card's question or approval when it hands a page out.
            is LiveEvent.CardSettled -> if (event.sessionId == sessionId) refresh()
            LiveEvent.Reconnected -> refresh()
        }
    }

    private fun publish(change: (ChatState) -> ChatState) {
        val stored = messages.map { it.id }.toSet()
        pending = pending.filter { it.id !in stored }
        _state.update { change(it).copy(rows = Transcript.rows(messages, pending, concierge)) }
    }
}
