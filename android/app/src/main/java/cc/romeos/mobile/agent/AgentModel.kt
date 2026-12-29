package cc.romeos.mobile.agent

import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.chat.Picture
import cc.romeos.mobile.chat.Pictures
import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.TaskGroup
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/** The Agent page's tabs. */
enum class AgentTab { Tasks, Outputs }

/**
 * The line under the Concierge's name while it does something in a chat (`ConciergeActivity`
 * on the wire). `busy` animates the mascot. Idle, or a kind this version does not know,
 * shows no line.
 */
sealed interface ActivityLine {
    val busy: Boolean

    /** One of Rome's own lines, by its key: `needsYou`, `working` or a tool's name. */
    data class Known(val key: String, override val busy: Boolean) : ActivityLine
    /** The task it runs, with how many more run beside it. */
    data class Tasks(val title: String, val more: Int) : ActivityLine {
        override val busy get() = true
    }

    companion object {
        /** The tools the Concierge names while it uses them. An unknown one reads as working. */
        val TOOLS = setOf(
            "startingTask", "messagingTask", "readingChat", "stoppingTask", "updatingTasks",
            "startingTopic", "checkingFollows", "searchingWeb", "readingPage", "tidyingUp",
        )

        fun of(activity: JsonObject?): ActivityLine? {
            fun s(key: String) = (activity?.get(key) as? JsonPrimitive)?.contentOrNull
            return when (s("kind")) {
                "needsYou" -> Known("needsYou", busy = false)
                "working" -> Known("working", busy = true)
                "tool" -> Known(s("tool")?.takeIf { it in TOOLS } ?: "working", busy = true)
                "tasks" -> s("title")?.let { Tasks(it, (activity?.get("more") as? JsonPrimitive)?.doubleOrNull?.toInt() ?: 0) }
                else -> null
            }
        }
    }
}

/** The task list's groups, in the order the panel shows them. */
object TaskGroups {
    val ORDER = listOf("needs_you", "active", "later", "scheduled", "ended")

    fun ordered(groups: List<TaskGroup>): List<TaskGroup> =
        groups.filter { it.key in ORDER && it.items.isNotEmpty() }.sortedBy { ORDER.indexOf(it.key) }

    /** The header's Tasks button shows a dot while anything waits on the guardian. */
    fun needsYou(groups: List<TaskGroup>): Boolean = groups.any { it.key == "needs_you" && it.items.isNotEmpty() }
}

/** What kind of file an output is, for its icon and its line. */
enum class OutputType { Document, Spreadsheet, Page, Picture, Audio, Video, Code, File;

    val media: Boolean get() = this == Picture || this == Audio || this == Video

    companion object {
        private val CODE = setOf(
            "js", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "cs", "php",
            "sh", "json", "yaml", "yml", "toml", "xml", "sql", "css", "scss",
        )

        /** By the server's file kind, else the name's extension; checked in the same order iOS checks it. */
        fun of(output: ChatOutput): OutputType = of(output.name, output.fileKind ?: output.mimeType?.substringBefore('/'))

        fun of(name: String, kind: String?): OutputType {
            val ext = name.substringAfterLast('.', "").lowercase()
            return when {
                kind == "pdf" || kind == "docx" -> Document
                ext in setOf("md", "markdown", "txt", "pdf", "docx", "doc", "pptx", "ppt") -> Document
                ext in setOf("csv", "tsv", "xlsx", "xls") -> Spreadsheet
                ext in setOf("html", "htm") -> Page
                kind == "image" -> Picture
                kind == "audio" -> Audio
                kind == "video" -> Video
                ext in CODE -> Code
                else -> File
            }
        }
    }
}

/** What a task list row is called. */
object TaskRows {
    /** A follow is named by what it follows, or by its service when that has no name. */
    fun title(row: cc.romeos.mobile.net.TaskRow): String = when (row) {
        is cc.romeos.mobile.net.TaskRow.Task -> row.task.title
        is cc.romeos.mobile.net.TaskRow.Check -> row.check.name
        is cc.romeos.mobile.net.TaskRow.Follow -> row.target.ifEmpty { row.label }
        is cc.romeos.mobile.net.TaskRow.Routine -> row.name
    }
}

