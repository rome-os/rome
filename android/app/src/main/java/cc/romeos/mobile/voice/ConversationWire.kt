package cc.romeos.mobile.voice

import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/**
 * The voice conversation socket's protocol (`/ws/voice-conversation`,
 * ios/Rome/Features/VoiceConversation/VoiceConversationWire.swift). The phone only records and
 * plays: it sends `start` with the chat to talk in, then 16-bit little-endian mono PCM in binary
 * frames. Rome listens, sends each turn to the chat, and streams the spoken reply back.
 */
object ConversationWire {
    const val PATH = "/ws/voice-conversation"
    /** The microphone's audio goes up as dictation's does. */
    const val SAMPLE_RATE = VoiceWire.SAMPLE_RATE
    /** Rome says it is there every second: silence this long means the connection is gone. */
    const val QUIET_MS = 3_000L
    /** Opening the socket on a slow mobile network gets this long first. */
    const val OPEN_MS = 10_000L
    /**
     * The most audio that waits for the socket, 3 seconds of it. Rome ends a conversation whose audio
     * runs more than 5 seconds ahead of its `start` (`AUDIO_SLACK_MS`), and takes the wait in at once.
     */
    const val MAX_WAITING_BYTES = SAMPLE_RATE * 2 * 3L
    /** After the connection drops, the phone calls Rome again for this long. */
    const val RECONNECT_WINDOW_MS = 30_000L
    /** How long it waits between two calls. */
    const val RECONNECT_EVERY_MS = 2_000L
    /** A phone call that never says it ended ends the conversation after this long. */
    const val INTERRUPTION_MS = 600_000L

    const val STOP = """{"type":"stop"}"""

    fun start(chatId: String): String = JsonObject(
        mapOf("type" to JsonPrimitive("start"), "chatId" to JsonPrimitive(chatId), "sampleRate" to JsonPrimitive(SAMPLE_RATE)),
    ).toString()

    sealed interface Frame {
        /** Listening started; the reply's audio comes at this rate. */
        data class Ready(val sampleRate: Int) : Frame
        data class State(val state: ConversationState) : Frame
        /** The guardian's turn so far, settled and pending together. Empty once nothing is to show. */
        data class Heard(val words: String) : Frame
        /** The guardian's turn ended, and Rome sent `text` to the chat as the message `inputId`. */
        data class Turn(val text: String, val inputId: String) : Frame
        /** The guardian spoke over the reply: drop what has not played. */
        data object Clear : Frame
        data object Alive : Frame
        /** The conversation ended: null when the guardian ended it, [ConversationStop.Idle] when Rome hung up as no one spoke. */
        data class Ended(val reason: ConversationStop?) : Frame
        data class Error(val reason: ConversationStop) : Frame
    }

    /** Null for anything the phone does not act on (`caption`) or does not know. */
    fun parse(text: String): Frame? {
        val obj = runCatching { RomeJson.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        fun s(key: String) = (obj[key] as? JsonPrimitive)?.contentOrNull
        return when (s("type")) {
            "ready" -> (obj["sampleRate"] as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 }?.let(Frame::Ready)
            "state" -> when (s("state")) {
                "listening" -> Frame.State(ConversationState.Listening)
                "thinking" -> Frame.State(ConversationState.Thinking)
                "speaking" -> Frame.State(ConversationState.Speaking)
                else -> null
            }
            "heard" -> Frame.Heard(s("settled").orEmpty() + s("pending").orEmpty())
            "turn" -> {
                val words = s("text")
                val inputId = s("inputId")
                if (words == null || inputId.isNullOrEmpty()) null else Frame.Turn(words, inputId)
            }
            "clear" -> Frame.Clear
            "alive" -> Frame.Alive
            // A reason added after this build ends it as the guardian's own end.
            "ended" -> Frame.Ended(ConversationStop.Idle.takeIf { s("reason") == "idle" })
            // A reason added after this build still ends the conversation.
            "error" -> Frame.Error(ConversationStop.ofError(s("reason")))
            else -> null
        }
    }
}

/** What Rome is doing: waiting for the guardian, working on their turn, or playing the reply. */
enum class ConversationState { Listening, Thinking, Speaking }

/** How a voice conversation's call to Rome stands, as its card says it. */
enum class ConversationConnection {
    /** The guardian has not answered yet whether the phone may use the microphone. */
    Asking,
    /** Rome has not answered yet. */
    Connecting,
    Connected,
    /** The connection dropped, and the phone calls Rome again. */
    Reconnecting,
}

/** Why a voice conversation ended without the guardian's End: the instance's reasons, then the phone's own. */
enum class ConversationStop {
    Unavailable, ListeningFailed, SpeakingFailed, ChatRefused, TimeLimit, BadRequest,
    /** Rome hung up on a conversation no one spoke in, after asking. */
    Idle,
    MicrophoneBlocked, MicrophoneFailed, ConnectionLost,
    /** A phone call or another app kept the audio. */
    Interrupted;

    /** Nothing went wrong, so its line goes by itself once seen. */
    val withoutFault: Boolean get() = this == Interrupted || this == Idle

    companion object {
        fun ofError(reason: String?): ConversationStop = when (reason) {
            "unavailable" -> Unavailable
            "listening-failed" -> ListeningFailed
            "speaking-failed" -> SpeakingFailed
            "chat-refused" -> ChatRefused
            "time-limit" -> TimeLimit
            else -> BadRequest
        }
    }
}
