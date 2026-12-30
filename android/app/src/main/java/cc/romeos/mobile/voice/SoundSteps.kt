package cc.romeos.mobile.voice

import okio.ByteString

/**
 * The microphone's loudness in steps of [STEP_MS] of audio, each 0 to 1. Audio arrives about
 * 100 ms at a time, so steps queue up and the waveform takes them one by one, which keeps it
 * moving evenly. One that fell behind skips ahead rather than lagging the voice.
 */
internal class SoundSteps {
    private val steps = ArrayDeque<Float>()

    fun take(chunk: ByteString) {
        for (from in 0 until chunk.size step STEP_BYTES) {
            val level = loudness(chunk.substring(from, minOf(from + STEP_BYTES, chunk.size)))
            steps.addLast(if (level > QUIET) level else 0f)
        }
        while (steps.size > 8) steps.removeFirst()
    }

    /** The oldest step not yet taken, null when none has arrived. */
    fun next(): Float? = steps.removeFirstOrNull()

    companion object {
        const val STEP_MS = 50L
        private const val STEP_BYTES = VoiceWire.CHUNK_BYTES / 2
        /** Loudness below this is a quiet room, not speech. */
        private const val QUIET = 0.02f
    }
}