/** What an output's menu does with its file's share link. docs/domains/chats.md#share-link */
enum class OutputShareAction { Share, CopyLink, Update, Stop }

object Outputs {
    /** Whether the instance shares files at all: then every row keeps its ⋮'s place. */
    fun sharesFiles(output: ChatOutput): Boolean = output.shareable != null

    /**
     * The share link entries of an output's menu, as the web's `shareActions` gives them: Share
     * while the file has no link; once it has one, Copy share link, Share latest version while the
     * file differs from the link's copy, and Stop sharing. A file that moved or went keeps Copy
     * share link and Stop sharing.
     */
    fun shareActions(output: ChatOutput): List<OutputShareAction> {
        val open = output.shareable == true && !output.missing
        val share = output.share ?: return if (open) listOf(OutputShareAction.Share) else emptyList()
        return if (share.stale && open) {
            listOf(OutputShareAction.CopyLink, OutputShareAction.Update, OutputShareAction.Stop)
        } else {
            listOf(OutputShareAction.CopyLink, OutputShareAction.Stop)
        }
    }

    /** A thumbnail's width in a row: one the server makes (160, 320, 900 or 2048). */
    const val THUMB_WIDTH = 160

    /**
     * Where an output's thumbnail loads from: its `/api/...` link on the instance, with the
     * width the server needs added to whatever query it already has; null for any other link.
     */
    fun thumbnailAddress(origin: String, url: String, width: Int = THUMB_WIDTH): String? {
        if (!url.startsWith("/api/") || url.startsWith("//")) return null
        return origin.trimEnd('/') + url + (if ('?' in url) "&" else "?") + "w=$width"
    }

    /** Past this many outputs, the tab offers All, Files and Media. */
    const val FILTER_FROM = 10

    /** An output's name as a title: dashes and underscores read as spaces, first letter up, extension kept. */
    fun title(name: String): String {
        val dot = name.lastIndexOf('.')
        val (base, ext) = if (dot > 0) name.substring(0, dot) to name.substring(dot) else name to ""
        val spaced = base.replace('-', ' ').replace('_', ' ').trim()
        return spaced.replaceFirstChar { it.uppercaseChar() } + ext
    }

    fun linkedFile(output: ChatOutput): LinkedFile? {
        val link = output.contentUrl?.takeIf { it.startsWith("/api/") && !output.missing } ?: return null
        return LinkedFile(link, output.name, mimeType = output.mimeType, fileKind = output.fileKind)
    }

    /**
     * A picture the picture viewer shows on Android `sdk`; an SVG, one that moved or went, or
     * one this phone cannot draw is not one, and opens as any other file does.
     */
    fun isPicture(output: ChatOutput, sdk: Int): Boolean =
        linkedFile(output)?.let { it.opening == FileOpening.Picture && Pictures.drawable(it.mime, it.name, sdk) } == true

    /**
     * The picture viewer's pages for `output`: the pictures of `rows`, the list as it shows
     * them (its order, its filter), and the page of `output`; null when `output` is not one
     * of them. Each page loads its own original and shows its row's thumbnail meanwhile:
     * the viewer does not yet ask for the smaller copy the instance makes of an output's picture.
     * Each page shows its file's name at the top, as `title` writes it for a file's sheet.
     * A written file can change at its address, so each opening reads it anew (`Picture.session`).
     */
    fun gallery(output: ChatOutput, rows: List<ChatOutput>, origin: String?, sdk: Int): Pair<List<Picture>, Int>? {
        val pictures = rows.filter { isPicture(it, sdk) }
        val start = pictures.indexOfFirst { it.id == output.id }
        if (start < 0) return null
        val session = java.util.UUID.randomUUID().toString()
        // A picture always has its file: `isPicture` says so.
        return pictures.mapNotNull { picture ->
            val link = picture.contentUrl ?: return@mapNotNull null
            val thumb = origin?.let { base -> picture.thumbnailUrl?.let { thumbnailAddress(base, it) } }
                ?: Pictures.address(link, origin, null)
            Picture(link, thumb, picture.name, session = session, title = title(picture.name))
        } to start
    }
}
