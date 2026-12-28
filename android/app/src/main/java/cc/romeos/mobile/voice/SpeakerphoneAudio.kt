package cc.romeos.mobile.voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.LinkedBlockingQueue
import kotlin.concurrent.thread
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sqrt
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** What a phone call or another app does to a conversation's audio. */
interface AudioInterruptions {
    /** Another app took the audio for a while, as a phone call does. */
    fun began()
    fun ended()
    /** Another app took the audio and keeps it. */
    fun kept()
}

/**
 * The phone's microphone and speaker as a call uses them: Android's communication mode, which
 * cancels Rome's own voice out of what the microphone hears, on a headset when one is on, else the
 * loudspeaker. Audio is never written anywhere. All calls come on the main thread.
 */
class SpeakerphoneAudio(context: Context, private val interruptions: AudioInterruptions) : ConversationAudio {
    private val manager = context.getSystemService(AudioManager::class.java)
    private val choice = MicrophoneChoice(context)
    private val main = Handler(Looper.getMainLooper())
    private val microphone = LevelReading()
    private val reply = LevelReading()
    private var recorder: Recorder? = null
    private var player: Player? = null
    private var onChunk: ((ByteString) -> Unit)? = null
    private var onLost: (() -> Unit)? = null
    private var stopWatching: (() -> Unit)? = null
    private var held = false
    private var closed = false

    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(ATTRIBUTES)
        .setOnAudioFocusChangeListener({ change ->
            if (closed) return@setOnAudioFocusChangeListener
            when (change) {
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> interruptions.began()
                AudioManager.AUDIOFOCUS_GAIN -> interruptions.ended()
                AudioManager.AUDIOFOCUS_LOSS -> interruptions.kept()
            }
        }, main)
        .build()

    override fun start(onChunk: (ByteString) -> Unit, onLost: () -> Unit) {
        this.onChunk = onChunk
        this.onLost = onLost
        resume()
        // A headset put on or taken off mid-conversation takes over, or hands back.
        stopWatching = choice.watch { if (recorder != null) route() }
    }

    override fun resume() {
        check(!closed)
        val chunks = checkNotNull(onChunk)
        // Refused during a phone call.
        check(manager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        held = true
        stopBoth()
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        try {
            route()
            recorder = Recorder(choice, microphone, chunks) { lost ->
                main.post { if (recorder === lost) onLost?.invoke() }
            }
        } catch (e: Exception) {
            pause()
            throw e
        }
    }

    override fun pause() {
        stopBoth()
        release()
    }

    private fun stopBoth() {
        recorder?.close()
        recorder = null
        player?.close()
        player = null
        microphone.reset()
        reply.reset()
    }

    /** Puts the phone's audio back as other apps expect it. The focus request stays, so the end of a call is told. */
    private fun release() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            manager.clearCommunicationDevice()
        } else {
            legacyRoute(bluetooth = false, speaker = false)
        }
        manager.mode = AudioManager.MODE_NORMAL
    }

    private fun route() {
        val chosen = choice.settle()?.type
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val devices = manager.availableCommunicationDevices
            val type = MicrophoneChoice.speaker(devices.map { it.type }, chosen)
            devices.firstOrNull { it.type == type }?.let { runCatching { manager.setCommunicationDevice(it) } }
        } else {
            val connected = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            val type = MicrophoneChoice.speaker(connected, chosen)
            legacyRoute(bluetooth = type in MicrophoneChoice.BLUETOOTH, speaker = type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
        }
        recorder?.prefer(choice)
    }

    @Suppress("DEPRECATION") // Before Android 12 there is no setCommunicationDevice.
    private fun legacyRoute(bluetooth: Boolean, speaker: Boolean) {
        if (bluetooth != manager.isBluetoothScoOn) {
            if (bluetooth) manager.startBluetoothSco() else manager.stopBluetoothSco()
            manager.isBluetoothScoOn = bluetooth
        }
        manager.isSpeakerphoneOn = speaker
    }

    override fun play(chunk: ByteString, sampleRate: Int) {
        // Paused by a phone call: what Rome says meanwhile is dropped, not played late.
        if (recorder == null || chunk.size < 2) return
        val current = player?.takeIf { it.sampleRate == sampleRate } ?: run {
            player?.close()
            // A speaker that cannot start leaves the reply to be read in the chat.
            runCatching { Player(sampleRate, reply) }.getOrNull().also { player = it }
        }
        current?.play(chunk)
    }

    override fun clear() {
        player?.clear()
        reply.reset()
    }

    override val microphoneLevel get() = microphone.current
    override val replyLevel get() = reply.current

    override fun close() {
        if (closed) return
        closed = true
        stopWatching?.invoke()
        stopBoth()
        if (!held) return
        release()
        manager.abandonAudioFocusRequest(focus)
    }

    internal companion object {
        val ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
    }
}

