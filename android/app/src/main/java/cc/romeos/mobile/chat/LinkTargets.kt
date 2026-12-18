package cc.romeos.mobile.chat

/**
 * GFM can read <https://…> inside a link as a separate autolink, leaving the label
 * without a destination. Spaces in a bare path can also start a title. Give the
 * parser a single destination in both cases, leaving the message itself untouched.
 */
internal object LinkTargets {
    private val absolute = Regex("""(?:https?://|file:/|mailto:|tel:)""", RegexOption.IGNORE_CASE)
    private val title = Regex(""" (?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)) *$""")

    fun prepare(text: String): String {
        if ("](" !in text) return text
        val result = StringBuilder()
        var copied = 0
        var i = 0
        var label = false
        while (i < text.length) {
            when {
                text[i] == '\\' -> i += 2
                text[i] == '`' || text.startsWith("~~~", i) -> i = afterCode(text, i)
                text[i] == '[' -> {
                    label = true
                    i++
                }
                label && text.startsWith("](", i) -> {
                    label = false
                    val start = i + 2
                    i = start
                    val bracketed = text.getOrNull(start) == '<'
                    val address = if (bracketed) start + 1 else start
                    val url = absolute.matchesAt(text, address)
                    if (!url && (bracketed || text.getOrNull(address) != '/')) continue
                    val end = endOfTarget(text, address, bracketed) ?: continue
                    val path = text.substring(address, end)
                    if (!bracketed && ' ' !in path) continue
                    result.append(text, copied, start)
                    if (url) {
                        result.append(path.replace(" ", "%20").replace("(", "%28").replace(")", "%29"))
                    } else {
                        result.append('<').append(path).append('>')
                    }
                    i = if (bracketed) end + 1 else end
                    copied = i
                }
                else -> i++
            }
        }
        return if (copied == 0) text else result.append(text, copied, text.length).toString()
    }

    private fun endOfTarget(text: String, start: Int, bracketed: Boolean): Int? {
        var depth = 0
        var i = start
        while (i < text.length) {
            val c = text[i]
            when {
                c == '\n' || c == '\r' || c == '<' -> return null
                c == '\\' -> i++
                c == '>' -> return i.takeIf { bracketed && (text.getOrNull(i + 1) == ')' || text.getOrNull(i + 1) == ' ') }
                bracketed -> Unit
                text.startsWith("](", i) -> return null
                c == '(' -> depth++
                c == ')' && depth > 0 -> depth--
                c == ')' -> {
                    var end = title.find(text.substring(start, i))?.let { start + it.range.first } ?: i
                    while (end > start && text[end - 1].isWhitespace()) end--
                    return end
                }
                (c == '"' || c == '\'') && text[i - 1].isWhitespace() -> {
                    i = text.indexOfAny(charArrayOf(c, '\n', '\r'), i + 1)
                    if (i < 0 || text[i] != c) return null
                }
            }
            i++
        }
        return null
    }

    private fun afterCode(text: String, start: Int): Int {
        var end = start + 1
        while (text.getOrNull(end) == text[start]) end++
        val marker = text.substring(start, end)
        if (marker.length >= 3) {
            val prefix = text.substring(text.lastIndexOf('\n', start) + 1, start)
            val next = text.indexOfAny(charArrayOf('`', '\n'), end)
            val inline = marker.first() == '`' && text.getOrNull(next) == '`'
            if (prefix.isBlank() && !inline) {
                // A marker in a line of code cannot close a fence.
                val closing = Regex("""(?m)^ {0,3}${marker.first()}{${marker.length},}[ \t]*\r?$""")
                return closing.find(text, end)?.let { it.range.last + 1 } ?: text.length
            }
        }
        val close = text.indexOf(marker, end)
        return if (close >= 0) close + marker.length else if (marker.length >= 3) text.length else end
    }
}
