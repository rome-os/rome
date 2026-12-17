package cc.romeos.mobile.voice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString

/**
 * One dictation: the microphone's audio to the instance's `/ws/voice-input`, and the words
 * it hears back. Audio is never stored. `onWords` gets all the words heard so far;
 * `onEnd` gets why listening stopped, or null when it ended as asked. Callbacks run on
 * `scope`'s dispatcher.
 */
class Dictation(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val onWords: (String) -> Unit,
    private val onEnd: (VoiceStop?) -> Unit,
) {
    private var socket: WebSocket? = null
    private var recorder: AudioRecord? = null
    private var pump: Job? = null
    private var watchdog: Job? = null
    private var settled = ""
    private var lastHeard = System.currentTimeMillis()
    private var heardAny = false
    private var stopping = false
    private var done = false

    @SuppressLint("MissingPermission") // The composer asks for the microphone before it starts one.
    fun start() {
        val minimum = AudioRecord.getMinBufferSize(VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = runCatching {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, VoiceWire.CHUNK_BYTES * 4))
        }.getOrNull()
        if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
            record?.release()
            finish(VoiceStop.MicrophoneFailed)
            return
        }
        recorder = record
        val url = api.url("").newBuilder().encodedPath("/ws/voice-input").build()
        socket = api.http.newWebSocket(api.signed(Request.Builder().url(url)).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send(VoiceWire.START)
                scope.launch { startPump(webSocket) }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = VoiceWire.parse(text) ?: return
                scope.launch { handle(frame) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scope.launch { finish(if (stopping) null else VoiceStop.ConnectionLost) }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch { finish(if (stopping) null else VoiceStop.ConnectionLost) }
            }
        })
        lastHeard = System.currentTimeMillis()
        watchdog = scope.launch {
            while (isActive && !done) {
                delay(500)
                val allowed = if (heardAny) VoiceWire.SILENCE_MS else VoiceWire.SILENCE_MS + VoiceWire.FIRST_GRACE_MS
                val limit = if (stopping) VoiceWire.FINISH_MS else allowed
                if (System.currentTimeMillis() - lastHeard > limit) finish(if (stopping) null else VoiceStop.ConnectionLost)
            }
        }
    }

    /** Stops listening; the rest of the words still arrive before it ends. */
    fun stop() {
        if (done || stopping) return
        stopping = true
        lastHeard = System.currentTimeMillis()
        stopMicrophone()
        socket?.send(VoiceWire.STOP)
    }

    /** Ends at once, keeping the words heard (the app left the chat or went to the background). */
    fun cancel() = finish(null)

    private fun startPump(webSocket: WebSocket) {
        val record = recorder ?: return
        runCatching { record.startRecording() }.onFailure {
            finish(VoiceStop.MicrophoneFailed)
            return
        }
        // A blocking read returns each chunk as the microphone fills it: real-time pace.
        pump = scope.launch(Dispatchers.IO) {
            val buffer = ByteArray(VoiceWire.CHUNK_BYTES)
            while (isActive) {
                val read = record.read(buffer, 0, buffer.size)
                if (read <= 0) break
                webSocket.send(buffer.toByteString(0, read))
            }
        }
    }

    private fun handle(frame: VoiceWire.Frame) {
        lastHeard = System.currentTimeMillis()
        heardAny = true
        when (frame) {
            is VoiceWire.Frame.Text -> {
                settled += frame.settled
                onWords(settled + frame.pending)
            }
            VoiceWire.Frame.Alive -> Unit
            VoiceWire.Frame.Ended -> finish(null)
            is VoiceWire.Frame.Error -> finish(VoiceStop.of(frame.reason, frame.detail))
        }
    }

    private fun stopMicrophone() {
        pump?.cancel()
        recorder?.let { runCatching { it.stop() }; it.release() }
        recorder = null
    }

    private fun finish(stop: VoiceStop?) {
        if (done) return
        done = true
        watchdog?.cancel()
        stopMicrophone()
        socket?.close(1000, null)
        socket = null
        onEnd(stop)
    }
}
