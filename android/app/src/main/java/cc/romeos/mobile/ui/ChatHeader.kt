package cc.romeos.mobile.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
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

/**
 * A Concierge chat's identity in the top app bar: the mascot, the Concierge's name, and
 * below it what the Concierge does now, else the topic chat's name. A tap opens the Agent page.
 */
@Composable
fun ChatIdentity(name: String, line: ActivityLine?, subtitle: String?, onOpen: () -> Unit) {
    val status = line?.let { activityText(it) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.clip(RoundedCornerShape(24.dp)).clickable(role = Role.Button, onClick = onOpen).padding(end = 8.dp),
    ) {
        MascotAvatar(40.dp, busy = line?.busy == true)
        Spacer(Modifier.size(12.dp))
        Column {
            Text(name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            (status ?: subtitle)?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (status != null && line?.busy == true) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** The header's right: Tasks, with a dot while a task needs the guardian, and the overflow menu with Outputs. */
@Composable
fun ChatHeaderActions(needsYou: Boolean, onAgent: (AgentTab) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val tasks = stringResource(R.string.tasks)
    val waiting = stringResource(R.string.task_needs_you)
    IconButton(
        onClick = { onAgent(AgentTab.Tasks) },
        modifier = Modifier.semantics {
            contentDescription = tasks
            if (needsYou) stateDescription = waiting
        },
    ) {
        BadgedBox(badge = { if (needsYou) Badge(containerColor = MaterialTheme.colorScheme.primary) }) {
            Icon(RomeIcons.Checklist, contentDescription = null)
        }
    }
    Box {
        IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, contentDescription = stringResource(R.string.more_options)) }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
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
