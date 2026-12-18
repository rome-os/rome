package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.CardConnect
import cc.romeos.mobile.chat.ChatCards
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.ConnectEntry
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.ROME_CREDITS

// The chat's cards that connect something, as iOS draws them (ConnectCardView, AIToolsCard):
// the service's mark or a glyph, what to connect, and one action at the end.

/** A compact card: a lead, its lines, and one action at the end. */
@Composable
private fun ConnectCardFrame(lead: @Composable () -> Unit, trailing: @Composable () -> Unit, lines: @Composable () -> Unit) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLowest),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.heightIn(min = 60.dp).padding(horizontal = 14.dp, vertical = 12.dp),
        ) {
            lead()
            Column(Modifier.weight(1f).padding(start = 12.dp, end = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) { lines() }
            trailing()
        }
    }
}

/** A card's small action, filled for the one step it asks, tonal for a retry. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun CardAction(text: String, tonal: Boolean = false, onClick: () -> Unit) {
    val padding = ButtonDefaults.contentPaddingFor(ButtonDefaults.ExtraSmallContainerHeight)
    val modifier = Modifier.heightIn(min = ButtonDefaults.ExtraSmallContainerHeight)
    if (tonal) {
        FilledTonalButton(onClick = onClick, shapes = ButtonDefaults.shapes(), contentPadding = padding, modifier = modifier) {
            Text(text, style = MaterialTheme.typography.labelLarge)
        }
    } else {
        Button(onClick = onClick, shapes = ButtonDefaults.shapes(), contentPadding = padding, modifier = modifier) {
            Text(text, style = MaterialTheme.typography.labelLarge)
        }
    }
}

/** A faint state at the card's end: Connecting… with a spinner, or Connected with a tick. */
@Composable
private fun CardState(text: String, busy: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            Icon(RomeIcons.Check, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
        }
        Text(text, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/**
 * The Concierge's card to connect a service: its mark, its name, and one button that connects
 * it on this phone, in a Custom Tab. Once it works, Rome tells the chat, which goes on. A
 * service Rome Cloud cannot connect from here says why and points to Connections on the web.
 */
@Composable
fun ConnectCard(row: TranscriptRow.Connect, workspace: Workspace) {
    val cards = workspace.cards
    val state by cards.state.collectAsStateWithLifecycle()
    val phase = state.connects[row.key] ?: CardConnect.Idle
    val context = LocalContext.current
    LaunchedEffect(row.key) { cards.checkConnected(row.part, row.key) }
    val entry = row.part.connect
    val unavailable = (entry as? ConnectEntry.RomeOAuth)
        ?.takeIf { !it.available || it.url.isNullOrEmpty() }
        ?.let { it.unavailableReason ?: stringResource(R.string.connect_unavailable) }
    val subline: Pair<String, Boolean>? = when {
        unavailable != null -> unavailable to false
        phase is CardConnect.Connected -> phase.account?.let { it to false }
        phase is CardConnect.Failed -> failedWords(phase) to true
        else -> null
    }
    ConnectCardFrame(
        lead = { ServiceMark(workspace, row.part.label, row.part.iconUrl, row.part.iconDarkUrl, 32.dp) },
        trailing = {
            when (phase) {
                is CardConnect.Connected -> CardState(stringResource(R.string.connection_connected), busy = false)
                CardConnect.Connecting -> CardState(stringResource(R.string.connect_connecting), busy = true)
                else -> if (unavailable != null) {
                    TextButton(onClick = {
                        openInTab(context, InstanceApi.originOf(workspace.api.originUrl) + ChatCards.SETTINGS_CONNECTIONS)
                    }) { Text(stringResource(R.string.settings)) }
                } else {
                    CardAction(stringResource(if (phase is CardConnect.Failed) R.string.try_again else R.string.connect)) {
                        cards.connect(row.part, row.key, row.sessionId)
                    }
                }
            }
        },
    ) {
        Text(row.part.label, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (subline != null) {
            Text(
                subline.first,
                style = MaterialTheme.typography.bodySmall,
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
        CardConnect.Why.SignInCannotStart -> R.string.connect_sign_in_cannot_start
        CardConnect.Why.SignInDidNotStart -> R.string.connect_sign_in_did_not_start
        CardConnect.Why.SignInFailed -> R.string.connect_sign_in_failed
        CardConnect.Why.SignInTimedOut -> R.string.connect_sign_in_timed_out
    },
)

/**
 * Chat's card to connect Claude or ChatGPT (`ai-tools-card`): Connect opens Settings at AI
 * Tools. As on the web and iOS, the card answers itself with `connected` once an account is
 * logged in, or Rome credits run chats, and the turn goes on.
 */
@Composable
fun AiToolsCard(row: TranscriptRow.AiTools, workspace: Workspace, store: ChatStore) {
    val cards = workspace.cards
    val state by cards.state.collectAsStateWithLifecycle()
    val ai by workspace.aiModel.state.collectAsStateWithLifecycle()
    val loggedIn = AiAccount.entries.any { ai.status?.provider(it)?.loggedIn == true }
    // An account is logged in, or Rome credits were chosen: Chat can run.
    val connected = loggedIn || ai.defaultProvider == ROME_CREDITS
    val answering = row.toolUseId in state.answering
    val failed = row.toolUseId in state.failed && !row.done && !answering
    val answer = { cards.answer(row.toolUseId, row.sessionId, credits = !loggedIn, then = store::refresh) }
    // The status is read when the card shows; a login in Settings updates it.
    LaunchedEffect(row.done) { if (!row.done) workspace.aiModel.refresh() }
    LaunchedEffect(row.done, connected) { if (!row.done && connected && !answering && row.toolUseId !in state.failed) answer() }
    ConnectCardFrame(
        lead = {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(30.dp).background(MaterialTheme.colorScheme.surfaceContainerHigh, RoundedCornerShape(9.dp)),
            ) {
                Icon(RomeIcons.Sparkles, contentDescription = null, modifier = Modifier.size(16.dp))
            }
        },
        trailing = {
            when {
                // The answer did not go through: nothing else sends it again.
                failed && connected -> CardAction(stringResource(R.string.retry), tonal = true, onClick = answer)
                !row.done && !answering && !connected -> CardAction(stringResource(R.string.connect), onClick = workspace::openAiTools)
            }
        },
    ) {
        Text(stringResource(R.string.card_connect_ai), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
        val line = when {
            failed -> stringResource(R.string.card_could_not_continue)
            row.done -> stringResource(R.string.ended_done)
            answering || connected -> stringResource(R.string.connection_connected)
            else -> null
        }
        if (line != null) {
            Text(
                line,
                style = MaterialTheme.typography.bodySmall,
                color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.semantics { stateDescription = line },
            )
        }
    }
}
