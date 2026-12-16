package cc.romeos.mobile.chat

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/**
 * What a task's question or approval card draws, read from the `card` Rome filled in on the
 * `task_chat` part (and `chat_card_settled` replaced since), as TaskAskMode on iOS and
 * TaskAskCard on the web do. Neither the task chat nor the chat list is read.
 */
enum class AskMode {
    /** It waits on its owner and is the newest card of its task: it takes an answer. */
    Waiting,

    /** Answered, dismissed, decided or turned down. */
    Settled,

    /** A question nobody answered in time. Read only. */
    Expired,

    /** Its task ended while it had no outcome. Read only. */
    Closed,

    /** It waits, yet a newer card of its task takes the answer. */
    Open,

    /** Rome could not find what it showed, as when its task chat is gone. */
    Unavailable,
    ;

    companion object {
        fun of(card: JsonObject?, latest: Boolean): AskMode {
            val kind = card?.str("kind")
            if (card == null || (kind != "question" && kind != "approval")) return Unavailable
            if (card.str("id") == null) return Settled
            if (card["outcome"].let { it != null && it !is JsonNull }) return Settled
            if (card.bool("expired")) return Expired
            if (card.bool("closed")) return Closed
            return if (latest) Waiting else Open
        }
    }
}

/** How a folded question or approval card ended, as its line says. */
sealed interface AskEnd {
    data class Answer(val outcome: Outcome) : AskEnd
    data object Approved : AskEnd
    data object ApprovedRunning : AskEnd
    data object ApprovedFailed : AskEnd
    data object Rejected : AskEnd
    data object TurnedDownNoAnswer : AskEnd
    data object TurnedDownStopped : AskEnd
    data object Expired : AskEnd
    data object Closed : AskEnd

    /** It waits, on a newer card below. */
    data object WaitingBelow : AskEnd

    companion object {
        /** How `card`, folded, ended; null while it takes an answer or shows nothing. */
        fun of(card: JsonObject?, latest: Boolean): AskEnd? = when (AskMode.of(card, latest)) {
            AskMode.Waiting, AskMode.Unavailable -> null
            AskMode.Expired -> Expired
            AskMode.Closed -> Closed
            AskMode.Open -> WaitingBelow
            AskMode.Settled -> settled(card!!)
        }

        private fun settled(card: JsonObject): AskEnd {
            val outcome = card.obj("outcome")
            return when (outcome?.str("kind")) {
                "answered" -> Answer(Transcript.outcome(outcome.obj("answer")?.get("output") ?: JsonObject(emptyMap())))
                "dismissed" -> Answer(Outcome.Dismissed)
                "approved" -> when (outcome.obj("execution")?.str("state")) {
                    "failed" -> ApprovedFailed
                    "queued", "running" -> ApprovedRunning
                    else -> Approved
                }
                "rejected" -> Rejected
                "turned_down" -> if (outcome.str("reason") == "task_stopped") TurnedDownStopped else TurnedDownNoAnswer
                // A card with no id or outcome: it shows nothing to answer.
                else -> if (card.str("kind") == "approval") Approved else Answer(Outcome.Answered(null))
            }
        }
    }
}

/** What a card asked, for its folded line: a question card's questions, or what the approval asks. */
fun askTitle(card: JsonObject?): String? = when (card?.str("kind")) {
    "question" -> card.obj("render")?.obj("props")?.arr("questions")
        ?.mapNotNull { (it as? JsonObject)?.str("question") }
        ?.joinToString(" · ")
        ?.takeIf { it.isNotBlank() }
    "approval" -> card.str("title")?.takeIf { it.isNotBlank() } ?: card.str("id")?.let { Part.approval(card, it).title }
    else -> null
}
