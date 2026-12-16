package cc.romeos.mobile.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Draft
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.chat.Quote
import cc.romeos.mobile.chat.Upload
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.voice.Dictation
import cc.romeos.mobile.voice.VoiceStop
import cc.romeos.mobile.voice.VoiceWire
import coil3.compose.AsyncImage
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Up to this many photos go with one message. */
private const val PHOTO_LIMIT = 4
/** A photo larger than this does not go. */
private const val IMAGE_BYTES = 20 * 1024 * 1024
/** A file larger than this does not go: the instance takes about 90 MB in one message. */
private const val FILE_BYTES = 80 * 1024 * 1024

/**
 * The message field: the reply it answers, the files picked for it, dictation, and Send,
 * which turns into Stop while a turn runs and nothing is typed.
 */
@Composable
fun Composer(
    store: ChatStore,
    workspace: Workspace,
    running: Boolean,
    /** The chat's messages are read, or cannot be: its draft can come back. */
    ready: Boolean,
    replyTo: Quote?,
    onCancelReply: () -> Unit,
    /** A restored draft was a reply: the reply bar comes back. */
    onRestoreReply: (Quote) -> Unit,
    onSent: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // The chat's draft holds what is typed and picked, across chats, rotations and restarts.
    var text by remember(store.sessionId) { mutableStateOf("") }
    var picked by remember(store.sessionId) { mutableStateOf<List<PickedFile>>(emptyList()) }
    // The field as typed, with its cursor. Text put in from outside (a restored draft, dictation)
    // takes the cursor to its end.
    var field by remember(store.sessionId) { mutableStateOf(TextFieldValue()) }
    ComposerDraft(workspace.drafts, store, ready, text, picked, replyTo) { draft ->
        text = draft.text
        picked = draft.files
        draft.replyTo?.let(onRestoreReply)
    }
    var notice by remember { mutableStateOf<Int?>(null) }
    var menu by remember { mutableStateOf(false) }
    var dictation by remember { mutableStateOf<Dictation?>(null) }
    var dictationBase by remember { mutableStateOf("") }

    val add: (List<Uri>, Boolean) -> Unit = { uris, photos ->
        scope.launch {
            val room = if (photos) PHOTO_LIMIT - picked.count { it.file.mimeType.startsWith("image/") } else Int.MAX_VALUE
            val files = withContext(Dispatchers.IO) { uris.take(room.coerceAtLeast(0)).map { read(context, it, photos) } }
            files.firstNotNullOfOrNull { (it as? Picked.Refused)?.why }?.let { notice = it }
            picked = picked + files.mapNotNull { (it as? Picked.Ok)?.file }
        }
    }
    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(PHOTO_LIMIT)) { add(it, true) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { add(it, false) }

    val startDictation = {
        notice = null
        dictationBase = text
        val session = Dictation(
            api = workspace.api,
            scope = scope,
            onWords = { words -> text = VoiceWire.join(dictationBase, words) },
            onEnd = { stop ->
                dictation = null
                notice = stop?.let(::voiceNotice)
            },
        )
        // Held before it starts: a microphone that fails at once ends it inside start(),
        // and that end must clear it.
        dictation = session
        session.start()
    }
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startDictation() else notice = R.string.voice_mic_blocked
    }
    // Leaving the chat ends listening; the words heard stay in the field.
    DisposableEffect(store.sessionId) { onDispose { dictation?.cancel() } }

    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).navigationBarsPadding()) {
        notice?.let {
            Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(start = 8.dp, bottom = 6.dp))
        }
        if (replyTo != null) {
            Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth().padding(bottom = 6.dp)) {
                Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(RomeIcons.Reply, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.size(8.dp))
                    Text(stringResource(R.string.reply_to, replyTo.line), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    IconButton(onClick = onCancelReply) { Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.cancel_reply), modifier = Modifier.size(18.dp)) }
                }
            }
        }
        if (picked.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()).padding(bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (file in picked) PickedChip(file) { picked = picked - file }
            }
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(56.dp)) {
                    Icon(Icons.Filled.Add, contentDescription = stringResource(R.string.attachment))
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.add_photos)) },
                        leadingIcon = { Icon(RomeIcons.Photo, contentDescription = null) },
                        onClick = {
                            menu = false
                            photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        },
                    )
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.files)) },
                        leadingIcon = { Icon(RomeIcons.AttachFile, contentDescription = null) },
                        onClick = {
                            menu = false
                            filePicker.launch(arrayOf("*/*"))
                        },
                    )
                }
            }
            TextField(
                value = field.takeIf { it.text == text } ?: TextFieldValue(text, TextRange(text.length)),
                onValueChange = {
                    field = it
                    text = it.text
                },
                placeholder = { Text(stringResource(if (dictation != null) R.string.listening else R.string.message)) },
                maxLines = 6,
                shape = RoundedCornerShape(24.dp),
                colors = TextFieldDefaults.colors(
                    focusedIndicatorColor = Color.Transparent,
                    unfocusedIndicatorColor = Color.Transparent,
                    focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                ),
                modifier = Modifier.weight(1f),
            )
            if (workspace.voiceInput) {
                val listening = dictation != null
                val label = stringResource(if (listening) R.string.stop_voice_input else R.string.start_voice_input)
                val press = {
                    val active = dictation
                    when {
                        active != null -> active.stop()
                        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> startDictation()
                        else -> microphone.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
                if (listening) {
                    FilledTonalIconButton(onClick = press, modifier = Modifier.size(56.dp).semantics { contentDescription = label }) {
                        Box(Modifier.size(14.dp).background(MaterialTheme.colorScheme.primary, RoundedCornerShape(3.dp)))
                    }
                } else {
                    IconButton(onClick = press, modifier = Modifier.size(56.dp)) { Icon(RomeIcons.Mic, contentDescription = label) }
                }
            }
            if (running && text.isBlank() && picked.isEmpty()) {
                val stop = stringResource(R.string.stop)
                FilledIconButton(onClick = store::stopTurn, modifier = Modifier.size(56.dp).semantics { contentDescription = stop }) {
                    Box(Modifier.size(14.dp).background(MaterialTheme.colorScheme.onPrimary, RoundedCornerShape(3.dp)))
                }
            } else {
                FilledIconButton(
                    onClick = {
                        dictation?.cancel()
                        store.send(text, picked, replyTo)
                        text = ""
                        picked = emptyList()
                        notice = null
                        onSent()
                    },
                    enabled = text.isNotBlank() || picked.isNotEmpty(),
                    modifier = Modifier.size(56.dp),
                ) {
                    Icon(Icons.AutoMirrored.Filled.Send, contentDescription = stringResource(R.string.send))
                }
            }
        }
    }
}

