package cc.romeos.mobile.ui

import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.ThreadFocus
import cc.romeos.mobile.chat.ThreadRead
import cc.romeos.mobile.chat.ThreadView
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * The app's usual spring, as iOS hands a reply chain over on (`UISpringTimingParameters(duration:
 * 0.35, bounce: 0.15)`): damping 0.85, a 0.35 s period.
 */
private const val HANDOFF_DAMPING = 0.85f
private const val HANDOFF_STIFFNESS = 322f

private val HandoffBounds = BoundsTransform { _, _ -> spring<Rect>(HANDOFF_DAMPING, HANDOFF_STIFFNESS) }

/**
 * The handoff between the chat's list and a reply chain's list over it
 * (docs/domains/chats.md#chat-thread): a row both lists draw glides from its place in one to
 * its place in the other, and the rows only one list draws fade with their list. The chat's
 * list stays composed and still under the chain, so closing puts it back as it was.
 */
@Stable
class ThreadHandoff(val scope: SharedTransitionScope) {
    /** The chain's list shows: its rows are the visible copies. */
    var shown by mutableStateOf(false)
        private set
    /** A handoff runs: the shared rows glide. Off otherwise, so a row scrolling in and out of the chain never glides. */
    private var handing by mutableStateOf(false)
    /** The chain's list's opacity; the chat's list takes the rest. */
    val layerAlpha = Animatable(0f)

    val config = object : SharedTransitionScope.SharedContentConfig {
        override val SharedTransitionScope.SharedContentState.isEnabled: Boolean get() = handing
    }

    /** Moves the shared rows to the chain's list (`toLayer`) or back to the chat's, and waits until they land. */
    suspend fun move(toLayer: Boolean) {
        handing = true
        // The shared rows take part from the frame before the switch, so the switch finds both copies.
        withFrameNanos {}
        shown = toLayer
        coroutineScope {
            launch { layerAlpha.animateTo(if (toLayer) 1f else 0f, spring(Spring.DampingRatioNoBouncy, HANDOFF_STIFFNESS)) }
            withFrameNanos {}
            snapshotFlow { scope.isTransitionActive }.first { !it }
        }
        handing = false
    }
}

/** A row both lists may draw: one live copy shows at a time, and it glides between them while a handoff runs. */
@Composable
fun Modifier.handoff(handoff: ThreadHandoff?, key: String, inLayer: Boolean): Modifier {
    if (handoff == null) return this
    with(handoff.scope) {
        val state = rememberSharedContentState(key, handoff.config)
        return this@handoff.sharedElementWithCallerManagedVisibility(
            state,
            visible = if (inLayer) handoff.shown else !handoff.shown,
            boundsTransform = HandoffBounds,
        )
    }
}

/**
 * The top of a row's content in the chat's list (newest at the bottom, laid out upward), in
 * pixels from the list's top; null while the row is off screen. `gap` is the space the row
 * keeps above its content.
 */
fun mainRowTop(list: LazyListState, key: String, gap: Int): Int? {
    val info = list.layoutInfo
    val item = info.visibleItemsInfo.firstOrNull { it.key == key } ?: return null
    // A reversed list measures offsets up from its bottom edge, after the padding there.
    val bottom = info.viewportSize.height - info.beforeContentPadding - item.offset
    return bottom - item.size + gap
}

/**
 * The reply chain in focus, over the chat in the same column: the tapped row stays where it
 * was on screen, the rest of the chain lays out above and below it. A tap on blank space
 * closes it; scrolling to either end reads more of the chain.
 */
@Composable
fun ThreadLayer(
    view: ThreadView,
    handoff: ThreadHandoff,
    main: LazyListState,
    /** The chat's rows, which `main` draws. */
    chatRows: List<TranscriptRow>,
    /** How far down the chat's rows start: under a floating header. */
    top: Dp,
    onLoad: (ThreadFocus.Side) -> Unit,
    onRetry: () -> Unit,
    onClose: () -> Unit,
    row: @Composable (TranscriptRow) -> Unit,
) {
    val list = rememberLazyListState()
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val height = constraints.maxHeight
        // A screen of room above and below, so the tapped row can keep its place at either end of a short chain.
        val room = with(density) { height.toDp() }
        LaunchedEffect(view.anchor) {
            val index = view.rows.indexOfFirst { it.key == view.row }.takeIf { it >= 0 }
                ?: view.rows.indexOfFirst { it.key.startsWith("${view.anchor}:") }.coerceAtLeast(0)
            val tapped = view.rows.getOrNull(index)
            val gap = tapped?.let { with(density) { rowGap(it).roundToPx() } } ?: 0
            val mainGap = chatRows.firstOrNull { it.key == view.row }?.let { with(density) { rowGap(it).roundToPx() } } ?: gap
            val at = mainRowTop(main, view.row, mainGap) ?: with(density) { (top + 12.dp).roundToPx() }
            // In a list with `room` above its first row, a row scrolled `s` past sits at `room - s`.
            list.scrollToItem(index, (height - at + gap).coerceAtLeast(0))
            // Bubbles grow a frame or two after they first lay out, which moves the row: put it back
            // before the chain shows.
            repeat(4) {
                withFrameNanos {}
                val item = list.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index } ?: return@repeat
                val off = list.layoutInfo.beforeContentPadding + item.offset + gap - at
                if (off != 0) list.scrollBy(off.toFloat())
            }
            handoff.move(toLayer = true)
        }
        // A message that joins the chain's end, such as the guardian's send and its answer,
        // comes into view above the composer. A bubble grows a frame after it first lays out.
        val margin = with(density) { 12.dp.roundToPx() }
        LaunchedEffect(view.rows.lastOrNull()?.key) {
            if (!handoff.shown) return@LaunchedEffect
            repeat(3) {
                withFrameNanos {}
                val info = list.layoutInfo
                val last = info.visibleItemsInfo.lastOrNull()?.takeIf { it.index == info.totalItemsCount - 1 } ?: return@LaunchedEffect
                val over = info.beforeContentPadding + last.offset + last.size - (height - margin)
                if (over > 0) list.animateScrollBy(over.toFloat())
            }
        }
        val reading = view.read == null
        val nearTop by remember { derivedStateOf { list.layoutInfo.visibleItemsInfo.firstOrNull()?.index == 0 } }
        val nearBottom by remember { derivedStateOf { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index == list.layoutInfo.totalItemsCount - 1 } }
        LaunchedEffect(nearTop, reading, view.hasOlder, view.rows.size) { if (nearTop && reading && view.hasOlder) onLoad(ThreadFocus.Side.Before) }
        LaunchedEffect(nearBottom, reading, view.hasNewer, view.rows.size) { if (nearBottom && reading && view.hasNewer) onLoad(ThreadFocus.Side.After) }

        LazyColumn(
            state = list,
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = room, bottom = room),
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = handoff.layerAlpha.value }
                // Rows take their own taps; one on blank space closes the chain.
                .pointerInput(Unit) { detectTapGestures { onClose() } },
        ) {
            items(view.rows, key = { it.key }) { item ->
                Box(Modifier.padding(top = rowGap(item)).handoff(handoff, item.key, inLayer = true)) { row(item) }
            }
        }
        if (view.read == ThreadRead.Failed) {
            Surface(
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.errorContainer,
                contentColor = MaterialTheme.colorScheme.onErrorContainer,
                shadowElevation = 2.dp,
                modifier = Modifier.align(Alignment.TopCenter).padding(top = top + 8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 16.dp, end = 4.dp)) {
                    Text(stringResource(R.string.load_failed), style = MaterialTheme.typography.bodyMedium)
                    TextButton(onClick = onRetry) { Text(stringResource(R.string.try_again)) }
                }
            }
        }
    }
}
