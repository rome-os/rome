package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatState
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.UnreadPill
import cc.romeos.mobile.chat.UnreadSummary
import kotlin.math.abs
import kotlinx.coroutines.flow.distinctUntilChanged

/** "New messages" between two hairlines, above the first message that was unread when the chat opened. */
@Composable
fun UnreadDividerLine() {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) { heading() },
    ) {
        HorizontalDivider(Modifier.weight(1f), thickness = 1.dp, color = MaterialTheme.colorScheme.outlineVariant)
        Text(
            stringResource(R.string.new_messages),
            style = MaterialTheme.typography.labelMedium.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
        HorizontalDivider(Modifier.weight(1f), thickness = 1.dp, color = MaterialTheme.colorScheme.outlineVariant)
    }
}

/** Where the unread line is in a list laid out upward from its newest row (item 0). */
object UnreadLine {
    /** The line's item index, the "Working on it" row below the newest counted; -1 when the chat draws none. */
    fun index(state: ChatState): Int {
        val at = state.rows.indexOf(TranscriptRow.UnreadDivider)
        if (at < 0) return -1
        return state.rows.size - 1 - at + if (state.running) 1 else 0
    }

    /**
     * Whether the line is above the visible transcript: off the top, or under the floating
     * header (`headerPx` tall). Null before the list is laid out or when there is no line.
     */
    fun above(info: LazyListLayoutInfo, index: Int, headerPx: Int): Boolean? {
        if (index < 0) return null
        val visible = info.visibleItemsInfo
        if (visible.isEmpty()) return null
        val item = visible.firstOrNull { it.index == index } ?: return index > visible.last().index
        // Laid out upward, an item's offset runs from the bottom: the line is above once its
        // lower edge is under the header.
        return item.offset >= info.viewportEndOffset - headerPx
    }

    /**
     * Brings the line just under the header, or as near as the newest rows let it come. A
     * reply's text lays out a frame after its row first measures, so rows grow as they come
     * into view: the list moves a step a frame from where it stands, and corrects until the
     * line holds still, rather than jumping to the line and losing the rows below it.
     */
    suspend fun reveal(list: LazyListState, index: Int, headerPx: Int, marginPx: Int) {
        if (index < 0) return
        val far = list.layoutInfo.visibleItemsInfo.lastOrNull()?.index?.let { index > it + FAR_ROWS } ?: false
        if (far) list.scrollToItem(index)
        var settled = 0
        repeat(MAX_FRAMES) {
            withFrameNanos { }
            val info = list.layoutInfo
            val visible = info.visibleItemsInfo
            if (visible.isEmpty()) return
            val item = visible.firstOrNull { it.index == index }
            val step = (info.viewportEndOffset - info.viewportStartOffset) * 0.8f
            // Laid out upward: a forward scroll (toward older rows) moves the line down.
            val delta = when {
                item != null -> -(info.viewportEndOffset - headerPx - marginPx - item.size - item.offset).toFloat()
                index > visible.last().index -> step
                else -> -step
            }
            val moved = if (abs(delta) > 1f) list.scrollBy(delta) else 0f
            settled = if (abs(moved) < 1f) settled + 1 else 0
            if (settled >= SETTLED_FRAMES) return
        }
    }

    private const val FAR_ROWS = 40
    private const val MAX_FRAMES = 90
    private const val SETTLED_FRAMES = 6
}

/** Tells the pill, as the list moves, whether the unread line is above the visible transcript. */
@Composable
fun TrackUnreadLine(list: LazyListState, pill: UnreadPill, index: Int, headerPx: Int) {
    val lineIndex by rememberUpdatedState(index)
    val header by rememberUpdatedState(headerPx)
    LaunchedEffect(list, pill) {
        snapshotFlow { UnreadLine.above(list.layoutInfo, lineIndex, header) }
            .distinctUntilChanged()
            .collect { above -> if (above != null) pill.dividerAbove(above) }
    }
}

/**
 * "N new messages" at the top right of a Concierge chat's transcript, while the unread line
 * is out of sight above: a tap takes the transcript up to it. `notFound` says, for a moment,
 * that the start of the unread run could not be found.
 */
@Composable
fun UnreadPillButton(store: ChatStore, unread: UnreadSummary?, notFound: Boolean, onTap: () -> Unit, modifier: Modifier = Modifier) {
    val phase by store.unreadPill.phase.collectAsStateWithLifecycle()
    val shown = phase == UnreadPill.Phase.Shown && unread != null
    AnimatedVisibility(visible = shown || notFound, enter = fadeIn(), exit = fadeOut(), modifier = modifier) {
        val label = when {
            notFound -> stringResource(R.string.cant_find_new_messages)
            unread == null -> ""
            unread.more -> stringResource(R.string.new_messages_more, unread.count)
            else -> pluralStringResource(R.plurals.new_messages_count, unread.count, unread.count)
        }
        Surface(
            onClick = { if (!notFound) onTap() },
            enabled = !notFound,
            shape = CircleShape,
            color = glass(),
            contentColor = MaterialTheme.colorScheme.onSurface,
            shadowElevation = 4.dp,
            border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.testTag("unread-pill"),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.height(36.dp).padding(horizontal = 14.dp)) {
                if (!notFound) {
                    Icon(RomeIcons.ArrowUp, contentDescription = null, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.size(6.dp))
                }
                Text(label, style = MaterialTheme.typography.labelLarge.copy(fontSize = 13.sp, fontWeight = FontWeight.SemiBold), maxLines = 1)
            }
        }
    }
}
