package cc.romeos.mobile.chat

import androidx.annotation.StringRes
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cc.romeos.mobile.R
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatShareFile
import cc.romeos.mobile.net.ChatShareLink
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * A read-only public link of a chat's picked turns, and the files that go with it, as iOS's
 * `ChatShareFlow` makes it. Every link is listed in Settings (`SharedLinksStore`).
 * docs/domains/chats.md#share-link
 */
@Stable
class ShareLink(private val chatId: String, private val api: InstanceApi, private val scope: CoroutineScope) {
    /** The files the picked turns link to. The list before stays while the next one loads. */
    var files by mutableStateOf<List<ChatShareFile>>(emptyList())
        private set

    /** The files are on their way: a link made now could carry one the guardian has not seen listed. */
    var listing by mutableStateOf(false)
        private set
    var filesFailed by mutableStateOf(false)
        private set

    /** The Files sheet is up. */
    var showingFiles by mutableStateOf(false)
    var creating by mutableStateOf(false)
        private set

    /** Why the last link was not made. */
    var error by mutableStateOf<Int?>(null)
        private set

    /** The link made, until the screen takes it for the system share sheet. New picks revoke one not taken. */
    var made by mutableStateOf<ChatShareLink?>(null)

    /** The files the guardian took off, by id. Every other one goes along. */
    private var leftOut by mutableStateOf<Set<String>>(emptySet())
    private var turns: List<String> = emptyList()

    /** Goes up with every change to the picks: a link made for earlier ones is revoked unseen. */
    private var round = 0
    private var reading: Job? = null

    /** The files the link carries, in the order the messages name them. */
    val included: List<ChatShareFile> get() = files.filter(::carries)

    /** How many of the files cannot go with a link. */
    val refused: Int get() = files.count { it.reason != null }

    fun carries(file: ChatShareFile): Boolean = file.reason == null && file.id !in leftOut

    /** Share mode opens: files taken off in an earlier one are back. */
    fun begin() {
        leftOut = emptySet()
    }

    /** The turns the link shows, in the chat's order; none once share mode ends. */
    fun pick(turns: List<String>) {
        this.turns = turns
        round += 1
        creating = false
        error = null
        // The screen can be gone, or rebuilt in the background, before it takes the link.
        made?.let { unseen ->
            made = null
            scope.launch { runCatching { api.revokeShare(unseen.id) } }
        }
        listFiles()
    }

    /** Not while the link is made: it already carries the files as picked. */
    fun toggle(file: ChatShareFile) {
        if (file.reason != null || creating) return
        leftOut = if (file.id in leftOut) leftOut - file.id else leftOut + file.id
        error = null
    }

    fun clearError() {
        error = null
    }

    /** Reads the picked turns' files again. */
    fun listFiles() {
        reading?.cancel()
        filesFailed = false
        val asked = turns
        if (asked.isEmpty()) {
            files = emptyList()
            listing = false
            showingFiles = false
            return
        }
        listing = true
        val started = round
        reading = scope.launch {
            val found = try {
                api.shareFiles(chatId, asked)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // 404: an instance from before files went along. Its link carries the turns alone.
                if ((e as? ApiException)?.status == 404) emptyList() else null
            }
            if (round != started) return@launch
            files = found.orEmpty()
            filesFailed = found == null
            listing = false
        }
    }

    /** Makes the link of the picked turns. A failure is a short line, and share mode stays. */
    fun create(agentName: String?) {
        if (creating || listing || turns.isEmpty()) return
        creating = true
        error = null
        val started = round
        val asked = turns
        val carried = included.map { it.id }
        scope.launch {
            try {
                val link = api.shareChat(chatId, asked, carried, agentName)
                if (round != started) {
                    runCatching { api.revokeShare(link.id) }
                    return@launch
                }
                made = link
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (round != started) return@launch
                // A file changed since it was listed, and no link was made: show the files as they are now.
                val changed = (e as? ApiException)?.status == 422
                error = if (changed) R.string.share_file_changed else R.string.share_link_failed
                if (changed) listFiles()
            }
            creating = false
        }
    }

    companion object {
        /**
         * What tells `file` from others of its name, as on the web: a project file's folder, else
         * its place among them, counted from 1. Null when its name is its own.
         */
        fun sameNameHint(files: List<ChatShareFile>, file: ChatShareFile): SameName? {
            val same = files.filter { it.name == file.name }
            if (same.size < 2) return null
            val path = file.link.orEmpty().split("/").filter { it.isNotEmpty() }
            if (path.size > 2 && path.first() == "projects") return SameName.Folder(path.subList(1, path.size - 1).joinToString("/"))
            return SameName.Place(same.indexOfFirst { it.id == file.id } + 1)
        }

        /** Why a file cannot go with a link, in the web's words. */
        @StringRes
        fun refusal(reason: String): Int = when (reason) {
            "memory" -> R.string.share_refused_memory
            "unknown_source" -> R.string.share_refused_unknown_source
            "missing" -> R.string.share_refused_missing
            "too_large" -> R.string.share_refused_too_large
            "on_connection" -> R.string.share_refused_on_connection
            "outside_projects" -> R.string.share_refused_outside_projects
            "sensitive" -> R.string.share_refused_sensitive
            "folder" -> R.string.share_refused_folder
            "not_on_rome" -> R.string.share_refused_not_on_rome
            else -> R.string.share_refused
        }
    }

    sealed interface SameName {
        data class Folder(val path: String) : SameName
        data class Place(val number: Int) : SameName
    }
}
