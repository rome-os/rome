package cc.romeos.mobile.node

import android.os.SystemClock
import androidx.annotation.MainThread
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudCredential
import cc.romeos.mobile.auth.SecretStore
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * This phone as a rome-node device, as ios/Rome/Node/NodeHost.swift: the app's Rome Cloud sign-in
 * is the device's identity, and a socket to Rome Cloud's Gateway carries the Rome's requests. It
 * is up while [serve] runs and any capability's Live access is on (each off until connected).
 * [PhoneSession] says when that is.
 */
@MainThread
class NodeHost(
    private val store: SecretStore,
    private val audit: NodeAuditLog,
    val capabilities: List<NodeCapability>,
    val kind: DeviceKind,
    private val deviceName: String,
    /** Asks Rome Cloud where the Gateway is. */
    private val gatewayUrl: suspend () -> String?,
    http: OkHttpClient,
    private val pause: suspend (Long) -> Unit = ::delay,
    /** Counts the phone's sleep too, which `System.nanoTime` leaves out. */
    private val nanoTime: () -> Long = SystemClock::elapsedRealtimeNanos,
) {
    sealed interface Status {
        /** It is up, or comes back by itself. */
        val lasts get() = this == Connecting || this == Online || this == Stopped(NodeStop.Superseded)

        data object Off : Status
        data object Connecting : Status
        data object Online : Status

        /** Stopped by the Gateway: one that was replaced comes back after a while, the other on [retry]. */
        data class Stopped(val why: NodeStop) : Status
    }

    // The upgrade goes only where Rome Cloud said, with its credential: a redirect is refused.
    private val http = http.newBuilder().followRedirects(false).build()

    private val _status = MutableStateFlow<Status>(Status.Off)
    val status: StateFlow<Status> = _status.asStateFlow()

    private val _live = MutableStateFlow(capabilities.associate { it.id to (store.get(key(it.id)) != null) })

    /** Each capability's Live access, by its connection id. Kept with the sign-in, so sign-out forgets it. */
    val live: StateFlow<Map<String, Boolean>> = _live.asStateFlow()

    /** The connection is to be tried again without a wait ([retry]). */
    private val asked = Channel<Unit>(Channel.CONFLATED)

    private val _recent = MutableStateFlow<List<NodeAuditEntry>>(emptyList())

    /** The last requests of each capability, newest first, as Settings lists them; read again by [reloadRecent]. */
    val recent: StateFlow<List<NodeAuditEntry>> = _recent.asStateFlow()

    private val _answered = MutableStateFlow(0)

    /** Goes up with each request answered, so Settings reads [recent] again. */
    val answered: StateFlow<Int> = _answered.asStateFlow()

    /** An action changed something on the phone. */
    var onWritten: (NodeCapability) -> Unit = {}

    fun capability(id: String): NodeCapability? = capabilities.firstOrNull { it.id == id }

    fun setLive(id: String, on: Boolean) {
        if (capability(id) == null) return
        store.set(key(id), if (on) "1" else null)
        _live.update { it + (id to on) }
        if (on && _status.value is Status.Stopped) retry()
    }

    /**
     * The app is in front, or the phone got a network: a connection that waits or was stopped is
     * tried now. A try under way goes on, and should it fail the next one follows at once.
     */
    fun retry() {
        if (_status.value is Status.Stopped || _status.value == Status.Connecting) asked.trySend(Unit)
    }

    /**
     * The account ended: every switch goes off, and the log is emptied at once, so the next account
     * sees none of it. [clearLog] empties it again once nothing runs, for a request that was just starting.
     */
    fun forgetAccount() {
        for (capability in capabilities) store.set(key(capability.id), null)
        _live.value = capabilities.associate { it.id to false }
        audit.removeAll()
        _recent.value = emptyList()
    }

    suspend fun clearLog() {
        withContext(Dispatchers.IO) { audit.removeAll() }
        _answered.value++
    }

    suspend fun reloadRecent() {
        _recent.value = withContext(Dispatchers.IO) {
            audit.recent(RECENT) { action -> capabilities.firstOrNull { it.handles(action) }?.id }
        }
    }

    /** Holds the connection while a Live access is on, until cancelled, which also cuts off the requests under way. */
    suspend fun serve(credential: CloudCredential) {
        try {
            _live.map { live -> live.values.any { it } }.distinctUntilChanged().collectLatest { on ->
                if (on) run(credential) else _status.value = Status.Off
            }
        } finally {
            _status.value = Status.Off
        }
    }

    /** Connects, serves, and connects again after a drop, until cancelled. */
    private suspend fun run(credential: CloudCredential) {
        var attempt = 0
        var replaced = 0
        while (true) {
            _status.value = Status.Connecting
            var openedAt: Long? = null
            var code: Int? = null
            try {
                // Asked on every connect, as rome-node does: the Gateway may have moved, and Rome
                // Cloud is where a revoked device shows first.
                GatewayUrl.parse(gatewayUrl())?.let { url ->
                    code = connection(url, credential.accessToken) {
                        openedAt = nanoTime()
                        _status.value = Status.Online
                        // What was asked for on the way here is done.
                        asked.tryReceive()
                    }
                }
            } catch (_: AuthException) {
                // Rome Cloud or the network failed: tried again below.
            }
            val held = openedAt?.let { nanoTime() - it } ?: 0
            if (held >= STABLE_NANOS) replaced = 0
            val stop = NodeStop.of(code)
            if (stop != null) {
                _status.value = Status.Stopped(stop)
                // As the desktop app: only this app holds its sign-in, so what replaced it was most
                // likely its own earlier handshake, which the Gateway finished late.
                if (stop == NodeStop.Superseded) restCut(NodeBackoff.replacedMillis(replaced++)) else asked.receive()
                attempt = 0
                continue
            }
            // A connection that held for 30 seconds starts the backoff over.
            if (held >= HELD_NANOS) attempt = 0
            _status.value = Status.Connecting
            attempt = if (restCut(NodeBackoff.millis(attempt, Random.nextDouble()))) 0 else attempt + 1
        }
    }

    /** Waits, and says whether [retry] cut it short. */
    private suspend fun restCut(millis: Long): Boolean = coroutineScope {
        val rest = launch { pause(millis) }
        select {
            asked.onReceive { true }
            rest.onJoin { false }
        }.also { rest.cancel() }
    }

    private sealed interface Event {
        data object Open : Event
        class Text(val text: String) : Event
        class Closed(val code: Int?) : Event
    }

    /**
     * Holds one socket until it ends, and returns the close code the Gateway sent, if any. The
     * requests it brought end with it. OkHttp pings it (`Http.client`), so one left half open by a
     * lost network ends too.
     */
    private suspend fun connection(url: String, token: String, onOpen: () -> Unit): Int? = coroutineScope {
        val events = Channel<Event>(Channel.UNLIMITED)
        // The token goes in the header, never in the URL.
        val request = Request.Builder().url(url).header("Authorization", "Bearer $token").build()
        val socket = http.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    events.trySend(Event.Open)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    events.trySend(Event.Text(text))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    events.trySend(Event.Closed(code))
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    events.trySend(Event.Closed(null))
                }
            },
        )
        val slots = Semaphore(MAX_REQUESTS)
        var open = false
        try {
            for (event in events) {
                when (event) {
                    Event.Open -> {
                        open = true
                        onOpen()
                    }
                    is Event.Text -> answer(event.text, socket, slots)
                    is Event.Closed -> return@coroutineScope event.code
                }
            }
            null
        } finally {
            coroutineContext.cancelChildren()
            // One still connecting is cut: a close would wait for it to open, after the next one, whose place it would take.
            if (!open || !socket.close(1000, null)) socket.cancel()
        }
    }

    private fun CoroutineScope.answer(text: String, socket: WebSocket, slots: Semaphore) {
        val request = NodeProtocol.request(text) ?: return
        // `system.info` is cheap and always answered.
        val counted = request.action != SYSTEM_INFO
        // Over the cap, a request is refused at once, before the audit log.
        if (counted && !slots.tryAcquire()) {
            val busy = NodeResult.Failed("busy", "This ${kind.word} is already answering $MAX_REQUESTS requests. Try again when one has finished.")
            socket.send(NodeProtocol.reply(request, busy))
            return
        }
        launch {
            try {
                val result = withContext(Dispatchers.IO) { execute(request) }
                socket.send(NodeProtocol.reply(request, result))
                if (result is NodeResult.Ok) capabilities.firstOrNull { it.actions.any { action -> action.name == request.action && action.writes } }?.let(onWritten)
            } finally {
                if (counted) slots.release()
                _answered.value++
            }
        }
    }

    /**
     * `system.info` always; anything else once it is written in the audit log, and not at all when it
     * cannot be. The capability the action belongs to runs it, while its Live access is on.
     */
    private suspend fun execute(request: NodeRequest): NodeResult {
        // Changes nothing and is asked often, so it is not recorded.
        if (request.action == SYSTEM_INFO) return info()
        val started = nanoTime()
        val seq = audit.begin(request) ?: return NodeResult.Failed(
            "audit_unavailable",
            "This ${kind.word} could not record the request in its audit log, so it did not run it. Free some storage on the ${kind.word} and try again.",
        )
        val capability = capabilities.firstOrNull { it.handles(request.action) }
        val result = when {
            capability == null -> NodeResult.Failed("unsupported_action", "This ${kind.word} does not support this action.")
            _live.value[capability.id] != true ->
                offered(capability, "live_off", "Live access to ${capability.name} is off on this ${kind.word}.")
            !capability.granted ->
                offered(capability, "not_connected", "${capability.name} is not connected on this ${kind.word}: Android has not given Rome access.")
            else -> try {
                capability.run(request.action, request.args)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                NodeResult.Failed("failed", "The ${kind.word} could not read this.")
            }
        }
        val outcome = if (result is NodeResult.Ok) NodeOutcome.Ok else NodeOutcome.Error
        audit.end(seq, outcome, (result as? NodeResult.Failed)?.code, (nanoTime() - started) / 1_000_000)
        return result
    }

    /** What the Agent reads when only the guardian can turn the capability on. */
    private fun offered(capability: NodeCapability, code: String, why: String) = NodeResult.Failed(
        code,
        "$why Where you talk with the user directly, offer the connect card: " +
            "connect_service with kind \"${capability.id}\". In a task chat, stop and report that ${capability.name} needs connecting, " +
            "so the chat that started the task offers it. Do not ask whether it is connected. The user turns it on in the Rome app on the " +
            "${kind.word}: Settings → Connections → ${capability.name}.",
    )

    /** `actions` and `usage` are the flat lists `rome-node device describe` reads; `capabilities` adds each one's state. */
    private fun info(): NodeResult {
        val actions = capabilities.flatMap { it.actions }
        return NodeResult.Ok(
            buildJsonObject {
                put("name", deviceName)
                put("platform", PLATFORM)
                put("actions", JsonArray((listOf(SYSTEM_INFO) + actions.map { it.name }).map(::JsonPrimitive)))
                putJsonObject("usage") {
                    put(SYSTEM_INFO, "No arguments.")
                    for (action in actions) put(action.name, action.usage)
                }
                put(
                    "capabilities",
                    JsonArray(
                        capabilities.map { capability ->
                            buildJsonObject {
                                put("id", capability.id)
                                put("prefix", capability.prefix)
                                put("title", capability.name)
                                put(
                                    "state",
                                    when {
                                        _live.value[capability.id] != true -> "off"
                                        capability.granted -> "on"
                                        else -> "needs_permission"
                                    },
                                )
                                put("personal", capability.personal)
                                put("actions", JsonArray(capability.actions.map { JsonPrimitive(it.name) }))
                            }
                        },
                    ),
                )
                put("audit", audit.status())
            },
        )
    }

    companion object {
        const val PLATFORM = "android"
        private const val SYSTEM_INFO = "system.info"

        /** Requests answered at once: more get `busy`, not a phone that slows to a crawl. */
        const val MAX_REQUESTS = 4
        private const val RECENT = 50
        private const val HELD_NANOS = 30_000_000_000L

        /** How long a connection holds before the wait after a replaced one starts over. */
        private const val STABLE_NANOS = 600_000_000_000L

        private fun key(id: String) = "connections.live.$id"
    }
}
