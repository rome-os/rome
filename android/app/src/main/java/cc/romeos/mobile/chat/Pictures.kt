package cc.romeos.mobile.chat

import cc.romeos.mobile.net.OutgoingFile

/**
 * One picture the viewer shows: where its bytes are (`/api/…`, `/projects/…`, an
 * `http(s)` address, or a `content://` or `file://` one on the phone), the address the
 * chat drew it from, which shows while the full one loads, and the name a share gives it.
 * `onFill`: drawn on the code block's fill, as a diagram is, which the viewer keeps
 * instead of black.
 */
data class Picture(
    val link: String,
    val thumb: String,
    val name: String,
    val onFill: Boolean = false,
    /** Only a local send supplies the original. Never derive a file to share from message text. */
    val picked: OutgoingFile? = null,
    /**
     * Set for a file that can change at its address, such as an output: the viewer draws it
     * from bytes read anew for each opening, never from what an earlier opening cached.
     */
    val session: String? = null,
    /**
     * The name the viewer shows at its top, as a file's sheet does, set for a file such as
     * an output. A message's pictures have none, so the chat's viewer shows no name.
     */
    val title: String? = null,
)

/** How a `pictures` fence lays its pictures out: two columns of 4:3 tiles, or rows with a 3:4 picture beside its text. */
enum class PictureLayout { Grid, List }

/** One picture of a `pictures` fence: its address, its title (the alt text) and the note after it on its line. */
data class PictureItem(val link: String, val title: String, val note: String)

/** The pictures of a `pictures` fence, in order. */
data class PictureSet(val layout: PictureLayout, val items: List<PictureItem>)

/** The rules of the picture viewer, as ios/Rome/Features/Chat/Images.swift has them. */
object Pictures {
    /** What the viewer shows of a large still picture until its original is asked for. */
    const val VIEWER_WIDTH = 2048

    /** A copy of `VIEWER_ORIGINAL_MAX_BYTES`: a still original past it shows at `VIEWER_WIDTH` first. */
    const val ORIGINAL_MAX_BYTES = 5L * 1024 * 1024

    /** The largest file a share downloads, as for an output. */
    const val SHARE_LIMIT = 100L * 1024 * 1024

    /**
     * The widths the instance makes a picture's thumbnail at with `?w=`, as
     * `IMAGE_THUMBNAIL_WIDTHS` in packages/api-types/src/image-thumbnails.ts lists them:
     * a picture in a reply, a set's tile and one photo of the guardian's own load at
     * `CHAT_WIDTH`; one of several photos at `SMALL_TILE_WIDTH`.
     */
    const val CHAT_WIDTH = 900
    const val SMALL_TILE_WIDTH = 320

    /** The tallest a picture in a reply shows, in dp; a taller one is cropped. */
    const val REPLY_MAX_HEIGHT = 240f

    private val IMAGE = Regex("""!\[((?:[^\]\\]|\\.)*)]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)""")
    private val INLINE_CODE = Regex("`[^`\n]*`")

    /**
     * The Markdown images of a reply, in order, each once: the gallery the viewer pages
     * through. Images in code are text, not pictures, and the viewer has no page for a video
     * or audio file written as an image.
     */
    fun ofMarkdown(text: String, fallbackName: String): List<Picture> {
        val pictures = mutableListOf<Picture>()
        fun add(src: String, alt: String) {
            if (src.isEmpty() || pictures.any { it.link == src } || ChatLinks.media(src) != null) return
            pictures += Picture(src, src, alt.ifEmpty { fallbackName })
        }
        var fence: String? = null
        var pictureFence = false
        for (line in text.lines()) {
            val trimmed = line.trimStart()
            val marker = trimmed.takeWhile { it == '`' || it == '~' }
            if (marker.length >= 3 && marker.all { it == marker[0] }) {
                if (fence == null) pictureFence = layoutOf(trimmed.removePrefix(marker)) != null
                fence = when {
                    fence == null -> marker
                    marker[0] == fence[0] && marker.length >= fence.length -> null
                    else -> fence
                }
                continue
            }
            if (fence != null) {
                // A `pictures` fence's lines are pictures; any other fence is code.
                if (pictureFence) pictureLine(line)?.let { add(it.link, it.title) }
                continue
            }
            for (match in IMAGE.findAll(line.replace(INLINE_CODE, ""))) {
                val src = match.groupValues[2].removePrefix("<").removeSuffix(">").trim()
                add(src, match.groupValues[1].replace("\\", "").trim())
            }
        }
        return pictures
    }

