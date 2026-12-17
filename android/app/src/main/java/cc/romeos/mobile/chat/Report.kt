package cc.romeos.mobile.chat

import java.text.BreakIterator

/**
 * A reply the guardian reports from its long-press menu (Google Play's AI-Generated Content
 * policy; App Review guideline 1.2 on iOS). It goes out as feedback, the channel Settings' Send
 * feedback uses, so it lands in the Rome team's triage with no new service.
 */
data class ReportTarget(val chatId: String, val messageId: String, val text: String) {
    /** The feedback's text: what it is, the note, the ids, then the reply, cut at a character boundary to fit. */
    fun body(note: String): String {
        val reason = fit(note.trim(), NOTE_LIMIT)
        val head = listOf(
            "Reported reply (Android)",
            "Reason: ${reason.ifEmpty { "none given" }}",
            "Chat: $chatId",
            "Message: $messageId",
            "",
            "",
        ).joinToString("\n")
        val room = BODY_LIMIT - head.length
        if (text.length <= room) return head + text
        return head + fit(text, room - 1) + "…"
    }

    /** The ids again, as fields, for triage to read without parsing the text. */
    val context: Map<String, String> get() = mapOf("kind" to "report", "chatId" to chatId, "messageId" to messageId)

    companion object {
        /**
         * The server caps feedback at 4,000 characters (`FEEDBACK_BODY_MAX`), counted as
         * JavaScript counts them: UTF-16 units, as Kotlin's `String.length` does.
         */
        const val BODY_LIMIT = 4_000

        /** The note gets a quarter of it at most; the reply keeps the rest. */
        const val NOTE_LIMIT = 1_000

        /** The longest start of `text` at most `units` UTF-16 units long, never splitting a character. */
        fun fit(text: String, units: Int): String {
            if (text.length <= units) return text
            val characters = BreakIterator.getCharacterInstance().apply { setText(text) }
            val end = characters.preceding(units + 1).coerceAtLeast(0)
            return text.substring(0, end)
        }
    }
}
