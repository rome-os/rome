package cc.romeos.mobile.chat

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** How the phone opens a file a chat links to, by its name. */
enum class FileOpening {
    Markdown, Text, Pdf, Audio, Video, Picture,

    /** Anything else another app opens. */
    View,

    /** Only the share sheet: a page or a drawing would run in a preview. */
    Share,
}

/**
 * A file of the instance a chat links to, read with the session.
 * `link` is its `/api/...` route with its query, percent-encoded; `logicalPath`, a project or
 * memory path (`projects/…`, `memory/…`), which may name a folder: `/<its folder>/resolve` says.
 */
data class LinkedFile(
    val link: String,
    val name: String,
    val logicalPath: String? = null,
    val mimeType: String? = null,
    val fileKind: String? = null,
) {
    val mime: String? = mimeType?.substringBefore(';')?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

    val opening: FileOpening = classify(name.substringAfterLast('.', "").lowercase())

    val streaming: Boolean get() = opening == FileOpening.Video || opening == FileOpening.Audio

    private fun classify(ext: String): FileOpening = when {
        ext in SHARE_ONLY || mime in ACTIVE_TYPES -> FileOpening.Share
        ext == "md" || ext == "markdown" || mime == "text/markdown" -> FileOpening.Markdown
        fileKind == "image" || mime?.startsWith("image/") == true || ext in PICTURES -> FileOpening.Picture
        fileKind == "pdf" || mime == "application/pdf" || ext == "pdf" -> FileOpening.Pdf
        fileKind == "video" || mime?.startsWith("video/") == true || ext in VIDEO -> FileOpening.Video
        fileKind == "audio" || mime?.startsWith("audio/") == true || ext in AUDIO -> FileOpening.Audio
        fileKind == "text" || mime?.startsWith("text/") == true || mime in TEXT_TYPES -> FileOpening.Text
        ext in TEXT || name.lastIndexOf('.') <= 0 -> FileOpening.Text
        else -> FileOpening.View
    }

    companion object {
        private val SHARE_ONLY = setOf("html", "htm", "svg", "xhtml")
        private val ACTIVE_TYPES = setOf("text/html", "application/xhtml+xml", "image/svg+xml")
        private val TEXT_TYPES = setOf("application/json", "application/xml", "application/yaml", "application/toml", "application/sql")

        // Chat links carry no fileKind. Follow packages/api-types/src/file-kinds.ts for their names.
        private val TEXT = setOf(
            "bash", "bat", "c", "cc", "cfg", "cjs", "conf", "cpp", "css", "cs", "cts", "cxx", "csv", "dart",
            "dockerfile", "env", "erl", "ex", "exs", "fish", "go", "gradle", "graphql", "h", "hpp", "ini", "ipynb",
            "java", "js", "json", "jsonl", "jsx", "kt", "kts", "less", "log", "lua", "mdx", "mjs", "mts", "php",
            "pl", "pm", "proto", "ps1", "py", "pyi", "r", "rb", "rs", "sass", "scala", "scss", "sh", "sql",
            "svelte", "swift", "toml", "ts", "tsx", "tsv", "txt", "vue", "xml", "yaml", "yml", "zsh",
        )
        private val VIDEO = setOf("mov", "mp4", "m4v", "ogv", "webm", "mkv", "3gp", "avi")
        private val AUDIO = setOf("aac", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav", "weba", "amr")
        private val PICTURES = setOf("apng", "avif", "gif", "jpeg", "jpg", "png", "webp", "heic", "heif", "bmp")
    }
}

/** Where a link in chat text goes. */
sealed interface ChatLink {
    /** A file of the instance, opened on the phone. */
    data class File(val file: LinkedFile) : ChatLink

    /** A file on the instance's disk that no route serves. */
    data object UnopenableFile : ChatLink

    /** Another page of the instance, by its full address. */
    data class Page(val url: String) : ChatLink

    /** A task chat, by its id: the Concierge's task link (`TaskLinks`). */
    data class Task(val chatId: String) : ChatLink

    /**
     * One of the Rome's apps, full screen. `page` is the link on the instance, for when the app
     * cannot be found; `start`, the app's own page the link names, when it names one past its first.
     */
    data class App(val id: String, val page: String?, val start: String? = null) : ChatLink

    /** Settings › Connections, the app's own page: the list, or the page of what `name`, a kind or an account by its id, stands for. */
    data class Connections(val name: String? = null) : ChatLink

    /** Another site, `mailto:` and the like: as the system opens it. */
    data object Other : ChatLink
}

/**
 * The link to a task chat in the Concierge's text, a plain Markdown link:
 * `[name](#rome-task=CHAT_ID)` (docs/domains/chats.md#task-link), as the iOS app reads it (`TaskLink`).
 */
object TaskLinks {
    /** The start of the href of a link to a task chat, followed by its id. */
    const val PREFIX = "#rome-task="

    /** The task chat a link names, or null for any other href and for an id that does not decode, which then reads as the plain link it is. */
    fun chatId(href: String?): String? = LinkId.read(href, PREFIX)

    /** The href of a link to a task chat: its id percent-encoded as UTF-8 after [PREFIX], as iOS's `TaskLink.url` writes it. */
    fun href(chatId: String): String = PREFIX + LinkId.encode(chatId)

    /** The task chats a Markdown text links to. */
    fun ids(text: String): Set<String> {
        if (PREFIX !in text) return emptySet()
        val found = mutableSetOf<String>()
        var at = text.indexOf(PREFIX)
        while (at >= 0) {
            var end = at
            while (end < text.length && text[end] != ')' && text[end] != ' ' && text[end] != '\n') end++
            chatId(text.substring(at, end))?.let(found::add)
            at = text.indexOf(PREFIX, end)
        }
        return found
    }
}

/** The id after the prefix of a link's href, as [TaskLinks] and [DeviceLinks] write it: percent-encoded as UTF-8. */
internal object LinkId {
    /** The id in an href that starts with `prefix`, or null for any other href and for an id that does not decode. */
    fun read(href: String?, prefix: String): String? {
        if (href == null || !href.startsWith(prefix)) return null
        return strictDecode(href.substring(prefix.length))?.takeIf { it.isNotEmpty() }
    }

    fun encode(id: String): String = buildString {
        for (byte in id.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xFF
            if (c.toChar().let { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "-._~" }) append(c.toChar()) else append("%%%02X".format(c))
        }
    }

    /** Percent-decodes as UTF-8; null for a malformed escape or bytes that are no UTF-8. A `+` stays a `+`. */
    private fun strictDecode(value: String): String? {
        if ('%' !in value) return value
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < value.length) {
            val c = value[i]
            if (c == '%') {
                val hex = value.substring(i + 1, minOf(i + 3, value.length)).takeIf { it.length == 2 }?.toIntOrNull(16) ?: return null
                out.write(hex)
                i += 3
            } else {
                out.write(c.toString().toByteArray(Charsets.UTF_8))
                i += 1
            }
        }
        return try {
            Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(out.toByteArray())).toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            null
        }
    }
}

