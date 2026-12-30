package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.CardConnect
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.ConnectEntry
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ROME_CREDITS

// The chat's cards that connect something, as iOS draws them (ConnectCardView, AIToolsCard):
// the service's mark or a glyph, what to connect, and one action at the end. Sizes, weights and
// colors are iOS's `CardScale` and `Palette`; the corner and the edge are those of every Android
// chat card.

/** iOS `CardScale`'s text: a title 16 medium, body 15, a caption 13, an action 14. */
private object CardText {
    val title @Composable get() = MaterialTheme.typography.titleMedium.copy(lineHeight = 20.sp)
    val body @Composable get() = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 20.sp, letterSpacing = 0.sp)
    val caption @Composable get() = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 16.sp, letterSpacing = 0.sp)
    val action @Composable get() = MaterialTheme.typography.labelLarge
}

/** A compact card: a lead, its lines, and one action at the end. */
@Composable
private fun ConnectCardFrame(
    lead: @Composable () -> Unit,
    trailing: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    lines: @Composable () -> Unit,
) {
    OutlinedCard(modifier = modifier.fillMaxWidth(), colors = chatCardColors()) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
            lead()
            Column(Modifier.weight(1f).padding(start = 12.dp, end = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) { lines() }
            // As on iOS, the action is as tall as it looks, so the card stays one line high.
            CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides 0.dp) { trailing() }
        }
    }
}

/** A card's capsule action, 32 high: filled for the one step it asks, quiet (iOS `fill`) for a retry or a step on GitHub. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun CardAction(text: String, weight: FontWeight, quiet: Boolean = false, onClick: () -> Unit) {
    val colors = if (quiet) {
        ButtonDefaults.buttonColors(containerColor = surfaceColors().fill, contentColor = MaterialTheme.colorScheme.onSurface)
    } else {
        ButtonDefaults.buttonColors()
    }
    Button(
        onClick = onClick,
        shapes = ButtonDefaults.shapes(),
        colors = colors,
        contentPadding = PaddingValues(horizontal = 14.dp),
        modifier = Modifier.height(32.dp),
    ) {
        Text(text, style = CardText.action, fontWeight = weight, maxLines = 1)
    }
}

/** A faint state at the card's end: Connecting… with a spinner, or Connected with a tick. */
@Composable
private fun CardState(text: String, busy: Boolean) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(if (busy) 8.dp else 5.dp)) {
        if (busy) {
            // iOS's Spinner: a faint track under the turning arc.
            CircularProgressIndicator(
                modifier = Modifier.size(14.dp),
                color = sub,
                strokeWidth = 2.2.dp,
                trackColor = sub.copy(alpha = 0.22f),
                strokeCap = StrokeCap.Round,
                gapSize = 0.dp,
            )
        } else {
            Icon(RomeIcons.Check, contentDescription = null, tint = sub, modifier = Modifier.size(17.dp))
        }
        Text(text, style = CardText.body, color = sub)
    }
}

/**
 * The Concierge's card to connect a service: its mark, its name, and one button that connects
 * it on this phone, in a Custom Tab. Once it works, Rome tells the chat, which goes on. GitHub
 * works once repositories are picked: until then the button opens GitHub's page for them. A
 * service Rome Cloud cannot connect from here says why and points to Settings › Connections.
 */
