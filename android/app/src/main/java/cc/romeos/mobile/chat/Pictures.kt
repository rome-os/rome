package cc.romeos.mobile.chat

/**
 * One picture the viewer shows: where its bytes are (`/api/…`, `/projects/…`, an
 * `http(s)` address or a `content://` one on the phone), the address the chat drew
 * it from, which shows while the full one loads, and the name a share gives it.
 */
data class Picture(val link: String, val thumb: String, val name: String)

/** The rules of the picture viewer, as ios/Rome/Features/Chat/Images.swift has them. */
object Pictures {
    /** What the viewer shows of a large still picture until its original is asked for. */
    const val VIEWER_WIDTH = 2048

    /** A copy of `VIEWER_ORIGINAL_MAX_BYTES`: a still original past it shows at `VIEWER_WIDTH` first. */
    const val ORIGINAL_MAX_BYTES = 5L * 1024 * 1024

    /** The largest file a share downloads, as for an output. */
    const val SHARE_LIMIT = 100L * 1024 * 1024

    private val IMAGE = Regex("""!\[((?:[^\]\\]|\\.)*)]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)""")
    private val INLINE_CODE = Regex("`[^`\n]*`")

    /**
     * The Markdown images of a reply, in order, each once: the gallery the viewer pages
     * through. Images in code are text, not pictures.
     */
    fun ofMarkdown(text: String, fallbackName: String): List<Picture> {
        val pictures = mutableListOf<Picture>()
        var fence: String? = null
        for (line in text.lines()) {
            val trimmed = line.trimStart()
            val marker = trimmed.takeWhile { it == '`' || it == '~' }
            if (marker.length >= 3 && marker.all { it == marker[0] }) {
                fence = when {
                    fence == null -> marker
                    marker[0] == fence[0] && marker.length >= fence.length -> null
                    else -> fence
                }
                continue
            }
            if (fence != null) continue
            for (match in IMAGE.findAll(line.replace(INLINE_CODE, ""))) {
                val src = match.groupValues[2].removePrefix("<").removeSuffix(">").trim()
                if (src.isEmpty() || pictures.any { it.link == src }) continue
                val alt = match.groupValues[1].replace("\\", "").trim()
                pictures += Picture(src, src, alt.ifEmpty { fallbackName })
            }
        }
        return pictures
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
