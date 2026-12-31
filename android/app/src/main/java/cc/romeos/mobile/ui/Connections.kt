package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.LocalContentColor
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
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AccountReach
import cc.romeos.mobile.net.ConnectAction
import cc.romeos.mobile.net.ConnectionAbout
import cc.romeos.mobile.net.ConnectionAccount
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

/** One kind's row: its mark and name, its state's dot (none with no account) and a chevron. One with no account that only the web connects says so. A kind this Rome cannot add is faded. */
@Composable
private fun KindRow(workspace: Workspace, kind: ConnectionKind, onOpen: () -> Unit) {
    ConnectionRow(
        name = kind.name,
        status = kind.status,
        faded = !kind.addable,
        note = if (kind.managedOnTheWeb && kind.accounts.isEmpty() && kind.connect is ConnectAction.Start) stringResource(R.string.connection_on_the_web) else null,
        onClick = onOpen,
    ) { ConnectorMark(workspace, kind, size = 30.dp) }
}

/**
 * One row of Connections, a kind's or an account's: its 30 dp mark, its name, with what it needs
 * under it, a `note` such as On the web, its state's dot, and a chevron. `off`: it is set up, with
 * everything it does turned off.
 */
@Composable
internal fun ConnectionRow(name: String, status: ConnectionStatus?, faded: Boolean = false, off: Boolean = false, note: String? = null, onClick: () -> Unit, mark: @Composable () -> Unit) {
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
            if (status != null && status != ConnectionStatus.Working && !off) {
                Text(words, style = MaterialTheme.typography.bodySmall, color = LocalStatusColors.current.warningText, modifier = Modifier.clearAndSetSemantics {})
            }
        }
        note?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1) }
        status?.let { StatusDot(if (off) MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f) else dotColor(it)) }
        if (!faded) Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun StatusDot(color: Color) = Box(Modifier.size(8.dp).clip(CircleShape).background(color))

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
 * A kind's page, or one account's, in iOS's order: what it is and how it stands, the one step it
 * needs, what Rome reaches, the accounts, what it is for, and Disconnect last. Only Connect and
 * Reconnect are filled buttons, so a page that needs nothing has none. `key` is the kind's id, or
 * `kind#account` for one account of several. `onGone`: what the page shows left the list.
 */
