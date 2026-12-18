package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.RoutineCard
import cc.romeos.mobile.chat.RoutineDraftPart
import cc.romeos.mobile.chat.RoutineStatus
import cc.romeos.mobile.chat.TurnOnFailure
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.launch

/**
 * A routine the Chat proposed: its name, when it runs, what it does, and whether it is on
 * (RoutineDraftCardView on iOS). Turn it on makes it, as on the dashboard's card; pausing or
 * deleting it stays on the dashboard, which the card links to once it is made.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun RoutineDraftCard(part: RoutineDraftPart, store: ChatStore, api: InstanceApi) {
    val cards by store.routineCards.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(part.toolUseId) { store.loadRoutines() }
    val status = cards.status(part)
    val turningOn = part.toolUseId in cards.turningOn
    val failure = cards.failures[part.toolUseId]
    // Before it is on, the card also says exactly what will run.
    val offers = RoutineCard.offersTurnOn(part, status)
    val whenYouRunIt = stringResource(R.string.routine_when_you_run_it)
    val sendAMessage = stringResource(R.string.routine_send_a_message)
    val lines = RoutineCard.lines(part, details = offers) { word ->
        when (word) {
            RoutineCard.Word.WhenYouRunIt -> whenYouRunIt
            RoutineCard.Word.SendAMessage -> sendAMessage
        }
    }
    CardFrame {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(36.dp)
                        .background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(10.dp)),
                ) {
                    Icon(triggerIcon(part.trigger), contentDescription = null, tint = MaterialTheme.colorScheme.onPrimaryContainer, modifier = Modifier.size(20.dp))
                }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(stringResource(triggerKind(part.trigger)), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(part.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                }
                status?.let {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        stringResource(statusText(it)),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
            if (lines.isNotEmpty()) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(12.dp))
                        .padding(horizontal = 14.dp, vertical = 2.dp),
                ) {
                    lines.forEachIndexed { index, line ->
                        if (index > 0) HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
                        Row(Modifier.padding(vertical = 9.dp)) {
                            Text(
                                lineLabel(line.label),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.width(72.dp).padding(end = 8.dp),
                            )
                            Text(
                                line.value,
                                style = MaterialTheme.typography.bodyMedium.let { if (line.code) it.copy(fontFamily = FontFamily.Monospace) else it },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
            if (offers) {
                failure?.let {
                    Text(
                        failureText(it),
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
                val turningOnWords = stringResource(R.string.routine_turning_on)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Button(
                        onClick = { scope.launch { store.turnOn(part) } },
                        enabled = !turningOn,
                        shapes = ButtonDefaults.shapes(),
                        modifier = Modifier
                            .widthIn(min = 112.dp)
                            .heightIn(min = 40.dp)
                            .let { if (turningOn) it.semantics { contentDescription = turningOnWords } else it },
                    ) {
                        if (turningOn) {
                            LoadingIndicator(Modifier.size(24.dp), color = LocalContentColor.current)
                        } else {
                            Text(stringResource(R.string.routine_turn_on))
                        }
                    }
                }
            } else {
                val routineId = status?.routineId
                if (routineId != null) {
                    // Pausing or deleting it stays on the dashboard.
                    TextButton(
                        onClick = { openInTab(context, routinePage(api, routineId)) },
                        contentPadding = ButtonDefaults.TextButtonWithIconContentPadding,
                    ) {
                        Text(stringResource(R.string.routine_open_in_routines))
                        Spacer(Modifier.width(4.dp))
                        Icon(RomeIcons.ChevronRight, contentDescription = null, modifier = Modifier.size(18.dp))
                    }
                }
            }
        }
    }
}

/** A routine's page on the dashboard (InstancePages.routines on iOS). */
internal fun routinePage(api: InstanceApi, routineId: String): String =
    api.originUrl.newBuilder().encodedPath("/").addPathSegment("routines").addPathSegment(routineId).build().toString()

@Composable
private fun triggerIcon(trigger: RoutineDraftPart.Trigger): ImageVector = when (trigger) {
    RoutineDraftPart.Trigger.Schedule -> RomeIcons.CalendarClock
    RoutineDraftPart.Trigger.Event -> RomeIcons.Notifications
    RoutineDraftPart.Trigger.Manual -> RomeIcons.Play
}

private fun triggerKind(trigger: RoutineDraftPart.Trigger): Int = when (trigger) {
    RoutineDraftPart.Trigger.Schedule -> R.string.routine_kind_schedule
    RoutineDraftPart.Trigger.Event -> R.string.routine_kind_event
    RoutineDraftPart.Trigger.Manual -> R.string.routine_kind_manual
}

private fun statusText(status: RoutineStatus): Int = when (status) {
    RoutineStatus.NotOn -> R.string.routine_not_on
    is RoutineStatus.On -> R.string.routine_on
    is RoutineStatus.Paused -> R.string.routine_paused
}

@Composable
private fun lineLabel(label: RoutineCard.Label): String = when (label) {
    RoutineCard.Label.Runs -> stringResource(R.string.routine_runs)
    RoutineCard.Label.Watches -> stringResource(R.string.routine_watches)
    RoutineCard.Label.OnlyWhen -> stringResource(R.string.routine_only_when)
    RoutineCard.Label.Then -> stringResource(R.string.routine_then)
    RoutineCard.Label.Details -> stringResource(R.string.routine_details)
    RoutineCard.Label.Channel -> stringResource(R.string.field_channel)
    RoutineCard.Label.Action -> stringResource(R.string.routine_action)
    is RoutineCard.Label.Field -> label.text
}

@Composable
private fun failureText(failure: TurnOnFailure): String = when (failure) {
    is TurnOnFailure.Said -> failure.text
    TurnOnFailure.Offline -> stringResource(R.string.routine_turn_on_offline)
    TurnOnFailure.AlreadyOn -> stringResource(R.string.routine_already_on)
    TurnOnFailure.Failed -> stringResource(R.string.routine_turn_on_failed)
}