/**
 * Restores a chat's draft into the composer once its messages are read (a send among them got
 * through and does not come back), and saves the composer as it changes. Saving waits until the
 * restore ran, so it never writes over the draft with an empty composer.
 */
@Composable
private fun ComposerDraft(
    drafts: DraftStore?,
    store: ChatStore,
    ready: Boolean,
    text: String,
    picked: List<PickedFile>,
    replyTo: Quote?,
    onRestore: (Draft) -> Unit,
) {
    if (drafts == null) return
    val chat = store.sessionId
    var restored by remember(chat) { mutableStateOf(false) }
    val composer by rememberUpdatedState(text to picked)
    LaunchedEffect(chat, ready) {
        if (!ready || restored) return@LaunchedEffect
        if (composer.first.isEmpty() && composer.second.isEmpty()) {
            val draft = drafts.load(chat, store.sentIds)
            // Typed into while it loaded: what was typed wins.
            if (draft != null && composer.first.isEmpty() && composer.second.isEmpty()) onRestore(draft)
        }
        restored = true
    }
    LaunchedEffect(chat, restored, text, picked, replyTo) {
        if (restored) drafts.save(chat, Draft(text, picked, replyTo))
    }
    // Leaving the chat writes its draft at once.
    DisposableEffect(chat) { onDispose { drafts.writeNow() } }
}