/** The microphone, read on a thread of its own. `onLost` runs on that thread once a read fails. */
@SuppressLint("MissingPermission") // The composer asks for the microphone before a conversation starts.
private class Recorder(choice: MicrophoneChoice, level: LevelReading, onChunk: (ByteString) -> Unit, onLost: (Recorder) -> Unit) {
    private val record = AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        ConversationWire.SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        max(AudioRecord.getMinBufferSize(ConversationWire.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), VoiceWire.CHUNK_BYTES * 4),
    )
    // The communication source has both on most phones; asking turns them on where it does not.
    private val effects = listOfNotNull(
        if (AcousticEchoCanceler.isAvailable()) runCatching { AcousticEchoCanceler.create(record.audioSessionId) }.getOrNull() else null,
        if (NoiseSuppressor.isAvailable()) runCatching { NoiseSuppressor.create(record.audioSessionId) }.getOrNull() else null,
    )
    @Volatile private var closed = false

    init {
        try {
            for (effect in effects) runCatching { effect.enabled = true }
            prefer(choice)
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        } catch (e: Exception) {
            closed = true
            free()
            throw e
        }
        thread(name = "rome-microphone") {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val buffer = ByteArray(VoiceWire.CHUNK_BYTES)
            while (!closed) {
                val read = record.read(buffer, 0, buffer.size)
                if (closed || read <= 0) break
                val chunk = buffer.toByteString(0, read)
                level.set(loudness(chunk))
                onChunk(chunk)
            }
            // The thread that reads frees it, so a read never runs on a released recorder.
            free()
            if (!closed) onLost(this)
        }
    }

    fun prefer(choice: MicrophoneChoice) {
        runCatching { record.preferredDevice = choice.device() }
    }

    fun close() {
        if (closed) return
        closed = true
        // Ends the read that waits.
        runCatching { record.stop() }
    }

    private fun free() {
        for (effect in effects) runCatching { effect.release() }
        record.release()
    }
}

/** The reply's audio, written on a thread of its own a little ahead of what is heard. */
private class Player(val sampleRate: Int, private val level: LevelReading) {
    private val track = AudioTrack.Builder()
        .setAudioAttributes(SpeakerphoneAudio.ATTRIBUTES)
        .setAudioFormat(
            AudioFormat.Builder().setSampleRate(sampleRate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build(),
        )
        .setBufferSizeInBytes(max(AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT), sampleRate * 2 / 5))
        .build()
    private val queue = LinkedBlockingQueue<Pair<Int, ByteString>>()
    /** Goes up with each [clear]; a chunk queued before one is not written after it. */
    @Volatile private var cleared = 0
    @Volatile private var closed = false

    init {
        // A track otherwise waits for its whole buffer to fill, which a short word never does.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) track.startThresholdInFrames = sampleRate / 25
        track.play()
        thread(name = "rome-reply") {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            // 40 ms at a time, so the level follows the voice and a clear is quick.
            val step = sampleRate * 2 / 25
            while (!closed) {
                val (turn, chunk) = queue.take()
                var at = 0
                while (at < chunk.size && !closed && cleared == turn) {
                    val slice = chunk.substring(at, minOf(at + step, chunk.size))
                    level.set(loudness(slice))
                    val written = track.write(slice.toByteArray(), 0, slice.size)
                    if (written <= 0) break
                    at += written
                }
            }
            track.release()
        }
    }

    fun play(chunk: ByteString) {
        // Whole samples only.
        queue.put(cleared to if (chunk.size % 2 == 0) chunk else chunk.substring(0, chunk.size - 1))
    }

    fun clear() {
        queue.clear()
        cleared++
        runCatching {
            track.pause()
            track.flush()
            track.play()
        }
    }

    fun close() {
        closed = true
        clear()
        // Wakes the thread, which frees the track.
        queue.put(cleared to ByteString.EMPTY)
    }
}

/** The last loudness read on an audio thread. One older than [STALE_MS] is silence. */
internal class LevelReading(private val clock: () -> Long = SystemClock::uptimeMillis) {
    @Volatile private var reading = 0f to 0L

    fun set(value: Float) {
        reading = value to clock()
    }

    fun reset() {
        reading = 0f to 0L
    }

    val current: Float get() = reading.let { (value, at) -> if (clock() - at > STALE_MS) 0f else value }

    private companion object {
        const val STALE_MS = 250L
    }
}

/** The loudness of 16-bit samples: their RMS in dBFS, from a quiet room (-55) to loud (-10), as 0 to 1 (`VoiceLoudness` on iOS). */
internal fun loudness(chunk: ByteString): Float {
    val samples = ByteBuffer.wrap(chunk.toByteArray()).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
    if (!samples.hasRemaining()) return 0f
    val count = samples.remaining()
    var sum = 0.0
    while (samples.hasRemaining()) {
        val value = samples.get() / 32768.0
        sum += value * value
    }
    val db = 20 * log10(max(sqrt(sum / count), 1e-8))
    return ((db + 55) / 45).toFloat().coerceIn(0f, 1f)
}
