package cc.romeos.mobile.ui

import android.os.SystemClock
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.runsOn
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.voice.Call

/** The Concierge's name, or "Rome" when the guardian named it nothing. */
@Composable
fun agentDisplayName(name: String?): String = name ?: stringResource(R.string.rome_name)

/**
 * The mascot in its round avatar, drawn at 28/50 of the disc as on iOS. It blinks now and then;
 * while the Concierge works it bobs, glances and nods; each new [pokes] plays a tap's reaction.
 */
@Composable
fun MascotAvatar(size: Dp, busy: Boolean, modifier: Modifier = Modifier, pokes: Int = 0) {
    Surface(
        shape = CircleShape,
        color = surfaceColors().elevated,
        modifier = modifier.size(size).border(0.5.dp, surfaceColors().hair, CircleShape),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Mascot(Modifier.fillMaxHeight(28f / 50f), alive = busy, blinks = true, pokes = pokes)
        }
    }
}

/**
 * An app chat's avatar: the mascot's disc with the app's icon cut round inside it, at 39/50 of
 * the disc as on iOS. [icon] draws at the size it is given and scales as one picture when the
 * disc is laid out smaller (the Agent page's header folding, its zoom).
 */
@Composable
fun AppAvatar(size: Dp, modifier: Modifier = Modifier, icon: @Composable (Dp) -> Unit) {
    val tile = size * (39f / 50f)
    Surface(
        shape = CircleShape,
        color = surfaceColors().elevated,
        modifier = modifier.size(size).border(0.5.dp, surfaceColors().hair, CircleShape),
    ) {
        Box(
            Modifier.layout { measurable, constraints ->
                val drawn = measurable.measure(Constraints.fixed(tile.roundToPx(), tile.roundToPx()))
                val scale = constraints.maxWidth / size.toPx()
                layout(constraints.maxWidth, constraints.maxHeight) {
                    drawn.placeWithLayer((constraints.maxWidth - drawn.width) / 2, (constraints.maxHeight - drawn.height) / 2) {
                        scaleX = scale
                        scaleY = scale
                    }
                }
            }.clip(CircleShape),
        ) { icon(tile) }
    }
}

/** The line under the name while the Concierge does something in the chat. */
@Composable
private fun activityTitle(line: ActivityLine): String = when (line) {
    is ActivityLine.Tasks -> line.title
    is ActivityLine.Known -> stringResource(
        when (line.key) {
            "needsYou" -> R.string.status_needs_you
            "startingTask" -> R.string.status_startingTask
            "messagingTask" -> R.string.status_messagingTask
            "readingChat" -> R.string.status_readingChat
            "stoppingTask" -> R.string.status_stoppingTask
            "updatingTasks" -> R.string.status_updatingTasks
            "startingTopic" -> R.string.status_startingTopic
            "checkingFollows" -> R.string.status_checkingFollows
            "searchingWeb" -> R.string.status_searchingWeb
            "readingPage" -> R.string.status_readingPage
            "tidyingUp" -> R.string.status_tidyingUp
            else -> R.string.working_on_it
        },
    )
}

/** The side slots: as wide as the right capsule's two buttons with its phone, so the identity sits in the middle. */
private val SIDE = 88.dp
/** The header row: the avatar with its name tag over the lower edge; the buttons centre on it. */
private val ROW = 66.dp

/**
 * A Concierge chat's header, floating over the transcript as iOS has it: the drawer button,
 * the mascot in the middle with the Concierge's name on a tag over its lower edge and what it
 * does now in a capsule below, and one capsule with the phone and the overflow menu. The page
 * shows through a fade from the top, so the transcript scrolls under it. While a voice
 * conversation talks in the chat, the avatar grows into its card ([VoiceCallCard]); folded, the
 * avatar opens the card again, the time takes the name's place, and End the phone's.
 */
