package cc.romeos.mobile.net

import kotlin.math.min
import kotlin.math.pow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** An event of the dashboard's live-events socket (`/ws/events`) that a chat reads. */
sealed interface LiveEvent {
    data class MessageInsert(val message: ChatMessage, val rewritten: Boolean = false) : LiveEvent
    data class Running(val sessionId: String, val running: Boolean) : LiveEvent
    /** The Concierge's reaction to a guardian message (`null` clears it). */
    data class Reaction(val sessionId: String, val messageId: String, val reaction: String?) : LiveEvent
    /** Rome's status on a guardian message, `working` or `failed` (`null` clears it). */
    data class Status(val sessionId: String, val messageId: String, val status: String?) : LiveEvent
    /** A task's question or approval that a card in the chat shows ended. */
    data class CardSettled(val sessionId: String) : LiveEvent
    /** What the guardian may well write next (`null`: none holds any more). */
    data class PromptSuggestion(val sessionId: String, val text: String?) : LiveEvent
    /**
     * A chat's task list changed; `list` is false when only rows it does not show did. `taskIds`
     * names the task chats whose status may have changed, for task links; null from an older
     * server, when any may have.
     */
    data class TasksChanged(val chatId: String, val list: Boolean, val taskIds: List<String>? = null) : LiveEvent
    /** A chat's outputs changed. */
    data class OutputsChanged(val chatId: String) : LiveEvent
    /** What the Concierge does in a chat now; `at` (epoch ms) orders them. */
    data class Activity(val chatId: String, val activity: JsonObject?, val at: Double?) : LiveEvent
    /** The guardian renamed the Concierge (null: no name). */
    data class AgentName(val name: String?) : LiveEvent
    /** The topic is confirmed again after a drop: what was said meanwhile was missed. */
    data object Reconnected : LiveEvent
}

/** A subscription result or an event on the socket. */
sealed interface LiveFrame {
    data class Subscribed(val topic: String) : LiveFrame
    data class Rejected(val topic: String, val temporary: Boolean) : LiveFrame
    data class Event(val topic: String, val event: LiveEvent) : LiveFrame

