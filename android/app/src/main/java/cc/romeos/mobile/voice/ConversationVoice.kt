package cc.romeos.mobile.voice

import android.media.AudioAttributes
import android.media.MediaPlayer
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

/** `GET` and `PUT /voice-conversation/settings`: the voice Rome speaks in, and how fast. */
@Serializable
data class VoiceSpeaking(val voice: String, val speed: Double) {
    /** "Iris · 1×", for the row that opens the Voice page. */
    val summary: String get() = "$voice · ${speedText(speed)}"

    companion object {
        /** The voices Settings offers, as the web and iOS list them. */
        val VOICES = listOf("Iris", "Grace", "Nina", "Adrian", "Daniel", "Reid")
        /** Multiples of the voice's own pace. */
        val SPEEDS = listOf(0.9, 1.0, 1.1, 1.2, 1.3)

        fun speedText(speed: Double): String = "${if (speed % 1.0 == 0.0) speed.toInt().toString() else speed.toString()}×"
    }
}

/** Plays a voice's sample, a WAV file. */
interface SamplePlayer {
    /** `onEnd` runs once, on the main thread, with whether it played. */
    fun play(wav: ByteArray, onEnd: (Boolean) -> Unit)
    fun stop()
}

/**
 * The voice and speed a voice conversation speaks with, as Settings shows and saves them, and the
 * sample a pick plays (ios/Rome/Features/Settings/ConversationVoice.swift). One save at a time, so
 * an older answer never replaces a newer pick.
 */
class ConversationVoice(
    private val scope: CoroutineScope,
    private val read: suspend () -> VoiceSpeaking,
    private val write: suspend (VoiceSpeaking) -> VoiceSpeaking,
    private val sample: suspend (VoiceSpeaking) -> ByteArray,
    private val player: SamplePlayer,
) {
    enum class Playing { Loading, Playing, Failed }

    data class State(
        /** Null until read. */
        val speaking: VoiceSpeaking? = null,
        val saving: Boolean = false,
        /** The settings could not be read or saved. */
        val failed: Boolean = false,
        /** The voice whose sample loads, plays or could not; null at rest. */
        val sampleVoice: String? = null,
        val sample: Playing? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var fetching: Job? = null
    /** Samples heard in full, which play again without asking the provider. */
    private val heard = mutableMapOf<VoiceSpeaking, ByteArray>()
    /** Goes up as a pick starts and as its save ends: a read under way meanwhile is older, and dropped. */
    private var changes = 0

    fun load() {
        val before = changes
        scope.launch {
            val speaking = attempt { read() }
            if (changes == before && !_state.value.saving) _state.update { it.copy(speaking = speaking ?: it.speaking, failed = speaking == null) }
        }
    }

    /** A new voice or speed: heard, and saved. */
    fun pick(voice: String? = null, speed: Double? = null) {
        val before = _state.value.speaking ?: return
        val next = VoiceSpeaking(voice ?: before.voice, speed ?: before.speed)
        if (_state.value.saving || next == before) return
        changes++
        _state.update { it.copy(speaking = next, saving = true) }
        play(next)
        scope.launch {
            val saved = attempt { write(next) }
            changes++
            _state.update { it.copy(speaking = saved ?: before, saving = false, failed = saved == null) }
        }
    }

    /** A voice's sample button: plays it at the picked speed, or stops it. Hearing a voice does not pick it. */
    fun toggleSample(voice: String) {
        val now = _state.value
        val mine = now.sampleVoice == voice && (now.sample == Playing.Loading || now.sample == Playing.Playing)
        if (mine) stopSample() else now.speaking?.let { play(it.copy(voice = voice)) }
    }

    fun stopSample() {
        fetching?.cancel()
        player.stop()
        _state.update { it.copy(sampleVoice = null, sample = null) }
    }

    private fun play(pick: VoiceSpeaking) {
        stopSample()
        _state.update { it.copy(sampleVoice = pick.voice, sample = Playing.Loading) }
        fetching = scope.launch {
            val wav = heard[pick] ?: attempt { sample(pick) } ?: return@launch _state.update { it.copy(sample = Playing.Failed) }
            _state.update { it.copy(sample = Playing.Playing) }
            player.play(wav) { played ->
                if (played) heard[pick] = wav
                _state.update { if (played) it.copy(sampleVoice = null, sample = null) else it.copy(sample = Playing.Failed) }
            }
        }
    }

    private suspend fun <T : Any> attempt(call: suspend () -> T): T? = try {
        call()
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
}

/**
 * Plays a sample from a file in `folder`. The instance streams the WAV as it is spoken, so its
 * header leaves the sizes unknown: they are filled in from the bytes that came.
 */
class WavPlayer(private val folder: File, private val scope: CoroutineScope) : SamplePlayer {
    private var player: MediaPlayer? = null
    private var starting: Job? = null

    override fun play(wav: ByteArray, onEnd: (Boolean) -> Unit) {
        stop()
        starting = scope.launch {
            val file = File(folder, "voice-sample.wav")
            val made = MediaPlayer()
            player = made
            val end = { played: Boolean ->
                if (player === made) {
                    stop()
                    onEnd(played)
                }
            }
            made.setOnCompletionListener { end(true) }
            made.setOnErrorListener { _, _, _ -> end(false).let { true } }
            try {
                withContext(Dispatchers.IO) { file.writeBytes(sized(wav)) }
                made.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                made.setDataSource(file.path)
                made.prepare()
                made.start()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                end(false)
            }
        }
    }

    override fun stop() {
        starting?.cancel()
        player?.release()
        player = null
    }

    internal companion object {
        private const val HEADER = 44

        /** The WAV with its RIFF and data sizes set to the bytes it holds. */
        fun sized(wav: ByteArray): ByteArray {
            fun named(at: Int, name: String) = String(wav, at, 4, Charsets.US_ASCII) == name
            if (wav.size <= HEADER || !named(0, "RIFF") || !named(36, "data")) return wav
            return wav.copyOf().also {
                ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putInt(4, it.size - 8).putInt(40, it.size - HEADER)
            }
        }
    }
}
