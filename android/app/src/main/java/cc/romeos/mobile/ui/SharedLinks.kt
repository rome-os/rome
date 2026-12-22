package cc.romeos.mobile.ui

import android.content.ClipData
import android.content.Intent
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.shareSheet
import cc.romeos.mobile.net.ChatShareLink
import cc.romeos.mobile.settings.SharedLinksStore
import java.time.Instant
import kotlinx.coroutines.launch

/**
 * Settings › Shared links, as iOS's `SharedLinksScreen`: every link the guardian shared from a
 * chat, newest first. A tap sends the link again through the system's share sheet; its menu
 * copies it or stops sharing it.
 */
@Composable
internal fun SharedLinksPage(workspace: Workspace) {
    val store = remember(workspace) { SharedLinksStore(workspace.api) }
    val state by store.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    LaunchedEffect(store) { store.load() }
    val links = state.links
    SettingsPageScaffold(title = stringResource(R.string.shared_links), onBack = workspace::settingsBack, fills = true) {
        when {
            links == null && state.failed -> Centered {
                Text(stringResource(R.string.shared_links_load_failed), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                TextButton(onClick = { scope.launch { store.load() } }) { Text(stringResource(R.string.try_again)) }
            }
            links == null -> Centered {
                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            links.isEmpty() -> Centered {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(52.dp).clip(RoundedCornerShape(16.dp)).background(MaterialTheme.colorScheme.secondaryContainer),
                ) {
                    Icon(RomeIcons.Link, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(26.dp))
                }
                Spacer(Modifier.height(14.dp))
                Text(stringResource(R.string.shared_links_empty_title), style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.shared_links_empty_text), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            else -> {
                if (state.revokeFailed) {
                    Text(stringResource(R.string.shared_links_revoke_failed), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                } else {
                    Spacer(Modifier.height(8.dp))
                }
                FormSection {
                    links.forEachIndexed { at, link ->
                        if (at > 0) FormDivider(start = 60.dp)
                        val url = store.url(link)
                        LinkRow(
                            link,
                            onShare = {
                                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
                                link.title?.takeIf { it.isNotBlank() }?.let { send.putExtra(Intent.EXTRA_SUBJECT, it) }
                                runCatching { context.startActivity(shareSheet(context, send)) }
                            },
                            onCopy = { scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("link", url))) } },
                            onStop = { scope.launch { store.revoke(link) } },
                        )
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

@Composable
private fun ColumnScope.Centered(content: @Composable ColumnScope.() -> Unit) {
    Spacer(Modifier.weight(1f))
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth().padding(horizontal = 32.dp), content = content)
    Spacer(Modifier.weight(2f))
}

/**
 * One link: what it opens, a chat or a file, by its icon; its title; and under it its chat's
 * name and when it was made. Its menu copies it or stops sharing it.
 */
@Composable
private fun LinkRow(link: ChatShareLink, onShare: () -> Unit, onCopy: () -> Unit, onStop: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val title = link.title?.trim()?.takeIf { it.isNotEmpty() } ?: stringResource(if (link.isFile) R.string.shared_file else R.string.shared_chat)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clickable(role = Role.Button, onClick = onShare)
            .padding(start = 16.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(surfaceColors().primarySoft),
        ) {
            // The web's icons for the two kinds: a page for a file, speech bubbles for a chat's turns.
            Icon(
                if (link.isFile) RomeIcons.Document else RomeIcons.Messages,
                contentDescription = stringResource(if (link.isFile) R.string.shared_link_file else R.string.shared_link_chat),
                tint = MaterialTheme.colorScheme.tertiary,
                modifier = Modifier.size(18.dp),
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge.copy(lineHeight = 20.sp), fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            detail(link)?.let {
                Text(it, style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 16.sp), color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Box {
            IconButton(onClick = { menu = true }) {
                Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.shared_links_actions, title), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            RomeMenu(
                menu,
                { menu = false },
                listOf(
                    MenuAction(stringResource(R.string.shared_links_copy), RomeIcons.Copy, onClick = onCopy),
                    MenuAction(stringResource(R.string.shared_links_stop), RomeIcons.Cancel, destructive = true, onClick = onStop),
                ),
            )
        }
    }
}

/** "Trip to Lisbon · 2d ago": the chat's name, then when; either alone when the other is missing. */
private fun detail(link: ChatShareLink): String? {
    val chat = link.chatName?.trim()?.takeIf { it.isNotEmpty() }
    val made = link.createdAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }?.let {
        DateUtils.getRelativeTimeSpanString(it, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE).toString()
    }
    return listOfNotNull(chat, made).takeIf { it.isNotEmpty() }?.joinToString(" · ")
}
