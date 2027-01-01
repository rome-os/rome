package cc.romeos.mobile.ui

import android.text.format.DateFormat
import android.text.format.DateUtils
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.node.DeviceKind
import cc.romeos.mobile.personaldata.CalendarSync
import cc.romeos.mobile.personaldata.SyncLogEntry
import cc.romeos.mobile.personaldata.SyncOutcome
import cc.romeos.mobile.personaldata.SyncTrigger
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// Sync with Rome on a connection's page, and its history, as ios/Rome/Features/Settings's
// HealthSyncSection and SyncHistoryScreen draw them.

/** The switch and the history, then how the sync stands, with Sync now or Retry at its end. */
@Composable
internal fun SyncSection(sync: CalendarSync, onHistory: () -> Unit) {
    val state by sync.state.collectAsStateWithLifecycle()
    FormSection(footer = { SyncStatus(state.status, sync::syncNow) }) {
        SwitchRow(stringResource(R.string.sync_with_rome), state.enabled, onChange = sync::setEnabled)
        FormDivider()
        SyncHistoryRow(onHistory)
    }
}

@Composable
internal fun SyncHistoryRow(onClick: () -> Unit) {
    FormRow(onClick = onClick) {
        Text(stringResource(R.string.sync_history), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
        Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun SyncStatus(status: CalendarSync.Status, onSync: () -> Unit) {
    val failed = status == CalendarSync.Status.Failed
    val words = when (status) {
        CalendarSync.Status.Off -> return
        CalendarSync.Status.Waiting -> stringResource(R.string.sync_waiting)
        CalendarSync.Status.Syncing -> stringResource(R.string.sync_running)
        CalendarSync.Status.Failed -> stringResource(R.string.sync_failed)
        is CalendarSync.Status.Synced -> syncedWords(status.at.toEpochMilli())
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        // As high with its button as without, so the page does not move while a sync runs.
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp),
    ) {
        Text(words, style = RowLine, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
        if (status != CalendarSync.Status.Syncing) {
            TextButton(onClick = onSync) {
                Text(stringResource(if (failed) R.string.retry else R.string.sync_now), color = MaterialTheme.colorScheme.tertiary)
            }
        }
    }
}

/** "Synced 12 min. ago", kept true while it shows. */
@Composable
private fun syncedWords(at: Long): String {
    var now by remember(at) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(at) {
        while (true) {
            delay(DateUtils.MINUTE_IN_MILLIS)
            now = System.currentTimeMillis()
        }
    }
    if (now - at < DateUtils.MINUTE_IN_MILLIS) return stringResource(R.string.synced_just_now)
    return stringResource(R.string.synced_ago, DateUtils.getRelativeTimeSpanString(at, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE))
}

/** The syncs of the last 30 days, by day: how each came about and how much went, never what. Delete uploaded data is at the bottom. */
@Composable
internal fun SyncHistoryPage(workspace: Workspace, kind: DeviceKind, sync: CalendarSync) {
    val state by sync.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var confirming by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val zone = ZoneId.systemDefault()
    SettingsPageScaffold(title = stringResource(R.string.sync_history), onBack = workspace::settingsBack) {
        val shown = state.history.filterIndexed { at, entry -> at == 0 || !entry.isQuiet }
        if (shown.isEmpty()) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxWidth().padding(vertical = 48.dp),
            ) {
                Icon(RomeIcons.History, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(32.dp))
                Text(stringResource(R.string.sync_history_none), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        for ((day, entries) in shown.groupBy { it.time.atZone(zone).toLocalDate() }) {
            key(day) {
                FormSection(header = dayWords(day, LocalDate.now(zone))) {
                    entries.forEachIndexed { at, entry ->
                        if (at > 0) FormDivider(start = 56.dp)
                        SyncRow(entry, zone)
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
        FormSection {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = !deleting, role = Role.Button) { confirming = true },
            ) {
                Text(stringResource(R.string.delete_uploaded), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.error)
                if (deleting) CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Spacer(Modifier.height(32.dp))
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text(stringResource(if (kind == DeviceKind.Tablet) R.string.delete_calendar_question_tablet else R.string.delete_calendar_question)) },
            text = { Text(stringResource(R.string.delete_uploaded_message)) },
            confirmButton = {
                TextButton(onClick = {
                    confirming = false
                    deleting = true
                    scope.launch {
                        failed = !sync.deleteUploaded()
                        deleting = false
                    }
                }) { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirming = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
    if (failed) {
        AlertDialog(
            onDismissRequest = { failed = false },
            text = { Text(stringResource(R.string.delete_uploaded_failed)) },
            confirmButton = { TextButton(onClick = { failed = false }) { Text(stringResource(R.string.close)) } },
        )
    }
}

/** A sync that found nothing new says nothing, past the newest one. */
private val SyncLogEntry.isQuiet get() = outcome == SyncOutcome.Ok && items == 0

@Composable
private fun SyncRow(entry: SyncLogEntry, zone: ZoneId) {
    val failed = entry.outcome == SyncOutcome.Error
    val (icon: ImageVector, title) = when {
        entry.outcome == SyncOutcome.Deleted -> RomeIcons.Delete to R.string.sync_deleted
        failed -> RomeIcons.Error to triggerWords(entry.trigger)
        entry.trigger == SyncTrigger.Foreground -> RomeIcons.Phone to triggerWords(entry.trigger)
        entry.trigger == SyncTrigger.Observer -> RomeIcons.CalendarMonth to triggerWords(entry.trigger)
        else -> RomeIcons.Refresh to triggerWords(entry.trigger)
    }
    val time = formatted(if (DateFormat.is24HourFormat(LocalContext.current)) "Hm" else "hm").format(entry.time.atZone(zone))
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 60.dp).semantics(mergeDescendants = true) {}.padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.size(30.dp).clip(RoundedCornerShape(8.dp)).background(settingsColors().fill)) {
            Icon(icon, contentDescription = null, tint = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(18.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(title), style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
            Text(
                if (failed) "$time · ${stringResource(syncFailureWords(entry.errorCode))}" else time,
                style = RowLine,
                color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (entry.outcome == SyncOutcome.Ok || entry.outcome == SyncOutcome.Partial) {
            Text(
                if (entry.items == 0) stringResource(R.string.sync_up_to_date) else pluralStringResource(R.plurals.sync_items, entry.items, entry.items),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.End,
            )
        }
    }
}

@StringRes
private fun triggerWords(trigger: SyncTrigger): Int = when (trigger) {
    SyncTrigger.Foreground -> R.string.sync_opened_rome
    SyncTrigger.Observer -> R.string.sync_calendar_changed
    SyncTrigger.Manual, SyncTrigger.Retry -> R.string.sync_now
}

@StringRes
private fun syncFailureWords(code: String?): Int = when (code) {
    "network" -> R.string.sync_no_network
    "rate_limited" -> R.string.sync_rate_limited
    "calendar_denied" -> R.string.sync_calendar_denied
    "calendar_failed" -> R.string.sync_calendar_failed
    else -> R.string.sync_refused
}
