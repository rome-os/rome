package cc.romeos.mobile.voice

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString

/** A voice conversation's sound: the microphone going up, Rome's reply coming down. */
interface ConversationAudio {
    /**
     * Starts the microphone and the speaker. `onChunk` gets 16-bit mono PCM at
     * [ConversationWire.SAMPLE_RATE], about 100 ms at a time, on any thread. `onLost` runs once, on
     * the main thread, if the microphone stops by itself. Throws when either cannot start.
     */
    fun start(onChunk: (ByteString) -> Unit, onLost: () -> Unit)
    /** Plays one chunk of the reply, 16-bit mono PCM at `sampleRate`, after those queued. */
    fun play(chunk: ByteString, sampleRate: Int)
    /** Drops the reply not played yet, at once. */
    fun clear()
    /** A phone call took the audio: the microphone and the speaker stop until [resume]. */
    fun pause()
    /** Starts both again. What Rome said meanwhile is dropped. Throws while they cannot start. */
    fun resume()
    /** Releases both. Safe to call more than once. */
    fun close()
}

/**
 * One voice conversation in a chat (ios/Rome/Features/VoiceConversation/VoiceConversation.swift).
 * Once it has started, a dropped connection does not end it: the microphone goes on, and the phone
 * calls Rome again for up to [ConversationWire.RECONNECT_WINDOW_MS]. One that never started ends
 * at once, so a refusal shows. Everything but the microphone's own chunks runs on `scope`.
 */