    companion object {
        /** Reads a frame; null for one this app does not read. */
        fun parse(text: String): LiveFrame? {
            val frame = runCatching { RomeJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return null
            val topic = frame.string("topic") ?: return null
            when (frame.string("type")) {
                "subscribed" -> return Subscribed(topic)
                "error" -> return Rejected(topic, frame.string("message") == "Subscribe failed")
                "event" -> Unit
                else -> return null
            }
            val data = frame["data"] as? JsonObject ?: return null
            val event = when (frame.string("event")) {
                "message_insert" -> runCatching { RomeJson.decodeFromJsonElement<ChatMessage>(data) }.getOrNull()?.let {
                    LiveEvent.MessageInsert(it, rewritten = data.bool("rewritten") == true)
                }
                "session_running" -> {
                    val id = data.string("sessionId")
                    val running = data.bool("running")
                    if (id != null && running != null) LiveEvent.Running(id, running) else null
                }
                "message_reaction" -> {
                    val id = data.string("sessionId")
                    val message = data.string("messageId")
                    if (id != null && message != null) LiveEvent.Reaction(id, message, data.string("reaction")) else null
                }
                "message_status" -> {
                    val id = data.string("sessionId")
                    val message = data.string("messageId")
                    if (id != null && message != null) LiveEvent.Status(id, message, data.string("status")) else null
                }
                "chat_card_settled" -> data.string("sessionId")?.let(LiveEvent::CardSettled)
                "prompt_suggestion" -> data.string("sessionId")?.let { LiveEvent.PromptSuggestion(it, data.string("text")) }
                "tasks_changed" -> data.string("chatId")?.let {
                    val ids = (data["taskIds"] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { id -> (id as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull }
                    LiveEvent.TasksChanged(it, data.bool("list") != false, ids)
                }
                "outputs_changed" -> data.string("chatId")?.let(LiveEvent::OutputsChanged)
                "concierge_activity" -> data.string("chatId")?.let {
                    LiveEvent.Activity(it, data["activity"] as? JsonObject, (data["at"] as? kotlinx.serialization.json.JsonPrimitive)?.doubleOrNull)
                }
                "agent_name_changed" -> LiveEvent.AgentName(data.string("agentName")?.trim()?.takeIf { it.isNotEmpty() })
                else -> null
            } ?: return null
            return Event(topic, event)
        }

        private fun JsonObject.string(key: String) = (this[key] as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull
        private fun JsonObject.bool(key: String) = (this[key] as? kotlinx.serialization.json.JsonPrimitive)?.booleanOrNull
    }
}

object LiveTopic {
    fun chat(sessionId: String) = "chat.session:$sessionId"
    /** Every chat's running state, as `session_running`, and the Concierge's name. */
    const val STATUS = "chat.status"
    /** What the Concierge does in each chat (`concierge_activity`). */
    const val ACTIVITY = "concierge.activity"
    fun tasks(chatId: String) = "chat.tasks:$chatId"
}

/**
 * One WebSocket carries every topic. It reconnects with backoff, subscribes
 * again to what it held, and tells a topic's listeners when they may have
 * missed events, so they refetch. Handlers run on `scope`'s dispatcher.
 */
class LiveEvents(private val api: InstanceApi, private val scope: CoroutineScope) {
    private class Subscription(val topic: String, val handler: (LiveEvent) -> Unit)

    private val subscriptions = mutableMapOf<Any, Subscription>()
    private var socket: WebSocket? = null
    private var generation = 0
    private var attempt = 0
    private var paused = false
    private var reconnect: Job? = null
    /** Topics that dropped since the server last confirmed them. */
    private val owed = mutableSetOf<String>()
    private data class Retry(val waitMs: Long, val job: Job)
    private val retries = mutableMapOf<String, Retry>()
    /**
     * The suggestion each topic holds on this connection. The server sends it once, as the topic
     * is subscribed, so a later listener gets it from here.
     */
    private val suggestions = mutableMapOf<String, LiveEvent.PromptSuggestion>()

    fun subscribe(topic: String, handler: (LiveEvent) -> Unit): Any {
        val token = Any()
        val isNew = subscriptions.values.none { it.topic == topic }
        subscriptions[token] = Subscription(topic, handler)
        if (socket == null) {
            if (reconnect?.isActive != true) connect()
        } else if (isNew) send("subscribe", topic)
        suggestions[topic]?.let(handler)
        return token
    }

    fun unsubscribe(token: Any) {
        val removed = subscriptions.remove(token) ?: return
        if (subscriptions.values.none { it.topic == removed.topic }) {
            retries.remove(removed.topic)?.job?.cancel()
            owed.remove(removed.topic)
            suggestions.remove(removed.topic)
            send("unsubscribe", removed.topic)
        }
    }

    /** The app left the foreground: close the socket. */
    fun pause() {
        paused = true
        disconnect()
    }

    /** On foreground the visible chat already reads on entry. An upgrade has no such entry. */
    fun resume(afterUpgrade: Boolean = false) {
        paused = false
        if (subscriptions.isEmpty()) return
        if (afterUpgrade) {
            for (sub in subscriptions.values.toList()) sub.handler(LiveEvent.Reconnected)
        }
        connect(recovering = true)
    }

    internal fun awaitingConfirmation(topic: String) = topic in owed

    fun close() {
        subscriptions.clear()
        disconnect()
    }

    private fun connect(recovering: Boolean = false) {
        if (paused) return
        disconnect()
        reconnect = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            // Wait for a cached launch to pick the session before signing the upgrade.
            if (runCatching { api.session.ready() }.isFailure || subscriptions.isEmpty()) return@launch
            val topics = subscriptions.values.map { it.topic }.toSet()
            // Topics joined during renewal or backoff can already have missed events.
            owed.clear()
            if (recovering) owed += topics
            openSocket(topics)
        }
    }

    private fun openSocket(topics: Set<String>) {
        val current = ++generation
        val token = api.session.token
        val url = api.url("").newBuilder().encodedPath("/ws/events").build()
        val request = api.signed(Request.Builder().url(url), token).build()
        socket = api.http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = on(current) { attempt = 0 }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = LiveFrame.parse(text) ?: return
                on(current) { deliver(frame) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = on(current) {
                dropped(if (response?.code == 401) token else null)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                // Reply to a server-initiated close so onClosed can start recovery.
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = on(current) { dropped() }
        })
        for (topic in topics) send("subscribe", topic)
    }

    private fun on(current: Int, block: () -> Unit) {
        scope.launch { if (current == generation) block() }
    }

    private fun deliver(frame: LiveFrame) {
        when (frame) {
            is LiveFrame.Rejected -> {
                val previous = retries.remove(frame.topic)
                previous?.job?.cancel()
                if (!frame.temporary || subscriptions.values.none { it.topic == frame.topic }) return
                owed += frame.topic
                val waitMs = minOf(30_000L, (previous?.waitMs ?: 500L) * 2)
                retries[frame.topic] = Retry(waitMs, scope.launch {
                    delay(waitMs)
                    send("subscribe", frame.topic)
                })
            }
            is LiveFrame.Subscribed -> {
                retries.remove(frame.topic)?.job?.cancel()
                if (owed.remove(frame.topic)) {
                    for (sub in subscriptions.values.toList()) if (sub.topic == frame.topic) sub.handler(LiveEvent.Reconnected)
                }
            }
            is LiveFrame.Event -> {
                // One on its way as the last listener left would never hear its end.
                if (subscriptions.values.none { it.topic == frame.topic }) return
                (frame.event as? LiveEvent.PromptSuggestion)?.let {
                    if (it.text == null) suggestions.remove(frame.topic) else suggestions[frame.topic] = it
                }
                for (sub in subscriptions.values.toList()) if (sub.topic == frame.topic) sub.handler(frame.event)
            }
        }
    }

    private fun dropped(refused: String? = null) {
        socket = null
        suggestions.clear()
        if (paused || subscriptions.isEmpty()) return
        cancelRetries()
        attempt += 1
        val wait = min(30.0, 2.0.pow(min(attempt, 5)) * 0.5)
        reconnect = scope.launch {
            if (refused != null) runCatching { api.session.renewed(refused) }
            delay((wait * 1000).toLong())
            if (subscriptions.isNotEmpty()) connect(recovering = true)
        }
    }

    private fun cancelRetries() {
        for (retry in retries.values) retry.job.cancel()
        retries.clear()
    }

    private fun disconnect() {
        cancelRetries()
        reconnect?.cancel()
        generation += 1
        socket?.close(1001, null)
        socket = null
        suggestions.clear()
    }

    private fun send(type: String, topic: String) {
        socket?.send("""{"type":"$type","topic":"$topic"}""")
    }
}