@Composable
internal fun ServicePage(workspace: Workspace, key: String, onGone: () -> Unit = workspace::settingsBack) {
    val store = workspace.connections
    val state by store.state.collectAsStateWithLifecycle()
    val kindId = key.substringBefore('#')
    val kind = state.kind(kindId)
    val account = state.account(key)
    var confirming by remember { mutableStateOf<ConnectionAccount?>(null) }
    val scope = rememberCoroutineScope()
    // Reads again on each return to the app, as from a browser where a setting may have changed.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(store, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { store.keepFresh() } }
    // What the page shows left the list without a disconnect from it, as after one in a browser. A
    // disconnect made here leaves the page by its own rule (`leavesPage`).
    var wasListed by rememberSaveable { mutableStateOf(false) }
    var disconnectedHere by rememberSaveable { mutableStateOf(false) }
    val listed = state.lists(key)
    LaunchedEffect(listed) {
        if (listed) wasListed = true else if (wasListed && state.kinds != null && !disconnectedHere) onGone()
    }
    SettingsPageScaffold(title = "", onBack = workspace::settingsBack) {
        when {
            kind != null -> {
                val listsAccounts = '#' !in key && kind.accounts.isNotEmpty() && (kind.accounts.size > 1 || !kind.managedOnTheWeb)
                ServiceHeader(workspace, kind, account, names = !listsAccounts, onAccountPage = '#' in key)
                AfterDisconnect(state, key)
                if (account != null) AccountParts(store, state, kind, account)
                if (kind.accounts.isEmpty()) Connect(store, state, kind)
                if (listsAccounts) AccountList(workspace, state, kind)
                if (listsAccounts && kind.managedOnTheWeb) WebNote(stringResource(R.string.connection_web_manage))
                if (kind.otherWays.isNotEmpty()) {
                    FormSection(header = stringResource(R.string.connection_other_ways)) {
                        kind.otherWays.forEachIndexed { at, way ->
                            if (at > 0) FormDivider(start = MarkTextStart)
                            KindRow(workspace, way) { workspace.openSettingsPage(SettingsPage.Service(way.kind)) }
                        }
                    }
                }
                // What it lets the agent do, as the instance writes it: the account's own lines where they name it, else the kind's.
                val about = account?.about ?: kind.about
                if (kind.accounts.isEmpty()) {
                    about?.let { FormSection(header = stringResource(R.string.connection_about_unconnected)) { ServiceAbout(it) } }
                    FormSection(header = stringResource(R.string.connection_data_flow)) { ServiceDataFlow(workspace, kind) }
                } else {
                    FormSection {
                        about?.let {
                            Disclosure(stringResource(R.string.connection_agent_can_do)) { ServiceAbout(it) }
                            FormDivider()
                        }
                        Disclosure(stringResource(R.string.connection_data_flow)) { ServiceDataFlow(workspace, kind) }
                    }
                    if (account != null && !kind.managedOnTheWeb) Disconnect(state, kind, account) { confirming = account }
                }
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
    confirming?.let { asked ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.disconnect_question, asked.label ?: kind?.name.orEmpty())) },
            text = { Text(stringResource(R.string.disconnect_message)) },
            confirmButton = {
                TextButton(onClick = {
                    confirming = null
                    disconnectedHere = true
                    scope.launch {
                        val ended = store.disconnect(asked, key)
                        if (!ended) disconnectedHere = false else if (store.leavesPage(key)) workspace.settingsBack()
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

/** The page's head: the 72 dp mark, the name, and how the account stands. `names`: it names the account, which no list below does. */
@Composable
private fun ServiceHeader(workspace: Workspace, kind: ConnectionKind, account: ConnectionAccount?, names: Boolean, onAccountPage: Boolean) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val line = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 20.sp)
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        ConnectorMark(workspace, kind, size = 72.dp)
        Text(
            kind.name,
            fontSize = 28.sp,
            lineHeight = 34.sp,
            fontWeight = FontWeight.Bold,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.Center,
            modifier = Modifier.semantics { heading() },
        )
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            when {
                account != null -> {
                    if (names) account.label?.let { Text(it, style = line, color = sub, textAlign = TextAlign.Center) }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        StatusDot(dotColor(account.status))
                        Text(statusWords(account.status), style = line, color = if (account.status == ConnectionStatus.Working) sub else LocalStatusColors.current.warningText)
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

/** The kind this app connects, while the web chooses where Rome answers in it. */
private const val SLACK = "slack_app"

/** What one account needs or reaches: its reconnect, the settings it waits on, and what Rome reaches of it. What this app does not manage it says to do on the web. */
@Composable
private fun AccountParts(store: ServiceConnections, state: ServiceConnections.State, kind: ConnectionKind, account: ConnectionAccount) {
    val status = account.status
    val broken = status is ConnectionStatus.Broken
    val reconnectsOnWeb = broken && kind.managedOnTheWeb && account.reconnect is ConnectAction.Start
    when {
        status is ConnectionStatus.NeedsSetup && status.settings.isNotEmpty() -> NeededSettings(status.settings) { url, setting -> store.openPage(url, account, setting) }
        reconnectsOnWeb -> WebNote(stringResource(if (kind.needsAComputer) R.string.connection_web_reconnect_computer else R.string.connection_web_reconnect))
        broken -> {
            Spacer(Modifier.height(16.dp))
            ActionBlock(store, state, account.reconnect, stringResource(R.string.connection_reconnect), "${kind.kind}#${account.id}")
        }
        status == ConnectionStatus.Unknown -> WebNote(stringResource(R.string.connection_see_web))
    }
    account.reach?.let { reach ->
        // Apart from the reconnect, whose failure is not the choice of these.
        val key = "${kind.kind}#${account.id}#reach"
        ReachCard(reach, busy = state.phases[key] == ConnectPhase.Connecting, enabled = !state.connecting(kind.kind)) { change ->
            when (change) {
                is AccountReach.Change.Page -> store.openPage(change.url, account)
                is AccountReach.Change.SignIn -> store.start(change.action, key, choosingFor = account)
            }
        }
        ActionOutcome(state, key)
    }
    when {
        // Said already where the web reconnects it, or says what it needs.
        kind.managedOnTheWeb -> if (!reconnectsOnWeb && status != ConnectionStatus.Unknown) WebNote(stringResource(R.string.connection_web_manage))
        kind.kind == SLACK && !broken -> WebNote(stringResource(R.string.connection_web_spaces, kind.name))
    }
}

/** Connect, for a kind with no account; one only the web finishes, as a line saying to do it in a browser, on a computer where the phone cannot finish it. */
@Composable
private fun Connect(store: ServiceConnections, state: ServiceConnections.State, kind: ConnectionKind) {
    if (kind.managedOnTheWeb && kind.connect is ConnectAction.Start) {
        WebNote(stringResource(if (kind.needsAComputer) R.string.connection_web_connect_computer else R.string.connection_web_connect))
    } else {
        Spacer(Modifier.height(16.dp))
        ActionBlock(store, state, kind.connect, stringResource(R.string.connection_connect), kind.kind)
    }
}

/** The page's one filled button, with what it came to; or why this Rome cannot start it. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun ActionBlock(store: ServiceConnections, state: ServiceConnections.State, action: ConnectAction?, title: String, phaseKey: String) {
    val connecting = state.phases[phaseKey] == ConnectPhase.Connecting
    when (action) {
        is ConnectAction.Start -> Button(
            onClick = { store.start(action, phaseKey) },
            enabled = !connecting,
            shapes = ButtonDefaults.shapes(),
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        ) {
            if (connecting) LoadingIndicator(Modifier.size(28.dp), color = LocalContentColor.current) else Text(title, style = MaterialTheme.typography.titleMedium)
        }
        is ConnectAction.Unavailable -> Note(action.reason)
        null -> Unit
    }
    ActionOutcome(state, phaseKey)
}

/** Why a connect ended without an account, or that the web finishes it. */
@Composable
private fun ActionOutcome(state: ServiceConnections.State, phaseKey: String) {
    (state.phases[phaseKey] as? ConnectPhase.Failed)?.let { failed ->
        ErrorNote(
            failed.reason ?: stringResource(
                when (failed.why) {
                    ConnectPhase.Why.NotYet -> R.string.connection_not_yet
                    ConnectPhase.Why.DidNotStart -> R.string.connection_did_not_start
                    ConnectPhase.Why.CannotStartHere -> R.string.connection_cannot_start_here
                },
            ),
        )
    }
    if (phaseKey in state.onTheWeb) Note(stringResource(R.string.connection_finish_on_web))
}

/** A kind's accounts, each of several opening its own page, then Add account where the kind takes another here. */
@Composable
private fun AccountList(workspace: Workspace, state: ServiceConnections.State, kind: ConnectionKind) {
    FormSection(header = stringResource(R.string.connection_accounts)) {
        kind.accounts.forEachIndexed { at, account ->
            if (at > 0) FormDivider(start = MarkTextStart)
            val name = account.label ?: kind.name
            if (kind.accounts.size > 1) {
                ConnectionRow(name, account.status, onClick = { workspace.openSettingsPage(SettingsPage.Service("${kind.kind}#${account.id}")) }) {
                    ConnectorMark(workspace, kind, size = 30.dp)
                }
            } else {
                MarkRow(name, mark = { ConnectorMark(workspace, kind, size = 30.dp) })
            }
        }
        if (!kind.managedOnTheWeb && kind.connect is ConnectAction.Start) {
            FormDivider(start = MarkTextStart)
            val sub = MaterialTheme.colorScheme.onSurfaceVariant
            MarkRow(
                stringResource(R.string.connection_add_account),
                mark = {
                    if (state.phases[kind.kind] == ConnectPhase.Connecting) RowProgress(sub) else Icon(RomeIcons.Add, contentDescription = null, tint = sub, modifier = Modifier.size(22.dp))
                },
                enabled = !state.connecting(kind.kind),
                onClick = { workspace.connections.start(kind.connect, kind.kind) },
            )
        }
    }
    ActionOutcome(state, kind.kind)
}

/** A row that is a 30 dp mark and a name, and a button where it has an [onClick]. */
@Composable
private fun MarkRow(name: String, mark: @Composable () -> Unit, enabled: Boolean = true, onClick: (() -> Unit)? = null) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .let { if (onClick != null) it.clickable(enabled = enabled, role = Role.Button, onClick = onClick) else it }
            .alpha(if (enabled) 1f else DISABLED)
            .padding(horizontal = 14.dp, vertical = 6.dp),
    ) {
        Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) { mark() }
        Text(name, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}

/** How strongly a row shows while a connect of its kind runs. */
private const val DISABLED = 0.4f

@Composable
private fun RowProgress(color: Color) = CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp), color = color)

/** Disconnect, the page's last row, with why it failed under it. */
@Composable
private fun Disconnect(state: ServiceConnections.State, kind: ConnectionKind, account: ConnectionAccount, onClick: () -> Unit) {
    val running = account.id in state.disconnecting
    val connecting = state.connecting(kind.kind)
    val red = MaterialTheme.colorScheme.error
    FormSection {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(enabled = !running && !connecting, role = Role.Button, onClick = onClick)
                .alpha(if (connecting) DISABLED else 1f)
                .padding(horizontal = 16.dp),
        ) {
            Text(stringResource(R.string.disconnect), style = MaterialTheme.typography.bodyLarge, color = red, modifier = Modifier.weight(1f))
            if (running) RowProgress(red)
        }
    }
    state.notes[account.id]?.let { ErrorNote(it.ifEmpty { stringResource(R.string.connection_disconnect_failed) }) }
}

/**
 * What an account that needs setup asks the guardian to change on the platform, each opening the
 * platform's page for it. A setting with no page, such as adding Rome's Discord bot to a server,
 * whose link the dashboard makes, stays text.
 */
@Composable
private fun NeededSettings(settings: List<ConnectionStatus.NeededSetting>, onOpen: (String, ConnectionStatus.NeededSetting) -> Unit) {
    FormSection {
        Column(Modifier.background(LocalStatusColors.current.warnSoft)) {
            settings.forEachIndexed { at, setting ->
                if (at > 0) FormDivider()
                val url = setting.url
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .let { if (url != null) it.clickable(role = Role.Button) { onOpen(url, setting) } else it }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(neededSettingWords(setting), style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurface)
                        if (setting.id == "github-app.install") {
                            Text(stringResource(R.string.github_choose_repositories_why), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    if (url != null) LeavesApp()
                }
            }
        }
    }
}

/** The mark at the end of a row that opens a page outside the app. */
@Composable
private fun LeavesApp() = Icon(RomeIcons.OpenOutside, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))

/**
 * The repositories or pages Rome reaches, opening where they are changed. One owner's stand beside
 * the title where they fit, else under it; several owners' under it, a line each.
 */
@Composable
private fun ReachCard(reach: AccountReach, busy: Boolean, enabled: Boolean, onChange: (AccountReach.Change) -> Unit) {
    val change = reach.change
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val title = @Composable {
        Text(
            stringResource(if (reach.of == AccountReach.Of.Repositories) R.string.connection_repositories else R.string.connection_pages),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
    FormSection {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .let { if (change != null) it.clickable(enabled = enabled, role = Role.Button) { onChange(change) } else it }
                .semantics(mergeDescendants = true) {}
                .padding(horizontal = 16.dp, vertical = 14.dp),
        ) {
            val one = reach.parts.singleOrNull()
            if (one != null) {
                FlowRow(
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.weight(1f),
                ) {
                    Box(Modifier.padding(end = 12.dp)) { title() }
                    Text(reachWords(reach.of, one), style = MaterialTheme.typography.bodyMedium, color = sub)
                }
            } else {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    title()
                    reach.parts.forEach { Text("${it.owner.orEmpty()}: ${reachWords(reach.of, it)}", style = MaterialTheme.typography.bodyMedium, color = sub) }
                }
            }
            if (busy) RowProgress(sub) else if (change != null) LeavesApp()
        }
    }
}

/** One owner's part, such as "rome, remmo and 2 more". */
@Composable
private fun reachWords(of: AccountReach.Of, part: AccountReach.Part): String {
    if (part.all) return stringResource(R.string.connection_all_repositories)
    val names = part.names ?: return stringResource(if (of == AccountReach.Of.Repositories) R.string.connection_selected_repositories else R.string.connection_selected_pages)
    if (names.isEmpty()) return stringResource(R.string.connection_no_pages)
    val untitled = stringResource(R.string.connection_untitled_page)
    val listed = names.joinToString(stringResource(R.string.list_separator)) { it.ifEmpty { untitled } }
    val more = part.more ?: return stringResource(R.string.connection_names_and_more, listed)
    return if (more > 0) stringResource(R.string.connection_names_and_count, listed, more) else listed
}

/** A setting in this app's language, by its id; the instance's English for an id this app does not know. */
@Composable
private fun neededSettingWords(setting: ConnectionStatus.NeededSetting): String {
    val login = setting.params["login"].orEmpty()
    return when {
        setting.id == "github-app.install" -> stringResource(R.string.github_choose_repositories)
        setting.id == "github-app.permissions.personal" && login.isNotEmpty() -> stringResource(R.string.github_approve_personal, login)
        setting.id == "github-app.permissions.organization" && login.isNotEmpty() -> stringResource(R.string.github_approve_org, login)
        setting.id == "discord-app.add-to-server" -> stringResource(R.string.discord_add_to_server)
        else -> setting.text
    }
}

/** A row that opens what it names in place. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Disclosure(title: String, content: @Composable () -> Unit) {
    var open by rememberSaveable { mutableStateOf(false) }
    val turn by animateFloatAsState(if (open) 180f else 0f, MaterialTheme.motionScheme.defaultSpatialSpec(), label = "disclosure")
    val state = stringResource(if (open) R.string.expanded else R.string.collapsed)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button) { open = !open }
            .semantics { stateDescription = state }
            .padding(horizontal = 16.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
        Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp).rotate(turn))
    }
    AnimatedVisibility(
        open,
        enter = expandVertically(MaterialTheme.motionScheme.defaultSpatialSpec()) + fadeIn(MaterialTheme.motionScheme.defaultEffectsSpec()),
        exit = shrinkVertically(MaterialTheme.motionScheme.defaultSpatialSpec()) + fadeOut(MaterialTheme.motionScheme.defaultEffectsSpec()),
    ) {
        Column {
            FormDivider()
            content()
        }
    }
}

/** What a connection lets the agent do, as the instance writes it in the app's language, with its note on how the access is given and taken back. */
@Composable
private fun ServiceAbout(about: ConnectionAbout) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            about.lines.forEach { line ->
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("•", style = MaterialTheme.typography.bodyMedium, color = muted, modifier = Modifier.clearAndSetSemantics {})
                    Text(line, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
        about.note?.let { note ->
            FormDivider()
            Row(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(RomeIcons.Lock, contentDescription = null, tint = muted, modifier = Modifier.padding(top = 2.dp).size(16.dp))
                Text(note, style = MaterialTheme.typography.bodyMedium, color = muted)
            }
        }
    }
}

/** Where a phone connection's data goes, as a group of its own. */
@Composable
internal fun DataFlow(icon: ImageVector, name: String, label: String, text: String) {
    FormSection(header = stringResource(R.string.connection_data_flow)) { FlowContent(name, label, text) { FlowIcon(icon) } }
}

/** Where a service's data goes: from the service, under its own mark. */
@Composable
private fun ServiceDataFlow(workspace: Workspace, kind: ConnectionKind) {
    FlowContent(kind.name, stringResource(R.string.connection_flow_label, kind.name), stringResource(R.string.connection_flow_text)) {
        ConnectorMark(workspace, kind, size = 40.dp)
    }
}

/** What the data is read from, the Rome, the AI model, and `text` on when. `label` reads the flow out. */
@Composable
private fun FlowContent(name: String, label: String, text: String, mark: @Composable () -> Unit) {
    val context = LocalContext.current
    Column {
        Row(
            verticalAlignment = Alignment.Top,
            modifier = Modifier
                .fillMaxWidth()
                .semantics(mergeDescendants = true) { contentDescription = label }
                .padding(horizontal = 12.dp, vertical = 16.dp),
        ) {
            FlowNode(name, Modifier.weight(1f), mark)
            FlowArrow()
            FlowNode(stringResource(R.string.connection_your_rome), Modifier.weight(1f)) { FlowIcon(RomeIcons.Server) }
            FlowArrow()
            FlowNode(stringResource(R.string.connection_your_ai_model), Modifier.weight(1f)) { FlowIcon(RomeIcons.Sparkles) }
        }
        FormDivider()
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
private fun FlowNode(label: String, modifier: Modifier, mark: @Composable () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp), modifier = modifier) {
        mark()
        Text(label, fontSize = 13.sp, lineHeight = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun FlowIcon(icon: ImageVector) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(settingsColors().fill),
    ) {
        Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun FlowArrow() {
    Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 10.dp).width(20.dp).size(20.dp))
}

/** A line of text between the page's groups, where its rows' text starts. */
@Composable
private fun Note(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

@Composable
private fun ErrorNote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
}

/** Where to do what this app leaves to the web, as a card of one line: no button, since a browser does it. */
@Composable
private fun WebNote(text: String) = FormSection {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp))
}