@Composable
internal fun FloatingChatHeader(
    name: String,
    line: ActivityLine?,
    /** A topic chat's name, atop the overflow menu; null in the main Chat. */
    topic: String?,
    onMenu: () -> Unit,
    onAgent: (AgentTab) -> Unit,
    /** A reply chain is in focus: a close button takes the place of the phone and the menu. */
    onCloseThread: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    /** The chat whose Agent page grows out of the avatar ([agentZoomSource]); null for none. */
    zoomSource: ChatStore? = null,
    /** A reply waits unread in another chat of the drawer: an orange dot on its button. */
    menuDot: Boolean = false,
    /** A new topic chat before its first message: there is no chat yet to act on, so the right holds the phone alone. */
    blank: Boolean = false,
    /** The chat as the drawer lists it, whose row's choices the overflow menu has too, done by [actions]; null while not listed. */
    chat: ConciergeChat? = null,
    actions: TopicActions? = null,
    /** The chat's Settings, in the overflow menu; null while the chat has none to show (an archived chat). */
    onSettings: (() -> Unit)? = null,
    /** Opens share mode, in the overflow menu; null while the chat has nothing to share. */
    onShare: (() -> Unit)? = null,
    /** Starts a voice conversation in the chat; null where none is offered. */
    onCall: (() -> Unit)? = null,
    /** The voice conversation while it talks in this chat. */
    call: HeaderCall? = null,
    /** Shared with the header this one takes the place of; null for its own. */
    callMotion: CallCardMotion? = null,
    /** The Rome is still opening (what shows is what this phone kept): the drawer button turns. */
    opening: Boolean = false,
    /** An app chat's app icon, drawn at the size given, in place of the mascot; [name] is then the app's. */
    tile: (@Composable (Dp) -> Unit)? = null,
    /** Opens an app chat's app from the avatar; null when there is none to open: the tap opens the Agent page. */
    onOpenApp: (() -> Unit)? = null,
    /** Over a page, as an app's chat over its app: Back in place of the drawer button, and [onMenu] goes back. */
    backs: Boolean = false,
) {
    val page = MaterialTheme.colorScheme.background
    val open = call != null && !call.now.folded
    val folded = call?.takeIf { it.now.folded }
    // As it last was, while its card leaves.
    var lastCall by remember { mutableStateOf(call) }
    if (call != null) lastCall = call
    val motion = remember(callMotion) { (callMotion ?: CallCardMotion()).also { it.shown(open) } }
    LaunchedEffect(motion, open) { motion.move(open) }
    // End can take the fold button's place, and the phone takes End's: the second tap of a double tap does nothing there.
    val gaveWay = remember { longArrayOf(-SendPlace.DOUBLE_TAP_MS) }
    val takesTap = { SystemClock.uptimeMillis() - gaveWay[0] >= SendPlace.DOUBLE_TAP_MS }
    // The avatar and the card's middle take each other's place too: a double tap opens the card, or folds it, once.
    val turnedAt = remember { longArrayOf(-SendPlace.DOUBLE_TAP_MS) }
    val turns = {
        val now = SystemClock.uptimeMillis()
        (now - turnedAt[0] >= SendPlace.DOUBLE_TAP_MS).also { if (it) turnedAt[0] = now }
    }
    val phone = when {
        folded != null -> HeaderPhone(hangsUp = true) {
            if (takesTap()) {
                gaveWay[0] = SystemClock.uptimeMillis()
                folded.end()
            }
        }
        onCall != null -> HeaderPhone(hangsUp = false) {
            if (takesTap()) {
                // The card opens over the phone too.
                turnedAt[0] = SystemClock.uptimeMillis()
                onCall()
            }
        }
        else -> null
    }
    var cardHeight by remember { mutableIntStateOf(0) }
    val cardShown by remember(motion) { derivedStateOf { motion.growth > 0f } }
    Box(modifier.fillMaxWidth()) {
    // Beside the agent the page is solid. Rows slip under the bar's lower half, and are clear at its foot.
    Spacer(
        Modifier.matchParentSize().drawBehind {
            if (motion.growth == 0f) return@drawBehind
            val foot = cardHeight - CallCard.GAP.toPx()
            val fade = Brush.verticalGradient(listOf(page, page.copy(alpha = 0f)), startY = foot - CallCard.BAR.toPx() / 2, endY = foot)
            drawRect(fade, size = Size(size.width, foot), alpha = motion.growth)
        },
    )
    // Hidden, they take no taps either, until the card is gone: a double tap on its End would reach one.
    if (open || cardShown) {
        Spacer(
            Modifier
                .layout { measurable, constraints ->
                    val rows = measurable.measure(Constraints.fixed(constraints.maxWidth, (cardHeight - CallCard.GAP.roundToPx()).coerceAtLeast(0)))
                    layout(rows.width, 0) { rows.place(0, 0) }
                }
                .pointerInput(Unit) { detectTapGestures { } },
        )
    }
    Box(
        Modifier
            .fillMaxWidth()
            .background(
                // Nearly the page behind the buttons, then easing out to clear under the
                // name tag and status, where the transcript shows through.
                Brush.verticalGradient(
                    0f to page.copy(alpha = 0.98f),
                    0.5f to page.copy(alpha = 0.93f),
                    0.75f to page.copy(alpha = 0.6f),
                    1f to page.copy(alpha = 0f),
                ),
            )
            .statusBarsPadding()
            .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 20.dp),
    ) {
        Row(verticalAlignment = Alignment.Top) {
            Box(Modifier.width(SIDE).height(ROW), contentAlignment = Alignment.CenterStart) {
                if (backs) {
                    GlassCircleButton(onClick = onMenu, label = stringResource(R.string.back)) {
                        Icon(RomeIcons.ArrowBack, contentDescription = null)
                    }
                } else if (LocalFold.current == null) {
                    val label = stringResource(R.string.open_menu)
                    val unread = stringResource(R.string.unread_elsewhere)
                    GlassCircleButton(onClick = onMenu, label = if (menuDot) "$label, $unread" else label) {
                        if (opening) {
                            androidx.compose.material3.CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        } else {
                            BadgedBox(badge = { if (menuDot) Badge(containerColor = MaterialTheme.colorScheme.primary) }) {
                                Icon(RomeIcons.Menu, contentDescription = null)
                            }
                        }
                    }
                }
            }
            // The open card shows both, over the avatar.
            Box(if (open) Modifier.weight(1f).clearAndSetSemantics { } else Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                ChatIdentity(
                    name,
                    line,
                    zoomSource = zoomSource,
                    tile = tile,
                    call = folded?.now,
                    covered = open,
                    grown = { motion.growth },
                    onOpen = if (folded != null) ({ if (turns()) folded.setFolded(false) }) else onOpenApp ?: { onAgent(AgentTab.Tasks) },
                )
            }
            Box(Modifier.width(SIDE).height(ROW), contentAlignment = Alignment.CenterEnd) {
                if (onCloseThread != null) {
                    GlassCircleButton(onClick = onCloseThread, label = stringResource(R.string.close_reply_chain)) {
                        Icon(RomeIcons.Close, contentDescription = null)
                    }
                } else if (blank) {
                    if (phone != null) GlassCircleButton(onClick = phone.onTap, label = phone.label()) { phone.Glyph() }
                } else {
                    ChatHeaderActions(topic, onAgent, chat, actions, onSettings, onShare, phone)
                }
            }
        }
    }
    // Over the avatar as it shrinks back too, but only open does the header reach down to its foot.
    lastCall?.takeIf { open || cardShown }?.let { shown ->
        Box(
            Modifier
                .fillMaxWidth()
                .layout { measurable, constraints ->
                    val card = measurable.measure(constraints)
                    layout(card.width, if (open) card.height else 0) { card.place(0, 0) }
                }
                .onSizeChanged { if (it.height > 0) cardHeight = it.height }
                .statusBarsPadding()
                .padding(start = CallCard.SIDE, end = CallCard.SIDE, top = 4.dp, bottom = CallCard.GAP),
            contentAlignment = Alignment.TopCenter,
        ) {
            VoiceCallCard(
                shown,
                name,
                open,
                motion,
                onFold = {
                    if (turns()) {
                        gaveWay[0] = SystemClock.uptimeMillis()
                        shown.setFolded(true)
                    }
                },
                tile = tile,
            )
        }
    }
    }
}