    /** One line of a `pictures` fence: a Markdown image, then its note. The grammar of the web's `PICTURE_LINE` and iOS's parser. */
    private val PICTURE_LINE = Regex("""^\s*!\[((?:[^\]\\]|\\.)*)]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)(.*)$""")
    private val LABEL_ESCAPE = Regex("""\\([!-/:-@\[-`{-~])""")

    /**
     * The layout a fence's info string asks for, or null for a fence that is not a
     * `pictures` one: `pictures list` is a list, a bare `pictures` or any other word a grid.
     */
    fun layoutOf(info: String): PictureLayout? {
        val words = info.trim().split(Regex("""\s+"""))
        if (words.firstOrNull() != "pictures") return null
        return if (words.getOrNull(1) == "list") PictureLayout.List else PictureLayout.Grid
    }

    /**
     * The pictures in the body of a `pictures` fence, one per line, or null when no line
     * holds one (the fence then stays a code block). A line that is not a Markdown image,
     * or whose address is not https or the instance's own, is skipped.
     */
    fun pictureSet(info: String, body: String, origin: String?): PictureSet? {
        val layout = layoutOf(info) ?: return null
        val items = body.lines().mapNotNull(::pictureLine).filter { isPictureSource(it.link, origin) }
        return if (items.isEmpty()) null else PictureSet(layout, items)
    }

    private fun pictureLine(line: String): PictureItem? {
        val match = PICTURE_LINE.find(line) ?: return null
        val title = match.groupValues[1].replace(LABEL_ESCAPE, "$1").trim()
        return PictureItem(match.groupValues[2], title, match.groupValues[3].trim())
    }

    /** What a set's tile may load: an https picture, or one of the instance's own. */
    private fun isPictureSource(link: String, origin: String?): Boolean =
        link.startsWith("https://") || link.startsWith("/api/") || link.startsWith("/projects/") || isInstance(link, origin)

    /** The host an outside picture names on its corner, without a leading `www.`; null for the instance's own. */
    fun hostLabel(link: String, origin: String?): String? {
        if (!link.startsWith("https://") || isInstance(link, origin)) return null
        val host = runCatching { java.net.URI(link).host }.getOrNull() ?: return null
        return host.removePrefix("www.").ifEmpty { null }
    }

    /**
     * The size a picture of `pixelWidth` by `pixelHeight` shows at in a reply `width` wide, as
     * width to height: as wide as the reply, or its own width (a pixel to a dp, as on the web)
     * when smaller, and at its own shape up to `max` tall; a taller one is cropped to it, as on
     * iOS. The caller gives all of them in one unit. Null while its size is unknown.
     */
    fun replySize(width: Float, pixelWidth: Float, pixelHeight: Float, max: Float): Pair<Float, Float>? {
        if (pixelWidth <= 0f || pixelHeight <= 0f) return null
        val shown = minOf(width, pixelWidth)
        return shown to minOf(max, shown * pixelHeight / pixelWidth)
    }

    /**
     * The size a photo of `pixelWidth` by `pixelHeight` takes in a box `boxWidth` by
     * `boxHeight` at its own shape. A smaller one keeps its size, a pixel to a dp, as on
     * iOS and the web.
     */
    fun fitted(pixelWidth: Float, pixelHeight: Float, boxWidth: Float, boxHeight: Float): Pair<Float, Float> {
        if (pixelWidth <= 0f || pixelHeight <= 0f) return boxWidth to boxHeight
        val scale = minOf(1f, boxWidth / pixelWidth, boxHeight / pixelHeight)
        return pixelWidth * scale to pixelHeight * scale
    }

    /** Where the viewer opens: the page of `link`, else the first. */
    fun start(gallery: List<Picture>, link: String): Int = gallery.indexOfFirst { it.link == link }.coerceAtLeast(0)

