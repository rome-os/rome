package cc.romeos.mobile.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.webkit.MimeTypeMap
import androidx.annotation.StringRes
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.AndroidUriHandler
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.UriHandler
import androidx.core.content.FileProvider
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatLink
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.RomeJson
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Streaming bypasses the download limit until the file is shared. */
const val OPEN_LIMIT = 100L * 1024 * 1024

/** The link opener of the chats of one Rome, for `LocalUriHandler`; `openTask` opens a task chat a task link names. */
@Composable
fun rememberChatLinks(api: InstanceApi, notices: SnackbarHostState, openTask: (String) -> Unit): UriHandler {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val task by rememberUpdatedState(openTask)
    val preview = rememberFilePreview(api)
    return remember(api, context, notices) { ChatLinkOpener(context, api, scope, notices, preview) { task(it) } }
}

internal class ChatLinkOpener(
    private val context: Context,
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val notices: SnackbarHostState,
    private val preview: (FilePreview) -> Unit,
    private val openTask: (String) -> Unit,
) : UriHandler {
    private val system = AndroidUriHandler(context)
    private var opening = false
    /** "Loading file…" while a file downloads; cancelling it takes the notice away. */
    private var loading: Job? = null

    override fun openUri(uri: String) {
        when (val link = ChatLinks.classify(uri, api.session.origin)) {
            is ChatLink.File -> open(link.file)
            ChatLink.UnopenableFile -> say(R.string.cannot_open)
            is ChatLink.Page -> openSystem(link.url)
            is ChatLink.Task -> openTask(link.chatId)
            ChatLink.Other -> openSystem(uri)
        }
    }

    private fun openSystem(uri: String) {
        try {
            system.openUri(uri)
        } catch (_: IllegalArgumentException) {
            say(R.string.cannot_open_link)
        }
    }

    fun open(file: LinkedFile) {
        // A second tap while the first downloads opens nothing more.
        if (opening) return
        opening = true
        loading = say(R.string.loading_file, SnackbarDuration.Indefinite)
        scope.launch {
            try {
                val notice = when (kind(file)) {
                    "directory" -> R.string.cannot_open
                    "missing" -> R.string.moved_or_deleted
                    else -> downloadAndOpen(context, api, file, File(context.cacheDir, "outputs/links/" + key(file.link)), preview)
                }
                loading?.cancel()
                notice?.let { say(it) }
            } finally {
                opening = false
            }
        }
    }

    /** What a project or memory path names on the instance: `file`, `directory` or `missing`; `file` when it cannot be read. */
    private suspend fun kind(file: LinkedFile): String {
        val logical = file.logicalPath ?: return "file"
        return try {
            val answer = RomeJson.parseToJsonElement(api.call("/${logical.substringBefore('/')}/resolve", query = mapOf("path" to logical))) as? JsonObject
            (answer?.get("type") as? JsonPrimitive)?.content ?: "file"
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            "file"
        }
    }

    /** Shows a notice in place of the one on screen. */
    private fun say(@StringRes text: Int, duration: SnackbarDuration = SnackbarDuration.Short): Job {
        notices.currentSnackbarData?.dismiss()
        return scope.launch { notices.showSnackbar(context.getString(text), duration = duration) }
    }

    /** A folder name for a link: the same file lands in the same place each time. */
    private fun key(link: String) = Integer.toHexString(link.hashCode())
}

/** Returns a notice if the download fails. Only the original file goes to another app. */
internal suspend fun downloadAndOpen(
    context: Context,
    api: InstanceApi,
    source: LinkedFile,
    dir: File,
    preview: (FilePreview) -> Unit,
): Int? {
    dir.mkdirs()
    val name = source.name.replace(Regex("[/\\\\]"), "_").takeUnless { it.isBlank() || it == "." || it == ".." }
    val file = File(dir, name ?: "file")
    val opening = source.opening
    if (!source.streaming) downloadFile(api, source, file)?.let { return it }
    when (opening) {
        FileOpening.Markdown, FileOpening.Text -> {
            val text = withContext(Dispatchers.IO) { readPreview(file) }
            if (text == null) return openInApp(context, source, file, shareOnly = false)
            preview(FilePreview(source, file, text))
        }
        FileOpening.Share, FileOpening.View -> return openInApp(context, source, file, opening == FileOpening.Share)
        else -> preview(FilePreview(source, file))
    }
    return null
}

internal suspend fun downloadFile(api: InstanceApi, source: LinkedFile, file: File): Int? {
    val ok = try {
        api.downloadTo(source.link, file, OPEN_LIMIT)
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        return if ((e as? ApiException)?.status == 404) R.string.moved_or_deleted else R.string.file_failed
    }
    if (!ok) {
        file.delete()
        return R.string.too_large_open
    }
    return null
}

internal fun fileUri(context: Context, file: File) =
    FileProvider.getUriForFile(context, context.packageName + ".files", file)

internal fun openInApp(context: Context, source: LinkedFile, file: File, shareOnly: Boolean): Int? {
    val uri = fileUri(context, file)
    val opening = source.opening
    val type = source.mime
        ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
        ?: when (opening) {
            FileOpening.Markdown -> "text/markdown"
            FileOpening.Text -> "text/plain"
            else -> "application/octet-stream"
        }
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val share = Intent.createChooser(
        Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        null,
    )
    if (!shareOnly) {
        try {
            context.startActivity(view)
            return null
        } catch (_: ActivityNotFoundException) {
            // A phone without a viewer can still save or share the file.
        }
    }
    return try {
        context.startActivity(share)
        null
    } catch (_: ActivityNotFoundException) {
        R.string.cannot_open
    }
}
