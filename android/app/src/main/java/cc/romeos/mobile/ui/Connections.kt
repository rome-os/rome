package cc.romeos.mobile.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ConnectAction
import cc.romeos.mobile.net.ConnectionAccount
import cc.romeos.mobile.net.ConnectionAbout
import cc.romeos.mobile.net.ConnectionKind
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.net.ConnectionStatus.BrokenReason
import cc.romeos.mobile.node.DeviceConnections
import cc.romeos.mobile.node.NodeHost
import cc.romeos.mobile.personaldata.CalendarSync
import cc.romeos.mobile.settings.ConnectPhase
import cc.romeos.mobile.settings.OtherAccount
import cc.romeos.mobile.settings.ServiceConnections
import cc.romeos.mobile.settings.SettingsPage
import coil3.compose.AsyncImage
import kotlinx.coroutines.launch

// Settings › Connections: the Rome's accounts and services, and a page for each, as iOS's
// ServiceConnections.swift draws them. This phone's own connections come first (PhoneConnections.kt).

/** Settings › Connections: one row per kind; Composio's services wait behind More services. */
@Composable
internal fun ConnectionsPage(workspace: Workspace, node: NodeHost, connections: DeviceConnections, sync: CalendarSync) {
    val store = workspace.connections
    val state by store.state.collectAsStateWithLifecycle()
    var showsMore by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(Unit) { store.keepFresh() }
    SettingsPageScaffold(title = stringResource(R.string.settings_connections), onBack = workspace::settingsBack) {
        PhoneConnections(node, connections, sync) { workspace.openSettingsPage(SettingsPage.PhoneConnection(it)) }
        FormSection(header = stringResource(R.string.accounts_and_services)) {
            Column(Modifier.animateContentSize()) {
                when {
                    state.kinds != null -> {
                        val more = state.moreServices
                        val rows = state.rows + if (showsMore) more else emptyList()
                        rows.forEachIndexed { at, kind ->
                            if (at > 0) FormDivider(start = MarkTextStart)
                            KindRow(workspace, kind) { workspace.openSettingsPage(SettingsPage.Service(kind.kind)) }
                        }
                        if (more.isNotEmpty()) {
                            if (rows.isNotEmpty()) FormDivider(start = 14.dp)
                            PlainRow(stringResource(if (showsMore) R.string.fewer_services else R.string.more_services), onClick = { showsMore = !showsMore }) {
                                Icon(if (showsMore) RomeIcons.ChevronUp else RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
                            }
                        }
                    }
                    state.failed -> PlainRow(stringResource(R.string.services_load_failed), onClick = { scope.launch { store.load() } }) {
                        Text(stringResource(R.string.try_again), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.tertiary)
                    }
                    else -> Box(Modifier.fillMaxWidth().heightIn(min = 52.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        Spacer(Modifier.height(24.dp))
    }
}

/** Where a row's name starts, after its 30 dp mark: the hairlines between rows start there. */
private val MarkTextStart = 56.dp

/** A row with a title and something at its end, such as More services. */
@Composable
private fun PlainRow(title: String, onClick: (() -> Unit)? = null, trailing: @Composable () -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .let { if (onClick != null) it.clickable(role = Role.Button, onClick = onClick) else it }
            .padding(horizontal = 14.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
        trailing()
    }
}

/** One kind's row: its mark and name, its state's dot (none with no account) and a chevron. A kind this Rome cannot add is faded. */
@Composable
private fun KindRow(workspace: Workspace, kind: ConnectionKind, onOpen: () -> Unit) {
    ConnectionRow(
        name = kind.name,
        status = kind.status,
        faded = !kind.addable,
        onClick = onOpen,
    ) { ConnectorMark(workspace, kind, size = 30.dp) }
}

/** One row of Connections, a kind's or an account's: its 30 dp mark, its name, with what is wrong under a broken one's, its state's dot, and a chevron. `off`: it is set up, with everything it does turned off. */
@Composable
internal fun ConnectionRow(name: String, status: ConnectionStatus?, faded: Boolean = false, off: Boolean = false, onClick: () -> Unit, mark: @Composable () -> Unit) {
    val words = if (off && status != null) stringResource(R.string.off) else statusWords(status)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { stateDescription = words }
            .padding(horizontal = 14.dp),
    ) {
        Box(Modifier.alpha(if (faded) 0.5f else 1f)) { mark() }
        Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
            Text(
                name,
                style = MaterialTheme.typography.bodyLarge,
                color = if (faded) MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f) else MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // The row's state already reads these words out.
            if (status is ConnectionStatus.Broken && !off) {
                Text(words, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.clearAndSetSemantics {})
            }
        }
        status?.let { Box(Modifier.size(8.dp).clip(CircleShape).background(if (off) MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f) else dotColor(it))) }
        if (!faded) Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
    }
}

/** A connection's state as its row's dot: on while it works, the warning hue while it needs the guardian. */
@Composable
private fun dotColor(status: ConnectionStatus): Color =
    if (status == ConnectionStatus.Working) LocalStatusColors.current.success else LocalStatusColors.current.warning

@Composable
private fun statusWords(status: ConnectionStatus?): String = stringResource(
    when (status) {
        null -> R.string.connection_not_connected
        ConnectionStatus.Working -> R.string.connection_connected
        is ConnectionStatus.NeedsSetup -> R.string.connection_needs_setup
        is ConnectionStatus.Broken -> when (status.reason) {
            BrokenReason.AccessRefused -> R.string.connection_sign_in_expired
            BrokenReason.AccountUnknown -> R.string.connection_account_unknown
            BrokenReason.PermissionMissing -> R.string.connection_permission_missing
            BrokenReason.Other -> R.string.connection_needs_reconnecting
        }
        ConnectionStatus.Unknown -> R.string.connection_needs_attention
    },
)

/**
 * A service's mark: the picture its Rome serves for the theme on screen. Until it is in, a blank
 * tile; the name's initial when the service has none or it fails.
 */
@Composable
private fun ConnectorMark(workspace: Workspace, kind: ConnectionKind, size: Dp) = ServiceMark(workspace, kind.name, kind.iconUrl, kind.iconDarkUrl, size)

/** A service's mark by its name and pictures, as Connections and a chat's connect card draw it. */
@Composable
internal fun ServiceMark(workspace: Workspace, name: String, iconUrl: String?, iconDarkUrl: String?, size: Dp) {
    val path = (if (isSystemInDarkTheme()) iconDarkUrl ?: iconUrl else iconUrl)
    val url = remember(path) { path?.let(workspace.connections::webUrl) }
    var failed by remember(url) { mutableStateOf(false) }
    val shape = RoundedCornerShape(size * 0.27f)
    Box(contentAlignment = Alignment.Center, modifier = Modifier.size(size)) {
        if (url == null || failed) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(size)
                    .clip(shape)
                    .background(surfaceColors().elevated)
                    .border(1.dp, surfaceColors().hair, shape),
            ) {
                Text(name.trim().take(1).uppercase(), fontSize = (size.value * 0.4f).sp, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            AsyncImage(model = url, contentDescription = null, onError = { failed = true }, modifier = Modifier.size(size))
        }
    }
}

/**
 * A kind's page, or one account's. With no account it offers Connect; with one, that account's
 * state, its fix and Disconnect; with several, the accounts, each opening its own page. `key` is
 * the kind's id, or `kind#account`.
 */
@Composable
internal fun ServicePage(workspace: Workspace, key: String) {
    val store = workspace.connections
    val state by store.state.collectAsStateWithLifecycle()
    val kindId = key.substringBefore('#')
    val kind = state.kind(kindId)
    var confirming by remember { mutableStateOf<ConnectionAccount?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(Unit) { store.keepFresh() }
    SettingsPageScaffold(title = "", onBack = workspace::settingsBack) {
        when {
            kind != null -> {
                val account = if ('#' in key) {
                    val id = state.current(key.substringAfter('#'))
                    kind.accounts.firstOrNull { it.id == id }
                } else {
                    kind.accounts.singleOrNull()
                }
                ServiceHeader(workspace, kind, account, onAccountPage = '#' in key)
                AfterDisconnect(state, key)
                when {
                    account != null -> AccountActions(workspace, state, kindId, account) { confirming = account }
                    kind.accounts.size > 1 || ('#' in key && kind.accounts.isNotEmpty()) -> FormSection(header = stringResource(R.string.connection_accounts)) {
                        kind.accounts.forEachIndexed { at, each ->
                            if (at > 0) FormDivider(start = MarkTextStart)
                            ConnectionRow(each.label ?: kind.name, each.status, onClick = { workspace.openSettingsPage(SettingsPage.Service("${kind.kind}#${each.id}")) }) {
                                ConnectorMark(workspace, kind, size = 30.dp)
                            }
                        }
                    }
                }
                // Connect, or Add another account, where the kind takes a new one; not on one account's own page.
                if ('#' !in key && kind.connect != null) {
                    Spacer(Modifier.height(20.dp))
                    ActionBlock(store, state, kind.connect, stringResource(if (kind.accounts.isEmpty()) R.string.connection_connect else R.string.connection_add_another), kind.kind)
                }
                if (kind.otherWays.isNotEmpty()) {
                    FormSection(header = stringResource(R.string.connection_other_ways)) {
                        kind.otherWays.forEachIndexed { at, way ->
                            if (at > 0) FormDivider(start = MarkTextStart)
                            KindRow(workspace, way) { workspace.openSettingsPage(SettingsPage.Service(way.kind)) }
                        }
                    }
                }
                // What it lets the agent do, as the instance writes it: the account's own lines where they name it, else the kind's.
                (account?.about ?: kind.about)?.let { ServiceAbout(it, connected = account != null || kind.accounts.isNotEmpty()) }
                DataFlow(RomeIcons.Language, kind.name, stringResource(R.string.connection_flow_label, kind.name), stringResource(R.string.connection_flow_text))
            }
            state.kinds == null -> Box(Modifier.fillMaxWidth().padding(top = 80.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            // A retired kind leaves the list once its last account goes.
            else -> {
                if (state.afterDisconnect[key] != null) {
                    Text(stringResource(R.string.connection_disconnected), fontSize = 28.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                }
                AfterDisconnect(state, key)
            }
        }
        Spacer(Modifier.height(32.dp))
    }
    state.otherAccounts[kindId]?.let { other ->
        AlertDialog(
            onDismissRequest = { store.dismissOtherAccount(kindId) },
            title = { Text(stringResource(R.string.connection_other_account)) },
            text = { Text(otherAccountWords(other)) },
            confirmButton = { TextButton(onClick = { store.dismissOtherAccount(kindId) }) { Text(stringResource(android.R.string.ok)) } },
        )
    }
    confirming?.let { account ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.disconnect_question, account.label ?: kind?.name.orEmpty())) },
            text = { Text(stringResource(R.string.disconnect_message)) },
            confirmButton = {
                TextButton(onClick = {
                    confirming = null
                    scope.launch {
                        if (store.disconnect(account, key) && store.leavesPage(key)) workspace.settingsBack()
                    }
                }) { Text(stringResource(R.string.disconnect), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

/** What a reconnect that signed in to another account says, in Settings and on a chat's card. */
@Composable
internal fun otherAccountWords(other: OtherAccount): String =
    if (other.connected != null && other.asked != null) {
        stringResource(R.string.connection_other_account_named, other.connected, other.asked)
    } else {
        stringResource(R.string.connection_other_account_unnamed)
    }

/** The page's head: the 72 dp mark, the name, and how the account stands. */
@Composable
private fun ServiceHeader(workspace: Workspace, kind: ConnectionKind, account: ConnectionAccount?, onAccountPage: Boolean) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp, start = 12.dp, end = 12.dp),
    ) {
        ConnectorMark(workspace, kind, size = 72.dp)
        Text(kind.name, fontSize = 28.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurface, textAlign = TextAlign.Center)
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            val sub = MaterialTheme.colorScheme.onSurfaceVariant
            val line = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 20.sp)
            when {
                account != null -> {
                    account.label?.let { Text(it, style = line, color = sub, textAlign = TextAlign.Center) }
                    when (account.status) {
                        ConnectionStatus.Working -> if (account.label == null) Text(stringResource(R.string.connection_connected), style = line, color = sub)
                        is ConnectionStatus.NeedsSetup -> Text(stringResource(R.string.connection_needs_setup), style = line, color = LocalStatusColors.current.warningText)
                        is ConnectionStatus.Broken -> Text(statusWords(account.status), style = line, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
                        ConnectionStatus.Unknown -> Text(stringResource(R.string.connection_needs_attention), style = line, color = LocalStatusColors.current.warningText)
                    }
                }
                kind.accounts.isEmpty() -> Text(stringResource(R.string.connection_not_connected), style = line, color = sub)
                onAccountPage -> Text(stringResource(R.string.connection_disconnected), style = line, color = sub)
            }
        }
    }
}

@Composable
private fun AfterDisconnect(state: ServiceConnections.State, key: String) {
    state.afterDisconnect[key]?.let { Note(it) }
}

/** One account: the settings it needs, or its reconnect, then Disconnect. */
@Composable
private fun AccountActions(workspace: Workspace, state: ServiceConnections.State, kindId: String, account: ConnectionAccount, onDisconnect: () -> Unit) {
    val phaseKey = "$kindId#${account.id}"
    val status = account.status
    when {
        status is ConnectionStatus.NeedsSetup && status.settings.isNotEmpty() -> NeededSettings(status.settings)
        status is ConnectionStatus.Broken -> {
            Spacer(Modifier.height(16.dp))
            ActionBlock(workspace.connections, state, account.reconnect, stringResource(R.string.connection_reconnect), phaseKey)
        }
        status == ConnectionStatus.Unknown -> Note(stringResource(R.string.connection_see_web))
    }
    val busy = account.id in state.disconnecting
    FormSection {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(enabled = !busy && state.phases[phaseKey] != ConnectPhase.Connecting, role = Role.Button, onClick = onDisconnect),
        ) {
            if (busy) CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp), color = MaterialTheme.colorScheme.error)
            Text(stringResource(R.string.disconnect), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error)
        }
    }
    state.notes[account.id]?.let { ErrorNote(it.ifEmpty { stringResource(R.string.connection_disconnect_failed) }) }
}

/** A setup to start, as a button with what it came to; or why this Rome cannot start it. */
@Composable
private fun ActionBlock(store: ServiceConnections, state: ServiceConnections.State, action: ConnectAction?, title: String, phaseKey: String) {
    val phase = state.phases[phaseKey]
    when (action) {
        is ConnectAction.Start -> Button(
            onClick = { store.start(action, phaseKey) },
            enabled = phase != ConnectPhase.Connecting,
            modifier = Modifier.fillMaxWidth().height(52.dp),
        ) {
            if (phase == ConnectPhase.Connecting) {
                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onPrimary)
            } else {
                Text(title)
            }
        }
        is ConnectAction.Unavailable -> Note(action.reason)
        null -> Unit
    }
    if (phase is ConnectPhase.Failed) {
        ErrorNote(
            phase.reason ?: stringResource(
                when (phase.why) {
                    ConnectPhase.Why.NotYet -> R.string.connection_not_yet
                    ConnectPhase.Why.DidNotStart -> R.string.connection_did_not_start
                    ConnectPhase.Why.CannotStartHere -> R.string.connection_cannot_start_here
                },
            ),
        )
    }
    if (phaseKey in state.onTheWeb) Note(stringResource(R.string.connection_finish_on_web), small = true)
}

/** What an account that needs setup asks the guardian to change on the platform, each opening the platform's page for it. */
@Composable
private fun NeededSettings(settings: List<ConnectionStatus.NeededSetting>) {
    val context = LocalContext.current
    FormSection(header = stringResource(R.string.connection_change_on_platform)) {
        settings.forEachIndexed { at, setting ->
            if (at > 0) FormDivider(start = 14.dp)
            val url = setting.url
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .let { if (url != null) it.clickable(role = Role.Button) { openInTab(context, url) } else it }
                    .padding(horizontal = 14.dp, vertical = 14.dp),
            ) {
                Text(neededSettingWords(setting), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
                if (url != null) Icon(RomeIcons.OpenOutside, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
            }
        }
    }
}

/** A setting in this app's language, by its id; the instance's English for an id this app does not know. */
@Composable
private fun neededSettingWords(setting: ConnectionStatus.NeededSetting): String {
    val login = setting.params["login"].orEmpty()
    return when {
        setting.id == "github-app.install" -> stringResource(R.string.github_install_app)
        setting.id == "github-app.permissions.personal" && login.isNotEmpty() -> stringResource(R.string.github_approve_personal, login)
        setting.id == "github-app.permissions.organization" && login.isNotEmpty() -> stringResource(R.string.github_approve_org, login)
        else -> setting.text
    }
}

/** What a connection lets the agent do, as the instance writes it in the app's language, with its note on how the access is given and taken back. */
@Composable
private fun ServiceAbout(about: ConnectionAbout, connected: Boolean) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    FormSection(header = stringResource(if (connected) R.string.connection_about_connected else R.string.connection_about_unconnected)) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            about.lines.forEach { line ->
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("•", style = MaterialTheme.typography.bodyMedium, color = muted, modifier = Modifier.clearAndSetSemantics {})
                    Text(line, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
        about.note?.let { note ->
            FormDivider(start = 0.dp)
            Row(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(RomeIcons.Lock, contentDescription = null, tint = muted, modifier = Modifier.padding(top = 2.dp).size(16.dp))
                Text(note, style = MaterialTheme.typography.bodyMedium, color = muted)
            }
        }
    }
}

/** Where a connection's data goes: what it is read from, the Rome, the AI model, and `text` on when. `label` reads the flow out. */
@Composable
internal fun DataFlow(icon: ImageVector, name: String, label: String, text: String) {
    val context = LocalContext.current
    FormSection(header = stringResource(R.string.connection_data_flow)) {
        Row(
            verticalAlignment = Alignment.Top,
            modifier = Modifier
                .fillMaxWidth()
                .semantics(mergeDescendants = true) { contentDescription = label }
                .padding(horizontal = 12.dp, vertical = 16.dp),
        ) {
            FlowNode(icon, name, Modifier.weight(1f))
            FlowArrow()
            FlowNode(RomeIcons.Server, stringResource(R.string.connection_your_rome), Modifier.weight(1f))
            FlowArrow()
            FlowNode(RomeIcons.Sparkles, stringResource(R.string.connection_your_ai_model), Modifier.weight(1f))
        }
        FormDivider(start = 0.dp)
        Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp)) {
            Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                stringResource(R.string.privacy_policy),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.tertiary,
                modifier = Modifier.padding(top = 4.dp).clickable(role = Role.Button) { openCloudPage(context, "privacy") },
            )
        }
    }
}

@Composable
private fun FlowNode(icon: ImageVector, label: String, modifier: Modifier) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp), modifier = modifier) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(settingsColors().fill),
        ) {
            Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(20.dp))
        }
        Text(label, fontSize = 13.sp, lineHeight = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun FlowArrow() {
    Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 10.dp).width(20.dp).size(20.dp))
}

/** A line of text between the page's groups, where its rows' text starts. */
@Composable
private fun Note(text: String, small: Boolean = false) {
    Text(
        text,
        style = if (small) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

@Composable
private fun ErrorNote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
}
