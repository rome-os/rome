package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.RomeJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** The socket a Claude login runs on: text frames out, the login's events in. */
interface LoginSocket {
    /** Whether the frame went out; false once the socket is gone. */
    fun send(text: String): Boolean

    fun close()
}

/** Opens a login socket; `onText` gets each frame and `onClosed` its end, on any thread. Null when it cannot open. */
fun interface LoginSocketOpener {
    fun open(onText: (String) -> Unit, onClosed: () -> Unit): LoginSocket?
}

/**
 * A Claude login over the instance's terminal socket, which runs `claude /login`, as iOS's
 * `ClaudeLoginFlow`: the server finds the sign-in page's address in its output (`auth_url`), the
 * guardian signs in there and pastes the code it shows, and the code goes back to the login
 * (`submit_code`). A code the login refuses comes back as `auth_error`. As on the web, the
 * account is read again every two seconds to see it arrive. Closing the socket ends the login on
 * the server.
 */
class ClaudeLogin(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val opener: LoginSocketOpener = LoginSocketOpener { onText, onClosed -> api.claudeLoginSocket(onText, onClosed) },
    private val prepareTimeoutMillis: Long = 25_000,
    private val pollMillis: Long = 2_000,
    /** Told the status that showed the account logged in. */
    private val onConnected: (AiToolsStatus) -> Unit = {},
) {
    sealed interface Failure {
        /** The sign-in page's address never came. */
        data object TimedOut : Failure

        /** The socket closed before the account came in. */
        data object Closed : Failure

        /** The server said why. */
        data class Server(val message: String) : Failure
    }

    sealed interface Phase {
        /** Waiting for the sign-in page's address. */
        data object Preparing : Phase

        data class Ready(val url: String) : Phase

        /** A code is on its way to the login. */
        data class Submitting(val url: String) : Phase

        data object Connected : Phase

        data class Failed(val failure: Failure) : Phase
    }

    data class State(val phase: Phase = Phase.Preparing, /** The login refused the last code. */ val codeRejected: Boolean = false) {
        val url: String?
            get() = when (phase) {
                is Phase.Ready -> phase.url
                is Phase.Submitting -> phase.url
                else -> null
            }

        val settled: Boolean get() = phase == Phase.Connected || phase is Phase.Failed
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var socket: LoginSocket? = null
    /** The socket now open, by its run: a frame of an earlier one is dropped. */
    private var run: Any? = null
    private val jobs = mutableListOf<Job>()

    fun start() {
        stop()
        _state.value = State()
        // A frame from an earlier socket changes nothing.
        val run = Any()
        this.run = run
        val socket = opener.open(
            onText = { text -> scope.launch { if (this@ClaudeLogin.run === run) handle(text) } },
            onClosed = { scope.launch { if (this@ClaudeLogin.run === run) closed() } },
        )
        if (socket == null) {
            _state.value = State(Phase.Failed(Failure.Closed))
            return
        }
        this.socket = socket
        jobs += scope.launch {
            delay(prepareTimeoutMillis)
            if (_state.value.phase == Phase.Preparing) fail(Failure.TimedOut)
        }
        jobs += scope.launch {
            while (true) {
                delay(pollMillis)
                checkOnce()
            }
        }
    }

    /** One frame from the socket. Raw terminal output is not drawn. */
    fun handle(text: String) {
        if (_state.value.settled) return
        val frame = runCatching { RomeJson.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return
        fun field(name: String) = (frame[name] as? JsonPrimitive)?.contentOrNull
        when (field("type")) {
            "auth_url" -> {
                val url = field("url") ?: return
                if (_state.value.phase is Phase.Submitting) return
                _state.update { it.copy(phase = Phase.Ready(url)) }
            }
            "auth_error" -> _state.update { state -> state.copy(codeRejected = true, phase = state.url?.let(Phase::Ready) ?: state.phase) }
            "exit" -> scope.launch { checkOnce() }
            "error" -> fail(Failure.Server(field("message").orEmpty()))
        }
    }

    /** The socket ended: the login may have landed just as it closed. */
    private suspend fun closed() {
        if (_state.value.settled) return
        checkOnce()
        if (!_state.value.settled) fail(Failure.Closed)
    }

    /** Reads the account now; once it is in, the login is done. */
    suspend fun checkOnce() {
        if (_state.value.settled) return
        val status = runCatching { api.refreshAiTools(AiAccount.Claude.wire) }.getOrNull() ?: return
        if (_state.value.settled) return
        if (status.claude?.loggedIn == true) {
            _state.update { it.copy(phase = Phase.Connected) }
            stop()
            onConnected(status)
        }
    }

    /** Sends the pasted code, or the callback link that holds it. */
    fun submit(raw: String) {
        val code = raw.trim()
        val url = _state.value.url ?: return
        val socket = socket ?: return
        if (code.isEmpty()) return
        _state.update { it.copy(codeRejected = false, phase = Phase.Submitting(url)) }
        val frame = JsonObject(mapOf("type" to JsonPrimitive("submit_code"), "code" to JsonPrimitive(code)))
        if (!socket.send(frame.toString())) fail(Failure.Closed)
    }

    private fun fail(failure: Failure) {
        _state.update { it.copy(phase = Phase.Failed(failure)) }
        stop()
    }

    /** Closes the socket, which ends the login on the server. */
    fun stop() {
        run = null
        jobs.forEach { it.cancel() }
        jobs.clear()
        socket?.close()
        socket = null
    }
}
