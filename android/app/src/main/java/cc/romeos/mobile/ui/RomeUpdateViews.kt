package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.Phase
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.TopicFold
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.romeupdate.InstanceUpdater
import cc.romeos.mobile.romeupdate.PageVariant
import cc.romeos.mobile.romeupdate.RowState
import cc.romeos.mobile.romeupdate.RomeUpdateFailure
import cc.romeos.mobile.romeupdate.UpdateGate
import cc.romeos.mobile.romeupdate.RomeUpdateState
import cc.romeos.mobile.romeupdate.UpdateStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** Words that name the Rome being updated, so no one reads them as an update to this app. */
object RomeUpdateCopy {
    const val NAME_LIMIT = 18

    /** A long name cut in the middle, keeping each line to one. */
    fun shortName(name: String, limit: Int = NAME_LIMIT): String {
        val trimmed = name.trim()
        if (trimmed.length <= limit) return trimmed
        val head = (limit - 1) / 2 + (limit - 1) % 2
        val tail = (limit - 1) / 2
        return trimmed.take(head) + "…" + trimmed.takeLast(tail)
    }
}

/** The Agent's name as the chat header shows it, cut to fit a line. */
@Composable
private fun agentShort(name: String?) = RomeUpdateCopy.shortName(agentDisplayName(name))

/** The one line while an update waits, or null when it does not wait. */
@Composable
fun romeUpdateStatusLine(status: UpdateStatus, agentName: String?): String? = when (val state = status.state) {
    is RomeUpdateState.Starting -> stringResource(R.string.rome_update_status_starting)
    is RomeUpdateState.Updating -> when (status.progress) {
        UpdateGate.Progress.Downloading -> stringResource(R.string.rome_update_status_downloading, agentShort(agentName), state.target)
        UpdateGate.Progress.Restarting -> stringResource(R.string.rome_update_status_restarting)
        UpdateGate.Progress.AlmostDone -> stringResource(R.string.rome_update_status_almost_done)
    }
    else -> null
}

@Composable
private fun startFailureText(reason: UpdateGate.StartFailure): String = stringResource(
    when (reason) {
        UpdateGate.StartFailure.Unreachable -> R.string.rome_update_start_unreachable
        UpdateGate.StartFailure.Unconfigured -> R.string.rome_update_start_unconfigured
        UpdateGate.StartFailure.Unversioned -> R.string.rome_update_start_unversioned
        UpdateGate.StartFailure.Other -> R.string.rome_update_start_other
        UpdateGate.StartFailure.Offline -> R.string.rome_update_start_offline
    },
)

/**
 * The drawer's one row for the open Rome's release: Rome's success hue on a light tint, shaped like
 * the drawer's rows. Offered, a tap asks to confirm and the upgrade runs in the background; the row
 * then shows how it goes, and a failure offers Retry. It leaves once the upgrade lands, and the
 * composer says so.
 */