/** What the header's phone does now: starts a voice conversation, or ends the one folded into the avatar. */
internal class HeaderPhone(val hangsUp: Boolean, val onTap: () -> Unit) {
    @Composable
    fun label(): String = stringResource(if (hangsUp) R.string.voice_conversation_end else R.string.voice_conversation)

    @Composable
    fun Glyph() {
        Icon(
            if (hangsUp) RomeIcons.CallEnd else RomeIcons.Call,
            contentDescription = null,
            tint = if (hangsUp) MaterialTheme.colorScheme.error else LocalContentColor.current,
            modifier = Modifier.size(22.dp),
        )
    }
}

/** A round button on a glass disc: the page shows faintly through it. */
@Composable
fun GlassCircleButton(onClick: () -> Unit, label: String, content: @Composable () -> Unit) {
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = surfaceColors().glass,
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, surfaceColors().hair),
        modifier = Modifier.size(44.dp).semantics { contentDescription = label },
    ) {
        Box(contentAlignment = Alignment.Center) { content() }
    }
}

/**
 * The Concierge's identity in the middle of the header: a round avatar with the mascot, a
 * small name tag over its lower edge, and while it does something, the status in a capsule
 * of its own below. A tap opens the Agent page. An app chat shows its app's icon ([tile]), and
 * a tap opens the app. A voice conversation folded into it ([call]) shows its time in the name's
 * place, and a tap opens its card.
 */
