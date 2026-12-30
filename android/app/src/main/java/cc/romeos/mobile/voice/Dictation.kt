package cc.romeos.mobile.voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** One dictation. Audio and socket callbacks run on the composer's scope, in order with Stop. */
internal class Dictation(
    private val scope: CoroutineScope,
    private val microphone: Microphone,
    private val connect: (WebSocketListener) -> WebSocket,
    private val onWords: (String) -> Unit,
    private val onEnd: (VoiceStop?) -> Unit,
) {
    constructor(context: Context, api: InstanceApi, scope: CoroutineScope, onWords: (String) -> Unit, onEnd: (VoiceStop?) -> Unit) :
        this(scope, AndroidMicrophone(scope, MicrophoneChoice(context)), { listener ->
            val url = api.url("").newBuilder().encodedPath("/ws/voice-input").build()
            api.http.newWebSocket(api.signed(Request.Builder().url(url)).build(), listener)
        }, onWords, onEnd)

    private lateinit var socket: WebSocket
    private val buffered = mutableListOf<ByteString>()
    private var bufferedBytes = 0
    private var opened = false
    private var watchdog: Job? = null
    private var settled = ""
    private var heard = ""
    private enum class Capture { Recording, Draining, Stopped }
    private var capture by mutableStateOf(Capture.Recording)
    val finishing get() = capture != Capture.Recording
    private var done = false
    private var whenDone: (() -> Unit)? = null
    private var needsWords = true
    /** Something waits for the last words: see [stop]. */
    val acts get() = whenDone != null
    /** How loud the microphone is, for a waveform. */
    val sound = SoundSteps()

    fun start() {
        socket = connect(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch { connected() }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = VoiceWire.parse(text) ?: return
                scope.launch { handle(frame) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scope.launch { finish(VoiceStop.ConnectionLost) }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch { finish(VoiceStop.ConnectionLost) }
            }
        })
        watch(VoiceWire.STARTUP_MS)
        runCatching { microphone.start(::audio) }.onFailure { finish(VoiceStop.MicrophoneFailed) }
    }

    private fun audio(chunk: ByteString?) {
        if (done || capture == Capture.Stopped) return
        if (chunk == null) {
            if (capture == Capture.Recording) return finish(VoiceStop.MicrophoneFailed)
            capture = Capture.Stopped
            if (opened) sendStop()
            return
        }
        sound.take(chunk)
        if (opened) {
            if (!socket.send(chunk)) finish(VoiceStop.ConnectionLost)
            return
        }
        if (bufferedBytes + chunk.size > VoiceWire.MAX_BUFFERED_BYTES) return finish(VoiceStop.ConnectionLost)
        buffered += chunk
        bufferedBytes += chunk.size
    }

    private fun connected() {
        if (done) return
        if (!socket.send(VoiceWire.start(bufferedBytes))) return finish(VoiceStop.ConnectionLost)
        for (chunk in buffered) {
            if (!socket.send(chunk)) return finish(VoiceStop.ConnectionLost)
        }
        buffered.clear()
        opened = true
        if (capture == Capture.Stopped) sendStop() else watch(VoiceWire.SILENCE_MS)
    }

    /** Stops listening immediately. The instance still gets the audio captured while connecting. */
    fun stop() {
        if (done || capture != Capture.Recording) return
        capture = Capture.Draining
        microphone.stop()
    }

    /**
     * Stops listening, and runs [act] after `onEnd` once the last words are in. It never runs when
     * nothing was heard, unless it can do without ([needsWords] false), or when listening ends
     * another way: an error, or [cancel].
     */
    fun stop(needsWords: Boolean = true, act: () -> Unit) {
        if (done) return
        this.needsWords = needsWords
        whenDone = act
        stop()
    }

    private fun sendStop() {
        if (!socket.send(VoiceWire.STOP)) return finish(VoiceStop.ConnectionLost)
        watch(VoiceWire.FINISH_MS)
    }

    /** Leaves the words already in the draft and discards any unsent audio. */
    fun cancel() = finish(null)

    private fun watch(limit: Long) {
        watchdog?.cancel()
        watchdog = scope.launch {
            delay(limit)
            finish(VoiceStop.ConnectionLost)
        }
    }

    private fun handle(frame: VoiceWire.Frame) {
        if (done) return
        if (capture == Capture.Recording) watch(VoiceWire.SILENCE_MS)
        when (frame) {
            is VoiceWire.Frame.Text -> {
                settled += frame.settled
                heard = settled + frame.pending
                onWords(heard)
            }
            VoiceWire.Frame.Alive -> Unit
            VoiceWire.Frame.Ended -> finish(null, ended = true)
            is VoiceWire.Frame.Error -> finish(VoiceStop.of(frame.reason, frame.detail))
        }
    }

    private fun finish(stop: VoiceStop?, ended: Boolean = false) {
        if (done) return
        done = true
        watchdog?.cancel()
        if (capture == Capture.Recording) microphone.stop()
        buffered.clear()
        if (ended) socket.close(1000, null) else socket.cancel()
        onEnd(stop)
        if (ended && (heard.isNotBlank() || !needsWords)) whenDone?.invoke()
    }
}

internal interface Microphone {
    /** Delivers chunks on the composer's scope, then null after the last read or on failure. */
    fun start(onAudio: (ByteString?) -> Unit)
    fun stop()
}

private class AndroidMicrophone(private val scope: CoroutineScope, private val choice: MicrophoneChoice) : Microphone {
    private var recorder: AudioRecord? = null

    @SuppressLint("MissingPermission") // The composer asks for the microphone before it starts one.
    override fun start(onAudio: (ByteString?) -> Unit) {
        val minimum = AudioRecord.getMinBufferSize(VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, VoiceWire.CHUNK_BYTES * 4))
        recorder = record
        choice.open(record)
        record.startRecording()
        check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        scope.launch {
            val buffer = ByteArray(VoiceWire.CHUNK_BYTES)
            // Stop releases the recorder immediately. A read already returning can still carry audio.
            while (recorder != null) {
                val read = withContext(Dispatchers.IO) {
                    runCatching { record.read(buffer, 0, buffer.size) }.getOrDefault(0)
                }
                if (read <= 0) break
                onAudio(buffer.toByteString(0, read))
            }
            onAudio(null)
        }
    }

    override fun stop() {
        recorder?.let { runCatching { it.stop() }; it.release() }
        recorder = null
        choice.close()
    }
}