object ChatLinks {
    /** What a file written as an image plays as, by its extension: `Video` or `Audio`, or null for a picture. */
    fun media(address: String): FileOpening? {
        val link = address.removeSurrounding("<", ">")
        val name = decode(link.substringBefore('#').substringBefore('?')).substringAfterLast('/')
        return LinkedFile(link, name).takeIf { it.streaming }?.opening
    }

    /** Only server files can be opened from a bubble. A picked file can still have a local URI. */
    fun attachment(upload: Upload): LinkedFile? {
        if (!upload.link.startsWith("/api/assets/") && !upload.link.startsWith("/projects/")) return null
        val file = (classify(upload.link, null) as? ChatLink.File)?.file ?: return null
        // Keep the original name instead of the asset id, without changing the stored file type.
        val name = upload.name
        if (name.isBlank() || name == "." || name == ".." || '/' in name || '\\' in name) return file
        if (name.encodeToByteArray().size > 255) return file
        if (!name.substringAfterLast('.', "").equals(file.name.substringAfterLast('.', ""), ignoreCase = true)) return file
        return file.copy(name = name)
    }

    /**
     * Classifies a link a reply wrote, as the iOS app does (`AppLinks.chatLink`). A relative
     * link, as Markdown gives `/projects/…`, is on the instance, as is a full one to its origin.
     * `/projects/…` and `/memory/…` files and `/api/assets/<file>` are files to download. A path
     * on the instance's disk, absolute or `file://`, is the project or memory file it names, else
     * a file the phone cannot open. `/settings/connections`, with one name after it or none, is
     * the app's own page.
     */
    fun classify(destination: String, origin: String?): ChatLink {
        // The Markdown renderer keeps the angle brackets in [name](<path>).
        val link = destination.removeSurrounding("<", ">")
        // The Concierge's link to a task chat is no page: the task chat opens.
        TaskLinks.chatId(link)?.let { return ChatLink.Task(it) }
        val home = origin?.toHttpUrlOrNull()
        val scheme = Regex("^([A-Za-z][A-Za-z0-9+.-]*):").find(link)?.groupValues?.get(1)?.lowercase()
        val path: String
        val page: String?
        val encoded: String
        val tail: String
        when (scheme) {
            null -> {
                if (!link.startsWith("/") || link.startsWith("//")) return ChatLink.Other
                encoded = link.substringBefore('#').substringBefore('?')
                tail = link.substring(encoded.length)
                path = decode(encoded)
                page = origin?.takeIf { home != null }?.trimEnd('/')?.plus(link)
            }
            "http", "https" -> {
                val url = link.toHttpUrlOrNull() ?: return ChatLink.Other
                if (home == null || url.scheme != home.scheme || url.host != home.host || url.port != home.port) return ChatLink.Other
                encoded = url.encodedPath
                tail = (url.encodedQuery?.let { "?$it" } ?: "") + (url.encodedFragment?.let { "#$it" } ?: "")
                path = decode(encoded)
                page = link
            }
            "file" -> {
                // `file:///home/…`, `file://host/home/…` or `file:/home/…`.
                val rest = link.substring(5).substringBefore('#').substringBefore('?')
                val local = if (rest.startsWith("//")) rest.substring(2).let { it.substring(it.indexOf('/').coerceAtLeast(0)) } else rest
                return diskFile(decode(local))?.let(ChatLink::File) ?: ChatLink.UnopenableFile
            }
            else -> return ChatLink.Other
        }
        app(encoded)?.let { (id, rest) ->
            val start = if (rest.isEmpty() || origin == null || home == null) null else cc.romeos.mobile.apps.AppLinks.startUrl(origin, id, rest + tail)
            return ChatLink.App(id, page, start)
        }
        connections(encoded)?.let { return it }
        (routeFile(path) ?: diskFile(path))?.let { return ChatLink.File(it) }
        val first = path.split('/').getOrNull(1)
        if (first in DISK_ROOTS) return ChatLink.UnopenableFile
        return page?.let(ChatLink::Page) ?: ChatLink.Other
    }