@Composable
internal fun ChatIdentity(
    name: String,
    line: ActivityLine?,
    zoomSource: ChatStore? = null,
    tile: (@Composable (Dp) -> Unit)? = null,
    call: Call? = null,
    /** Its card is open over the avatar, where nothing moves meanwhile. */
    covered: Boolean = false,
    /** How far a call's card has grown over the avatar: the capsules, wider than the avatar, leave as it starts. */
    grown: () -> Float = { 0f },
    onOpen: () -> Unit,
) {
    val title = line?.let { activityTitle(it) }
    val count = if (line is ActivityLine.Tasks && line.more > 0) " +${line.more}" else ""
    // Each tap pokes the mascot as the Agent page opens, as on iOS.
    var pokes by remember { mutableIntStateOf(0) }
    val callWords = call?.let { callWords(it, inCard = false) }
    val showCall = stringResource(R.string.voice_conversation_show)
    val capsules = Modifier.graphicsLayer { alpha = (1f - grown() * 12f).coerceAtLeast(0f) }
    // One element for TalkBack, as on iOS: "name, status", a button.
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier
            .clickable(enabled = !covered, role = Role.Button, interactionSource = null, indication = null) {
                if (call == null) pokes += 1
                onOpen()
            }
            .clearAndSetSemantics {
                contentDescription = if (call != null) showCall else if (title == null) name else "$name, $title$count"
                if (callWords != null) {
                    stateDescription = callWords
                    liveRegion = LiveRegionMode.Polite
                }
                role = Role.Button
                heading()
                onClick { onOpen(); true }
            },
    ) {
        Box {
            Spacer(Modifier.matchParentSize().agentZoomSource(zoomSource))
            // A call's card starts as this disc and leaves its place.
            val avatar = Modifier.graphicsLayer { alpha = if (grown() > 0f) 0f else 1f }.agentAvatar(zoomSource).shadow(3.dp, CircleShape)
            if (tile != null) {
                AppAvatar(AgentZoom.avatarSize, avatar, tile)
            } else {
                MascotAvatar(AgentZoom.avatarSize, busy = line?.busy == true && call == null && !covered, modifier = avatar, pokes = pokes)
            }
        }
        Capsule(capsules.offset(y = (-6).dp)) {
            val tag = Modifier.widthIn(max = 120.dp).padding(horizontal = 8.dp, vertical = 2.dp)
            if (call != null) {
                CallLine(call, inCard = false, MaterialTheme.typography.labelMedium.copy(color = MaterialTheme.colorScheme.tertiary), tag)
            } else {
                Text(name, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = tag)
            }
        }
        if (line != null && title != null) {
            val busy = line.busy
            val pulse = if (busy) {
                rememberInfiniteTransition(label = "status").animateFloat(0.55f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "pulse").value
            } else {
                1f
            }
            Capsule(capsules.offset(y = (-2).dp)) {
                val style = MaterialTheme.typography.labelMedium.copy(color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = pulse))
                Row(Modifier.widthIn(max = 260.dp).padding(horizontal = 10.dp, vertical = 4.dp)) {
                    Text(
                        title,
                        modifier = Modifier.weight(1f, fill = false).alignByBaseline(),
                        style = style,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (count.isNotEmpty()) {
                        Text(count, modifier = Modifier.alignByBaseline(), style = style, maxLines = 1)
                    }
                }
            }
        }
    }
}

/** The header's solid capsules: the name tag and the status. */
@Composable
private fun Capsule(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Surface(
        shape = RoundedCornerShape(50),
        color = surfaceColors().elevated,
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, surfaceColors().hair),
        modifier = modifier,
    ) { content() }
}