@Composable
fun ConnectCard(row: TranscriptRow.Connect, workspace: Workspace) {
    val cards = workspace.cards
    val state by cards.state.collectAsStateWithLifecycle()
    val phase = state.connects[row.key] ?: CardConnect.Idle
    LaunchedEffect(row.key) { cards.checkConnected(row.part, row.key) }
    val entry = row.part.connect
    val unavailable = (entry as? ConnectEntry.RomeOAuth)
        ?.takeIf { !it.available || it.url.isNullOrEmpty() }
        ?.let { it.unavailableReason ?: stringResource(R.string.connect_unavailable) }
    val subline: Pair<String, Boolean>? = when {
        unavailable != null -> unavailable to false
        phase is CardConnect.Connected -> phase.account?.let { it to false }
        phase is CardConnect.PickRepositories -> stringResource(R.string.connect_pick_repositories) to false
        phase is CardConnect.ReachedOther -> otherAccountWords(phase.other) to true
        phase is CardConnect.Failed -> failedWords(phase) to true
        else -> null
    }
    ConnectCardFrame(
        lead = { ServiceMark(workspace, row.part.label, row.part.iconUrl, row.part.iconDarkUrl, 32.dp) },
        modifier = Modifier.padding(top = 4.dp),
        trailing = {
            when (phase) {
                is CardConnect.Connected -> CardState(stringResource(R.string.connection_connected), busy = false)
                CardConnect.Connecting -> CardState(stringResource(R.string.connect_connecting), busy = true)
                else -> if (unavailable != null) {
                    TextButton(
                        onClick = { workspace.openConnections() },
                        contentPadding = PaddingValues(horizontal = 6.dp),
                        modifier = Modifier.height(32.dp),
                    ) {
                        Text(stringResource(R.string.settings), style = CardText.body, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.tertiary)
                    }
                } else {
                    val picks = phase is CardConnect.PickRepositories
                    val label = when {
                        picks -> R.string.connect_open_github
                        phase == CardConnect.Idle -> R.string.connect
                        else -> R.string.try_again
                    }
                    CardAction(stringResource(label), FontWeight.Medium, quiet = picks) {
                        cards.connect(row.part, row.key, row.sessionId)
                    }
                }
            }
        },
    ) {
        Text(row.part.label, style = CardText.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (subline != null) {
            Text(
                subline.first,
                style = CardText.caption,
                color = if (subline.second) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun failedWords(phase: CardConnect.Failed): String = phase.reason ?: stringResource(
    when (phase.why) {
        CardConnect.Why.NotYet -> R.string.connection_not_yet
        CardConnect.Why.CheckFailed -> R.string.connect_check_failed
        CardConnect.Why.Unavailable -> R.string.connect_unavailable
        CardConnect.Why.DidNotStart -> R.string.connection_did_not_start
        CardConnect.Why.CannotStartHere -> R.string.connection_cannot_start_here
        CardConnect.Why.OnTheWeb -> R.string.connection_finish_on_web
    },
)

/**
 * Chat's card to connect Claude or ChatGPT (`ai-tools-card`): Connect opens Settings at AI
 * Tools. As on the web and iOS, the card answers itself with `connected` once an account is
 * logged in, or Rome credits run chats, and the turn goes on. It decides on the status it reads
 * when it shows, never on one read before, as iOS does.
 */
@Composable
fun AiToolsCard(row: TranscriptRow.AiTools, workspace: Workspace, store: ChatStore) {
    val cards = workspace.cards
    val state by cards.state.collectAsStateWithLifecycle()
    val ai by workspace.aiModel.state.collectAsStateWithLifecycle()
    val loggedIn = AiAccount.entries.any { ai.status?.provider(it)?.loggedIn == true }
    // An account is logged in, or Rome credits were chosen: Chat can run.
    val connected = loggedIn || ai.defaultProvider == ROME_CREDITS
    val answering = row.key in state.answering
    val failed = row.key in state.failed && !row.done && !answering
    val answer = { cards.answer(row.key, row.toolUseId, row.sessionId, credits = !loggedIn, then = store::refresh) }
    // The status is read when the card shows, and a login in Settings updates it. Until that read
    // is in, a status from before (a logged-out account still shown as in) does not answer.
    var read by remember(row.key) { mutableStateOf(false) }
    LaunchedEffect(row.done) {
        if (row.done) return@LaunchedEffect
        workspace.aiModel.refresh()
        read = true
    }
    LaunchedEffect(row.done, connected, read) { if (read && !row.done && connected && !answering && row.key !in state.failed) answer() }
    ConnectCardFrame(
        lead = {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(30.dp).background(surfaceColors().fill, RoundedCornerShape(9.dp)),
            ) {
                Icon(RomeIcons.SparklesFill, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(17.dp))
            }
        },
        trailing = {
            when {
                // The answer did not go through: nothing else sends it again.
                failed && connected -> CardAction(stringResource(R.string.retry), FontWeight.SemiBold, quiet = true, onClick = answer)
                !row.done && !answering && !connected -> CardAction(stringResource(R.string.connect), FontWeight.SemiBold, onClick = workspace::openAiTools)
            }
        },
    ) {
        Text(stringResource(R.string.card_connect_ai), style = CardText.body)
        val line = when {
            failed -> stringResource(R.string.card_could_not_continue)
            row.done -> stringResource(R.string.ended_done)
            answering || connected -> stringResource(R.string.connection_connected)
            else -> null
        }
        if (line != null) {
            Text(
                line,
                style = CardText.caption,
                color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.semantics { stateDescription = line },
            )
        }
    }
}
