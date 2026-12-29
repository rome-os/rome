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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.AndroidUriHandler
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.UriHandler
import androidx.core.content.FileProvider
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatLink
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.chat.shareSheet
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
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
internal fun rememberChatLinks(
    api: InstanceApi,
    notices: SnackbarHostState,
    openTask: (String) -> Unit,
    openApp: (id: String, page: String?, start: String?) -> Unit,
    openConnections: (name: String?) -> Unit,
    openPage: (String) -> Unit,
): ChatLinkOpener {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val task by rememberUpdatedState(openTask)
    val app by rememberUpdatedState(openApp)
    val connections by rememberUpdatedState(openConnections)
    val page by rememberUpdatedState(openPage)
    val preview = rememberFilePreview(api)
    return remember(api, context, notices) {
        ChatLinkOpener(context, api, scope, notices, preview, openTask = { task(it) }, openApp = { id, at, start -> app(id, at, start) }, openConnections = { connections(it) }) { page(it) }
    }
}

internal class ChatLinkOpener(
    private val context: Context,
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val notices: SnackbarHostState,
    private val preview: (FilePreview) -> Unit,
    private val openTask: (String) -> Unit,
    /** One of the Rome's apps, full screen. */
    private val openApp: (id: String, page: String?, start: String?) -> Unit,
    /** Settings › Connections, or the page of the service or account a link names. */
    private val openConnections: (name: String?) -> Unit,
    /** A page of the Rome, in the app's web view with the session. */
    private val openPage: (String) -> Unit,
) : UriHandler {
    private val system = AndroidUriHandler(context)
    private var opening: Job? = null
    var openingOutput by mutableStateOf<String?>(null)
        private set

    override fun openUri(uri: String) {
        when (val link = ChatLinks.classify(uri, api.session.origin)) {
            is ChatLink.File -> open(link.file)
            ChatLink.UnopenableFile -> say(R.string.cannot_open)
            is ChatLink.Page -> openPage(link.url)
            is ChatLink.App -> openApp(link.id, link.page, link.start)
            is ChatLink.Connections -> openConnections(link.name)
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

    /** Chat and Outputs share one viewer. A late download must never present over a newer choice. */
    fun open(file: LinkedFile, outputId: String? = null, owner: CoroutineScope = scope) {
        opening?.cancel()
        openingOutput = outputId
        val request = owner.launch(start = CoroutineStart.LAZY) {
            val loading = if (outputId == null) launch {
                notices.currentSnackbarData?.dismiss()
                notices.showSnackbar(context.getString(R.string.loading_file), duration = SnackbarDuration.Indefinite)
            } else null
            try {
                val notice = when (kind(file)) {
                    "directory" -> R.string.cannot_open
                    "missing" -> R.string.moved_or_deleted
                    else -> downloadAndOpen(context, api, file, preview)
                }
                notice?.let { say(it) }
            } finally {
                loading?.cancel()
                if (opening === coroutineContext[Job]) openingOutput = null
            }
        }
        opening = request
        request.start()
    }

    /** Drops an open still downloading: a newer choice, such as a picture opened in the viewer, took its place. */
    fun cancel() {
        opening?.cancel()
        opening = null
        openingOutput = null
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
    private fun say(@StringRes text: Int) {
        notices.currentSnackbarData?.dismiss()
        scope.launch { notices.showSnackbar(context.getString(text)) }
    }
}

/** A URI already granted to another app must keep pointing at the same bytes. */
internal fun outputFile(cache: File, filename: String): File {
    val name = filename.replace(Regex("[/\\\\]"), "_").takeUnless { it.isBlank() || it == "." || it == ".." }
    return File(File(cache, "outputs/" + UUID.randomUUID()), name ?: "file")
}

internal fun pruneOutputs(cache: File, now: Long) {
    val cutoff = now - 24 * 60 * 60 * 1000L
    File(cache, "outputs").listFiles()?.forEach { if (it.lastModified() < cutoff) it.deleteRecursively() }
}

/** Returns a notice if the download fails. Only the original file goes to another app. */
internal suspend fun downloadAndOpen(
    context: Context,
    api: InstanceApi,
    source: LinkedFile,
    preview: (FilePreview) -> Unit,
): Int? {
    val file = outputFile(context.cacheDir, source.name)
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

internal suspend fun downloadFile(api: InstanceApi, source: LinkedFile, file: File): Int? = withContext(Dispatchers.IO) {
    val dir = requireNotNull(file.parentFile)
    if (!dir.mkdirs()) return@withContext R.string.file_failed
    var complete = false
    try {
        complete = api.downloadTo(source.link, file, OPEN_LIMIT)
        if (complete) null else R.string.too_large_open
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        if ((e as? ApiException)?.status == 404) R.string.moved_or_deleted else R.string.file_failed
    } finally {
        if (!complete) dir.deleteRecursively()
    }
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
    val share = shareSheet(
        context,
        Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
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
