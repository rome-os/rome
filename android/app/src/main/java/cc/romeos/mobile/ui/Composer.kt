package cc.romeos.mobile.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.view.WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM
import android.view.WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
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
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.OutputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldDecorator
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.then
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.rememberVectorPainter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.PopupProperties
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.HapticFeedbackConstantsCompat
import androidx.core.view.ViewCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.DeviceLinks
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.chat.Quote
import cc.romeos.mobile.chat.Upload
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.voice.Dictation
import cc.romeos.mobile.voice.VoiceStop
import coil3.compose.AsyncImage
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Up to this many photos go with one message. */
private const val PHOTO_LIMIT = DraftStore.PHOTO_LIMIT
/** The field grows to this many lines, as on iOS; past them, Expand lets it grow to [EXPANDED_LINES]. */
internal const val FOLDED_LINES = 6
internal const val EXPANDED_LINES = 12

/**
 * The message field, drawn as on iOS: the reply it answers in a capsule above, then one
 * rounded glass field with the picked files, the text, + and Send. Send's place shows only
 * while it holds a control (see [SendPlace]), so an empty field gives the row to the text.
 */
// Pictures pasted into the field come through Compose's content receiver, still experimental.
@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
internal fun Composer(
    store: ChatStore,
    workspace: Workspace,
    running: Boolean,
    /** Stop was pressed and the turn has not ended yet: Stop is faded and off. */
    stopping: Boolean = false,
    /** A reply chain is in focus: a send with no reply picked goes to it. */
    inThread: Boolean = false,
    /** The topic chat's name, which the empty field shows; null for the main Chat and a chat with no name yet. */
    chatName: String? = null,
    compactEditing: Boolean = false,
    /** The hold on the microphone or the empty field, whose arc the chat draws under this. */
    hold: HoldPress,
    /** The chat is high enough for that arc. Where it is not, the microphone only takes taps. */
    holdFits: Boolean,
    onSent: () -> Unit,
) {
    val context = LocalContext.current
    val focusManager = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val composer = store.composer
    LaunchedEffect(composer) { composer.open() }
    val canEdit = composer.canEdit
    val field = composer.textField
    val text = field.text.toString()
    val files = composer.files
    val picked = files.picked
    val replyTo = composer.replyTo
    var notice by remember { mutableStateOf<Int?>(null) }
    var menu by remember { mutableStateOf(false) }
    var dictation by remember { mutableStateOf<Dictation?>(null) }
    // Puts the words heard into the draft; with none, the draft is as it was before them.
    var write by remember { mutableStateOf<(String) -> Boolean>({ false }) }
    var wordsFrom by remember { mutableIntStateOf(0) }
    var unmixed by remember { mutableStateOf({ true }) }
    val holding = hold.target != null
    // Listening leaves the keyboard up: a hold that began over it, or Edit.
    var keepsKeyboard by remember { mutableStateOf(false) }
    // Listening ended by a tap, and nothing was sent since: see HoldHint.
    var tapDictated by remember { mutableStateOf(false) }
    var hint by remember { mutableStateOf<Int?>(null) }
    val holdHint = remember(context) { HoldHint(context.getSharedPreferences("voice", Context.MODE_PRIVATE)) }
    val model = rememberComposerModel(store, workspace)
    // Send's place (SendPlace): whether it took room as listening began, the last send until its
    // turn's Stop shows, and the last tap on it.
    var roomAtListen by remember { mutableStateOf(false) }
    var sentAt by remember(store.sessionId) { mutableStateOf<Long?>(null) }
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
    val tell: (Int) -> Unit = { text -> scope.launch { notices.showSnackbar(resources.getString(text)) } }
    // A read's end: why a file could not go shows in the field, photos past four as a Snackbar.
    LaunchedEffect(files.outcome) {
        val outcome = files.outcome ?: return@LaunchedEffect
        files.outcome = null
        outcome.refused?.let { notice = it }
        if (outcome.dropped > 0) tell(R.string.photo_limit)
    }
    val attachments = remember(context, workspace) { AttachmentReader(context, workspace.drafts) }
    val add: (List<Uri>, Boolean) -> Unit = { uris, photos ->
        composer.pick(uris, photos) { attachments.read(it, photos) }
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
            composer.pick(
                listOf(cameraUri(context, file)),
                photos = true,
                read = { uri ->
                    // The original, GPS and all, goes however the read ends.
                    try {
                        attachments.read(uri, photo = true)
                    } finally {
                        withContext(NonCancellable + Dispatchers.IO) { file.delete() }
                    }
                },
            )
        }
        if (reading == null) file.delete()
    }
    val hasCamera = remember { context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) }
    // Pictures pasted into the field, or put in by the keyboard (a GIF, a sticker), join the
    // photos, as on iOS; text that comes with them is pasted as usual, the text of a picture's
    // own clip item too.
    val receiver = ReceiveContentListener { content ->
        if (!canEdit || dictation != null || !content.hasMediaType(MediaType.Image)) return@ReceiveContentListener content
        val uris = mutableListOf<Uri>()
        val texts = mutableListOf<CharSequence>()
        val rest = content.consume { item ->
            val uri = item.uri ?: return@consume false
            uris += uri
            item.text?.takeIf { it.isNotEmpty() }?.let { texts += it }
            true
        }
        if (texts.isNotEmpty()) field.edit { pasteAtSelection(DeviceLinks.plain(texts.joinToString("\n"))) }
        add(uris, true)
        rest
    }

    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val startDictation = start@{
        if (!composer.canEdit || dictation != null || !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return@start
        notice = null
        val writer = composer.dictationWriter()
        write = writer
        wordsFrom = composer.text.length
        unmixed = composer.unmixed()
        val session = Dictation(
            context = context,
            api = workspace.api,
            scope = scope,
            onWords = { words -> if (!writer(words)) dictation?.cancel() },
            onEnd = { stop ->
                dictation = null
                keepsKeyboard = false
                // Listening may stop by itself with the finger still down.
                hold.drop()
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
    // The finger has left by the time the guardian answers, so an allowed microphone waits for the next hold.
    val holdMicrophone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notice = if (granted) null else R.string.voice_mic_blocked
        if (granted) hint = R.string.hold_again
    }
    // Leaving the chat or the app keeps the words already in the field.
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { dictation?.cancel() }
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
            tell(R.string.camera_unavailable)
        }
    }

    var focused by remember { mutableStateOf(false) }
    // A new chat's blank page is for typing: the field takes the keyboard once the drawer has closed, as on iOS.
    val focus = remember { FocusRequester() }
    LaunchedEffect(store, canEdit) {
        if (!store.blank || !canEdit) return@LaunchedEffect
        delay(350)
        runCatching { focus.requestFocus() }
    }
    // A text put in from outside (an app idea, Ask Rome) is for finishing: the field takes the keyboard.
    val wantsFocus = composer.wantsFocus
    LaunchedEffect(store, wantsFocus) {
        if (!wantsFocus) return@LaunchedEffect
        delay(350)
        runCatching { focus.requestFocus() }
        composer.focusTaken()
    }
    val textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurface)
    // A picked device is its link in the text and one block in the field.
    val shownText = remember(text) { shownDevices(text) }
    val deviceEdits = remember(composer, store.concierge) { DeviceEdits { typedAt -> composer.edited(typedAt.takeIf { store.concierge }) } }
    val deviceFill = surfaceColors().taskChip
    val deviceIcon = rememberVectorPainter(RomeIcons.Devices)
    val scroll = remember(composer) { ScrollState(0) }
    var layout by remember { mutableStateOf<(() -> TextLayoutResult?)?>(null) }
    if (store.concierge) DevicePicker(composer, workspace) { focus.requestFocus() }
    // Whether the text wraps at the width it has on one line beside + and Send. Measured there
    // whatever the shape, as on iOS: a line count taken at the current width would flip the
    // shape that sets that width, back and forth.
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    var fieldWidth by remember { mutableIntStateOf(0) }
    val voiceAvailable by workspace.voiceInput.collectAsStateWithLifecycle()
    val conversationAvailable by workspace.voiceConversation.collectAsStateWithLifecycle()
    val calls = workspace.calls
    val call = workspace.voiceCall()
    // The voice conversation talks in this chat: its capsule, Mute and End show here.
    val callHere = call.runsIn(store.sessionId)
    val callNotice = call.notice.takeIf { !call.active && call.chatId == store.sessionId }
    // Chat and topic chats offer one, a new one's blank page too, but not in a reply or its chain:
    // the turns go to the chat itself. One at a time: none while one runs anywhere.
    val offersConversation = calls != null && conversationAvailable && store.concierge && canEdit && !inThread && replyTo == null && !call.active
    // The guardian's own edit: why a voice conversation ended goes.
    LaunchedEffect(store) {
        snapshotFlow { field.text.toString() }.drop(1).collect {
            calls?.edited(store.sessionId)
            // A send empties the field, and brings the hint.
            if (it.isNotEmpty()) hint = null
        }
    }
    DisposableEffect(store.sessionId) { onDispose { calls?.left(store.sessionId) } }
    // The microphone, then the notification the conversation shows outside the app. Refused, only
    // that notification is missing: the conversation still runs.
    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { workspace.startConversation(store) }
    val converse = {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || context.allows(Manifest.permission.POST_NOTIFICATIONS)) {
            workspace.startConversation(store)
        } else {
            notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    val conversationMicrophone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) converse() else calls?.blocked(store.sessionId)
    }
    val startConversation = {
        focusManager.clearFocus()
        notice = null
        if (context.allows(Manifest.permission.RECORD_AUDIO)) converse() else conversationMicrophone.launch(Manifest.permission.RECORD_AUDIO)
    }
    // A picture still being read counts: Send shows, and waits for it.
    val hasDraft = text.isNotBlank() || picked.isNotEmpty() || files.preparing
    val listening = dictation != null
    val canSend = composer.canSend && !listening
    val finishing = dictation?.finishing == true
    // Voice input would take a running conversation's microphone.
    val voiceInput = (voiceAvailable && !call.active) || listening
    val holds = SendPlace.holds(hasDraft, running, listening, offersConversation, callHere)
    val placeRoom = SendPlace.takesRoom(holds, listening, roomAtListen, awaitingStop = sentAt != null)
    LaunchedEffect(running) { if (running) sentAt = null }
    LaunchedEffect(sentAt) {
        val sent = sentAt ?: return@LaunchedEffect
        delay(SendPlace.STOP_WAIT_MS)
        if (sentAt == sent) sentAt = null
    }
    // 44 dp for each control on the text's line: Send's place while it takes room, and voice
    // input; during a voice conversation Mute, and its end before it with a draft. With none, the
    // text runs to the edge, as on the left.
    val controls = (if (placeRoom) 1 else 0) + (if (voiceInput || callHere) 1 else 0) + (if (callHere && hasDraft) 1 else 0)
    val compactTrailing = if (controls == 0) 18.dp else 7.dp + 44.dp * controls
    val compactInsets = 51.dp + compactTrailing
    val multiline = remember(shownText, fieldWidth, compactInsets, textStyle) {
        val width = fieldWidth - with(density) { compactInsets.roundToPx() }
        text.isNotEmpty() && width > 0 && measurer.measure(shownText, textStyle, constraints = Constraints(maxWidth = width)).lineCount > 1
    }
    // Past six lines at the full width the field offers Expand, up to twelve, as on iOS. It folds
    // again once the text is back under six lines, and when it is sent or cleared.
    var expanded by remember(store.sessionId) { mutableStateOf(false) }
    val overflows = remember(shownText, fieldWidth, textStyle) {
        val width = fieldWidth - with(density) { 36.dp.roundToPx() }
        text.isNotEmpty() && width > 0 && measurer.measure(shownText, textStyle, constraints = Constraints(maxWidth = width)).lineCount > FOLDED_LINES
    }
    LaunchedEffect(overflows) { if (!overflows) expanded = false }
    val showsExpansion = (overflows || expanded) && !listening && !compactEditing && !callHere
    // As on iOS: one line with + and Send beside the text while it rests; once it has focus,
    // more lines, photos or dictation, the text takes the full width and the controls a row below.
    val rows = !compactEditing && (focused || multiline || '\n' in text || picked.isNotEmpty() || files.preparing || dictation != null || callHere || hold.aloft)
    val send = send@{
        if (dictation != null || !composer.send()) return@send
        sentAt = SystemClock.uptimeMillis()
        notice = null
        calls?.edited(store.sessionId)
        onSent()
    }
    val showsModel = rows && store.concierge && !store.blank && !listening && !callHere && !hold.aloft

    // One tap starts voice input, one stops it.
    val toggleVoice = {
        calls?.edited(store.sessionId)
        val active = dictation
        if (active == null) {
            roomAtListen = placeRoom
            hint = null
        } else {
            tapDictated = true
        }
        when {
            active != null -> active.stop()
            context.allows(Manifest.permission.RECORD_AUDIO) -> startDictation()
            else -> microphone.launch(Manifest.permission.RECORD_AUDIO)
        }
    }
    // Folded, Send's place can have just left from under the finger:
    // the second tap of a double tap on it lands here.
    val tapVoice by rememberUpdatedState { if (placeRoom) toggleVoice() else tapPlace(SendPlace.Control.Listen, toggleVoice) }
    val imeVisible = WindowInsets.isImeVisible
    val keyboard = LocalSoftwareKeyboardController.current
    // On the microphone, listening starts as the finger goes down, so a hold keeps its first words;
    // what the touch was shows once it ends. On the field it starts with the hold: until then the
    // touch may be a tap for the keyboard.
    val pressed = { onField: Boolean, finger: Offset, atMs: Long ->
        val allowed = context.allows(Manifest.permission.RECORD_AUDIO)
        val listen = {
            keepsKeyboard = imeVisible
            tapVoice()
            dictation?.finishing == false
        }
        // A dropped second tap, or a microphone that failed at once: the rest of the touch does nothing.
        val started = onField || !allowed || listen()
        hold.begin(atMs, finger, density.density, stayed = onField) {
            when {
                !started -> false
                allowed -> (if (onField) listen() else dictation?.finishing == false).also {
                    if (!it) return@also
                    holdHint.learned()
                    // A field with focus but no keyboard would bring the keyboard up once listening ends.
                    if (!keepsKeyboard) focusManager.clearFocus()
                }
                else -> {
                    // The system's question takes the touch, so a first hold asks instead of listening.
                    holdMicrophone.launch(Manifest.permission.RECORD_AUDIO)
                    false
                }
            }
        }
        if (!started) hold.drop()
    }
    val released = { release: HoldPress.Release ->
        when (release) {
            HoldPress.Release.Tap -> {
                keepsKeyboard = false
                // It only asks for the microphone, or listening began as the finger went down.
                if (dictation == null) tapVoice()
            }
            is HoldPress.Release.Hold -> when (release.target) {
                // The words wait in the field for the attachment they belong with.
                ReleaseTarget.Send -> if (files.preparing) dictation?.stop() else dictation?.stop {
                    tapDictated = false
                    // Nor does an unsent message that came back meanwhile go out with them.
                    if (unmixed()) send()
                }
                ReleaseTarget.Cancel -> dictation?.let {
                    it.cancel()
                    write("")
                }
                ReleaseTarget.Edit -> {
                    keepsKeyboard = true
                    dictation?.stop()
                    focus.requestFocus()
                    keyboard?.show()
                }
            }
        }
        Unit
    }
    // The words so far stay in the field, unsent.
    val taken = {
        dictation?.stop()
        Unit
    }
    val explores = exploresByTouch()
    // Holding the field talks while it is empty with no keyboard up. Otherwise a long press there is
    // the system's: paste, selection, moving the cursor. On a tablet it always is, for the pen
    // writes in an empty field.
    val fieldHolds = voiceInput && !listening && text.isEmpty() && canEdit && composer.ready && !imeVisible && holdFits &&
        LocalConfiguration.current.smallestScreenWidthDp < 600 && !explores
    // One haptic as a hold starts, once the microphone runs, and one each time its target changes, as on iOS.
    // ViewCompat, which falls back to an older effect: Compose's own does nothing before Android 14.
    val view = LocalView.current
    val felt = hold.target.takeIf { listening && !finishing }
    LaunchedEffect(felt) {
        if (felt != null) ViewCompat.performHapticFeedback(view, HapticFeedbackConstantsCompat.GESTURE_THRESHOLD_ACTIVATE)
    }

    Column(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 8.dp).navigationBarsPadding().holdRoom(hold),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        val grow = MaterialTheme.motionScheme.defaultSpatialSpec<Float>()
        val fade = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
        // As it last was, while it leaves.
        var lastCall by remember { mutableStateOf(call) }
        if (callHere) lastCall = call
        AnimatedVisibility(
            // On a landscape phone the keyboard leaves room for the field only.
            visible = callHere && !compactEditing,
            enter = scaleIn(grow, initialScale = 0.9f, transformOrigin = TransformOrigin(0.5f, 1f)) + fadeIn(fade),
            exit = scaleOut(grow, targetScale = 0.9f, transformOrigin = TransformOrigin(0.5f, 1f)) + fadeOut(fade),
            modifier = Modifier.align(Alignment.CenterHorizontally),
        ) { VoiceCapsule(lastCall, level = { calls?.level() ?: 0f }) }
        if (replyTo != null) QuoteBar(replyTo) { composer.replyTo = null }
        // Glass over the chat, which scrolls on under it (Backdrop.kt).
        val lifted by animateDpAsState(if (holding) 10.dp else 2.dp, label = "lifted")
        val panel = holdColors().panel
        GlassSurface(shape = RoundedCornerShape(25.dp), shadowElevation = lifted, modifier = Modifier.fillMaxWidth()) {
            // Solid during a hold, like the arc under it: they lie over the chat.
            Column(Modifier.drawBehind { drawRect(panel, alpha = hold.area.value) }.animateContentSize()) {
                ComposerModelMenu(model, store, workspace, shown = showsModel, Modifier.align(Alignment.End))
                if (composer.failed) {
                    DraftRecovery(onRetry = { composer.retry() }, onContinue = { composer.retry(setAside = true) })
                }
                val fieldNotice = if (files.tooLarge) R.string.attachments_too_large else notice
                if (fieldNotice == null && callNotice != null) {
                    VoiceConversationNotice(callNotice, Modifier.padding(start = 18.dp, end = 18.dp, top = 10.dp))
                }
                fieldNotice?.let {
                    Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 10.dp))
                }
                hint?.takeIf { fieldNotice == null && callNotice == null }?.let {
                    HoldHintLine(stringResource(it)) {
                        holdHint.learned()
                        hint = null
                    }
                }
                if (picked.isNotEmpty() || files.preparing) {
                    Thumbnails(picked, loading = files.preparingPhotos + files.preparingFiles, onRemove = files::remove)
                }
                // One field and one set of controls in every shape, so the field keeps its focus.
                Box(Modifier.onSizeChanged { fieldWidth = it.width }) {
                    val trailing by animateDpAsState(if (rows) 18.dp else compactTrailing, MaterialTheme.motionScheme.defaultSpatialSpec(), label = "trailing")
                    val dropped = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.32f)
                    CompositionLocalProvider(LocalClipboard provides rememberDeviceClipboard()) {
                        WithDeviceKeyboard(deviceEdits) {
                            BasicTextField(
                                state = field,
                                inputTransformation = remember(deviceEdits) { InputTransformation { if (dictation != null) revertAllChanges() }.then(deviceEdits) },
                                // On Cancel, the words that letting go drops fade.
                                outputTransformation = remember(dropped) {
                                    OutputTransformation {
                                        val from = shownDevices(asCharSequence().take(wordsFrom).toString()).length
                                        with(ShowDevices) { transformOutput() }
                                        if (hold.target == ReleaseTarget.Cancel && from < length) addStyle(SpanStyle(color = dropped), from, length)
                                    }
                                },
                                onTextLayout = { layout = it },
                                scrollState = scroll,
                                enabled = canEdit,
                                // A field that only reads loses the keyboard. One that keeps it takes no typing either.
                                readOnly = listening && !keepsKeyboard,
                                textStyle = textStyle,
                                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                                lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = when {
                                    compactEditing -> 2
                                    // Above the keyboard, a hold leaves the chat some room.
                                    holding && keepsKeyboard -> 3
                                    expanded -> EXPANDED_LINES
                                    else -> FOLDED_LINES
                                }),
                                decorator = TextFieldDecorator { inner ->
                                    Box {
                                        if (text.isEmpty()) {
                                            val style = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp, color = MaterialTheme.colorScheme.outline)
                                            if (chatName != null && !listening && !inThread) {
                                                NamedPlaceholder(chatName, style)
                                            } else {
                                                Text(
                                                    stringResource(
                                                        when {
                                                            finishing -> R.string.transcribing
                                                            listening -> R.string.listening
                                                            inThread -> R.string.message_in_thread
                                                            !store.concierge -> R.string.reply_to_task
                                                            else -> R.string.message
                                                        },
                                                    ),
                                                    style = style,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }
                                        Box(
                                            Modifier.drawBehind {
                                                val lines = layout?.invoke() ?: return@drawBehind
                                                clipRect { translate(top = -scroll.value.toFloat()) { drawDevices(lines, deviceFill, deviceIcon, textStyle.color) } }
                                            },
                                        ) { inner() }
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
                        }
                    }
                    // It stays while a finger is on it: listening makes the field one that starts no hold.
                    var fieldHeld by remember { mutableStateOf(false) }
                    if (fieldHolds || fieldHeld) {
                        HoldField(
                            press = hold,
                            takes = { fieldHolds },
                            onTap = {
                                focus.requestFocus()
                                keyboard?.show()
                            },
                            onHold = { finger, atMs ->
                                fieldHeld = true
                                pressed(true, finger, atMs)
                            },
                            onRelease = released,
                            onTaken = taken,
                            onOver = { fieldHeld = false },
                            modifier = Modifier.matchParentSize(),
                        )
                    }
                    // One waveform at a time: each takes the steps out of the same sound.
                    dictation?.takeIf { rows && !finishing }?.let {
                        val row = Modifier.align(Alignment.BottomCenter).padding(bottom = 11.dp).fillMaxWidth().height(28.dp)
                        if (holding) {
                            HeldWaveform(it.sound, row.alpha(if (hold.target == ReleaseTarget.Cancel) 0.35f else 1f))
                        } else {
                            // Between + and the controls on the row below the words, as on iOS.
                            VoiceWaveform(it.sound, row.padding(horizontal = 96.dp))
                        }
                    }
                    // The arc takes the place of every control during a hold.
                    val hidden = Modifier.alpha(if (holding) 0f else 1f)
                    Box(hidden.align(Alignment.BottomStart).padding(start = 7.dp, bottom = 7.dp)) {
                        ComposerButton(onClick = { menu = true }, label = stringResource(R.string.attachment), enabled = canEdit && !callHere && !holding) {
                            Icon(RomeIcons.Add, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                        }
                        RomeMenu(
                            expanded = canEdit && menu && !callHere,
                            // Keep the composer as the keyboard's target while the menu handles Back.
                            properties = PopupProperties(flags = FLAG_WATCH_OUTSIDE_TOUCH or FLAG_ALT_FOCUSABLE_IM),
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
                    Row(hidden.align(Alignment.BottomEnd).padding(start = 51.dp, end = 7.dp, bottom = 7.dp)) {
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
                        if (showsModel) ComposerModelButton(model, store, workspace, Modifier.weight(1f, fill = false))
                        if (callHere) {
                            // Before Mute, so the first typed letter leaves Mute where it was.
                            AnimatedVisibility(
                                visible = hasDraft,
                                enter = expandHorizontally(spatial, expandFrom = Alignment.End) + fadeIn(effects),
                                exit = shrinkHorizontally(spatial, shrinkTowards = Alignment.End) + fadeOut(effects),
                            ) {
                                ComposerButton(
                                    onClick = { tapPlace(SendPlace.Control.End) { calls?.end() } },
                                    label = stringResource(R.string.voice_conversation_end),
                                    modifier = Modifier.padding(end = 8.dp),
                                ) {
                                    Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                                }
                            }
                            // Muted, it fills and squares off, as Expressive's toggles do.
                            val corner by animateDpAsState(if (call.muted) 11.dp else 18.dp, MaterialTheme.motionScheme.fastSpatialSpec(), label = "mute")
                            ComposerButton(
                                onClick = { calls?.toggleMute() },
                                label = stringResource(if (call.muted) R.string.unmute else R.string.mute),
                                fill = if (call.muted) MaterialTheme.colorScheme.onSurface else Color.Transparent,
                                shape = RoundedCornerShape(corner.coerceAtLeast(0.dp)),
                            ) {
                                Icon(
                                    if (call.muted) RomeIcons.MicOff else RomeIcons.Mic,
                                    contentDescription = null,
                                    tint = if (call.muted) MaterialTheme.colorScheme.surface else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(22.dp),
                                )
                            }
                        }
                        if (voiceInput) {
                            val interactions = remember { MutableInteractionSource() }
                            ComposerButton(
                                onClick = { tapVoice() },
                                enabled = canEdit && !finishing,
                                label = stringResource(when {
                                    finishing -> R.string.transcribing
                                    listening -> R.string.stop_voice_input
                                    else -> R.string.start_voice_input
                                }),
                                fill = if (listening) MaterialTheme.colorScheme.primaryContainer else Color.Transparent,
                                interactions = interactions,
                                touches = Modifier.holdsMicrophone(
                                    press = hold,
                                    interactions = interactions,
                                    // The tap that stops listening is the button's own.
                                    takes = { holdFits && dictation == null && composer.canEdit },
                                    onDown = { finger, atMs -> pressed(false, finger, atMs) },
                                    onRelease = released,
                                    onTaken = taken,
                                ),
                            ) {
                                if (finishing) {
                                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                                } else if (listening) {
                                    Box(Modifier.size(12.dp).background(MaterialTheme.colorScheme.primary, RoundedCornerShape(3.dp)))
                                } else {
                                    Icon(RomeIcons.Mic, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
                                }
                            }
                        }
                        // Send's place: Send once there is something to send, else a voice conversation's
                        // end, Stop while a turn runs, or a voice conversation to start. It slides in and out on Expressive's spatial
                        // spring, and while it leaves it draws what it last held.
                        var leaving by remember { mutableStateOf<SendPlace.Control?>(null) }
                        SideEffect { if (placeRoom) leaving = holds }
                        AnimatedVisibility(
                            visible = placeRoom,
                            enter = expandHorizontally(spatial, expandFrom = Alignment.Start) + scaleIn(scale, initialScale = 0.6f) + fadeIn(effects),
                            exit = shrinkHorizontally(spatial, shrinkTowards = Alignment.Start) + scaleOut(scale, targetScale = 0.6f) + fadeOut(effects),
                        ) {
                            Box(Modifier.padding(start = if (voiceInput || callHere) 8.dp else 0.dp)) {
                                when (if (placeRoom) holds else leaving) {
                                    SendPlace.Control.Stop -> ComposerButton(
                                        onClick = { tapPlace(SendPlace.Control.Stop, store::stopTurn) },
                                        label = stringResource(R.string.stop),
                                        fill = MaterialTheme.colorScheme.onSurface,
                                        enabled = !stopping,
                                    ) {
                                        Box(Modifier.size(12.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(3.dp)))
                                    }
                                    SendPlace.Control.Send -> ComposerButton(
                                        onClick = {
                                            tapPlace(SendPlace.Control.Send) {
                                                send()
                                                if (tapDictated && voiceInput && holdFits && !explores && holdHint.take()) hint = R.string.hold_hint
                                                tapDictated = false
                                            }
                                        },
                                        label = stringResource(R.string.send),
                                        fill = MaterialTheme.colorScheme.primary,
                                        enabled = canSend,
                                    ) {
                                        Icon(RomeIcons.ArrowUp, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary, modifier = Modifier.size(20.dp))
                                    }
                                    // Filled as Send is, so it never reads as voice input's microphone beside it.
                                    SendPlace.Control.Voice -> ComposerButton(
                                        onClick = { tapPlace(SendPlace.Control.Voice, startConversation) },
                                        label = stringResource(R.string.voice_conversation),
                                        fill = MaterialTheme.colorScheme.primary,
                                    ) {
                                        Icon(RomeIcons.Voice, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary, modifier = Modifier.size(20.dp))
                                    }
                                    SendPlace.Control.End -> ComposerButton(
                                        onClick = { tapPlace(SendPlace.Control.End) { calls?.end() } },
                                        label = stringResource(R.string.voice_conversation_end),
                                        fill = MaterialTheme.colorScheme.primary,
                                    ) {
                                        Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary, modifier = Modifier.size(20.dp))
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
 * while it holds a control, so an empty field with none gives the row to the text and voice input
 * sits at the edge, moving one place left as Send slides in.
 */
internal object SendPlace {
    /** What the place holds, and `Listen` for voice input's taps while the place is folded. */
    enum class Control { Send, Stop, Voice, End, Listen }

    class Tap(val control: Control, val atMs: Long)

    /** How long a send keeps the place for its turn's Stop. */
    const val STOP_WAIT_MS = 3_000L

    /** How soon after a tap on the place a tap on what replaced it is dropped. */
    const val DOUBLE_TAP_MS = 600L

    /**
     * Send shows with a draft, during a voice conversation too, and waits for dictation to
     * finish. Otherwise the conversation's end while one talks in this chat: talking over Rome
     * stops its turn. Else Stop while a turn runs, or a voice conversation where one is offered.
     * While listening, the field's stop is voice input's, so an empty field holds nothing.
     */
    fun holds(hasDraft: Boolean, running: Boolean, listening: Boolean, offersConversation: Boolean = false, inConversation: Boolean = false): Control? = when {
        hasDraft -> Control.Send
        inConversation -> Control.End
        listening -> null
        running -> Control.Stop
        offersConversation -> Control.Voice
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

private fun Context.allows(permission: String): Boolean =
    ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

/** A 36 dp round control of the composer, on `fill`. */
@Composable
private fun ComposerButton(
    onClick: () -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    fill: Color = Color.Transparent,
    enabled: Boolean = true,
    shape: Shape = CircleShape,
    interactions: MutableInteractionSource? = null,
    /** Takes some touches before the click does. */
    touches: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(36.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(fill)
            .clickable(interactions, LocalIndication.current, enabled = enabled, onClick = onClick)
            .then(touches)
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
                modifier = Modifier.size(48.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onCancel).semantics { contentDescription = cancel },
            ) {
                Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
            }
        }
    }
}

@Composable
internal fun Thumbnails(files: List<PickedFile>, loading: Int, onRemove: (PickedFile) -> Unit) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(start = 12.dp, end = 12.dp, top = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (file in files) {
            val name = file.file.name
            val photo = Upload(name, file.localUri).isImage
            val remove = stringResource(R.string.remove_item, name)
            val tile = Modifier.size(if (photo) 64.dp else 180.dp, 64.dp)
                .clip(RoundedCornerShape(12.dp)).background(surfaceColors().fill)
            Box(tile) {
                if (photo) {
                    AsyncImage(model = file.localUri, contentDescription = name, contentScale = ContentScale.Crop, modifier = Modifier.matchParentSize())
                } else {
                    Row(Modifier.align(Alignment.CenterStart).padding(start = 10.dp, end = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(RomeIcons.File, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(6.dp))
                        Text(name, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    }
                }
                Box(
                    contentAlignment = if (photo) Alignment.TopEnd else Alignment.Center,
                    modifier = Modifier.align(if (photo) Alignment.TopEnd else Alignment.CenterEnd)
                        .size(48.dp)
                        .clickable(role = Role.Button) { onRemove(file) }
                        .semantics { contentDescription = remove }
                        .padding(4.dp),
                ) {
                    Box(Modifier.size(20.dp).background(MaterialTheme.colorScheme.inverseSurface, CircleShape), contentAlignment = Alignment.Center) {
                        Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.inverseOnSurface, modifier = Modifier.size(14.dp))
                    }
                }
            }
        }
        repeat(loading) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(64.dp).clip(RoundedCornerShape(12.dp)).background(surfaceColors().fill),
            ) {
                CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
            }
        }
    }
}

@Composable
private fun DraftRecovery(onRetry: () -> Unit, onContinue: () -> Unit) {
    var confirm by remember { mutableStateOf(false) }
    Text(stringResource(R.string.draft_restore_failed), modifier = Modifier.padding(start = 18.dp, top = 10.dp))
    Row(Modifier.padding(horizontal = 8.dp)) {
        TextButton(onClick = onRetry) { Text(stringResource(R.string.retry)) }
        TextButton(onClick = { confirm = true }) { Text(stringResource(R.string.draft_set_aside)) }
    }
    if (confirm) {
        AlertDialog(
            onDismissRequest = { confirm = false },
            title = { Text(stringResource(R.string.draft_set_aside_title)) },
            text = { Text(stringResource(R.string.draft_set_aside_body)) },
            confirmButton = {
                TextButton(onClick = onContinue) { Text(stringResource(R.string.draft_set_aside)) }
            },
            dismissButton = {
                TextButton(onClick = { confirm = false }) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }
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
