package cc.romeos.mobile.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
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
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.agent.AgentTab

/** The Concierge's name, or "Rome" when the guardian named it nothing. */
@Composable
fun agentDisplayName(name: String?): String = name ?: stringResource(R.string.rome_name)

/** The mascot in its round avatar. While the Concierge works, it bobs. */
@Composable
fun MascotAvatar(size: Dp, busy: Boolean, modifier: Modifier = Modifier) {
    val bob = if (busy) {
        val transition = rememberInfiniteTransition(label = "mascot")
        transition.animateFloat(0f, -size.value * 0.06f, infiniteRepeatable(tween(600), RepeatMode.Reverse), label = "bob").value
    } else {
        0f
    }
    Surface(
        shape = CircleShape,
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        modifier = modifier.size(size).border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Image(
                painterResource(R.drawable.rome_logo),
                contentDescription = null,
                modifier = Modifier.size(size * 0.56f).graphicsLayer { translationY = bob * density },
            )
        }
    }
}

/** The line under the name while the Concierge does something in the chat. */
@Composable
fun activityText(line: ActivityLine): String = when (line) {
    is ActivityLine.Tasks -> if (line.more > 0) "${line.title} +${line.more}" else line.title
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
    modifier: Modifier = Modifier,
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
                GlassCircleButton(onClick = onMenu, label = stringResource(R.string.open_menu)) {
                    Icon(Icons.Filled.Menu, contentDescription = null)
                }
            }
            Box(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                ChatIdentity(name, line, onOpen = { onAgent(AgentTab.Tasks) })
            }
            Box(Modifier.width(SIDE).height(ROW), contentAlignment = Alignment.CenterEnd) {
                ChatHeaderActions(topic, needsYou, onAgent)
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
        color = glass(),
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.size(44.dp).semantics { contentDescription = label },
    ) {
        Box(contentAlignment = Alignment.Center) { content() }
    }
}

@Composable
internal fun glass() = MaterialTheme.colorScheme.surfaceContainerLowest.copy(alpha = 0.88f)

/**
 * The Concierge's identity in the middle of the header: a round avatar with the mascot, a
 * small name tag over its lower edge, and while it does something, the status in a capsule
 * of its own below. A tap opens the Agent page.
 */
@Composable
fun ChatIdentity(name: String, line: ActivityLine?, onOpen: () -> Unit) {
    val status = line?.let { activityText(it) }
    // One element for TalkBack, as on iOS: "name, status", a button that opens the Agent page.
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier
            .clickable(role = Role.Button, onClick = onOpen, interactionSource = null, indication = null)
            .clearAndSetSemantics {
                contentDescription = listOfNotNull(name, status).joinToString(", ")
                role = Role.Button
                heading()
                onClick { onOpen(); true }
            },
    ) {
        MascotAvatar(
            50.dp,
            busy = line?.busy == true,
            modifier = Modifier.shadow(3.dp, CircleShape),
        )
        Capsule(Modifier.offset(y = (-6).dp)) {
            Text(
                name,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 120.dp).padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
        if (line != null) {
            val busy = line.busy
            val pulse = if (busy) {
                rememberInfiniteTransition(label = "status").animateFloat(0.55f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "pulse").value
            } else {
                1f
            }
            Capsule(Modifier.offset(y = (-2).dp)) {
                Text(
                    status.orEmpty(),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = pulse),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 260.dp).padding(horizontal = 10.dp, vertical = 4.dp),
                )
            }
        }
    }
}

/** The header's solid capsules: the name tag and the status. */
@Composable
private fun Capsule(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Surface(
        shape = RoundedCornerShape(50),
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = modifier,
    ) { content() }
}

/**
 * The header's right: one glass capsule with Tasks, which shows a dot while a task needs the
 * guardian, and "…", which holds Outputs under the topic chat's name.
 */
@Composable
fun ChatHeaderActions(topic: String?, needsYou: Boolean, onAgent: (AgentTab) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val tasks = stringResource(R.string.tasks)
    val waiting = stringResource(R.string.task_needs_you)
    Surface(
        shape = RoundedCornerShape(50),
        color = glass(),
        shadowElevation = 2.dp,
        border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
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
                    Icon(RomeIcons.More, contentDescription = stringResource(R.string.more_options))
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (topic != null) {
                        Text(
                            topic,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 220.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                        HorizontalDivider()
                    }
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.outputs)) },
                        leadingIcon = { Icon(RomeIcons.Document, contentDescription = null) },
                        onClick = {
                            menu = false
                            onAgent(AgentTab.Outputs)
                        },
                    )
                }
            }
        }
    }
}
