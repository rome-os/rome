package cc.romeos.mobile.ui

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.text.format.DateFormat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.StringRes
import androidx.compose.foundation.background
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.node.CalendarCapability
import cc.romeos.mobile.node.DeviceConnections
import cc.romeos.mobile.node.DeviceKind
import cc.romeos.mobile.node.NodeAuditEntry
import cc.romeos.mobile.node.NodeCapability
import cc.romeos.mobile.node.NodeHost
import cc.romeos.mobile.node.NodeOutcome
import cc.romeos.mobile.node.NodeStop
import cc.romeos.mobile.personaldata.CalendarSync
import cc.romeos.mobile.settings.SettingsPage
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.launch

// This phone's own connections (`node/`), as ios/Rome/Features/Settings/ConnectionsScreen.swift
// draws them: their group in Settings › Connections, a page for each, its live reads, and the
// sheet a chat's connect card opens.

/** One short chat on a connection's page: something the Rome can do with it. */
private class Example(val icon: ImageVector, @StringRes val title: Int, @StringRes val request: Int, @StringRes val reply: Int)

private val NodeCapability.icon @Composable get() = if (id == CalendarCapability.ID) RomeIcons.CalendarMonth else RomeIcons.Battery

private val NodeCapability.examples
    @Composable get() = if (id == CalendarCapability.ID) {
        listOf(
            Example(RomeIcons.Sunrise, R.string.calendar_example_summary, R.string.calendar_example_summary_request, R.string.calendar_example_summary_reply),
            Example(RomeIcons.Schedule, R.string.calendar_example_free, R.string.calendar_example_free_request, R.string.calendar_example_free_reply),
            Example(RomeIcons.CalendarAdd, R.string.calendar_example_add, R.string.calendar_example_add_request, R.string.calendar_example_add_reply),
        )
    } else {
        listOf(
            Example(RomeIcons.BatteryAlert, R.string.device_example_charge, R.string.device_example_charge_request, R.string.device_example_charge_reply),
            Example(RomeIcons.Thermostat, R.string.device_example_hot, R.string.device_example_hot_request, R.string.device_example_hot_reply),
        )
    }

@get:StringRes
private val DeviceKind.thisDevice get() = if (this == DeviceKind.Tablet) R.string.this_tablet else R.string.this_phone

/** Settings › Connections' first group: this phone's connections, and whether the Rome can reach it now. */
@Composable
internal fun PhoneConnections(node: NodeHost, connections: DeviceConnections, sync: CalendarSync, onOpen: (String) -> Unit) {
    val live by node.live.collectAsStateWithLifecycle()
    val connected by connections.connected.collectAsStateWithLifecycle()
    val syncing by sync.state.collectAsStateWithLifecycle()
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        Box(Modifier.weight(1f)) { SectionHeader(stringResource(node.kind.thisDevice)) }
        // On the header's own line, whose space above is larger than the one below.
        if (live.values.any { it }) NodeStatus(node, Modifier.padding(top = 24.dp, end = 16.dp, bottom = 8.dp))
    }
    CardColumn {
        // The connected ones first.
        node.capabilities.sortedBy { it.id !in connected }.forEachIndexed { at, capability ->
            if (at > 0) FormDivider(start = 56.dp)
            ConnectionRow(
                name = stringResource(capability.title),
                status = ConnectionStatus.Working.takeIf { capability.id in connected },
                off = live[capability.id] != true && !(capability.syncSource != null && syncing.enabled),
                onClick = { onOpen(capability.id) },
            ) { CapabilityMark(capability, 30.dp, 18.dp) }
        }
    }
}

/** A group's card without a header of its own. */
@Composable
private fun CardColumn(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(LocalFormCard.current ?: surfaceColors().elevated)) { content() }
}

@Composable
private fun CapabilityMark(capability: NodeCapability, size: Dp, icon: Dp, fill: Color = settingsColors().fill) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.27f)).background(fill),
    ) {
        Icon(capability.icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(icon))
    }
}

