package cc.romeos.mobile.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToUpIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import cc.romeos.mobile.net.ConciergeChat
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** A topic chat's key in the drawer's list. */
internal fun topicKey(id: String) = "t:$id"

/**
 * Moves a pinned chat among the pinned ones, as a launcher moves an icon: a long press opens the
 * row's menu, and the same finger moving on closes it and picks the row up. A finger that lifts
 * without moving leaves the menu open. The row stays within the pinned chats. The new order goes
 * to [onMove] once, on the drop; a touch the system cancels puts the row back.
 */
@Stable
internal class PinDrag(
    private val list: LazyListState,
    private val haptics: HapticFeedback,
    private val scope: CoroutineScope,
    /** The pinned chats that can move, in list order. */
    private val pins: () -> List<String>,
    /** A chat was dropped right under the pinned chat `after`, or on top when null. */
    private val onMove: (id: String, after: String?) -> Unit,
) {
    /** The chat picked up, until it has glided into its place after the drop. */
    var lifted by mutableStateOf<String?>(null)
        private set
    private var dragging by mutableStateOf(false)
    private var order by mutableStateOf<List<String>>(emptyList())
    /** The list index of the first pinned row, which a drag does not change. */
    private var base = 0
    /** The place the row was picked up from: let go there, it has not moved. */
    private var start = 0
    /** Where the finger holds the picked-up row's top edge, in the list's viewport. */
    private var top by mutableFloatStateOf(0f)
    /** How far under the row's top edge the finger took it. */
    private var gripInRow = 0f
    /** How much of the way from its place to the finger the row is drawn: 1 in a drag, 0 at rest. */
    private val pull = Animatable(1f)
    private var glide: Job? = null
    /** The pinned row whose long press opened its menu in this touch. */
    private var held: String? = null

    /** A pinned row's long press opened its menu: the finger may pick the row up from here. */
    fun hold(id: String) {
        if (!dragging && pins().let { id in it && it.size > 1 }) held = id
    }

    /** `chats` with the pinned ones in the order the drag has them now. */
    fun arrange(chats: List<ConciergeChat>): List<ConciergeChat> {
        if (lifted == null) return chats
        val (pinned, rest) = chats.partition { it.pinnedAt != null }
        return pinned.sortedBy { order.indexOf(it.id) } + rest
    }

    /** Draws the picked-up row at the finger, over the rows it passes. */
    fun Modifier.liftedRow(id: String): Modifier = zIndex(1f).graphicsLayer {
        val row = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == topicKey(id) }
        translationY = if (row == null) 0f else (within(row.size) - row.offset) * pull.value
    }

    /** Goes on the list itself, so the touch outlives the rows it moves. */
    fun Modifier.pinDrag(): Modifier = pointerInput(this@PinDrag) {
        awaitEachGesture {
            // Seen before the row and the list: a row's press consumes what follows a long press.
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            held = null
            var last = down.position
            var grip: Offset? = null
            try {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (change.changedToUpIgnoreConsumed()) {
                        // A cancelled touch comes as an up already consumed.
                        if (dragging) {
                            // The last move may have come after the last frame.
                            top = change.position.y - gripInRow
                            place()
                            end(dropped = !change.isConsumed)
                        }
                        break
                    }
                    held?.let { id ->
                        val from = grip ?: last.also { grip = it }
                        if (!dragging && (change.position - from).getDistance() > viewConfiguration.touchSlop) pickUp(id, from)
                        if (dragging) top = change.position.y - gripInRow
                        event.changes.forEach { it.consume() }
                    }
                    last = change.position
                }
            } finally {
                held = null
                if (dragging) end(dropped = false)
            }
        }
    }

    private fun pickUp(id: String, from: Offset) {
        val row = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == topicKey(id) } ?: return
        glide?.cancel()
        // At once: a frame drawn before it would show the row back in its place.
        scope.launch(start = CoroutineStart.UNDISPATCHED) { pull.snapTo(1f) }
        order = pins()
        start = order.indexOf(id)
        base = row.index - start
        gripInRow = from.y - row.offset
        lifted = id
        dragging = true
        haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
    }

    private fun end(dropped: Boolean) {
        val id = lifted ?: return
        dragging = false
        held = null
        val before = pins()
        val at = order.indexOf(id)
        if (dropped) haptics.performHapticFeedback(HapticFeedbackType.GestureEnd)
        if (dropped && at != start && order - id == before - id) {
            if (order != before) onMove(id, order.getOrNull(at - 1))
        } else {
            keepScroll()
            order = before
        }
        glide = scope.launch {
            pull.animateTo(0f, tween(GLIDE_MS))
            lifted = null
        }
    }

    /** [top] kept within the pinned chats on screen, so the row never hangs over the others. */
    private fun within(height: Int): Float {
        val info = list.layoutInfo
        val first = slot(0)
        val last = slot(order.lastIndex)
        val least = maxOf(first?.offset ?: info.viewportStartOffset, info.viewportStartOffset)
        val most = minOf(last?.let { it.offset + it.size } ?: info.viewportEndOffset, info.viewportEndOffset) - height
        return top.coerceIn(least.toFloat(), maxOf(least, most).toFloat())
    }

    /** The row on screen in the pinned chats' place [at]. */
    private fun slot(at: Int) = list.layoutInfo.visibleItemsInfo.firstOrNull { it.index == base + at }

    /** The list keeps its first row in place as rows trade places, which would scroll it along. */
    private fun keepScroll() = list.requestScrollToItem(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset)

    /** Gives the picked-up row the place its middle is over. The list may still be laid out in an earlier [order]. */
    private fun place() {
        val id = lifted ?: return
        if (!dragging) return
        // The other pins may have changed meanwhile: a list read, or a move refused.
        val now = pins()
        if (id !in now) return end(dropped = false)
        if (now - id != order - id) {
            keepScroll()
            order = (now - id).toMutableList().apply { add(minOf(order.indexOf(id), size), id) }
        }
        val own = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == topicKey(id) } ?: return
        // Not where it is drawn: a first row half scrolled away is drawn lower than it is held.
        val middle = top + own.size / 2f
        // The nearest place, since there is space between rows.
        val to = order.indices.minByOrNull { at -> slot(at)?.let { abs(it.offset + it.size / 2f - middle) } ?: Float.MAX_VALUE } ?: return
        val from = order.indexOf(id)
        if (to == from) return
        val firstShown = list.firstVisibleItemIndex - base
        if (from == firstShown || to == firstShown) keepScroll()
        order = (order - id).toMutableList().apply { add(to, id) }
        haptics.performHapticFeedback(HapticFeedbackType.SegmentFrequentTick)
    }

    /** -1 or 1 while the row is held at the list's edge with more pinned chats past it. */
    private fun scrolling(zone: Float): Int {
        if (!dragging) return 0
        val info = list.layoutInfo
        val rows = info.visibleItemsInfo
        val own = rows.firstOrNull { it.key == lifted?.let(::topicKey) } ?: return 0
        val first = slot(0)
        val last = slot(order.lastIndex)
        return when {
            top < info.viewportStartOffset + zone && (first == null || first.offset < info.viewportStartOffset) -> -1
            top + own.size > info.viewportEndOffset - zone && (last == null || last.offset + last.size > info.viewportEndOffset) -> 1
            else -> 0
        }
    }

    /** Runs what a drag does besides following the finger. */
    @Composable
    fun Effects() {
        LaunchedEffect(this) {
            snapshotFlow { if (dragging) Triple(top, list.layoutInfo, pins()) else null }.collect { place() }
        }
        val density = LocalDensity.current
        val zone = with(density) { EDGE_ZONE.toPx() }
        val speed = with(density) { EDGE_SPEED.toPx() }
        val direction by remember(this, zone) { derivedStateOf { scrolling(zone) } }
        LaunchedEffect(this, direction, speed) {
            if (direction == 0) return@LaunchedEffect
            var before = withFrameNanos { it }
            while (true) {
                val now = withFrameNanos { it }
                list.dispatchRawDelta(direction * speed * (now - before) / 1e9f)
                before = now
            }
        }
    }

    private companion object {
        const val GLIDE_MS = 200
        /** How near the list's edge a held row scrolls it, and how far it scrolls in a second. */
        val EDGE_ZONE = 24.dp
        val EDGE_SPEED = 400.dp
    }
}

@Composable
internal fun rememberPinDrag(list: LazyListState, pins: List<String>, onMove: (id: String, after: String?) -> Unit): PinDrag {
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val latestPins = rememberUpdatedState(pins)
    val latestMove = rememberUpdatedState(onMove)
    return remember(list, haptics, scope) {
        PinDrag(list, haptics, scope, { latestPins.value }) { id, after -> latestMove.value(id, after) }
    }.also { it.Effects() }
}
