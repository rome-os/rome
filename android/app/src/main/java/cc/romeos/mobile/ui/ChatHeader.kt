package cc.romeos.mobile.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.runsOn
import cc.romeos.mobile.net.ChatSession
import kotlinx.coroutines.launch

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

/** The side slots: as wide as the right capsule's two buttons, so the identity sits in the middle. */
private val SIDE = 88.dp
/** The header row: the avatar with its name tag over the lower edge; the buttons centre on it. */
private val ROW = 66.dp

/**
 * A Concierge chat's header, floating over the transcript as iOS has it: the drawer button,
 * the mascot in the middle with the Concierge's name on a tag over its lower edge and what it
 * does now in a capsule below, and one capsule with Tasks and the overflow menu. The page
 * shows through a fade from the top, so the transcript scrolls under it.
 */
@Composable
fun FloatingChatHeader(
    name: String,
    line: ActivityLine?,
    /** A topic chat's name, atop the overflow menu; null in the main Chat. */
    topic: String?,
    needsYou: Boolean,
    onMenu: () -> Unit,
    onAgent: (AgentTab) -> Unit,
    /** A reply chain is in focus: a close button takes the place of Tasks and the menu. */
    onCloseThread: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    /** The chat whose Agent page grows out of the avatar ([agentZoomSource]); null for none. */
    zoomSource: ChatStore? = null,
    /** A reply waits unread in another chat of the drawer: an orange dot on its button, like the Tasks dot. */
    menuDot: Boolean = false,
    /** The chat's Settings, in the overflow menu; null while the chat has none to show (a blank new chat). */
    onSettings: (() -> Unit)? = null,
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
    Box(
        modifier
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
            Box(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                ChatIdentity(name, line, zoomSource = zoomSource, tile = tile, onOpen = onOpenApp ?: { onAgent(AgentTab.Tasks) })
            }
            Box(Modifier.width(SIDE).height(ROW), contentAlignment = Alignment.CenterEnd) {
                if (onCloseThread != null) {
                    GlassCircleButton(onClick = onCloseThread, label = stringResource(R.string.close_reply_chain)) {
                        Icon(RomeIcons.Close, contentDescription = null)
                    }
                } else {
                    ChatHeaderActions(topic, needsYou, onAgent, onSettings)
                }
            }
        }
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
 * a tap opens the app.
 */
@Composable
fun ChatIdentity(name: String, line: ActivityLine?, zoomSource: ChatStore? = null, tile: (@Composable (Dp) -> Unit)? = null, onOpen: () -> Unit) {
    val title = line?.let { activityTitle(it) }
    val count = if (line is ActivityLine.Tasks && line.more > 0) " +${line.more}" else ""
    // Each tap pokes the mascot as the Agent page opens, as on iOS.
    var pokes by remember { mutableIntStateOf(0) }
    // One element for TalkBack, as on iOS: "name, status", a button.
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier
            .clickable(role = Role.Button, interactionSource = null, indication = null) {
                pokes += 1
                onOpen()
            }
            .clearAndSetSemantics {
                contentDescription = if (title == null) name else "$name, $title$count"
                role = Role.Button
                heading()
                onClick { onOpen(); true }
            },
    ) {
        Box {
            Spacer(Modifier.matchParentSize().agentZoomSource(zoomSource))
            val avatar = Modifier.agentAvatar(zoomSource).shadow(3.dp, CircleShape)
            if (tile != null) {
                AppAvatar(AgentZoom.avatarSize, avatar, tile)
            } else {
                MascotAvatar(AgentZoom.avatarSize, busy = line?.busy == true, modifier = avatar, pokes = pokes)
            }
        }
        Capsule(Modifier.offset(y = (-6).dp)) {
            Text(
                name,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 120.dp).padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
        if (line != null && title != null) {
            val busy = line.busy
            val pulse = if (busy) {
                rememberInfiniteTransition(label = "status").animateFloat(0.55f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "pulse").value
            } else {
                1f
            }
            Capsule(Modifier.offset(y = (-2).dp)) {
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
 * The header's right: one glass capsule with Tasks, which shows a dot while a task needs the
 * guardian, and ⋮, one menu with Outputs, then the chat's Settings, under the topic chat's name.
 */
@Composable
fun ChatHeaderActions(topic: String?, needsYou: Boolean, onAgent: (AgentTab) -> Unit, onSettings: (() -> Unit)? = null) {
    var menu by remember { mutableStateOf(false) }
    val tasks = stringResource(R.string.tasks)
    val waiting = stringResource(R.string.task_needs_you)
    Surface(
        shape = RoundedCornerShape(50),
        color = surfaceColors().glass,
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, surfaceColors().hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(
                onClick = { onAgent(AgentTab.Tasks) },
                modifier = Modifier.size(44.dp).semantics {
                    contentDescription = tasks
                    if (needsYou) stateDescription = waiting
                },
            ) {
                BadgedBox(badge = { if (needsYou) Badge(containerColor = MaterialTheme.colorScheme.primary) }) {
                    Icon(RomeIcons.Checklist, contentDescription = null, modifier = Modifier.size(22.dp))
                }
            }
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(44.dp)) {
                    Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.more_options))
                }
                RomeMenu(
                    expanded = menu,
                    onDismiss = { menu = false },
                    label = topic,
                    actions = listOfNotNull(
                        MenuAction(stringResource(R.string.outputs), RomeIcons.Document) { onAgent(AgentTab.Outputs) },
                        onSettings?.let { MenuAction(stringResource(R.string.settings), RomeIcons.Settings, onClick = it) },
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
fun TaskChatMenu(workspace: Workspace, chatId: String, name: String, session: ChatSession?) {
    val scope = rememberCoroutineScope()
    val notices = LocalNotices.current
    val resources = LocalResources.current
    var menu by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    // Sent once: a second tap while the first is on its way does nothing.
    var working by remember { mutableStateOf(false) }
    fun run(failed: Int, act: suspend () -> Boolean) {
        if (working) return
        working = true
        scope.launch {
            val done = act()
            working = false
            if (!done) notices.showSnackbar(resources.getString(failed))
        }
    }
    val runsAt = session?.runsOn?.let { listOfNotNull(argText(it), session.savedReasoningEffort).joinToString(" · ") }
    Box {
        IconButton(onClick = { menu = true }) { Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.more_options)) }
        RomeMenu(
            expanded = menu,
            onDismiss = { menu = false },
            label = runsAt,
            actions = listOfNotNull(
                MenuAction(stringResource(R.string.archive), RomeIcons.Archive) { run(R.string.archive_failed) { workspace.archiveTask(chatId) } }
                    .takeIf { session?.archivedAt == null },
                MenuAction(stringResource(R.string.delete), RomeIcons.Delete, destructive = true) { deleting = true },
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
                    run(R.string.delete_chat_failed) { workspace.deleteTask(chatId) }
                }) { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { deleting = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}
