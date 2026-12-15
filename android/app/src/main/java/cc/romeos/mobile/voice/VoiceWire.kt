package cc.romeos.mobile.voice

import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The dictation socket's protocol (`/ws/voice-input`, ios/Rome/Features/VoiceInput/VoiceInputWire.swift).
 * The phone sends `{"type":"start","sampleRate":16000}`, then 16-bit little-endian mono PCM
 * in binary frames at real-time pace, then `{"type":"stop"}`. The instance sends text as it
 * hears it, `alive` every second, and `ended` or `error` last.
 */
object VoiceWire {
    const val SAMPLE_RATE = 16_000
    /** 100 ms of audio: 16 000 samples a second, two bytes each. */
    const val CHUNK_BYTES = SAMPLE_RATE * 2 / 10
    /** Without a word from the instance this long, the link is gone. */
    const val SILENCE_MS = 3_000L
    /** The first message may take this much longer: the instance opens its provider first. */
    const val FIRST_GRACE_MS = 5_000L
    /** After a stop, the rest of the text has this long to arrive. */
    const val FINISH_MS = 20_000L

    const val START = """{"type":"start","sampleRate":16000}"""
    const val STOP = """{"type":"stop"}"""

    sealed interface Frame {
        /** `settled` text is final and appends; `pending` replaces the tail until it settles. */
        data class Text(val settled: String, val pending: String) : Frame
        data object Alive : Frame
        data object Ended : Frame
        data class Error(val reason: String, val detail: String?) : Frame
    }

    fun parse(text: String): Frame? {
        val obj = runCatching { RomeJson.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        fun s(key: String) = (obj[key] as? JsonPrimitive)?.contentOrNull
        return when (s("type")) {
            "text" -> Frame.Text(s("settled").orEmpty(), s("pending").orEmpty())
            "alive" -> Frame.Alive
            "ended" -> Frame.Ended
            "error" -> Frame.Error(s("reason") ?: "provider-unavailable", s("detail"))
            else -> null
        }
    }

    /**
     * The draft with dictated words after it: a space between a letter and the next word,
     * none for Han characters, which take no spaces.
     */
    fun join(draft: String, heard: String): String {
        val words = heard.trim()
        if (words.isEmpty()) return draft
        if (draft.isEmpty()) return words
        val last = draft.last()
        val first = words.first()
        val spaced = !last.isWhitespace() && !isHan(last) && !isHan(first) && (last.isLetterOrDigit() || last in ".,!?;:")
        return if (spaced) "$draft $words" else draft + words
    }

    private fun isHan(c: Char) = Character.UnicodeScript.of(c.code) == Character.UnicodeScript.HAN || c.code in 0x3000..0x303F || c.code in 0xFF00..0xFFEF
}

/** Why listening stopped, as the instance or the phone says it. */
enum class VoiceStop {
    TimeLimit, NoSpeech, MicrophoneBlocked, MicrophoneFailed, ConnectionLost, ServiceUnavailable,
    Credits, RateLimited, NotConfigured, Error;

    companion object {
        fun of(reason: String, detail: String?): VoiceStop = when (reason) {
            "time-limit" -> TimeLimit
            "no-speech" -> NoSpeech
            "service-unavailable", "service-signed-out" -> ServiceUnavailable
            "service-refused" -> when (detail) {
                "insufficient_credits" -> Credits
                "voice_input_rate_limited" -> RateLimited
                "voice_input_not_configured" -> NotConfigured
                else -> Error
            }
            else -> Error
        }
    }
}
