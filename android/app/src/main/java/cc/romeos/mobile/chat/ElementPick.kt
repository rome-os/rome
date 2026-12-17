package cc.romeos.mobile.chat

import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonPrimitive
import java.net.URI

/**
 * An element picked on the sender's screen with Point and Chat (`docs/design/point-and-chat.md`),
 * from an ```` ```element_pick ```` fence: one `key: "value"` line per field, each value a JSON
 * string. The chat shows it as a card with its picture, as iOS (`Markdown/ElementPick.swift`) and
 * the web (`packages/web/src/lib/element-pick.ts`) do.
 */
data class ElementPick(val entries: List<Entry>) {
    /**
     * The fields the chat shows, in the order it shows them. `source` is left out: it tells the
     * model the values are data, and says nothing to the person reading.
     */
    enum class Field(val key: String) {
        App("app"), Window("window"), Page("page"), Url("url"), Element("element"), Label("label"),
        Value("value"), Text("text"), SelectedText("selected_text"), Area("area");

        companion object {
            fun of(key: String): Field? = entries.firstOrNull { it.key == key }
        }
    }

    data class Entry(val field: Field, val value: String)

    fun value(field: Field): String? = entries.firstOrNull { it.field == field }?.value

    /** What was picked, before it is put into words. */
    sealed interface Title {
        /** The words on screen: the selected text, else the first line of the text, else the label; else the element or app. */
        data class Words(val text: String) : Title

        /** A dragged area, named by its size: "640 × 480". */
        data class Area(val size: String) : Title
    }

    /**
     * What was picked: the selected text, else the first line of the text, else the label. A
     * label is what the app tells Accessibility, and for a post or a card it strings every line
     * together, so the words on screen come first. A dragged area has none of them: its size
     * names it, "Area 640 × 480", as on iOS and the web.
     */
    val title: Title
        get() {
            val firstLine = value(Field.Text)?.split("\n")?.map { it.trim() }?.firstOrNull { it.isNotEmpty() }
            (value(Field.SelectedText) ?: firstLine ?: value(Field.Label))?.let { return Title.Words(it) }
            value(Field.Area)?.let { return Title.Area(it.replace("x", " × ")) }
            return Title.Words(value(Field.Element) ?: value(Field.App) ?: "")
        }

    /** Where it was picked: the app, and the site for a web page, "Safari · acme.com". */
    val source: String
        get() {
            val site = value(Field.Url)?.let { runCatching { URI(it).host }.getOrNull() }?.removePrefix("www.")
            return listOfNotNull(value(Field.App), site).filter { it.isNotEmpty() }.joinToString(" · ")
        }

    /**
     * The fields a reader opens. The element's kind is left out: it names how the app built the
     * element, not what the user pointed at. When the label and the text say the same, one
     * holding the other, only the longer one stays.
     */
    val shownEntries: List<Entry>
        get() {
            var dropped: Field? = null
            val label = value(Field.Label)
            val text = value(Field.Text)
            if (label != null && text != null) {
                val (a, b) = collapsed(label) to collapsed(text)
                if (b.contains(a)) dropped = Field.Label else if (a.contains(b)) dropped = Field.Text
            }
            return entries.filter { it.field != Field.Element && it.field != dropped }
        }

    /** A part of a message the guardian sent: their words, or a pick. */
    sealed interface Piece {
        data class Words(val text: String) : Piece
        data class Pick(val pick: ElementPick) : Piece
    }

    companion object {
        /** The name of the picture Point and Chat sends with a pick, which goes in its card. */
        const val PICTURE_NAME = "pick.png"

        // Every line is `key: "value"`, the value a JSON string.
        private val FIELD_LINE = Regex("""^([a-z_]+):\s*(".*")\s*$""")

        private fun collapsed(value: String) = value.split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")

        /** Whether a fence's info string makes it a pick block. */
        fun isFence(language: String?): Boolean = language.orEmpty().trim().split(Regex("\\s+")).firstOrNull() == "element_pick"

        /**
         * The element in the body of an `element_pick` fence, or null when the body does not read
         * as one (the fence then stays code): a line that is not a `key: "value"` field, or no app,
         * element, label or area to name it by. A key the chat does not know is skipped, and so is
         * a repeat of one already read. The last line of a fence still open may be half written,
         * so it waits.
         */
        fun parse(lines: List<String>, closed: Boolean): ElementPick? {
            val complete = if (closed) lines else lines.dropLast(1)
            val read = mutableMapOf<Field, String>()
            for (line in complete) {
                if (line.isBlank()) continue
                val match = FIELD_LINE.find(line) ?: return null
                val value = jsonString(match.groupValues[2]) ?: return null
                val field = Field.of(match.groupValues[1]) ?: continue
                val trimmed = value.trim()
                if (read.containsKey(field) || trimmed.isEmpty()) continue
                read[field] = trimmed
            }
            if (listOf(Field.App, Field.Element, Field.Label, Field.Area).none(read::containsKey)) return null
            return ElementPick(Field.entries.mapNotNull { field -> read[field]?.let { Entry(field, it) } })
        }

        private fun jsonString(raw: String): String? = runCatching {
            (RomeJson.parseToJsonElement(raw) as? JsonPrimitive)?.takeIf { it.isString }?.content
        }.getOrNull()

        /**
         * The text of a message the guardian sent, with each pick block that reads as one taken
         * out as a pick. The words stay plain text, other fences included, and a pick block that
         * does not read stays in them.
         */
        fun pieces(text: String): List<Piece> {
            if (!text.contains("element_pick")) return listOf(Piece.Words(text))
            val pieces = mutableListOf<Piece>()
            val words = mutableListOf<String>()
            fun flushWords() {
                val joined = words.joinToString("\n").trim('\n')
                if (joined.isNotBlank()) pieces.add(Piece.Words(joined))
                words.clear()
            }
            val lines = text.replace("\r\n", "\n").split("\n")
            var next = 0
            while (next < lines.size) {
                val line = lines[next++]
                val trimmed = line.trim()
                if (!isFenceLine(trimmed)) {
                    words.add(line)
                    continue
                }
                // A fence runs to its closing line, or to the end of the text.
                val body = mutableListOf<String>()
                var closing: String? = null
                while (next < lines.size) {
                    val inner = lines[next++]
                    if (isFenceLine(inner.trim())) {
                        closing = inner
                        break
                    }
                    body.add(inner)
                }
                val pick = if (isFence(trimmed.drop(3))) parse(body, closing != null) else null
                if (pick != null) {
                    flushWords()
                    pieces.add(Piece.Pick(pick))
                } else {
                    words.add(line)
                    words.addAll(body)
                    closing?.let(words::add)
                }
            }
            if (pieces.none { it is Piece.Pick }) return listOf(Piece.Words(text))
            flushWords()
            return pieces
        }

        private fun isFenceLine(trimmed: String) = trimmed.startsWith("```") || trimmed.startsWith("~~~")

        /** `pick.png` among a message's files, when the message holds a pick: it goes in the pick's card, not among the photos. */
        fun picture(uploads: List<Upload>, picks: Int): Upload? =
            if (picks > 0) uploads.firstOrNull { it.isImage && it.name == PICTURE_NAME } else null
    }
}
