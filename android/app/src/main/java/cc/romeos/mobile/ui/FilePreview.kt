package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.Outputs
import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.chat.Picture
import cc.romeos.mobile.net.InstanceApi
import com.mikepenz.markdown.compose.MarkdownElement
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.model.rememberMarkdownState
import java.io.File
import java.io.IOException
import kotlinx.coroutines.launch

/** A stream only needs its cache file when shared or handed to another app. */
internal class FilePreview(val source: LinkedFile, val file: File, val text: String? = null)

// The download allowance is much larger than the text and syntax tree the phone can hold.
private const val TEXT_LIMIT = 1024 * 1024
private const val MARKDOWN_LIMIT = 128 * 1024

/** Null leaves large files, binary data and unsupported encodings to the system viewer. */
internal fun readPreview(file: File): String? {
    if (file.length() > TEXT_LIMIT) return null
    return try {
        file.readBytes().decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF").takeUnless { '\u0000' in it }
    } catch (_: IOException) {
        null
    }
}

@Composable
internal fun rememberFilePreview(api: InstanceApi): (FilePreview) -> Unit {
    val context = LocalContext.current
    val pictures = LocalPictureViewer.current
    var preview by remember(api) { mutableStateOf<FilePreview?>(null) }
    FullScreenSheet(shown = preview, onDismiss = { preview = null }) { file ->
        FileViewer(file, api, onClose = { preview = null })
    }
    return { item ->
        if (item.source.opening == FileOpening.Picture) {
            // The path is reused when the instance rewrites a picture.
            val uri = fileUri(context, item.file).buildUpon().appendQueryParameter("v", item.file.lastModified().toString()).build().toString()
            pictures(listOf(Picture(uri, uri, item.file.name)), 0)
        } else {
            preview = item
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FileViewer(item: FilePreview, api: InstanceApi, onClose: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    val notices = remember { SnackbarHostState() }
    val source = item.source
    val text = item.text
    val renderable = source.opening == FileOpening.Markdown && !text.isNullOrBlank() && text.length <= MARKDOWN_LIMIT
    var rendered by remember(item) { mutableStateOf(renderable) }
    var failed by remember(item) { mutableStateOf(false) }
    var downloading by remember(item) { mutableStateOf(false) }
    fun send(share: Boolean) {
        if (downloading) return
        downloading = true
        scope.launch {
            val error = if (source.streaming) downloadFile(api, source, item.file) else null
            downloading = false
            val notice = error ?: openInApp(context, source, item.file, share)
            if (notice != null) notices.showSnackbar(resources.getString(notice))
        }
    }
    Scaffold(
        snackbarHost = { SnackbarHost(notices) },
        topBar = {
            TopAppBar(
                title = { Text(Outputs.title(item.file.name), maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
                navigationIcon = {
                    IconButton(onClick = onClose) { Icon(RomeIcons.Close, stringResource(R.string.close)) }
                },
                actions = {
                    if (renderable) {
                        IconButton(onClick = { rendered = !rendered }) {
                            if (rendered) Icon(RomeIcons.Code, stringResource(R.string.show_source))
                            else Icon(RomeIcons.Document, stringResource(R.string.show_preview))
                        }
                    }
                    IconButton(onClick = { send(true) }, enabled = !downloading) {
                        Icon(RomeIcons.Share, stringResource(R.string.share))
                    }
                },
            )
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).readableColumn(), contentAlignment = Alignment.Center) {
            when {
                failed -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(stringResource(R.string.preview_unavailable), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    TextButton(onClick = { send(false) }, enabled = !downloading) {
                        Text(stringResource(R.string.open_in_another_app))
                    }
                }
                source.streaming -> MediaPreview(api, source, onFailure = { failed = true })
                source.opening == FileOpening.Pdf -> PdfPreview(item.file, onFailure = { failed = true })
                text.isNullOrEmpty() -> Text(stringResource(R.string.empty_file), color = MaterialTheme.colorScheme.onSurfaceVariant)
                else -> SelectionContainer {
                    if (rendered) MarkdownFile(text) else PlainFile(text)
                }
            }
            if (downloading) CircularProgressIndicator()
        }
    }
}

@Composable
private fun MarkdownFile(text: String) {
    val system = LocalUriHandler.current
    val links = remember(system) {
        object : UriHandler {
            override fun openUri(uri: String) {
                if (uri.substringBefore(':').lowercase() in setOf("http", "https", "mailto")) system.openUri(uri)
            }
        }
    }
    CompositionLocalProvider(LocalUriHandler provides links) {
        Markdown(
            markdownState = rememberMarkdownState(text),
            colors = chatMarkdownColors(),
            typography = chatMarkdownTypography(),
            padding = chatMarkdownPadding(),
            dimens = chatMarkdownDimens(),
            components = remember { chatMarkdownComponents(document = true) },
            loading = { CircularProgressIndicator() },
            error = { PlainFile(text) },
            success = { state, components, modifier ->
                val blocks = remember(state) { state.node.children.filter(::isBlock) }
                LazyColumn(
                    modifier.fillMaxSize(),
                    contentPadding = PaddingValues(Layout.PagePadding),
                    verticalArrangement = Arrangement.spacedBy(BlockSpacing),
                ) {
                    items(blocks.size) { MarkdownElement(blocks[it], components, state.content, includeSpacer = false) }
                }
            },
        )
    }
}

@Composable
private fun PlainFile(text: String) {
    val lines = remember(text) { text.lines() }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(Layout.PagePadding)) {
        items(lines.size) {
            Text(lines[it], style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace)
        }
    }
}