@Composable
fun DrawerUpdateRow(updater: InstanceUpdater, state: RowState, agentName: String?) {
    val status by updater.status.collectAsStateWithLifecycle()
    val name = agentShort(agentName)
    var confirming by remember { mutableStateOf<String?>(null) }
    val tint = LocalStatusColors.current.success
    val row: @Composable (onClick: (() -> Unit)?, content: @Composable RowScope.() -> Unit) -> Unit = { onClick, content ->
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .padding(top = 8.dp)
                .fillMaxWidth()
                .heightIn(min = 42.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(tint.copy(alpha = if (isSystemInDarkTheme()) 0.14f else 0.12f))
                .then(if (onClick != null) Modifier.clickable(role = Role.Button, enabled = !status.retrying, onClick = onClick) else Modifier)
                .padding(horizontal = 12.dp, vertical = 8.dp),
        ) { content() }
    }
    val line: @Composable (String, Modifier) -> Unit = { text, modifier ->
        Text(text, fontSize = 15.sp, fontWeight = FontWeight.Medium, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = modifier)
    }
    when (state) {
        is RowState.Offered -> row({ confirming = state.version }) {
            Icon(RomeIcons.ArrowCircleUp, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
            line(stringResource(R.string.rome_update_banner, name), Modifier.weight(1f))
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = tint, modifier = Modifier.size(18.dp))
        }
        RowState.Starting, is RowState.Updating -> {
            val text = if (state == RowState.Starting) stringResource(R.string.rome_update_status_row_starting) else romeUpdateStatusLine(status, agentName).orEmpty()
            row(null) {
                Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(15.dp), color = tint, strokeWidth = 1.8.dp, trackColor = tint.copy(alpha = 0.22f))
                }
                // Each step is said as it comes.
                line(text, Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite })
            }
        }
        // In the updater's own scope: a drawer that closes meanwhile never cuts the request off.
        is RowState.Failed -> row({ updater.perform { retryInBackground() } }) {
            Icon(RomeIcons.ErrorFilled, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(20.dp))
            line(
                stringResource(
                    when (state.failure) {
                        is RomeUpdateFailure.Start -> R.string.rome_update_failed_start
                        is RomeUpdateFailure.TimedOut -> R.string.rome_update_failed_timed_out
                        is RomeUpdateFailure.RolledBack -> R.string.rome_update_failed_rolled_back
                    },
                ),
                Modifier.weight(1f),
            )
            Text(stringResource(R.string.rome_update_retry), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = tint)
        }
    }
    confirming?.let { version ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.rome_update_confirm_title, name, version)) },
            text = { Text(stringResource(R.string.rome_update_confirm_message, name)) },
            confirmButton = {
                TextButton(onClick = {
                    confirming = null
                    updater.perform { updateInBackground() }
                }) { Text(stringResource(R.string.rome_update_action)) }
            },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

/**
 * Just above the composer of the chat in front, once: a background upgrade from this phone just
 * landed. Part of the composer's bar, so the last message rests above it; said for about three
 * seconds, then gone. A chat that is covered leaves it for the next one the guardian sees.
 */
