package cc.romeos.mobile.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.media.ExifInterface
import android.net.Uri
import android.os.SystemClock
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldDecorator
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import cc.romeos.mobile.R
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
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
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.reflect.KProperty
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Up to this many photos go with one message. */
private const val PHOTO_LIMIT = DraftStore.PHOTO_LIMIT
/** A photo larger than this does not go. */
private const val IMAGE_BYTES = 20 * 1024 * 1024
/** A file larger than this does not go: the instance takes about 90 MB in one message. */
private const val FILE_BYTES = 80 * 1024 * 1024
/** The field grows to this many lines, as on iOS; past them, Expand lets it grow to [EXPANDED_LINES]. */
internal const val FOLDED_LINES = 6
internal const val EXPANDED_LINES = 12

/**
 * The message field, drawn as on iOS: the reply it answers in a capsule above, then one
 * rounded glass field with the picked files, the text, + and Send. Send's place shows only
 * while it holds Send or Stop (see [SendPlace]), so an empty field gives the row to the text.
 */
// Pictures pasted into the field come through Compose's content receiver, still experimental.
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Composer(
    store: ChatStore,
    workspace: Workspace,
    running: Boolean,
    /** Stop was pressed and the turn has not ended yet: Stop is faded and off. */
    stopping: Boolean = false,
    /** The server's page of the chat was read: its unsent messages can come back. */
    loaded: Boolean,
    replyTo: Quote?,
    /** A reply chain is in focus: a send with no reply picked goes to it. */
    inThread: Boolean = false,
    onCancelReply: () -> Unit,
    /** A restored draft says what it replies to, if anything: the reply bar follows it. */
    onRestoreReply: (Quote?) -> Unit,
    onSent: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // What the composer holds lives with the chat's screen on the back stack, so a screen over the
    // chat (Settings, a task chat) that takes the composer out of composition keeps it as it was.
    val kept = viewModel(key = "composer:${store.sessionId}") { ComposerModel() }
    // The chat's draft holds what is typed and picked, across chats, rotations and restarts.
    // The field as typed, with its cursor. Text put in from outside (a restored draft, dictation)
    // takes the cursor to its end.
    val field = kept.field
    var text by FieldText(field)
    val files = kept.files
    var picked by files::picked
    val restore: (Draft) -> Unit = { draft ->
        text = draft.text
        picked = draft.files
        onRestoreReply(draft.replyTo)
    }
    ComposerDraft(workspace.drafts, store, kept, loaded, text, picked, replyTo, restore)
    // A blank page's first message that could not start its chat comes back, before anything typed since.
    val takenBack = store.state.collectAsStateWithLifecycle().value.takenBack
    LaunchedEffect(takenBack) {
        val taken = takenBack ?: return@LaunchedEffect
        restore(DraftStore.combined(listOf(taken, Draft(text, picked, replyTo))))
        store.tookBack()
    }
    var notice by kept::notice
    var menu by remember { mutableStateOf(false) }
    var dictation by remember { mutableStateOf<Dictation?>(null) }
    var dictationBase by remember { mutableStateOf("") }
    // Send's place (SendPlace): whether it took room as listening began, the last send until its
    // turn's Stop shows, and the last tap on it.
    var roomAtListen by remember { mutableStateOf(false) }
    var sentAt by kept::sentAt
    var lastTap by remember { mutableStateOf<SendPlace.Tap?>(null) }
    val tapPlace: (SendPlace.Control, () -> Unit) -> Unit = { control, act ->
        val now = SystemClock.uptimeMillis()
        if (!SendPlace.dropsTap(control, now, lastTap)) {
            lastTap = SendPlace.Tap(control, now)
            act()
        }
    }

    val notices = LocalNotices.current
    val resources = LocalResources.current
    // A read's end: why a file could not go shows in the field, photos past four as a Snackbar.
    // Both wait in the model, so a read that ends while a screen covers the chat still says so.
    val drafts = workspace.drafts
    // The model holds the reply target as the composer last drew it: a read's end, run in the
    // model's scope, can come after this composition left and a later one changed the target.
    SideEffect { kept.replyTo = replyTo }
    val added: (ComposerFiles.Outcome) -> Unit = { outcome ->
        outcome.refused?.let { kept.notice = it }
        if (outcome.dropped > 0) kept.told = R.string.photo_limit
        // The draft takes the file here too: under a screen over the chat, the composer that
        // saves it is out of composition, and the app may end before it shows again.
        if (kept.restored) drafts?.save(store.sessionId, Draft(kept.field.text.toString(), files.picked, kept.replyTo))
    }
    LaunchedEffect(kept.told) {
        val text = kept.told ?: return@LaunchedEffect
        // Cleared once shown: one cut short by a screen over the chat shows when the composer comes back.
        notices.showSnackbar(resources.getString(text))
        if (kept.told == text) kept.told = null
    }
    // A file's read runs in the model's scope, so a screen over the chat does not cancel it.
    val reads = kept.viewModelScope
    val app = context.applicationContext
    // One file's bytes. `keep`: its address does not last (a paste, the camera's shot), so a
    // picture is drawn from a copy where the drafts keep theirs.
    suspend fun load(uri: Uri, photo: Boolean, keep: Boolean): Picked {
        val got = withContext(Dispatchers.IO) { read(app, uri, photo) }
        val file = (got as? Picked.Ok)?.file ?: return got
        val copy = if (keep) workspace.drafts?.keepShown(file.id, file.file.bytes) else null
        return if (copy != null) Picked.Ok(PickedFile(file.file, copy, file.id)) else got
    }
    val add: (List<Uri>, Boolean) -> Unit = { uris, photos ->
        files.add(reads, uris, photos, read = { load(it, photos, keep = false) }, onDone = added)
    }
    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(PHOTO_LIMIT)) { add(it, true) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { add(it, false) }
    // Take photo: the system camera writes one photo to a file of the app's (FileProvider
    // `camera/`), read in once it returns and then deleted. The path is saved: Android may end
    // the activity while the camera is open.
    var shot by rememberSaveable { mutableStateOf<String?>(null) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken ->
        val file = shot?.let(::File) ?: return@rememberLauncherForActivityResult
        shot = null
        val reading = if (!taken) {
            null
        } else {
            files.add(
                reads,
                listOf(cameraUri(context, file)),
                photos = true,
                read = { uri ->
                    // The original, GPS and all, goes however the read ends.
                    try {
                        load(uri, photo = true, keep = true)
                    } finally {
                        withContext(NonCancellable + Dispatchers.IO) { file.delete() }
                    }
                },
                onDone = added,
            )
        }
        if (reading == null) file.delete()
    }
    val hasCamera = remember { context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) }
    // Pictures pasted into the field, or put in by the keyboard (a GIF, a sticker), join the
    // photos, as on iOS; text that comes with them is pasted as usual, the text of a picture's
    // own clip item too.
    val receiver = ReceiveContentListener { content ->
        if (!content.hasMediaType(MediaType.Image)) return@ReceiveContentListener content
        val uris = mutableListOf<Uri>()
        val texts = mutableListOf<CharSequence>()
        val rest = content.consume { item ->
            val uri = item.uri ?: return@consume false
            uris += uri
            item.text?.takeIf { it.isNotEmpty() }?.let { texts += it }
            true
        }
        if (texts.isNotEmpty()) field.edit { pasteAtSelection(texts.joinToString("\n")) }
        files.add(reads, uris, photos = true, read = { load(it, photo = true, keep = true) }, onDone = added)
        rest
    }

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

    val takePhoto = {
        notice = null
        // The camera covers the field: listening ends, and the words heard stay.
        dictation?.stop()
        val file = newCameraFile(context)
        shot = file.absolutePath
        try {
            camera.launch(cameraUri(context, file))
        } catch (_: ActivityNotFoundException) {
            shot = null
            file.delete()
            kept.told = R.string.camera_unavailable
        }
    }

    var focused by remember { mutableStateOf(false) }
    // A new chat's blank page is for typing: the field takes the keyboard once the drawer has closed, as on iOS.
    val focus = remember { FocusRequester() }
    // Once per page: back from a screen over it (Settings opened from the drawer), the drawer may still be open.
    LaunchedEffect(store) {
        if (!store.blank || kept.autofocused) return@LaunchedEffect
        delay(350)
        kept.autofocused = true
        runCatching { focus.requestFocus() }
    }
    val textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurface)
    // Whether the text wraps at the width it has on one line beside + and Send. Measured there
    // whatever the shape, as on iOS: a line count taken at the current width would flip the
    // shape that sets that width, back and forth.
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    var fieldWidth by remember { mutableIntStateOf(0) }
    val voiceInput by workspace.voiceInput.collectAsStateWithLifecycle()
    // A picture still being read counts: Send shows, and waits for it.
    val hasDraft = text.isNotBlank() || picked.isNotEmpty() || files.preparing
    val listening = dictation != null
    val holds = SendPlace.holds(hasDraft, running, listening)
    val placeRoom = SendPlace.takesRoom(holds, listening, roomAtListen, awaitingStop = sentAt != null)
    LaunchedEffect(running) { if (running) sentAt = null }
    LaunchedEffect(sentAt) {
        val sent = sentAt ?: return@LaunchedEffect
        delay(SendPlace.STOP_WAIT_MS)
        if (sentAt == sent) sentAt = null
    }
    // 44 dp for each control on the text's line: Send's place while it takes room, and voice
    // input. With neither, the text runs to the edge, as on the left.
    val controls = (if (placeRoom) 1 else 0) + (if (voiceInput) 1 else 0)
    val compactTrailing = if (controls == 0) 18.dp else 7.dp + 44.dp * controls
    val compactInsets = 51.dp + compactTrailing
    val multiline = remember(text, fieldWidth, compactInsets, textStyle) {
        val width = fieldWidth - with(density) { compactInsets.roundToPx() }
        text.isNotEmpty() && width > 0 && measurer.measure(text, textStyle, constraints = Constraints(maxWidth = width)).lineCount > 1
    }
    // Past six lines at the full width the field offers Expand, up to twelve, as on iOS. It folds
    // again once the text is back under six lines, and when it is sent or cleared.
    var expanded by remember(store.sessionId) { mutableStateOf(false) }
    val overflows = remember(text, fieldWidth, textStyle) {
        val width = fieldWidth - with(density) { 36.dp.roundToPx() }
        text.isNotEmpty() && width > 0 && measurer.measure(text, textStyle, constraints = Constraints(maxWidth = width)).lineCount > FOLDED_LINES
    }
    LaunchedEffect(overflows) { if (!overflows) expanded = false }
    val showsExpansion = (overflows || expanded) && !listening
    // As on iOS: one line with + and Send beside the text while it rests; once it has focus,
    // more lines, photos or dictation, the text takes the full width and the controls a row below.
    val rows = focused || multiline || '\n' in text || picked.isNotEmpty() || files.preparing || dictation != null
    val send = send@{
        if (files.preparing) return@send
        dictation?.cancel()
        store.send(text, picked, replyTo)
        sentAt = SystemClock.uptimeMillis()
        text = ""
        picked = emptyList()
        notice = null
        onSent()
    }

    Column(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 8.dp).navigationBarsPadding(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (replyTo != null) QuoteBar(replyTo, onCancelReply)
        // Glass over the chat, which scrolls on under it (Backdrop.kt).
        GlassSurface(shape = RoundedCornerShape(25.dp), modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.animateContentSize()) {
                notice?.let {
                    Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 10.dp))
                }
                if (picked.isNotEmpty() || files.preparing) {
                    Thumbnails(picked, loading = files.preparingPhotos + files.preparingFiles) { file -> picked = picked - file }
                }
                // One field and one set of controls in every shape, so the field keeps its focus.
                Box(Modifier.onSizeChanged { fieldWidth = it.width }) {
                    val trailing by animateDpAsState(if (rows) 18.dp else compactTrailing, MaterialTheme.motionScheme.defaultSpatialSpec(), label = "trailing")
                    BasicTextField(
                        state = field,
                        textStyle = textStyle,
                        cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                        lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = if (expanded) EXPANDED_LINES else FOLDED_LINES),
                        decorator = TextFieldDecorator { inner ->
                            Box {
                                if (text.isEmpty()) {
                                    Text(
                                        stringResource(
                                            when {
                                                dictation != null -> R.string.listening
                                                inThread -> R.string.message_in_thread
                                                else -> R.string.message
                                            },
                                        ),
                                        style = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp),
                                        color = MaterialTheme.colorScheme.outline,
                                        maxLines = 1,
                                    )
                                }
                                inner()
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 50.dp)
                            .padding(start = if (rows) 18.dp else 51.dp, end = trailing, top = 14.dp, bottom = 14.dp + if (rows) 44.dp else 0.dp)
                            .focusRequester(focus)
                            .onFocusChanged { focused = it.isFocused }
                            .contentReceiver(receiver),
                    )
                    Box(Modifier.align(Alignment.BottomStart).padding(start = 7.dp, bottom = 7.dp)) {
                        ComposerButton(onClick = { menu = true }, label = stringResource(R.string.attachment)) {
                            Icon(RomeIcons.Add, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                        }
                        RomeMenu(
                            expanded = menu,
                            onDismiss = { menu = false },
                            actions = listOf(
                                MenuAction(stringResource(R.string.take_photo), RomeIcons.Camera, enabled = hasCamera && files.photoRoom > 0, onClick = takePhoto),
                                MenuAction(stringResource(R.string.add_photos), RomeIcons.Photo, enabled = files.photoRoom > 0) {
                                    photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                                },
                                MenuAction(stringResource(R.string.files), RomeIcons.AttachFile) { filePicker.launch(arrayOf("*/*")) },
                            ),
                        )
                    }
                    Row(Modifier.align(Alignment.BottomEnd).padding(end = 7.dp, bottom = 7.dp)) {
                        val spatial = MaterialTheme.motionScheme.defaultSpatialSpec<IntSize>()
                        val scale = MaterialTheme.motionScheme.defaultSpatialSpec<Float>()
                        val effects = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
                        // Expand / Collapse, before the controls, while the text runs past six lines.
                        AnimatedVisibility(
                            visible = showsExpansion,
                            enter = expandHorizontally(spatial, expandFrom = Alignment.End) + fadeIn(effects),
                            exit = shrinkHorizontally(spatial, shrinkTowards = Alignment.End) + fadeOut(effects),
                        ) {
                            ComposerButton(
                                onClick = { expanded = !expanded },
                                label = stringResource(if (expanded) R.string.collapse_input else R.string.expand_input),
                                modifier = Modifier.padding(end = 8.dp),
                            ) {
                                Icon(if (expanded) RomeIcons.Collapse else RomeIcons.Expand, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
                            }
                        }
                        if (voiceInput) {
                            val press = {
                                val active = dictation
                                if (active == null) roomAtListen = placeRoom
                                when {
                                    active != null -> active.stop()
                                    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> startDictation()
                                    else -> microphone.launch(Manifest.permission.RECORD_AUDIO)
                                }
                            }
                            ComposerButton(
                                // Folded, Send's place can have just left from under the finger:
                                // the second tap of a double tap on it lands here.
                                onClick = { if (placeRoom) press() else tapPlace(SendPlace.Control.Listen, press) },
                                label = stringResource(if (listening) R.string.stop_voice_input else R.string.start_voice_input),
                                fill = if (listening) MaterialTheme.colorScheme.primaryContainer else Color.Transparent,
                            ) {
                                if (listening) {
                                    Box(Modifier.size(12.dp).background(MaterialTheme.colorScheme.primary, RoundedCornerShape(3.dp)))
                                } else {
                                    Icon(RomeIcons.Mic, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                                }
                            }
                        }
                        // Send's place: Stop while a turn runs and nothing is typed, else Send once
                        // there is something to send. It slides in and out on Expressive's spatial
                        // spring, and while it leaves it draws what it last held.
                        var leaving by remember { mutableStateOf<SendPlace.Control?>(null) }
                        SideEffect { if (placeRoom) leaving = holds }
                        AnimatedVisibility(
                            visible = placeRoom,
                            enter = expandHorizontally(spatial, expandFrom = Alignment.Start) + scaleIn(scale, initialScale = 0.6f) + fadeIn(effects),
                            exit = shrinkHorizontally(spatial, shrinkTowards = Alignment.Start) + scaleOut(scale, targetScale = 0.6f) + fadeOut(effects),
                        ) {
                            Box(Modifier.padding(start = if (voiceInput) 8.dp else 0.dp)) {
                                when (if (placeRoom) holds else leaving) {
                                    SendPlace.Control.Stop -> ComposerButton(
                                        onClick = { tapPlace(SendPlace.Control.Stop, store::stopTurn) },
                                        label = stringResource(R.string.stop),
                                        fill = MaterialTheme.colorScheme.onSurface,
                                        enabled = !stopping,
                                        modifier = Modifier.alpha(if (stopping) 0.5f else 1f),
                                    ) {
                                        Box(Modifier.size(12.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(3.dp)))
                                    }
                                    SendPlace.Control.Send -> ComposerButton(
                                        onClick = { tapPlace(SendPlace.Control.Send, send) },
                                        label = stringResource(R.string.send),
                                        fill = MaterialTheme.colorScheme.primary,
                                        enabled = hasDraft && !files.preparing,
                                        modifier = Modifier.alpha(if (files.preparing) 0.5f else 1f),
                                    ) {
                                        Icon(RomeIcons.ArrowUp, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary, modifier = Modifier.size(20.dp))
                                    }
                                    // Listening, or a send waiting for its Stop, keeps the room empty.
                                    else -> Spacer(Modifier.size(36.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Send's place at the end of the message field's row, as on iOS and the web: it takes room only
 * while it holds Send or Stop, so an empty field gives the row to the text and voice input sits
 * at the edge, moving one place left as Send slides in. Android has no voice conversation, so
 * this holds in every chat.
 */
internal object SendPlace {
    /** What the place holds, and `Listen` for voice input's taps while the place is folded. */
    enum class Control { Send, Stop, Listen }

    class Tap(val control: Control, val atMs: Long)

    /** How long a send keeps the place for its turn's Stop. */
    const val STOP_WAIT_MS = 3_000L

    /** How soon after a tap on the place a tap on what replaced it is dropped. */
    const val DOUBLE_TAP_MS = 600L

    /**
     * Send once there is something to send, while listening too; otherwise Stop while a turn
     * runs. While listening, the field's stop is voice input's, so an empty field holds nothing.
     */
    fun holds(hasDraft: Boolean, running: Boolean, listening: Boolean): Control? = when {
        hasDraft -> Control.Send
        listening -> null
        running -> Control.Stop
        else -> null
    }

    /**
     * Whether the place takes room. Only what it holds does. Listening keeps the room the place
     * had when it began ([roomAtStart]), so voice input stays under the finger that stops it:
     * words heard bring no Send into a folded place, and where Stop stood an empty place of the
     * same size stays. A send keeps the room until its turn's Stop shows ([awaitingStop], at most
     * [STOP_WAIT_MS]): a task chat marks its turn running only once the server has the message,
     * and voice input would slide to the edge and back, with Stop landing under a tap meant for it.
     */
    fun takesRoom(holding: Control?, listening: Boolean, roomAtStart: Boolean, awaitingStop: Boolean = false): Boolean =
        if (listening) roomAtStart else holding != null || awaitingStop

    /**
     * Whether a tap on [control] at [atMs] is the second tap of a double tap on the place: a
     * different control there, this soon after the last tap. Send brings Stop, and Stop's turn
     * ending folds the place under voice input.
     */
    fun dropsTap(control: Control, atMs: Long, last: Tap?): Boolean =
        last != null && last.control != control && atMs - last.atMs < DOUBLE_TAP_MS
}

/** A 36 dp round control of the composer, on `fill`. */
@Composable
private fun ComposerButton(
    onClick: () -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    fill: Color = Color.Transparent,
    enabled: Boolean = true,
    content: @Composable () -> Unit,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(fill)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = label },
    ) { content() }
}

/** The message a reply goes to, as one muted line in a glass capsule above the composer. */
@Composable
private fun QuoteBar(quote: Quote, onCancel: () -> Unit) {
    val label = stringResource(R.string.reply_to, quote.line)
    val cancel = stringResource(R.string.cancel_reply)
    GlassSurface(
        shape = CircleShape,
        shadowElevation = 1.dp,
        modifier = Modifier.fillMaxWidth().heightIn(min = 34.dp).semantics { contentDescription = label },
    ) {
        Row(Modifier.padding(start = 14.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(RomeIcons.Reply, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
            Spacer(Modifier.size(8.dp))
            Text(
                quote.line,
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(28.dp).clip(CircleShape).clickable(onClickLabel = cancel, onClick = onCancel).semantics { contentDescription = cancel },
            ) {
                Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
            }
        }
    }
}

/**
 * The picked files at the top of the field: a 64 dp tile each, with an × in its corner, then a
 * tile with a spinner for each file still being read.
 */
@Composable
private fun Thumbnails(files: List<PickedFile>, loading: Int, onRemove: (PickedFile) -> Unit) {
    val remove = stringResource(R.string.remove)
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(start = 12.dp, end = 12.dp, top = 18.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (file in files) {
            Box {
                val tile = Modifier.size(64.dp).clip(RoundedCornerShape(12.dp))
                if (Upload(file.file.name, file.localUri).isImage) {
                    AsyncImage(model = file.localUri, contentDescription = file.file.name, contentScale = ContentScale.Crop, modifier = tile.background(MaterialTheme.colorScheme.surfaceContainer))
                } else {
                    Column(
                        tile.background(MaterialTheme.colorScheme.surfaceContainer).padding(6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Icon(RomeIcons.File, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                        Text(file.file.name, fontSize = 10.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .offset(x = 14.dp, y = (-14).dp)
                        .size(32.dp)
                        .clip(CircleShape)
                        .clickable { onRemove(file) }
                        .semantics { contentDescription = remove },
                ) {
                    Box(Modifier.size(20.dp).background(Color.Black.copy(alpha = 0.6f), CircleShape), contentAlignment = Alignment.Center) {
                        Icon(RomeIcons.Close, contentDescription = null, tint = Color.White, modifier = Modifier.size(12.dp))
                    }
                }
            }
        }
        repeat(loading) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(64.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainer),
            ) {
                CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
            }
        }
    }
}

/**
 * Keeps the composer as the chat's draft. The live draft comes back the moment the chat opens:
 * it never holds a sent message, so it needs nothing from the server. Unsent messages come
 * back once the chat's messages are read, which shows the ones that got through, and join
 * what the composer holds then (iOS reads its transcript from disk at once, so it can wait for
 * both together; Android reads it from the network). Saving waits for the live draft, so an
 * empty composer never writes over it.
 */
@Composable
private fun ComposerDraft(
    drafts: DraftStore?,
    store: ChatStore,
    kept: ComposerModel,
    loaded: Boolean,
    text: String,
    picked: List<PickedFile>,
    replyTo: Quote?,
    onRestore: (Draft) -> Unit,
) {
    if (drafts == null) return
    val chat = store.sessionId
    // Once per chat screen: back from under a screen over it, the composer already holds them.
    var restored by kept::restored
    var unsentTaken by kept::unsentTaken
    val composer by rememberUpdatedState(Draft(text, picked, replyTo))
    LaunchedEffect(chat) {
        if (restored) return@LaunchedEffect
        val draft = drafts.live(chat)
        // Typed into while it loaded: both are kept, the draft first.
        if (draft != null) onRestore(if (composer.isEmpty) draft else DraftStore.combined(listOf(draft, composer)))
        restored = true
    }
    LaunchedEffect(chat, restored, loaded) {
        if (!restored || !loaded || unsentTaken) return@LaunchedEffect
        val unsent = drafts.unsent(chat, store.sentIds)
        if (unsent != null) onRestore(drafts.adopt(chat, DraftStore.combined(listOf(composer, unsent.draft)), unsent.slots))
        unsentTaken = true
    }
    LaunchedEffect(chat, restored, text, picked, replyTo) {
        if (restored) drafts.save(chat, Draft(text, picked, replyTo))
    }
    // Leaving the chat writes its draft at once.
    DisposableEffect(chat) { onDispose { drafts.writeNow() } }
}

/**
 * What a chat's composer holds, kept by the chat's screen on the back stack while a screen over it
 * takes the composer out of composition: the field and the picked files, whether its drafts came
 * back (each comes back once), the last send until its Stop shows, and the blank page's first focus.
 */
class ComposerModel : ViewModel() {
    val field = TextFieldState()
    internal val files = ComposerFiles(PHOTO_LIMIT)
    var restored by mutableStateOf(false)
    var unsentTaken by mutableStateOf(false)
    var sentAt by mutableStateOf<Long?>(null)
    var autofocused = false
    /** Why a file could not go, shown in the field. */
    var notice by mutableStateOf<Int?>(null)
    /** A Snackbar a read left to show. */
    var told by mutableStateOf<Int?>(null)
    /** What the message replies to, as the composer last drew it; a read's end saves the draft with it. */
    var replyTo: Quote? = null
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
    var name = if (image) "image" else "file"
    var size = -1L
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            cursor.getString(0)?.let { name = it }
            if (!cursor.isNull(1)) size = cursor.getLong(1)
        }
    }
    if (photo && !type.startsWith("image/")) {
        // A pasted clip can hold other files beside its pictures.
        Picked.Refused(R.string.file_unreadable)
    } else if (size > limit) {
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

/** A new file for the camera's photo, in place of any an earlier shot left behind. */
private fun newCameraFile(context: Context): File {
    val folder = File(context.cacheDir, "camera")
    folder.listFiles()?.forEach { it.delete() }
    folder.mkdirs()
    return File(folder, "IMG_" + SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date()) + ".jpg")
}

/** The camera's file as the app shares it: the camera app writes it, the composer reads it with its name and type. */
private fun cameraUri(context: Context, file: File): Uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)

/** Puts [text] in place of the selection, the cursor after it, as a paste does. */
private fun TextFieldBuffer.pasteAtSelection(text: String) {
    val start = selection.min
    replace(start, selection.max, text)
    selection = TextRange(start + text.length)
}

/** The field's text as a plain string. Setting it from outside puts the cursor at its end. */
private class FieldText(private val state: TextFieldState) {
    operator fun getValue(thisRef: Any?, property: KProperty<*>): String = state.text.toString()

    operator fun setValue(thisRef: Any?, property: KProperty<*>, value: String) {
        if (state.text.toString() != value) state.setTextAndPlaceCursorAtEnd(value)
    }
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
