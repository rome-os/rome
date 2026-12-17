package cc.romeos.mobile.chat

import java.security.MessageDigest

/**
 * The rules of a reply's Mermaid diagrams, as ios/Rome/Markdown/MarkdownDiagram.swift has them:
 * a closed ```` ```mermaid ```` fence is drawn once, as a picture kept in the app's cache.
 */
object Diagrams {
    /**
     * What a drawing depends on besides its source and colors: the renderer in
     * assets/diagrams. A new Pele draws every diagram again.
     */
    const val RENDERER = "pele-1.8.0"

    /** The size of a diagram's text, in its own pixels: a step under the message's 16, as iOS draws it. */
    const val FONT_SIZE = 14

    /** The most canvas pixels a drawing takes for each of its own: twice the screen's, so the viewer can zoom in. */
    const val ZOOM = 2f

    /** The longest side of a drawing, in pixels, and its most pixels in all (16 MB as ARGB). */
    const val MAX_SIDE = 4096
    const val MAX_PIXELS = 4_000_000

    /** How many drawings the cache keeps; the oldest go first. */
    const val KEEP = 64

    /** The tallest a diagram shows in a reply, in dp; a taller one shrinks to it, and opens full size. */
    const val MAX_HEIGHT = 1_000f

    /** How many times drawing one diagram may take the drawing page down before it stays code. */
    const val CRASH_LIMIT = 2

    /** Whether a picture of `width` by `height` pixels is within [MAX_SIDE] and [MAX_PIXELS]. */
    fun fits(width: Int, height: Int): Boolean =
        width in 1..MAX_SIDE && height in 1..MAX_SIDE && width.toLong() * height <= MAX_PIXELS

    /**
     * The size a diagram of `width` by `height` shows at in a reply `available` wide, as width
     * to height: its own size, a wider one scaled down to the width, and a taller one than
     * `maxHeight` scaled down to that. All in one unit; nothing for a size that is not one.
     */
    fun shown(width: Float, height: Float, available: Float, maxHeight: Float = MAX_HEIGHT): Pair<Float, Float> {
        if (!(width > 0f && height > 0f && available > 0f)) return 0f to 0f
        val scale = minOf(1f, available / width, maxHeight / height)
        return width * scale to height * scale
    }

    /**
     * The source of a fence that draws as a diagram: one whose info string's first word is
     * `mermaid`, in any case, and that is closed. A fence still being written stays code, so
     * a diagram that streams in is drawn once, when it closes. Null for any other fence.
     */
    fun source(info: String, body: String, closed: Boolean): String? {
        val word = info.trim().split(Regex("""\s+""")).firstOrNull()?.lowercase()
        if (!closed || word != "mermaid" || body.isBlank()) return null
        return body
    }

    /** The name a drawing of `source` in `theme` is kept under. */
    fun key(source: String, theme: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest("$RENDERER\n$FONT_SIZE\n$theme\n$source".toByteArray())
        return digest.take(16).joinToString("") { "%02x".format(it) }
    }

    /** The file a drawing is kept in, which carries the diagram's own size in SVG pixels. */
    fun fileName(key: String, width: Int, height: Int): String = "$key-${width}x$height.png"

    /** The key and size `fileName` wrote into a file's name; null for any other file. */
    fun parseFileName(name: String): Triple<String, Int, Int>? {
        val match = FILE.matchEntire(name) ?: return null
        val width = match.groupValues[2].toIntOrNull() ?: return null
        val height = match.groupValues[3].toIntOrNull() ?: return null
        if (width <= 0 || height <= 0) return null
        return Triple(match.groupValues[1], width, height)
    }

    private val FILE = Regex("""([0-9a-f]{32})-(\d+)x(\d+)\.png""")

    /**
     * The `--pele-*` declarations of a palette, in Pele's slots: `colors` maps a slot
     * (`bg`, `fg`, …) to an `#rrggbb` color. As the web, the palette goes on the SVG itself.
     */
    fun theme(colors: Map<String, String>): String =
        colors.entries.joinToString(";") { (slot, color) -> "--pele-$slot:$color" }

    /** `argb` as `#rrggbb`, or `rgba(…)` when it is not opaque. */
    fun css(argb: Int): String {
        val alpha = (argb ushr 24) and 0xFF
        val red = (argb shr 16) and 0xFF
        val green = (argb shr 8) and 0xFF
        val blue = argb and 0xFF
        return if (alpha == 0xFF) {
            "#%02x%02x%02x".format(red, green, blue)
        } else {
            "rgba($red,$green,$blue,${"%.3f".format(java.util.Locale.ROOT, alpha / 255f)})"
        }
    }
}