/**
 * The header's right: one glass capsule with a phone, where a voice conversation can start or its
 * folded card can end, and
 * ⋮, one menu under the topic chat's name: Tasks and Outputs, then apart what is done to the chat,
 * its Settings, Share and what its row in the drawer offers ([rowActions]).
 */
@Composable
internal fun ChatHeaderActions(
    topic: String?,
    onAgent: (AgentTab) -> Unit,
    chat: ConciergeChat? = null,
    actions: TopicActions? = null,
    onSettings: (() -> Unit)? = null,
    onShare: (() -> Unit)? = null,
    phone: HeaderPhone? = null,
) {
    var menu by remember { mutableStateOf(false) }
    // As it last was, while it leaves.
    var lastPhone by remember { mutableStateOf(phone) }
    if (phone != null) lastPhone = phone
    Surface(
        shape = RoundedCornerShape(50),
        color = surfaceColors().glass,
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, surfaceColors().hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            // It makes room for the call's card, and takes its place again, along with the card.
            AnimatedVisibility(
                visible = phone != null,
                enter = expandHorizontally(CallCardMotion.spec(IntSize.VisibilityThreshold)) + fadeIn(CallCardMotion.spec()),
                exit = shrinkHorizontally(CallCardMotion.spec(IntSize.VisibilityThreshold)) + fadeOut(CallCardMotion.spec()),
            ) {
                val shown = lastPhone ?: return@AnimatedVisibility
                val label = shown.label()
                val spoken = if (phone != null) Modifier.semantics { contentDescription = label } else Modifier.clearAndSetSemantics { }
                IconButton(onClick = { phone?.onTap?.invoke() }, modifier = spoken.size(44.dp)) { shown.Glyph() }
            }
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(44.dp)) {
                    Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.more_options))
                }
                val share = onShare?.let { MenuAction(stringResource(R.string.share), RomeIcons.Share, onClick = it) }
                RomeMenu(
                    expanded = menu,
                    onDismiss = { menu = false },
                    label = topic,
                    groups = listOf(
                        listOf(
                            MenuAction(stringResource(R.string.tasks), RomeIcons.Checklist) { onAgent(AgentTab.Tasks) },
                            MenuAction(stringResource(R.string.outputs), RomeIcons.Outputs) { onAgent(AgentTab.Outputs) },
                        ),
                        listOfNotNull(onSettings?.let { MenuAction(stringResource(R.string.settings), RomeIcons.Settings, onClick = it) }) +
                            // The main Chat has no row of its own to act on: it is only shared.
                            if (chat == null || chat.main || actions == null) {
                                listOfNotNull(share)
                            } else {
                                rowActions(chat, chat.archived, pinned = !chat.archived && chat.pinnedAt != null, actions, share)
                            },
                    ),
                )
            }
        }
    }
}

/**
 * A task chat's ⋮ menu, as iOS's: the model and effort it runs at, for reading only, then Archive
 * and Delete. An archived one reads only and offers Delete.
 */
@Composable
internal fun TaskChatMenu(actions: TopicActions, chatId: String, name: String, session: ChatSession?) {
    var menu by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    val runsAt = session?.runsOn?.let { listOfNotNull(argText(it), session.savedReasoningEffort).joinToString(" · ") }
    Box {
        IconButton(onClick = { menu = true }) { Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.more_options)) }
        RomeMenu(
            expanded = menu,
            onDismiss = { menu = false },
            label = runsAt,
            actions = listOfNotNull(
                MenuAction(stringResource(R.string.archive), RomeIcons.Archive, enabled = actions.enabled) { actions.archiveTask(chatId) }
                    .takeIf { session?.archivedAt == null },
                MenuAction(stringResource(R.string.delete), RomeIcons.Delete, destructive = true, enabled = actions.enabled) { deleting = true },
            ),
        )
    }
    if (deleting) {
        AlertDialog(
            onDismissRequest = { deleting = false },
            title = { Text(stringResource(R.string.delete_chat_title, name)) },
            text = { Text(stringResource(R.string.delete_chat_body)) },
            confirmButton = {
                TextButton(onClick = {
                    deleting = false
                    actions.deleteTask(chatId)
                }) { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { deleting = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}
