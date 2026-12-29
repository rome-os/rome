package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ComposerState
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatDevice

/**
 * The page over the chat that an `@` just typed in the composer opens, to pick a device. With no
 * devices to pick none opens. However it closes, the field has the keyboard again.
 */
@Composable
internal fun DevicePicker(composer: ComposerState, workspace: Workspace, focusField: () -> Unit) {
    val choosing = composer.choosesDevice
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(workspace, choosing) {
        if (choosing) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { workspace.devices.watch() }
    }
    val devices by workspace.devices.all.collectAsStateWithLifecycle()
    // The order the page opened with: a device that connects meanwhile never moves another under the finger.
    val order = remember(choosing, devices != null) { devices.orEmpty().inMenuOrder().map { it.id } }
    val offered = devices.orEmpty().sortedBy { device -> order.indexOf(device.id).let { if (it < 0) order.size else it } }
    val shown = offered.takeIf { choosing && it.isNotEmpty() }

    // The page is a window of its own: the keyboard comes back once this one has the focus.
    val keyboard = LocalSoftwareKeyboardController.current
    val focused = LocalWindowInfo.current.isWindowFocused
    var back by remember { mutableStateOf(false) }
    LaunchedEffect(back, focused) {
        if (!back || !focused) return@LaunchedEffect
        back = false
        focusField()
        keyboard?.show()
    }
    val choose: (ChatDevice?) -> Unit = {
        composer.choose(it)
        back = true
    }
    FullScreenSheet(shown, onDismiss = { choose(null) }) { rows ->
        Column(Modifier.fillMaxSize()) {
            SheetBar(stringResource(R.string.choose_device), onCancel = { choose(null) })
            LazyColumn(Modifier.fillMaxWidth(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
                items(rows, key = { it.id }) { device -> DeviceRow(device) { choose(device) } }
            }
        }
    }
}

/** The connected ones, then the rest, each by name. */
internal fun List<ChatDevice>.inMenuOrder() = sortedWith(compareByDescending(ChatDevice::connected).thenBy(String.CASE_INSENSITIVE_ORDER, ChatDevice::name))

/** The device's icon and name, and when one that is not connected was last active. */
@Composable
private fun DeviceRow(device: ChatDevice, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = onClick).padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        DeviceIcon(device)
        Text(device.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f))
        val note = if (device.connected) null else device.lastSeenAt?.let { ago(it) }
        if (note != null) {
            Text(note, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        }
    }
}

/** Its kind, with a dot that is green while it is connected. */
@Composable
private fun DeviceIcon(device: ChatDevice) {
    Box {
        Icon(device.icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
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
