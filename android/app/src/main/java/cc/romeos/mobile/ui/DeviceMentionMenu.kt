package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenuPopup
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.PopupProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.chat.ComposerState
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatDevice

/**
 * The devices an `@` in the composer offers, over it at its start: the ones whose name holds what
 * follows the `@`. None closes it. The field keeps the focus, so typing goes on narrowing it.
 */
@Composable
internal fun DeviceMentionMenu(composer: ComposerState, workspace: Workspace, shown: Boolean, modifier: Modifier = Modifier) {
    val token = composer.mention.takeIf { shown }
    // Read only while an `@` is being typed.
    LaunchedEffect(workspace, token != null) { if (token != null) workspace.devices.watch() }
    val devices by workspace.devices.all.collectAsStateWithLifecycle()
    // The order the menu opened with: a device that connects meanwhile never moves another under the finger.
    val order = remember(token != null, devices != null) { devices.orEmpty().inMenuOrder().map { it.id } }
    // Back closes it for the `@` it is on.
    var closedAt by remember(token != null) { mutableStateOf<Int?>(null) }
    val offered = if (token == null || token.start == closedAt) {
        emptyList()
    } else {
        devices.orEmpty()
            .filter { it.name.contains(token.query, ignoreCase = true) }
            .sortedBy { device -> order.indexOf(device.id).let { if (it < 0) order.size else it } }
    }
    BackHandler(offered.isNotEmpty()) { closedAt = token?.start }

    val density = LocalDensity.current
    val gap = with(density) { MENU_GAP.roundToPx() }
    val position = remember(gap) { OverComposer(gap, margin = gap, atStart = true) }
    var top by remember { mutableIntStateOf(0) }
    val room = with(density) { (top - WindowInsets.statusBars.getTop(density) - 2 * gap).toDp() }
    // As it last was, while it leaves.
    var last by remember { mutableStateOf(offered) }
    if (offered.isNotEmpty()) last = offered
    Box(modifier.onGloballyPositioned { top = it.positionInWindow().y.toInt() }) {
        DropdownMenuPopup(
            expanded = offered.isNotEmpty(),
            onDismissRequest = {},
            modifier = Modifier.width(300.dp),
            popupPositionProvider = position,
            // Out of the way of the keyboard and the field, which stay in use.
            properties = PopupProperties(focusable = false, dismissOnBackPress = false, dismissOnClickOutside = false),
        ) {
            DropdownMenuGroup(
                shapes = MenuDefaults.groupShape(0, 1),
                modifier = Modifier.heightIn(max = room.coerceIn(MENU_SHORTEST, MENU_TALLEST)).verticalScroll(rememberScrollState()),
            ) {
                last.forEachIndexed { at, device ->
                    DropdownMenuItem(
                        onClick = { composer.name(device) },
                        text = { DeviceLine(device) },
                        shape = itemShape(at, last.size, labelled = false),
                        leadingIcon = { DeviceIcon(device) },
                    )
                }
            }
        }
    }
}

/** The connected ones, then the rest, each by name. */
internal fun List<ChatDevice>.inMenuOrder() = sortedWith(compareByDescending(ChatDevice::connected).thenBy(String.CASE_INSENSITIVE_ORDER, ChatDevice::name))

/** The device's name, and when one that is not connected was last active. */
@Composable
private fun DeviceLine(device: ChatDevice) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(device.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f).alignByBaseline())
        val note = if (device.connected) null else device.lastSeenAt?.let { ago(it) }
        if (note != null) {
            Text(
                note,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                modifier = Modifier.alignByBaseline(),
            )
        }
    }
}

/** Its kind, with a dot that is green while it is connected. */
@Composable
private fun DeviceIcon(device: ChatDevice) {
    Box {
        Icon(device.icon, contentDescription = null)
        val dot = if (device.connected) LocalStatusColors.current.success else MaterialTheme.colorScheme.outline
        Box(Modifier.align(Alignment.BottomEnd).offset(x = 2.dp, y = 2.dp).size(7.dp).background(dot, CircleShape))
    }
}

private val ChatDevice.icon: ImageVector
    @Composable get() = when (platform) {
        "ios", "android" -> RomeIcons.Phone
        "macos" -> RomeIcons.Computer
        "linux" -> RomeIcons.Server
        else -> RomeIcons.Desktop
    }

private val MENU_TALLEST = 320.dp
/** One row. */
private val MENU_SHORTEST = 56.dp