internal class Conversation(
    private val scope: CoroutineScope,
    private val audio: ConversationAudio,
    private val connect: (WebSocketListener) -> WebSocket,
    private var chatId: String,
    /** Makes the chat it talks in, for one started on a new topic chat's blank page; null ends it. */
    private val makeChat: (suspend () -> String?)? = null,
    /** Tells whether the phone has a network, now and as it changes, until the answer is called. */
    private val watchNetwork: ((Boolean) -> Unit) -> () -> Unit = { {} },
    private val onState: (ConversationState) -> Unit,
    /** How the call to Rome stands changed. It starts as [ConversationConnection.Connecting]. */
    private val onConnection: (ConversationConnection) -> Unit = {},
    /** What Rome has heard of the guardian's turn so far; empty once sent. */
    private val onHeard: (String) -> Unit = {},
    private val onTurn: (text: String, inputId: String) -> Unit = { _, _ -> },
    /** Called once, last. Null when the guardian ended it. */
    private val onEnded: (ConversationStop?) -> Unit,
) {
    /** The socket the microphone's audio goes out on: null while it must not. Read on the microphone's thread. */
    @Volatile private var uplink: WebSocket? = null
    @Volatile private var muted = false
    private var socket: WebSocket? = null
    /** The reply's rate, once Rome names it in `ready`. */
    private var replyRate: Int? = null
    /** Rome said `ready` on some socket: only then is a drop called again. */
    @Volatile private var established = false
    private var done = false
    private var online = true
    private val window = ReconnectWindow()
    private var quiet: Job? = null
    private var retry: Job? = null
    /** Ends the conversation once the reconnect window is over, however the calls go. */
    private var deadline: Job? = null
    /** Ends the conversation when a phone call never says it ended. */
    private var interruption: Job? = null
    private var stopWatching: (() -> Unit)? = null

    fun start() {
        scope.launch {
            if (makeChat != null) {
                // The chat's page says why it could not be made.
                val made = makeChat.invoke() ?: return@launch finish(null)
                if (done) return@launch
                chatId = made
            }
            call()
            try {
                audio.start(::microphone) { finish(ConversationStop.MicrophoneFailed) }
            } catch (_: Exception) {
                return@launch finish(ConversationStop.MicrophoneFailed)
            }
            if (!done) stopWatching = watchNetwork(::networkChanged)
        }
    }

    /**
     * One chunk of the microphone, on its own thread. The socket keeps chunks in order, behind
     * `start`; what no longer fits while it opens is dropped, so the first words are the ones kept.
     */
    private fun microphone(chunk: ByteString) {
        val to = uplink ?: return
        if (!muted && (established || to.queueSize() + chunk.size <= ConversationWire.MAX_WAITING_BYTES)) to.send(chunk)
    }

    /** Opens a socket to Rome and starts the conversation on it. */
    private fun call() {
        replyRate = null
        lateinit var opened: WebSocket
        opened = connect(object : WebSocketListener() {
            // Frames wait their turn on the scope: one from a socket given up since is dropped there.
            private fun on(act: () -> Unit) {
                scope.launch { if (!done && socket === opened) act() }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = ConversationWire.parse(text)
                on {
                    heardFromRome()
                    if (frame != null) handle(frame)
                }
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) = on {
                heardFromRome()
                replyRate?.let { audio.play(bytes, it) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = on(::lost)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = on(::lost)
        })
        socket = opened
        opened.send(ConversationWire.start(chatId))
        // A first connection takes audio at once, queued behind `start`, so the guardian's first
        // words are kept. A reconnect's is dropped until `ready`: after a slow handshake the queue
        // would arrive as a burst past what Rome takes.
        if (!established) uplink = opened
        heardFromRome(ConversationWire.OPEN_MS)
    }

    private fun handle(frame: ConversationWire.Frame) {
        when (frame) {
            is ConversationWire.Frame.Ready -> {
                replyRate = frame.sampleRate
                established = true
                uplink = socket
                window.recovered()
                deadline?.cancel()
                onConnection(ConversationConnection.Connected)
            }
            is ConversationWire.Frame.State -> onState(frame.state)
            is ConversationWire.Frame.Heard -> onHeard(frame.words)
            is ConversationWire.Frame.Turn -> {
                onHeard("")
                onTurn(frame.text, frame.inputId)
            }
            ConversationWire.Frame.Clear -> audio.clear()
            ConversationWire.Frame.Alive -> Unit
            is ConversationWire.Frame.Ended -> finish(frame.reason)
            is ConversationWire.Frame.Error -> finish(frame.reason)
        }
    }

    /** A connection that dies without the phone knowing is lost once Rome falls quiet. */
    private fun heardFromRome(within: Long = ConversationWire.QUIET_MS) {
        quiet?.cancel()
        quiet = scope.launch {
            delay(within)
            lost()
        }
    }

    /** The connection dropped. What Rome was saying is lost; the reply stays in the chat. */
    private fun lost() {
        if (done) return
        if (!established) return finish(ConversationStop.ConnectionLost)
        if (window.dropped()) startDeadline()
        quiet?.cancel()
        hangUp(null)
        audio.clear()
        onState(ConversationState.Thinking)
        onConnection(ConversationConnection.Reconnecting)
        retry?.cancel()
        retry = scope.launch {
            delay(ConversationWire.RECONNECT_EVERY_MS)
            callAgain()
        }
    }

    private fun callAgain() {
        if (done || socket != null) return
        // Offline: the network coming back calls again, or the window runs out.
        if (online) call() else lost()
    }

    private fun startDeadline() {
        deadline?.cancel()
        deadline = scope.launch {
            delay(ConversationWire.RECONNECT_WINDOW_MS)
            finish(ConversationStop.ConnectionLost)
        }
    }

    private fun networkChanged(now: Boolean) {
        if (done) return
        online = now
        if (!now) {
            if (socket != null) lost()
        } else if (socket == null) {
            retry?.cancel()
            callAgain()
        }
    }

    /** A phone call took the audio. Its end resumes the conversation, and so does the app coming to the front. */
    fun interrupted() {
        if (done) return
        audio.pause()
        window.pause()
        deadline?.cancel()
        interruption?.cancel()
        interruption = scope.launch {
            delay(ConversationWire.INTERRUPTION_MS)
            finish(ConversationStop.Interrupted)
        }
    }

    /** The app came to the front: an interruption that never said it ended may be over. */
    fun cameToFront() = resumeAudio()

    /** The phone call ended. If the audio cannot start yet, the conversation waits on. */
    fun resumeAudio() {
        // A short sound over it, such as a navigation prompt, also says it ended, but paused nothing:
        // starting the audio again would drop the rest of the reply.
        if (done || interruption == null) return
        try {
            audio.resume()
        } catch (_: Exception) {
            return
        }
        interruption?.cancel()
        interruption = null
        // A connection that dropped during the pause gets a whole window from now.
        if (window.resumed(connected = socket != null)) {
            startDeadline()
            retry?.cancel()
            callAgain()
        }
    }

    /** While muted, no audio leaves the phone. The microphone keeps running, so unmuting is instant. */
    fun setMuted(on: Boolean) {
        muted = on
    }

    /** Ends the conversation: the guardian's End with null, or the phone's own `reason`. */
    fun end(reason: ConversationStop? = null) = finish(reason, ConversationWire.STOP)

    private fun finish(reason: ConversationStop?, last: String? = null) {
        if (done) return
        done = true
        audio.close()
        for (job in listOf(quiet, retry, deadline, interruption)) job?.cancel()
        stopWatching?.invoke()
        hangUp(last)
        onEnded(reason)
    }

    /** Leaves the socket, after `last` if Rome should hear one. */
    private fun hangUp(last: String?) {
        uplink = null
        val left = socket ?: return
        socket = null
        if (last != null) left.send(last)
        // close() keeps an unopened or dead socket trying for a while: only a goodbye needs it.
        if (last == null || !left.close(1000, null)) left.cancel()
    }
}

/**
 * When the reconnect window runs: from the first drop until Rome answers again, but never while a
 * phone call pauses the conversation. A drop found when the audio resumes gets a whole window from then.
 */
internal class ReconnectWindow {
    private var running = false
    private var paused = false

    /** The connection dropped. True when the window starts now. */
    fun dropped(): Boolean {
        if (running || paused) return false
        running = true
        return true
    }

    fun pause() {
        paused = true
        running = false
    }

    /** The audio is back. True when the window starts now, with the connection still down. */
    fun resumed(connected: Boolean): Boolean {
        paused = false
        if (connected || running) return false
        running = true
        return true
    }

    /** Rome answered again. */
    fun recovered() {
        running = false
    }
}
