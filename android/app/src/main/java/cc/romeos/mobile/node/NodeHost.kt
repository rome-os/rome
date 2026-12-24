package cc.romeos.mobile.node

import androidx.annotation.MainThread
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudCredential
import cc.romeos.mobile.auth.SecretStore
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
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
 * connects while any capability's Live access is on (each off until connected), and lives while the
 * app is in front and signed in.
 */
@MainThread
class NodeHost(
    private val scope: CoroutineScope,
    private val store: SecretStore,
    private val audit: NodeAuditLog,
    val capabilities: List<NodeCapability>,
    val kind: DeviceKind,
    private val deviceName: String,
    /** The sign-in the device connects with; null while it may not (signed out, or no AI data consent yet). */
    private val credential: () -> CloudCredential?,
    /** Asks Rome Cloud where the Gateway is. */
    private val gatewayUrl: suspend () -> String?,
    http: OkHttpClient,
    private val pause: suspend (Long) -> Unit = ::delay,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    sealed interface Status {
        data object Off : Status
        data object Connecting : Status
        data object Online : Status

        /** Stopped for good, until the app comes to the front again or a switch is turned on. */
        data class Stopped(val why: NodeStop) : Status
    }

    // The upgrade goes only where Rome Cloud said, with its credential: a redirect is refused.
    private val http = http.newBuilder().followRedirects(false).build()

    private val _status = MutableStateFlow<Status>(Status.Off)
    val status: StateFlow<Status> = _status.asStateFlow()

    private val _live = MutableStateFlow(capabilities.associate { it.id to (store.get(key(it.id)) != null) })

    /** Each capability's Live access, by its connection id. Kept with the sign-in, so sign-out forgets it. */
    val live: StateFlow<Map<String, Boolean>> = _live.asStateFlow()

    private val _recent = MutableStateFlow<List<NodeAuditEntry>>(emptyList())

    /** The last requests, newest first, as Settings lists them; read again by [reloadRecent]. */
    val recent: StateFlow<List<NodeAuditEntry>> = _recent.asStateFlow()

    private val _answered = MutableStateFlow(0)

    /** Goes up with each request answered, so Settings reads [recent] again. */
    val answered: StateFlow<Int> = _answered.asStateFlow()

    /** A Live access switch changed: the connection report goes out again. */
    var onLiveChanged: () -> Unit = {}

    /** An action changed something on the phone. */
    var onWritten: (NodeCapability) -> Unit = {}

    private class Running(val device: String, val job: Job)

    private var running: Running? = null
    private var front = false
    private var leaving: Job? = null
    private val inFlight = MutableStateFlow(0)

    fun capability(id: String): NodeCapability? = capabilities.firstOrNull { it.id == id }

    fun setLive(id: String, on: Boolean) {
        if (capability(id) == null) return
        store.set(key(id), if (on) "1" else null)
        _live.update { it + (id to on) }
        if (on && _status.value is Status.Stopped) _status.value = Status.Off
        sync()
        onLiveChanged()
    }

    /** The account ended: every switch goes off and the log is emptied, so nothing of it carries over. */
    fun forgetAccount() {
        for (capability in capabilities) store.set(key(capability.id), null)
        _live.value = capabilities.associate { it.id to false }
        _recent.value = emptyList()
        sync()
        scope.launch {
            withContext(Dispatchers.IO) { audit.removeAll() }
            _answered.value++
        }
    }

    /**
     * The app is in front or has left. Leaving, the requests under way get up to ten seconds to
     * send their replies before the connection closes.
     */
    fun setFront(on: Boolean) {
        front = on
        leaving?.cancel()
        if (on) {
            if (_status.value is Status.Stopped) _status.value = Status.Off
            sync()
        } else if (running != null) {
            leaving = scope.launch {
                withTimeoutOrNull(GOODBYE_MILLIS) { inFlight.first { it == 0 } }
                stop()
            }
        }
    }

    /** Starts, restarts or stops the connection to match the switches, the sign-in and the front. Safe to call at any time. */
    fun sync() {
        val credential = if (_live.value.values.any { it }) credential() else null
        if (credential == null) return stop()
        if (!front) return
        if (running?.device == credential.deviceSessionId) return
        stop()
        if (_status.value is Status.Stopped) return
        _status.value = Status.Connecting
        running = Running(credential.deviceSessionId, scope.launch { run(credential) })
    }

    /** Closes the connection now, and cuts off the requests under way. */
    private fun stop() {
        running?.job?.cancel()
        running = null
        if (_status.value !is Status.Stopped) _status.value = Status.Off
    }

    suspend fun reloadRecent() {
        _recent.value = withContext(Dispatchers.IO) { audit.recent(RECENT) }
    }

    /** Connects, serves, and connects again after a drop, until cancelled or told to stop. */
    private suspend fun run(credential: CloudCredential) {
        var attempt = 0
        while (true) {
            _status.value = Status.Connecting
            var openedAt: Long? = null
            var code: Int? = null
            try {
                // Asked on every connect, as rome-node does: the Gateway may have moved, and Rome
                // Cloud is where a revoked device shows first (a 401 there signs the app out).
                GatewayUrl.parse(gatewayUrl())?.let { url ->
                    code = serve(url, credential.accessToken) {
                        openedAt = nanoTime()
                        _status.value = Status.Online
                    }
                }
            } catch (_: AuthException) {
                // Rome Cloud or the network failed: tried again below.
            }
            NodeStop.of(code)?.let {
                running = null
                _status.value = Status.Stopped(it)
                return
            }
            // A connection that held for 30 seconds starts the backoff over.
            openedAt?.let { if (nanoTime() - it >= HELD_NANOS) attempt = 0 }
            _status.value = Status.Connecting
            pause(NodeBackoff.millis(attempt++, Random.nextDouble()))
        }
    }

    /** One connection's life, so a request that outlives it is known to be cut off. */
    private class Session(@Volatile var isLive: Boolean = true)

    /**
     * Holds one socket until it ends, and returns the close code the Gateway sent, if any. OkHttp
     * pings it (`Http.client`), so one left half open by a lost network ends too.
     */
    private suspend fun serve(url: String, token: String, onOpen: () -> Unit): Int? {
        val session = Session()
        val ended = CompletableDeferred<Int?>()
        // The token goes in the header, never in the URL.
        val request = Request.Builder().url(url).header("Authorization", "Bearer $token").build()
        val socket = http.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    scope.launch { if (session.isLive) onOpen() }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    scope.launch { if (session.isLive) answer(text, webSocket, session) }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    ended.complete(code)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    ended.complete(null)
                }
            },
        )
        try {
            return ended.await()
        } finally {
            session.isLive = false
            // False once it failed or its close was sent: what is left of it is dropped.
            if (!socket.close(1000, null)) socket.cancel()
        }
    }

    private fun answer(text: String, socket: WebSocket, session: Session) {
        val request = NodeProtocol.request(text) ?: return
        // Over the cap, a request is refused at once, before the audit log; `system.info` is cheap and always answered.
        if (inFlight.value >= MAX_REQUESTS && request.action != SYSTEM_INFO) {
            val busy = NodeResult.Failed("busy", "This ${kind.word} is already answering $MAX_REQUESTS requests. Try again when one has finished.")
            socket.send(NodeProtocol.reply(request, busy))
            return
        }
        inFlight.value++
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { execute(request, session) }
                // A connection that ended meanwhile never gets the reply.
                if (session.isLive) socket.send(NodeProtocol.reply(request, result))
                if (result is NodeResult.Ok) {
                    capabilities.firstOrNull { it.actions.any { action -> action.name == request.action && action.writes } }?.let(onWritten)
                }
            } finally {
                inFlight.value--
                _answered.value++
            }
        }
    }

    /**
     * `system.info` always; anything else once it is written in the audit log, and not at all when it
     * cannot be. The capability the action belongs to runs it, while its Live access is on.
     */
    private suspend fun execute(request: NodeRequest, session: Session): NodeResult {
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
        val outcome = when {
            !session.isLive -> NodeOutcome.Interrupted
            result is NodeResult.Ok -> NodeOutcome.Ok
            else -> NodeOutcome.Error
        }
        audit.end(seq, outcome, result, (nanoTime() - started) / 1_000_000)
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
        private const val GOODBYE_MILLIS = 10_000L
        private const val HELD_NANOS = 30_000_000_000L

        private fun key(id: String) = "connections.live.$id"
    }
}
