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
    constructor(api: InstanceApi, scope: CoroutineScope, onWords: (String) -> Unit, onEnd: (VoiceStop?) -> Unit) :
        this(scope, AndroidMicrophone(scope), { listener ->
            val url = api.url("").newBuilder().encodedPath("/ws/voice-input").build()
            api.http.newWebSocket(api.signed(Request.Builder().url(url)).build(), listener)
        }, onWords, onEnd)

    private lateinit var socket: WebSocket
    private val buffered = mutableListOf<ByteString>()
    private var bufferedBytes = 0
    private var opened = false
    private var watchdog: Job? = null
    private var settled = ""
    private var stopping = false
    private var done = false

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
        if (done || stopping) return
        if (chunk == null) return finish(VoiceStop.MicrophoneFailed)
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
        if (stopping) sendStop()
    }

    /** Stops listening immediately. The instance still gets the audio captured while connecting. */
    fun stop() {
        if (done || stopping) return
        stopping = true
        microphone.stop()
        if (opened) sendStop()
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
        if (!stopping) watch(VoiceWire.SILENCE_MS)
        when (frame) {
            is VoiceWire.Frame.Text -> {
                settled += frame.settled
                onWords(settled + frame.pending)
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
        if (!stopping) microphone.stop()
        buffered.clear()
        if (ended) socket.close(1000, null) else socket.cancel()
        onEnd(stop)
    }
}

internal interface Microphone {
    /** Delivers chunks on the composer's scope, or null if capture fails. */
    fun start(onAudio: (ByteString?) -> Unit)
    fun stop()
}

private class AndroidMicrophone(private val scope: CoroutineScope) : Microphone {
    private var recorder: AudioRecord? = null
    private var pump: Job? = null

    @SuppressLint("MissingPermission") // The composer asks for the microphone before it starts one.
    override fun start(onAudio: (ByteString?) -> Unit) {
        val minimum = AudioRecord.getMinBufferSize(VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, VoiceWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, VoiceWire.CHUNK_BYTES * 4))
        recorder = record
        record.startRecording()
        check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        pump = scope.launch {
            val buffer = ByteArray(VoiceWire.CHUNK_BYTES)
            while (isActive) {
                val read = withContext(Dispatchers.IO) {
                    runCatching { record.read(buffer, 0, buffer.size) }.getOrDefault(0)
                }
                if (read <= 0) {
                    onAudio(null)
                    break
                }
                onAudio(buffer.toByteString(0, read))
            }
        }
    }

    override fun stop() {
        pump?.cancel()
        recorder?.let { runCatching { it.stop() }; it.release() }
        recorder = null
    }
}