/** Whether the Rome can reach this phone now: a dot and a word. */
@Composable
private fun NodeStatus(node: NodeHost, modifier: Modifier = Modifier) {
    val status by node.status.collectAsStateWithLifecycle()
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val (color: Color, words) = when (val now = status) {
        NodeHost.Status.Online -> LocalStatusColors.current.success to R.string.node_online
        NodeHost.Status.Connecting -> muted to R.string.connect_connecting
        NodeHost.Status.Off -> muted.copy(alpha = 0.5f) to R.string.node_offline
        is NodeHost.Status.Stopped -> MaterialTheme.colorScheme.error to
            if (now.why == NodeStop.Superseded) R.string.node_replaced else R.string.node_removed
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = modifier.semantics(mergeDescendants = true) {}) {
        Box(Modifier.size(7.dp).clip(CircleShape).background(color))
        Text(stringResource(words), style = RowLine, color = muted)
    }
}

/** One of this phone's connections: Connect, or its Live access; where its data goes; and what the Rome can do with it. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun PhoneConnectionPage(workspace: Workspace, node: NodeHost, connections: DeviceConnections, sync: CalendarSync, id: String) {
    val capability = node.capability(id) ?: return
    val connected by connections.connected.collectAsStateWithLifecycle()
    SettingsPageScaffold(title = "", onBack = workspace::settingsBack) {
        CapabilityHeader(capability)
        if (id in connected) {
            LiveAccess(node, capability) { workspace.openSettingsPage(SettingsPage.LiveReads(id)) }
            if (capability.syncSource != null) SyncSection(sync) { workspace.openSettingsPage(SettingsPage.SyncHistory(id)) }
        } else {
            Spacer(Modifier.height(16.dp))
            ConnectButton(connections, capability)
        }
        PhoneDataFlow(node.kind, capability)
        FormSection(header = stringResource(R.string.connection_can_do)) {
            capability.examples.forEachIndexed { at, example ->
                if (at > 0) FormDivider(start = 0.dp)
                ExampleChat(example)
            }
        }
        Spacer(Modifier.height(32.dp))
    }
}

/** A connection's mark, its name and what it is for. */
@Composable
private fun CapabilityHeader(capability: NodeCapability) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
    ) {
        // On the page itself, where a row's fill would hardly show.
        CapabilityMark(capability, 72.dp, 36.dp, fill = LocalFormCard.current ?: surfaceColors().elevated)
        Text(
            stringResource(capability.title),
            fontSize = 28.sp,
            lineHeight = 34.sp,
            fontWeight = FontWeight.Bold,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.Center,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            stringResource(capability.summary),
            style = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 20.sp),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

/** Asks for the Android permissions it needs, turns the connection on, and goes on once the Rome was told. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun ConnectButton(connections: DeviceConnections, capability: NodeCapability, onConnected: () -> Unit = {}) {
    var connecting by remember { mutableStateOf(false) }
    var refused by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val connect = {
        connecting = true
        scope.launch {
            connections.connect(capability.id)
            connecting = false
            onConnected()
        }
    }
    // Android asks only twice: after that it answers at once, and only its Settings can change it.
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        refused = !capability.granted
        if (!refused) connect()
    }
    Button(
        onClick = { if (capability.granted) connect() else ask.launch(capability.permissions.toTypedArray()) },
        enabled = !connecting,
        shapes = ButtonDefaults.shapes(),
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
    ) {
        if (connecting) {
            CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            Text(stringResource(R.string.connection_connect), style = MaterialTheme.typography.titleMedium)
        }
    }
    if (refused) {
        val context = LocalContext.current
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(start = 16.dp, top = 8.dp, end = 4.dp)) {
            Text(stringResource(R.string.connection_refused), style = RowLine, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
            TextButton(onClick = { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) }) {
                Text(stringResource(R.string.open_android_settings), color = MaterialTheme.colorScheme.tertiary)
            }
        }
    }
}

/** The switch and the reads it answered, then whether the Rome can reach the phone now. */
@Composable
private fun LiveAccess(node: NodeHost, capability: NodeCapability, onReads: () -> Unit) {
    val reads = recentReads(node, capability).size
    val live by node.live.collectAsStateWithLifecycle()
    val on = live[capability.id] == true
    FormSection(footer = { if (on) NodeStatus(node, Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) }) {
        SwitchRow(stringResource(R.string.live_access), on) { node.setLive(capability.id, it) }
        FormDivider()
        FormRow(onClick = onReads) {
            Text(stringResource(R.string.recent_reads), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
            Text("$reads", style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
        }
    }
}

/** A row that is one switch. */
@Composable
internal fun SwitchRow(title: String, on: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .toggleable(value = on, enabled = enabled, role = Role.Switch, onValueChange = onChange)
            .padding(horizontal = 16.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
        Switch(checked = on, enabled = enabled, onCheckedChange = null)
    }
}

/** The last requests this capability answered, read again after each one. */
@Composable
private fun recentReads(node: NodeHost, capability: NodeCapability): List<NodeAuditEntry> {
    val answered by node.answered.collectAsStateWithLifecycle()
    LaunchedEffect(answered) { node.reloadRecent() }
    val recent by node.recent.collectAsStateWithLifecycle()
    return recent.filter { capability.handles(it.action) }
}

@Composable
private fun PhoneDataFlow(kind: DeviceKind, capability: NodeCapability) {
    val tablet = kind == DeviceKind.Tablet
    DataFlow(
        icon = if (tablet) RomeIcons.Tablet else RomeIcons.Phone,
        name = stringResource(kind.thisDevice),
        label = stringResource(if (tablet) R.string.this_tablet_flow else R.string.this_phone_flow),
        text = stringResource(if (capability.syncSource != null) R.string.sync_flow else R.string.live_only_flow),
    )
}

/** One example: the guardian's request and the Rome's answer, as their bubbles in a chat. */
@Composable
private fun ExampleChat(example: Example) {
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 14.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(bottom = 4.dp),
        ) {
            Icon(example.icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
            Text(stringResource(example.title), style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurface)
        }
        Box(Modifier.fillMaxWidth().padding(start = 40.dp), contentAlignment = Alignment.CenterEnd) {
            ExampleBubble(stringResource(example.request), MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.onPrimary)
        }
        Box(Modifier.fillMaxWidth().padding(end = 24.dp)) {
            ExampleBubble(stringResource(example.reply), MaterialTheme.colorScheme.surfaceContainerHigh, MaterialTheme.colorScheme.onSurface)
        }
    }
}

@Composable
private fun ExampleBubble(text: String, color: Color, content: Color) {
    Surface(color = color, contentColor = content, shape = RoundedCornerShape(20.dp)) {
        Text(text, style = ChatTextStyle, modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp))
    }
}

/** One connection's live reads from the audit log, by day: what was asked and how it went, never a value. */
@Composable
internal fun LiveReadsPage(workspace: Workspace, node: NodeHost, id: String) {
    val capability = node.capability(id) ?: return
    val reads = recentReads(node, capability)
    val zone = ZoneId.systemDefault()
    SettingsPageScaffold(title = stringResource(R.string.live_reads), onBack = workspace::settingsBack) {
        if (reads.isEmpty()) {
            Text(
                stringResource(R.string.live_reads_none),
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(top = 40.dp),
            )
        }
        for ((day, entries) in reads.groupBy { it.time.atZone(zone).toLocalDate() }) {
            key(day) {
                FormSection(header = dayWords(day, LocalDate.now(zone))) {
                    entries.forEachIndexed { at, entry ->
                        if (at > 0) FormDivider(start = 0.dp)
                        ReadRow(entry, capability.actions.any { it.name == entry.action && it.writes }, zone)
                    }
                }
            }
        }
        Spacer(Modifier.height(32.dp))
    }
}

@Composable
private fun ReadRow(entry: NodeAuditEntry, writes: Boolean, zone: ZoneId) {
    val failed = entry.outcome == NodeOutcome.Error
    val detail = when (entry.outcome) {
        NodeOutcome.Ok -> listOfNotNull(
            entry.window?.let { (from, to) -> windowWords(from.atZone(zone), to.atZone(zone)) }
                ?: stringResource(if (writes) R.string.write_done else R.string.read_done),
            entry.count?.takeIf { entry.action == CalendarCapability.EVENTS }?.let { pluralStringResource(R.plurals.read_events, it, it) },
        ).joinToString(" · ")
        NodeOutcome.Error -> stringResource(failureWords(entry.errorCode))
        NodeOutcome.Interrupted, null -> stringResource(R.string.read_interrupted)
    }
    Row(
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(actionWords(entry.action)), style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
            Text(detail, style = RowLine, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        val context = LocalContext.current
        Text(
            formatted(if (DateFormat.is24HourFormat(context)) "Hm" else "hm").format(entry.time.atZone(zone)),
            style = RowLine.copy(lineHeight = 20.sp),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@StringRes
private fun actionWords(action: String): Int = when (action) {
    CalendarCapability.EVENTS -> R.string.read_events
    CalendarCapability.FREE_BUSY -> R.string.read_free_busy
    CalendarCapability.CALENDARS -> R.string.read_calendars
    CalendarCapability.CREATE -> R.string.write_added
    CalendarCapability.UPDATE -> R.string.write_changed
    CalendarCapability.DELETE -> R.string.write_deleted
    else -> R.string.read_device_status
}

/** The window a read covered: whole days as days, any other with its times. */
@Composable
private fun windowWords(from: ZonedDateTime, to: ZonedDateTime): String {
    val today = LocalDate.now(from.zone)
    if (from.isMidnight && to.isMidnight) {
        val last = to.toLocalDate().minusDays(1)
        val first = dayWords(from.toLocalDate(), today)
        return if (last <= from.toLocalDate()) first else "$first – ${dayWords(last, today)}"
    }
    val clock = formatted(if (DateFormat.is24HourFormat(LocalContext.current)) "Hm" else "hm")
    val start = "${dayWords(from.toLocalDate(), today)}, ${clock.format(from)}"
    return if (from.toLocalDate() == to.toLocalDate()) "$start – ${clock.format(to)}" else "$start – ${dayWords(to.toLocalDate(), today)}, ${clock.format(to)}"
}

private val ZonedDateTime.isMidnight get() = toLocalDate().atStartOfDay(zone) == this

@StringRes
private fun failureWords(code: String?): Int = when (code) {
    "invalid_args" -> R.string.read_invalid
    "live_off" -> R.string.read_live_off
    "not_connected" -> R.string.connection_not_connected
    else -> R.string.read_failed
}

@Composable
internal fun dayWords(day: LocalDate, today: LocalDate): String = when {
    day == today -> stringResource(R.string.today)
    day == today.minusDays(1) -> stringResource(R.string.yesterday)
    day.year == today.year -> formatted("MMMd").format(day)
    else -> formatted("yMMMd").format(day)
}

@Composable
internal fun formatted(skeleton: String): DateTimeFormatter {
    val locale = LocalConfiguration.current.locales[0]
    return DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, skeleton), locale)
}

/**
 * A chat's connect card opened one of this phone's connections: what it is and where its data goes,
 * then the same Connect as its page in Settings, or Not now.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConnectDeviceSheet(node: NodeHost, connections: DeviceConnections) {
    val request = connections.request.collectAsStateWithLifecycle().value ?: return
    val capability = node.capability(request.capability) ?: return
    ModalBottomSheet(
        onDismissRequest = { request.finish(false) },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = settingsColors().page,
        scrimColor = surfaceColors().sheetScrim,
    ) {
        CompositionLocalProvider(LocalFormCard provides settingsColors().card) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 12.dp)) {
                CapabilityHeader(capability)
                PhoneDataFlow(node.kind, capability)
                Spacer(Modifier.height(24.dp))
                ConnectButton(connections, capability) { request.finish(true) }
                // Usable mid-connect too: the connect goes on, and the card stays open to check later.
                TextButton(onClick = { request.finish(false) }, modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 4.dp).heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.not_now), color = MaterialTheme.colorScheme.tertiary)
                }
            }
        }
    }
}
