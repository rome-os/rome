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
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Files this large are not opened on the phone. */
const val OPEN_LIMIT = 100L * 1024 * 1024

/** The link opener of the chats of one Rome, for `LocalUriHandler`; `openTask` opens a task chat a task link names. */
@Composable
fun rememberChatLinks(api: InstanceApi, notices: SnackbarHostState, openTask: (String) -> Unit): UriHandler {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val task by rememberUpdatedState(openTask)
    return remember(api, context, notices) { ChatLinkOpener(context, api, scope, notices) { task(it) } }
}

/**
 * Opens a link tapped in a chat: a file of the instance downloads with the session, then a
 * picture or any other file opens in an app that shows its type, and a page or a drawing goes to
 * the share sheet. A folder or a file no route serves says it cannot be opened here. A task link
 * opens its task chat over the chat. Any other link opens as the system opens it.
 */
private class ChatLinkOpener(
    private val context: Context,
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val notices: SnackbarHostState,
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

    private fun open(file: LinkedFile) {
        // A second tap while the first downloads opens nothing more.
        if (opening) return
        opening = true
        loading = say(R.string.loading_file, SnackbarDuration.Indefinite)
        scope.launch {
            try {
                val notice = when (kind(file)) {
                    "directory" -> R.string.cannot_open
                    "missing" -> R.string.moved_or_deleted
                    // Until the picture viewer comes, a picture opens in the phone's own picture app, as any file does.
                    else -> downloadAndOpen(context, api, file.link, File(context.cacheDir, "outputs/links/" + key(file.link)), file.name, null, file.opening == FileOpening.Share)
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

/**
 * Downloads a file of the instance into `dir` in the app's cache and hands it to an app that
 * opens its type; with `shareOnly`, or when no app does, to the share sheet. Returns a notice
 * when it cannot.
 */
suspend fun downloadAndOpen(context: Context, api: InstanceApi, link: String, dir: File, name: String, mimeType: String?, shareOnly: Boolean): Int? {
    dir.mkdirs()
    val file = File(dir, name.replace(Regex("[/\\\\]"), "_").ifBlank { "file" })
    val ok = try {
        api.downloadTo(link, file, OPEN_LIMIT)
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        return if ((e as? ApiException)?.status == 404) R.string.moved_or_deleted else R.string.file_failed
    }
    if (!ok) {
        file.delete()
        return R.string.too_large_open
    }
    val uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)
    val type = mimeType ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val share = Intent.createChooser(
        Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        null,
    )
    try {
        context.startActivity(if (shareOnly) share else view)
    } catch (_: ActivityNotFoundException) {
        context.startActivity(share)
    }
    return null
}