@Composable
private fun PickedChip(file: PickedFile, onRemove: () -> Unit) {
    val image = Upload(file.file.name, file.localUri).isImage
    InputChip(
        selected = false,
        onClick = onRemove,
        label = { Text(file.file.name, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 140.dp)) },
        avatar = if (image) {
            { AsyncImage(model = file.localUri, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.size(24.dp).clip(RoundedCornerShape(4.dp))) }
        } else {
            { Icon(RomeIcons.AttachFile, contentDescription = null, modifier = Modifier.size(18.dp)) }
        },
        trailingIcon = { Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.remove), modifier = Modifier.size(16.dp)) },
    )
}

/** A picked file, or why it cannot go. */
private sealed interface Picked {
    class Ok(val file: PickedFile) : Picked
    class Refused(val why: Int) : Picked
}

/**
 * A picked file's bytes, with its name and type. A file over its limit is refused before
 * it is read, as is one the phone cannot read. A JPEG photo loses its location before it
 * goes, as on iOS.
 */
private fun read(context: Context, uri: Uri, photo: Boolean): Picked = try {
    val resolver = context.contentResolver
    val type = resolver.getType(uri) ?: "application/octet-stream"
    val image = photo || type.startsWith("image/")
    val limit = if (image) IMAGE_BYTES else FILE_BYTES
    var name = "file"
    var size = -1L
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            cursor.getString(0)?.let { name = it }
            if (!cursor.isNull(1)) size = cursor.getLong(1)
        }
    }
    if (size > limit) {
        Picked.Refused(R.string.too_large)
    } else {
        // Read no more than the limit, whatever size the provider reported.
        val bytes = resolver.openInputStream(uri)?.use { readAtMost(it, limit) }
        when {
            bytes == null -> Picked.Refused(R.string.file_unreadable)
            bytes.size > limit -> Picked.Refused(R.string.too_large)
            else -> {
                var out = bytes
                if (image && type == "image/jpeg") out = withoutLocation(context, out)
                if (image && '.' !in name) name += "." + type.substringAfter('/')
                Picked.Ok(PickedFile(OutgoingFile(name, type, out), uri.toString()))
            }
        }
    }
} catch (_: Exception) {
    Picked.Refused(R.string.file_unreadable)
}

/** Up to `limit` bytes and one more, so a stream past the limit shows as too large without being read whole. */
private fun readAtMost(input: java.io.InputStream, limit: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(64 * 1024)
    while (out.size() <= limit) {
        val n = input.read(buffer)
        if (n < 0) break
        out.write(buffer, 0, n)
    }
    return out.toByteArray()
}

private fun withoutLocation(context: Context, bytes: ByteArray): ByteArray {
    val file = File.createTempFile("photo", ".jpg", context.cacheDir)
    return try {
        file.writeBytes(bytes)
        val exif = ExifInterface(file.absolutePath)
        for (tag in GPS_TAGS) exif.setAttribute(tag, null)
        exif.saveAttributes()
        file.readBytes()
    } catch (_: Exception) {
        bytes
    } finally {
        file.delete()
    }
}

private val GPS_TAGS = listOf(
    ExifInterface.TAG_GPS_LATITUDE, ExifInterface.TAG_GPS_LATITUDE_REF, ExifInterface.TAG_GPS_LONGITUDE,
    ExifInterface.TAG_GPS_LONGITUDE_REF, ExifInterface.TAG_GPS_ALTITUDE, ExifInterface.TAG_GPS_ALTITUDE_REF,
    ExifInterface.TAG_GPS_TIMESTAMP, ExifInterface.TAG_GPS_DATESTAMP, ExifInterface.TAG_GPS_PROCESSING_METHOD,
)

private fun voiceNotice(stop: VoiceStop): Int = when (stop) {
    VoiceStop.TimeLimit -> R.string.voice_time_limit
    VoiceStop.NoSpeech -> R.string.voice_no_speech
    VoiceStop.MicrophoneBlocked -> R.string.voice_mic_blocked
    VoiceStop.MicrophoneFailed -> R.string.voice_mic_failed
    VoiceStop.ConnectionLost -> R.string.voice_connection_lost
    VoiceStop.ServiceUnavailable -> R.string.voice_service_unavailable
    VoiceStop.Credits -> R.string.voice_credits
    VoiceStop.RateLimited -> R.string.voice_rate_limited
    VoiceStop.NotConfigured -> R.string.voice_not_configured
    VoiceStop.Error -> R.string.voice_error
}
