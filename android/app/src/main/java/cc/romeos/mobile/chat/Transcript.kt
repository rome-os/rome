package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** The parts of a message this version draws; every other part is one "shown only on the web" line. */
sealed interface Part {
    data class Text(val text: String) : Part
    data class Error(val text: String) : Part
    /** A part only the web draws (a card, a task, a widget). */
    data object WebOnly : Part
    /** A part that draws nothing in the transcript (an answer, a reply quote). */
    data object Hidden : Part

    companion object {
        /** A message's parts: its JSON array of parts, or the text itself on old rows. */
        fun parse(content: String): List<Part> {
            val items = runCatching { RomeJson.parseToJsonElement(content) as? JsonArray }.getOrNull()
                ?: return if (content.isBlank()) emptyList() else listOf(Text(content))
            return items.mapNotNull { (it as? JsonObject)?.let(::part) }
        }

        private fun part(value: JsonObject): Part? = when (value.string("type")) {
            null -> null
            "text" -> Text(value.string("content") ?: value.string("text") ?: "")
            "error" -> Error(value.string("error") ?: "")
            "interaction_result", "reply_to", "comment" -> Hidden
            else -> WebOnly
        }

        private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
    }
}

/** A message the guardian sent that is not stored yet, or that failed to go out. */
data class PendingSend(val id: String, val text: String, val failed: Boolean = false)

/** One row of the transcript, top to bottom. */
sealed interface Row {
    val key: String

    data class UserText(override val key: String, val text: String, val state: SendState) : Row
    data class AgentText(override val key: String, val text: String) : Row
    data class Error(override val key: String, val text: String) : Row
    data class WebOnly(override val key: String) : Row
}

enum class SendState { Sent, Sending, Failed, Unknown }

/**
 * Builds the rows of a chat from its stored messages, in the order the server
 * gave them, then the sends still pending. As ios/Rome/Features/Chat/TranscriptBuilder
 * draws them: a turn that failed mid-run leaves only its trace, and its line
 * says why, unless a stored error part of the same turn already does.
 */
object Transcript {
    fun rows(messages: List<ChatMessage>, pending: List<PendingSend>): List<Row> {
        val parsed = messages.map { Part.parse(it.content) }
        val storedErrors = messages.indices
            .filter { !messages[it].isTrace && parsed[it].any { p -> p is Part.Error } }
            .mapNotNull { messages[it].turnId }
            .toSet()
        val guardianTurns = messages.filter { it.isUser && !it.isAutomated }.mapNotNull { it.turnId }.toSet()
        val rows = mutableListOf<Row>()
        for ((index, message) in messages.withIndex()) {
            // A Chat holds no automated messages; what answers them still shows.
            if (message.isAutomated) continue
            if (message.isTrace) {
                val summary = message.traceSummary
                val turn = message.turnId
                if (summary?.turnStatus == "error" && turn != null && turn in guardianTurns && turn !in storedErrors) {
                    rows += Row.Error("failed-${message.id}", summary.terminalError?.trim().orEmpty())
                }
                continue
            }
            for ((partIndex, part) in parsed[index].withIndex()) {
                val key = "${message.id}:$partIndex"
                when (part) {
                    is Part.Text -> if (part.text.isNotBlank()) {
                        rows += if (message.isUser) Row.UserText(key, part.text, sendState(message.inputState)) else Row.AgentText(key, part.text)
                    }
                    is Part.Error -> rows += Row.Error(key, part.text)
                    Part.WebOnly -> if (rows.lastOrNull() !is Row.WebOnly) rows += Row.WebOnly(key)
                    Part.Hidden -> Unit
                }
            }
        }
        val stored = messages.map { it.id }.toSet()
        for (send in pending) {
            if (send.id in stored) continue
            rows += Row.UserText("pending-${send.id}", send.text, if (send.failed) SendState.Failed else SendState.Sending)
        }
        return rows
    }

    private fun sendState(inputState: String?) = when (inputState) {
        "failed" -> SendState.Failed
        "unknown" -> SendState.Unknown
        else -> SendState.Sent
    }

    /**
     * The newest page merged into the held messages, as TranscriptStore.mergeLatest
     * does: from the page's first held message on, the page replaces what is held,
     * what stands above it stays, and a held message after it that the page does
     * not carry (a live one the server read too early) stays after it. A page
     * that shares nothing with the held messages while older ones remain starts
     * the history over from the page.
     */
    fun mergeLatest(held: List<ChatMessage>, page: List<ChatMessage>, pageHasOlder: Boolean): MergeResult {
        val ids = page.map { it.id }.toSet()
        val heldIds = held.map { it.id }.toSet()
        val anchor = page.firstOrNull { !it.isTrace && it.id in heldIds }
        val at = anchor?.let { a -> held.indexOfFirst { it.id == a.id } } ?: -1
        if (at < 0) {
            return if (held.isNotEmpty() && pageHasOlder) {
                MergeResult(page, restarted = true)
            } else {
                MergeResult(page + held.filter { it.id !in ids }, restarted = false)
            }
        }
        val above = held.subList(0, at).filter { it.id !in ids }
        val below = held.subList(at, held.size).filter { it.id !in ids }
        return MergeResult(above + page + below, restarted = false)
    }

    data class MergeResult(val messages: List<ChatMessage>, val restarted: Boolean)

    /** A live message: replaces the held one with its id where it stands, else goes last. */
    fun mergeLive(held: List<ChatMessage>, message: ChatMessage): List<ChatMessage> {
        val index = held.indexOfFirst { it.id == message.id }
        return if (index >= 0) held.toMutableList().also { it[index] = message } else held + message
    }

    /** An older page goes above the held messages; a message it carries again takes the page's place. */
    fun prepend(held: List<ChatMessage>, older: List<ChatMessage>): List<ChatMessage> {
        val ids = older.map { it.id }.toSet()
        return older + held.filter { it.id !in ids }
    }
}