@Composable
fun RomeUpdatedNotice(updater: InstanceUpdater, agentName: String?, visible: Boolean) {
    val status by updater.status.collectAsStateWithLifecycle()
    val version = status.updatedInBackgroundTo
    if (!visible || version == null) return
    LaunchedEffect(version) {
        delay(3_000)
        updater.clearUpdated()
    }
    Box(Modifier.fillMaxWidth().padding(bottom = 6.dp), contentAlignment = Alignment.Center) {
        GlassSurface(shape = CircleShape, modifier = Modifier.height(36.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(horizontal = 14.dp).height(36.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
            ) {
                Icon(RomeIcons.CheckCircleOutline, contentDescription = null, tint = MaterialTheme.colorScheme.tertiary, modifier = Modifier.size(16.dp))
                Text(
                    stringResource(R.string.rome_update_updated, agentShort(agentName), version),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/**
 * The update page. Below the app's blocking minimum it covers the app with no way past it but
 * updating; switching Rome and signing out stay. Below the background minimum only, it asks once
 * and hands the upgrade to the drawer, which shows how it goes. A release the Rome can do without
 * never opens it: the drawer's row offers it.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun RomeUpdatePage(model: AppModel) {
    val updater = model.romeUpdate
    val status by updater.status.collectAsStateWithLifecycle()
    val phase by model.phase.collectAsStateWithLifecycle()
    val workspace = (phase as? Phase.Ready)?.workspace
    val agentName = workspace?.agentName?.collectAsStateWithLifecycle()?.value
    val waiting = status.isUnderway
    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().safeDrawingPadding()) {
            TopBar(model, status, instanceName = workspace?.name?.collectAsStateWithLifecycle()?.value)
            // The mascot and its words sit a little above the middle of the room between the bar and
            // the button, and scroll rather than reach the button when larger text fills it.
            BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                val room = maxHeight
                Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                    AboveCenter(minHeight = room) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(horizontal = 24.dp, vertical = 16.dp)) {
                            Mascot(Modifier.width(96.dp), alive = waiting)
                            Spacer(Modifier.height(20.dp))
                            AnimatedContent(
                                targetState = status,
                                contentKey = { it.state::class },
                                transitionSpec = { fadeIn() togetherWith fadeOut() },
                                label = "update-center",
                                modifier = Modifier.widthIn(max = 320.dp),
                            ) { shown -> Center(shown, agentName) { model.openGame(StackGameLaunch(fromUpdate = true)) } }
                        }
                    }
                }
            }
            Box(Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 18.dp), contentAlignment = Alignment.Center) {
                Box(Modifier.widthIn(max = 400.dp).fillMaxWidth()) { Bottom(updater, status) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TopBar(model: AppModel, status: UpdateStatus, instanceName: String?) {
    var menu by remember { mutableStateOf(false) }
    var switching by remember { mutableStateOf(false) }
    var confirmSignOut by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val name = instanceName ?: stringResource(R.string.rome_update_my_rome)
    val label = stringResource(R.string.rome_update_account_options, name)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 4.dp).height(52.dp),
    ) {
        if (status.canClose) {
            FilledTonalIconButton(onClick = model.romeUpdate::closePage) {
                Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close))
            }
        }
        Spacer(Modifier.weight(1f))
        Box {
            Surface(
                shape = CircleShape,
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                modifier = Modifier.clip(CircleShape).clickable(role = Role.Button) { menu = true }.semantics(mergeDescendants = true) { contentDescription = label },
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.height(44.dp).padding(horizontal = 16.dp),
                ) {
                    Text(name, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 220.dp))
                    Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                }
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp)) {
                // A debug build's local Rome has no other Rome to switch to.
                if (model.currentInstanceId != null) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.switch_instance)) },
                        leadingIcon = { Icon(RomeIcons.Swap, contentDescription = null) },
                        onClick = {
                            menu = false
                            switching = true
                        },
                    )
                }
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.sign_out), color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(RomeIcons.Logout, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
                    onClick = {
                        menu = false
                        confirmSignOut = true
                    },
                )
            }
        }
    }
    if (switching) {
        ModalBottomSheet(
            onDismissRequest = { switching = false },
            containerColor = surfaceColors().sheet,
            scrimColor = surfaceColors().sheetScrim,
        ) {
            InstancesSheet(model) { instance ->
                switching = false
                model.open(instance)
            }
        }
    }
    // The same confirmation as Settings'.
    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(stringResource(R.string.sign_out_question)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmSignOut = false
                    TopicFold.removeAll(context)
                    model.signOut()
                }) { Text(stringResource(R.string.sign_out), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

/** The Romes on the account, as Settings' Switch instance lists them; a running one opens. */
@Composable
private fun InstancesSheet(model: AppModel, onOpen: (CloudInstance) -> Unit) {
    var instances by remember { mutableStateOf<List<CloudInstance>?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        try {
            instances = model.instances()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
        }
    }
    Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
        Text(stringResource(R.string.switch_instance), style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
        val list = instances
        when {
            list != null -> list.forEach { instance ->
                InstanceRow(instance, current = instance.id == model.currentInstanceId) {
                    if (instance.isRunning && instance.id != model.currentInstanceId) onOpen(instance)
                }
            }
            failed -> Text(stringResource(R.string.instances_load_failed), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 24.dp, vertical = 12.dp))
            else -> Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp) }
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Center(status: UpdateStatus, agentName: String?, onGame: () -> Unit) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val body: @Composable (String) -> Unit = { Text(it, fontSize = 16.sp, lineHeight = 22.sp, color = sub, textAlign = TextAlign.Center) }
    val title: @Composable (String, Int) -> Unit = { text, size ->
        Text(text, fontSize = size.sp, lineHeight = (size + 6).sp, fontWeight = if (size >= 26) FontWeight.Bold else FontWeight.SemiBold, textAlign = TextAlign.Center, maxLines = if (size >= 26) 1 else Int.MAX_VALUE)
    }
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        when (val state = status.state) {
            is RomeUpdateState.Starting, is RomeUpdateState.Updating -> {
                LoadingIndicator(Modifier.size(40.dp))
                val line = romeUpdateStatusLine(status, agentName)
                if (line != null) {
                    AnimatedContent(targetState = line, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "update-line") { text ->
                        Text(text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    }
                }
                Spacer(Modifier.height(4.dp))
                body(stringResource(R.string.rome_update_waiting_detail))
                // Something to do while it waits; the game keeps this status.
                Spacer(Modifier.height(8.dp))
                FilledTonalButton(onClick = { onGame() }, contentPadding = PaddingValues(horizontal = 16.dp), modifier = Modifier.height(40.dp)) {
                    Icon(RomeIcons.Game, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.game_play), fontSize = 15.sp, fontWeight = FontWeight.Medium)
                }
            }
            is RomeUpdateState.Failed -> when (val failure = state.failure) {
                is RomeUpdateFailure.TimedOut -> {
                    title(stringResource(R.string.rome_update_timed_out_title), 22)
                    body(stringResource(R.string.rome_update_timed_out_detail, failure.target))
                }
                is RomeUpdateFailure.RolledBack -> {
                    title(stringResource(R.string.rome_update_rolled_back_title), 22)
                    body(stringResource(R.string.rome_update_rolled_back_detail, failure.from))
                }
                is RomeUpdateFailure.Start -> {
                    title(stringResource(R.string.rome_update_start_failed_title), 22)
                    body(startFailureText(failure.reason))
                }
            }
            is RomeUpdateState.Unsupported -> {
                title(stringResource(R.string.rome_update_rome), 28)
                body(stringResource(R.string.rome_update_unsupported_detail, state.current, status.minimums.blocking))
                // Rome Cloud may still offer the update: say nothing more until it answers.
                if (status.askingRomeCloud) LoadingIndicator(Modifier.size(32.dp)) else body(stringResource(R.string.rome_update_unsupported_hint))
            }
            is RomeUpdateState.Required -> {
                // Names Rome, so no one reads it as an update to this app.
                title(stringResource(R.string.rome_update_rome), 28)
                if (state.latestChanged) {
                    Text(stringResource(R.string.rome_update_latest_changed), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.tertiary, textAlign = TextAlign.Center)
                }
                val current = state.current
                body(
                    when {
                        status.belowMinimum && current != null -> stringResource(R.string.rome_update_needs_newer_from, current, state.latest)
                        status.belowMinimum -> stringResource(R.string.rome_update_needs_newer, state.latest)
                        current != null -> stringResource(R.string.rome_update_behind_from, current, state.latest)
                        else -> stringResource(R.string.rome_update_behind, state.latest)
                    },
                )
                when (status.pageVariant) {
                    PageVariant.Blocking -> body(stringResource(R.string.rome_update_blocking_note))
                    PageVariant.Background -> body(stringResource(R.string.rome_update_background_note))
                    null -> Unit
                }
            }
            else -> Unit
        }
    }
}

/**
 * Places its one child at 45% of the room left around it, from the top: a little above the middle,
 * which reads as balanced. Never shorter than `minHeight`, and as tall as the child when it needs more.
 */
@Composable
private fun AboveCenter(minHeight: Dp, content: @Composable () -> Unit) {
    Layout(content) { measurables, constraints ->
        val child = measurables.first().measure(constraints.copy(minWidth = 0, minHeight = 0, maxHeight = Constraints.Infinity))
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else child.width
        val height = maxOf(minHeight.roundToPx(), child.height)
        layout(width, height) { child.place((width - child.width) / 2, ((height - child.height) * 0.45f).toInt()) }
    }
}

@Composable
private fun Bottom(updater: InstanceUpdater, status: UpdateStatus) {
    val button: @Composable (String, suspend () -> Unit) -> Unit = { title, action ->
        // In the updater's own scope: the page closes as Update in background starts, and its request goes on.
        Button(onClick = { updater.perform { action() } }, modifier = Modifier.fillMaxWidth().height(56.dp)) {
            Text(title, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
        }
    }
    when (status.state) {
        is RomeUpdateState.Required ->
            if (status.pageVariant == PageVariant.Background) {
                button(stringResource(R.string.rome_update_in_background), updater::updateFromBackgroundPage)
            } else {
                button(stringResource(R.string.rome_update_now), updater::updateNow)
            }
        is RomeUpdateState.Failed -> button(stringResource(R.string.try_again), updater::retry)
        is RomeUpdateState.Unsupported -> if (!status.askingRomeCloud) button(stringResource(R.string.try_again), updater::check)
        else -> Unit
    }
}
