package cc.romeos.mobile.ui

import cc.romeos.mobile.voice.SoundSteps
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.sin
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceWaveformTest {
    /** 16-bit sound at 16 kHz, `amplitude` 0 to 1 of full scale. */
    private fun tone(amplitude: Double, ms: Int): ByteString {
        val bytes = ByteBuffer.allocate(ms * 32).order(ByteOrder.LITTLE_ENDIAN)
        repeat(ms * 16) { bytes.putShort((amplitude * 32767 * sin(it * 2 * PI * 440 / 16000)).toInt().toShort()) }
        return bytes.array().toByteString()
    }

    @Test fun theNewestSoundComesFirstAndAQuietRoomIsADot() {
        val sound = SoundSteps()
        val wave = Wave(sound, keep = 10)
        sound.take(tone(0.2, 50))
        sound.take(tone(0.0008, 50))
        wave.advance(1_000)
        assertEquals(1, wave.steps.size)
        wave.advance(1_050)
        assertEquals(0f, wave.steps[0])
        assertTrue(wave.steps[1] > 0.5f)
    }

    @Test fun thirtyFramesASecondStillTakeTwentyStepsASecond() {
        val sound = SoundSteps()
        val wave = Wave(sound, keep = 100)
        for (frame in 0 until 30) {
            if (frame % 3 == 0) sound.take(tone(0.2, 100))
            wave.advance(1_000L + frame * 1_000 / 30)
        }
        assertTrue("${wave.steps.size}", wave.steps.size in 19..20)
    }

    @Test fun aLateFrameTakesEveryStepThatCameDue() {
        val sound = SoundSteps()
        val wave = Wave(sound, keep = 100)
        sound.take(tone(0.2, 200))
        wave.advance(1_000)
        wave.advance(1_150)
        assertEquals(4, wave.steps.size)
    }

    @Test fun soundSlidesInAndTheRowWaitsWithoutAudio() {
        val sound = SoundSteps()
        val wave = Wave(sound, keep = 100)
        sound.take(tone(0.2, 50))
        wave.advance(1_000)
        assertEquals(1f, wave.slide, 0.01f)
        wave.advance(1_025)
        assertEquals(0.5f, wave.slide, 0.01f)
        wave.advance(2_000)
        assertEquals(0f, wave.slide, 0.01f)
        assertEquals(1, wave.steps.size)
        // Audio again after a wait owes no steps for it.
        sound.take(tone(0.2, 200))
        wave.advance(2_010)
        assertEquals(2, wave.steps.size)
    }

    @Test fun silenceDoesNotMoveAndOldStepsAreDropped() {
        val sound = SoundSteps()
        val wave = Wave(sound, keep = 5)
        sound.take(tone(0.2, 50))
        for (step in 0 until 10) {
            wave.advance(1_000L + step * 50)
            sound.take(tone(0.0, 50))
        }
        assertEquals(List(5) { 0f }, wave.steps)
        wave.advance(1_460)
        assertEquals(0f, wave.slide)
    }
}
