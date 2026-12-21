package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatConnection
import coil3.compose.AsyncImage
import kotlinx.coroutines.delay

/**
 * A chat on a connection's platform mark, as iOS draws it in the drawer: [tinted], the
 * platform's logo alone in the `#`'s muted color where Rome has one, else the platform's colored
 * tile; untinted, always the tile. A `#` until it is in, or when there is none.
 */
@Composable
internal fun ChannelMark(workspace: Workspace, connection: ChatConnection, tinted: Boolean, modifier: Modifier = Modifier) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val logo = connection.markUrl.takeIf { tinted }
    val path = logo ?: if (isSystemInDarkTheme()) connection.iconDarkUrl ?: connection.iconUrl else connection.iconUrl
    val url = remember(path) { path?.let(workspace.connections::webUrl) }
    var failed by remember(url) { mutableStateOf(false) }
    Box(modifier.size(20.dp), contentAlignment = Alignment.Center) {
        if (url == null || failed) {
            Icon(RomeIcons.Tag, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
        } else {
            AsyncImage(
                model = url,
                contentDescription = null,
                colorFilter = if (logo != null) ColorFilter.tint(sub) else null,
                onError = { failed = true },
                modifier = Modifier.size(if (logo != null) 18.dp else 20.dp),
            )
        }
    }
}

/**
 * In place of the composer of a chat on a connection, which reads only: its people speak on
 * their platform. Says to reply there, or that its account is no longer connected.
 */
@Composable
internal fun ChannelChatNote(workspace: Workspace, connection: ChatConnection) {
    val platform = connection.platformName.ifEmpty { stringResource(R.string.channel_chat_their_platform) }
    val text = if (connection.reachable) stringResource(R.string.channel_chat_note, platform) else stringResource(R.string.channel_chat_unreachable)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .navigationBarsPadding()
            .padding(horizontal = Layout.PagePadding, vertical = 8.dp)
            .fillMaxWidth()
            .background(surfaceColors().elevated, RoundedCornerShape(16.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .semantics(mergeDescendants = true) {},
    ) {
        ChannelMark(workspace, connection, tinted = false)
        Text(text, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
    }
}

/** A chat on a connection hears nothing live, its people speak on their platform: while it shows, it reads itself again every 15 seconds. */
@Composable
internal fun RereadChannelChat(store: ChatStore) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(store, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                delay(REREAD_MS)
                store.refresh()
            }
        }
    }
}

private const val REREAD_MS = 15_000L