    /**
     * Where a picture's bytes come from, at `width` (a thumbnail the server makes) or
     * as its original for null: the instance's `/api/assets/…`, the projects asset
     * route for an older `/projects/…` link, or the address itself.
     */
    fun address(link: String, origin: String?, width: Int?): String {
        val base = origin?.trimEnd('/') ?: return link
        val absolute = when {
            link.startsWith("/api/") -> "$base$link"
            link.startsWith("/projects/") -> "$base/api/projects/asset?path=${encode(link.removePrefix("/"))}"
            else -> link
        }
        return if (width == null) absolute else sized(absolute, base, width)
    }

    /**
     * An address of the instance's that the server shrinks (`/api/assets/…`, the
     * projects and memory asset routes) with `w=width`; any other keeps its query.
     */
    fun sized(url: String, origin: String, width: Int): String {
        val base = origin.trimEnd('/')
        if (!url.startsWith("$base/api/")) return url
        val path = url.removePrefix(base).substringBefore('?')
        val query = url.substringAfter('?', "")
        if (query.split('&').any { it.startsWith("w=") }) return url
        return when {
            path.startsWith("/api/assets/") && query.isEmpty() -> "$url?w=$width"
            (path == "/api/projects/asset" || path == "/api/memory/asset") && query.isNotEmpty() -> "$url&w=$width"
            else -> url
        }
    }

    /**
     * Whether `url` itself serves the viewer a smaller copy: the asset routes do. A file's
     * own route, such as an output's content, does not, so a page shows its original
     * whatever its size (the instance's 2048 px copy of an output picture is left for later).
     */
    fun makesCopies(url: String, origin: String?): Boolean =
        origin != null && isInstance(url, origin) && sized(url, origin, VIEWER_WIDTH) != url

    /** A picture of the open Rome's own, which answers HEAD with its size and signs in with the session. */
    fun isInstance(url: String, origin: String?): Boolean {
        val base = origin?.trimEnd('/') ?: return false
        return url.startsWith("$base/")
    }

    /** A still original past `ORIGINAL_MAX_BYTES`: the viewer shows its `VIEWER_WIDTH` copy first. Moving pictures always show whole. */
    fun isLarge(size: Long?, type: String?): Boolean {
        val moves = type == "image/gif" || type == "image/webp"
        return !moves && (size ?: 0) > ORIGINAL_MAX_BYTES
    }

    /**
     * Whether the picture viewer can draw a picture of `type`, else of `name`'s extension, on
     * Android `sdk`: AVIF from Android 12, the other kinds Rome previews on every version the
     * app runs on. One it cannot draw opens as any other file does.
     */
    fun drawable(type: String?, name: String, sdk: Int): Boolean {
        val kind = type?.takeIf { it.startsWith("image/") }
            ?: DRAWN_EXTENSIONS[name.substringAfterLast('.', "").lowercase()]
            ?: return false
        return kind in DRAWN || (kind == "image/avif" && sdk >= 31)
    }

    private val DRAWN = setOf("image/jpeg", "image/jpg", "image/png", "image/apng", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif")
    private val DRAWN_EXTENSIONS = mapOf(
        "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "apng" to "image/apng",
        "gif" to "image/gif", "webp" to "image/webp", "bmp" to "image/bmp",
        "heic" to "image/heic", "heif" to "image/heif", "avif" to "image/avif",
    )

    /** `bytes` in MB, to one decimal place. */
    fun megabytes(bytes: Long): String = String.format(java.util.Locale.ROOT, "%.1f", bytes / (1024.0 * 1024.0))

    /**
     * The name a shared picture goes out with: its own name without what a file name
     * cannot hold, and the extension of what it is (`type`), else of its name, else jpg.
     */
    fun fileName(name: String, type: String?): String {
        val stem = name.substringBeforeLast('.').ifEmpty { name }
            .replace(Regex("""[/\\:]"""), " ").trim().take(80).ifEmpty { "Image" }
        val own = name.substringAfterLast('.', "").lowercase().takeIf { it in EXTENSIONS.values }
        val ext = type?.substringBefore(';')?.trim()?.lowercase()?.let(EXTENSIONS::get) ?: own ?: "jpg"
        return "$stem.$ext"
    }

    private val EXTENSIONS = mapOf(
        "image/jpeg" to "jpg",
        "image/png" to "png",
        "image/gif" to "gif",
        "image/webp" to "webp",
        "image/heic" to "heic",
        "image/heif" to "heif",
        "image/avif" to "avif",
        "image/bmp" to "bmp",
        "image/svg+xml" to "svg",
    )

    private fun encode(value: String): String =
        java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}