    /**
     * The app a path on the instance opens, `/apps/<id>` or `/full/apps/<id>`, and the rest of
     * the path after its id, percent-encoded: a page of the app. `path` is percent-encoded.
     */
    private fun app(path: String): Pair<String, String>? {
        val parts = path.trimEnd('/').split('/').drop(1)
        val at = when {
            parts.size >= 2 && parts[0] == "apps" -> 1
            parts.size >= 3 && parts[0] == "full" && parts[1] == "apps" -> 2
            else -> return null
        }
        val id = decode(parts[at]).takeIf { it.isNotEmpty() } ?: return null
        return id to parts.drop(at + 1).joinToString("/")
    }

    /**
     * What a path under Settings › Connections names; null when it is none. App keys are not a
     * connection: only the web has them. `path` is percent-encoded.
     */
    private fun connections(path: String): ChatLink.Connections? {
        val parts = path.trimEnd('/').split('/').drop(1).map(::decode)
        if (parts.size !in 2..3 || parts[0] != "settings" || parts[1] != "connections") return null
        val name = parts.getOrNull(2)
        return if (name == "app-keys") null else ChatLink.Connections(name)
    }

    /** The first folder of a path that is on a disk, never a page of the dashboard. */
    private val DISK_ROOTS = setOf("Users", "home", "root", "tmp", "private", "var", "opt", "mnt", "srv", "Volumes", "workspace", "etc", "usr")

    /** A file a route of the instance serves; `path` is percent-decoded. */
    private fun routeFile(path: String): LinkedFile? {
        for (folder in listOf("projects", "memory")) {
            if (!path.startsWith("/$folder/")) continue
            val logical = path.trim('/')
            if (logical.length <= folder.length + 1) return null
            // The asset route answers ranges and any file type, inline.
            return LinkedFile("/api/$folder/asset?path=" + strict(logical), logical.substringAfterLast('/'), logical)
        }
        if (path.startsWith("/api/assets/")) {
            val name = path.removePrefix("/api/assets/")
            if ('/' in name || !Regex("\\.[A-Za-z0-9]{1,8}$").containsMatchIn(name)) return null
            return LinkedFile("/api/assets/" + strict(name), name)
        }
        return null
    }

    /** The project or memory path a path on the instance's disk names: one in `.rome/<profile>/projects|memory/`. */
    private fun diskFile(path: String): LinkedFile? {
        val parts = path.split('/').filter { it.isNotEmpty() }
        val rome = parts.indexOf(".rome")
        if (rome < 0 || rome + 3 >= parts.size || parts[rome + 2] !in setOf("projects", "memory")) return null
        return routeFile("/" + parts.drop(rome + 2).joinToString("/"))
    }

    /** Percent-encodes all but the unreserved characters and `/`: a `+` would reach the server as a space. */
    fun strict(value: String): String = buildString {
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xff
            if (c.toChar().let { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it in "-._~/" }) {
                append(c.toChar())
            } else {
                append('%').append("0123456789ABCDEF"[c shr 4]).append("0123456789ABCDEF"[c and 0xf])
            }
        }
    }

    /** Percent-decodes a path as UTF-8; a `+` stays a `+`. A malformed escape stays as it is. */
    fun decode(value: String): String {
        if ('%' !in value) return value
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < value.length) {
            val c = value[i]
            val hex = if (c == '%' && i + 2 < value.length) value.substring(i + 1, i + 3).toIntOrNull(16) else null
            if (hex != null) {
                out.write(hex)
                i += 3
            } else {
                // Keep surrogate pairs together when a path mixes Unicode and percent escapes.
                val end = value.indexOf('%', i + 1).takeIf { it >= 0 } ?: value.length
                out.write(value.substring(i, end).toByteArray(Charsets.UTF_8))
                i = end
            }
        }
        return out.toString(Charsets.UTF_8.name())
    }
}
