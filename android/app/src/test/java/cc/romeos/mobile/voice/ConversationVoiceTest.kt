package cc.romeos.mobile.voice

import android.media.AudioDeviceInfo
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Settings' voice and speed, their samples, and the microphone's rules. */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationVoiceTest {
    private val player = object : SamplePlayer {
        val played = mutableListOf<String>()
        var end: ((Boolean) -> Unit)? = null
        override fun play(wav: ByteArray, onEnd: (Boolean) -> Unit) {
            played += String(wav)
            end = onEnd
        }
        override fun stop() { end = null }
    }
    private var stored = VoiceSpeaking("Iris", 1.0)
    private val fetched = mutableListOf<VoiceSpeaking>()
    private var writeFails = false
    private var holdWrite: CompletableDeferred<Unit>? = null

    private fun TestScope.voice() = ConversationVoice(
        backgroundScope,
        read = { stored },
        write = { next ->
            holdWrite?.await()
            if (writeFails) throw IOException()
            next.also { stored = it }
        },
        sample = { pick -> pick.summary.toByteArray().also { fetched += pick } },
        player = player,
    ).also {
        it.load()
        runCurrent()
    }

    @Test fun aPickIsHeardAndSaved() = runTest {
        val voice = voice()
        assertEquals("Iris · 1×", voice.state.value.speaking?.summary)
        voice.pick(voice = "Reid")
        assertEquals("Reid", voice.state.value.speaking?.voice)
        runCurrent()
        assertEquals(VoiceSpeaking("Reid", 1.0), stored)
        assertEquals(listOf("Reid · 1×"), player.played)
        voice.pick(speed = 1.2)
        runCurrent()
        assertEquals("Reid · 1.2×", player.played.last())
    }

    @Test fun aSaveThatFailsGoesBackAndSaysSo() = runTest {
        val voice = voice()
        writeFails = true
        voice.pick(voice = "Nina")
        runCurrent()
        assertEquals("Iris", voice.state.value.speaking?.voice)
        assertTrue(voice.state.value.failed)
    }

    @Test fun oneSaveAtATimeAndAReadMeanwhileIsDropped() = runTest {
        val voice = voice()
        holdWrite = CompletableDeferred()
        voice.pick(voice = "Nina")
        voice.pick(voice = "Reid")
        voice.load()
        runCurrent()
        assertEquals("Nina", voice.state.value.speaking?.voice)
        holdWrite!!.complete(Unit)
        runCurrent()
        assertEquals("Nina", stored.voice)
        assertEquals("Nina", voice.state.value.speaking?.voice)
    }

    @Test fun aSampleHeardInFullIsNotFetchedAgainAndNeverPicks() = runTest {
        val voice = voice()
        voice.toggleSample("Grace")
        runCurrent()
        assertEquals(ConversationVoice.Playing.Playing, voice.state.value.sample)
        // Stopped half way: it is asked for again.
        voice.toggleSample("Grace")
        assertNull(voice.state.value.sampleVoice)
        voice.toggleSample("Grace")
        runCurrent()
        player.end!!(true)
        voice.toggleSample("Grace")
        runCurrent()
        assertEquals(2, fetched.size)
        assertEquals("Iris", voice.state.value.speaking?.voice)
        player.end!!(false)
        assertEquals(ConversationVoice.Playing.Failed, voice.state.value.sample)
    }

    /** The instance streams a sample as it is spoken, so the header it sends first cannot say how long it is. */
    @Test fun aSamplesHeaderGetsItsRealSizes() {
        val wav = ByteBuffer.allocate(54).order(ByteOrder.LITTLE_ENDIAN)
            .put("RIFF".toByteArray()).putInt(-1).put("WAVEfmt ".toByteArray()).put(ByteArray(20)).put("data".toByteArray()).putInt(-1).array()
        val read = ByteBuffer.wrap(WavPlayer.sized(wav)).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(46, read.getInt(4))
        assertEquals(10, read.getInt(40))
        val other = ByteArray(60) { 7 }
        assertArrayEquals(other, WavPlayer.sized(other))
    }

    @Test fun aHeadsetPlaysElseTheLoudspeaker() {
        val speaker = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        val wired = AudioDeviceInfo.TYPE_WIRED_HEADSET
        val bluetooth = AudioDeviceInfo.TYPE_BLUETOOTH_SCO
        val phone = AudioDeviceInfo.TYPE_BUILTIN_MIC
        val own = listOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, speaker)
        assertEquals(speaker, MicrophoneChoice.speaker(own, null))
        assertEquals(wired, MicrophoneChoice.speaker(own + wired, null))
        assertEquals(bluetooth, MicrophoneChoice.speaker(own + wired + bluetooth, null))
        // Bluetooth plays and records together or not at all: the phone's microphone leaves it.
        assertEquals(speaker, MicrophoneChoice.speaker(own + bluetooth, phone))
        assertEquals(wired, MicrophoneChoice.speaker(own + wired + bluetooth, phone))
        assertEquals(wired, MicrophoneChoice.speaker(own + wired + bluetooth, wired))
        assertNull(MicrophoneChoice.speaker(emptyList(), null))
    }

    @Test fun loudnessGoesFromAQuietRoomToLoud() {
        assertEquals(0f, loudness(samples(0, 0, 0, 0)))
        assertEquals(1f, loudness(samples(32_000, -32_000)))
        assertTrue(loudness(samples(1_000, -1_000)) in 0.3f..0.7f)
        var now = 0L
        val level = LevelReading { now }
        level.set(0.5f)
        assertEquals(0.5f, level.current)
        now = 1_000
        assertEquals(0f, level.current)
    }
}
