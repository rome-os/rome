package cc.romeos.mobile.ui

import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.collectIsDraggedAsState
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
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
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
 * (docs/domains/chats.md#chat-thread), as iOS's `TranscriptFocusPosition.move`: a row both
 * lists show on screen glides from its place in one to its place in the other at full
 * opacity, and the rows only one list shows fade with that list. The chat's list stays
 * composed and still under the chain, so closing puts it back as it was.
 */
@Stable
class ThreadHandoff(val scope: SharedTransitionScope, private val main: LazyListState) {
    /** The chain's list shows: its rows are the visible copies. */
    var shown by mutableStateOf(false)
        private set
    /** The chain's list, while it is composed. */
    var layer: LazyListState? = null
    /** The rows that glide in the handoff under way or last run: on screen in both lists when it began. */
    private var pairs by mutableStateOf(emptySet<Any>())
    /** A handoff runs: the shared rows glide. Off otherwise, so a row scrolling in and out of the chain never glides. */
    private var handing by mutableStateOf(false)
    /** The chain's list's opacity; the chat's list takes the rest. */
    val layerAlpha = Animatable(0f)

    /**
     * Only a row on screen in both lists takes part, and only while a handoff runs. A row the
     * other list has only composed off screen (a prefetch) has no place to glide from, so it
     * fades with its list instead, and a row scrolling in and out of the chain never glides.
     */
    val config = object : SharedTransitionScope.SharedContentConfig {
        override val SharedTransitionScope.SharedContentState.isEnabled: Boolean get() = handing && key in pairs
    }

    /** Which copy of a row draws: a gliding row's copy in the list that shows, any other row's in both. */
    fun visible(key: Any, inLayer: Boolean): Boolean = key !in pairs || inLayer == shown

    /**
     * A row's opacity. A gliding row is whole from the first frame of its handoff: its copy
     * draws in place for a frame before the glide takes it over, so it must not fade with its
     * list. Any other row fades with its list.
     */
    fun alpha(key: Any, inLayer: Boolean): Float = when {
        inLayer -> if (shown && key in pairs) 1f else layerAlpha.value
        else -> if (!shown && key in pairs) 1f else 1f - layerAlpha.value
    }

    /**
     * Picks the rows that will glide: those on screen in both lists now. They take part from
     * then on, so a switch at least a frame later finds both copies.
     */
    fun pair() {
        val mainKeys = main.layoutInfo.visibleItemsInfo.mapTo(HashSet()) { it.key }
        pairs = layer?.layoutInfo?.visibleItemsInfo?.mapNotNullTo(HashSet()) { item -> item.key.takeIf { it in mainKeys } }.orEmpty()
        handing = true
    }

    /** The chain was open before its screen left composition: it shows again at once, without the handoff. */
    suspend fun reshow() {
        shown = true
        layerAlpha.snapTo(1f)
    }

    /**
     * Moves the shared rows to the chain's list (`toLayer`) or back to the chat's, and waits
     * until they land. `paired`: `pair` ran at least a frame ago.
     */
    suspend fun move(toLayer: Boolean, paired: Boolean = false) {
        if (!paired) {
            pair()
            withFrameNanos {}
        }
        shown = toLayer
        coroutineScope {
            launch { layerAlpha.animateTo(if (toLayer) 1f else 0f, spring(Spring.DampingRatioNoBouncy, HANDOFF_STIFFNESS)) }
            withFrameNanos {}
            snapshotFlow { scope.isTransitionActive }.first { !it }
        }
        handing = false
    }
}

/** Where an open reply chain stands: its list, whether it has opened (its handoff ran), and its last row. */
@Stable
class ChainPlace(val anchor: String) {
    val list = LazyListState()
    var opened = false
    /** The chain's last row when it was last drawn: only a new one scrolls it to its end. */
    var lastRow: String? = null
}

/** A row both lists may draw: one live copy shows at a time, and it glides between them while a handoff runs. */
@Composable
fun Modifier.handoff(handoff: ThreadHandoff?, key: String, inLayer: Boolean): Modifier {
    if (handoff == null) return this
    with(handoff.scope) {
        val state = rememberSharedContentState(key, handoff.config)
        return this@handoff.sharedElementWithCallerManagedVisibility(
            state,
            visible = handoff.visible(key, inLayer),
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

/** A row of the chain by its key, and where its top sits on screen, in pixels from the list's top. */
private data class Reading(val key: Any, val top: Int)

/**
 * Lays the chain out still under the chat before it shows: the tapped row goes back to `at`
 * each frame, until a frame changes nothing on screen (at most about 200 ms).
 */
private suspend fun settle(list: LazyListState, key: String, gap: Int, at: Int) {
    fun shape() = list.layoutInfo.visibleItemsInfo.map { (it.offset.toLong() shl 32) or it.size.toLong() }
    var last = shape()
    var still = 0
    for (frame in 0 until 12) {
        withFrameNanos {}
        val info = list.layoutInfo
        val item = info.visibleItemsInfo.firstOrNull { it.key == key } ?: continue
        val off = info.beforeContentPadding + item.offset + gap - at
        if (off != 0) list.scrollBy(off.toFloat())
        val now = shape()
        still = if (off == 0 && now == last) still + 1 else 0
        if (still >= 1) return
        last = now
    }
}

/**
 * The reply chain in focus, over the chat in the same column: the tapped row stays where it
 * was on screen, the rest of the chain lays out above and below it. A tap on blank space
 * closes it; scrolling to either end reads more of the chain.
 */
@Composable
fun ThreadLayer(
    view: ThreadView,
    /** Where the chain stands, kept while a screen over the chat takes it out of composition. */
    place: ChainPlace,
    handoff: ThreadHandoff,
    main: LazyListState,
    /** The chat's rows, which `main` draws. */
    chatRows: List<TranscriptRow>,
    /** How far down the chat's rows start: under a floating header. */
    top: Dp,
    /** How far up they end: over the composer, which floats over the chain too. */
    bottom: Dp,
    /** The padding on each side that keeps the rows in the chat's readable column. */
    side: Dp,
    onLoad: (ThreadFocus.Side) -> Unit,
    onRetry: () -> Unit,
    onClose: () -> Unit,
    row: @Composable (TranscriptRow) -> Unit,
) {
    val list = place.list
    val density = LocalDensity.current
    // The chain's own select mode; the chat's, under it, ends as the chain opens.
    val selection = remember { TextSelection() }
    LaunchedEffect(Unit) { TextSelection.current.end() }
    var pressedSelecting by remember { mutableStateOf(false) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val height = constraints.maxHeight
        // A screen of room above and below, so the tapped row can keep its place at either end of a short chain.
        val room = with(density) { height.toDp() }
        // The row whose place on screen holds while the chain's rows change (iOS `threadReading`):
        // the tapped row until the guardian scrolls, then the top row they read.
        var reading by remember(view.anchor) { mutableStateOf<Reading?>(null) }
        LaunchedEffect(view.anchor) {
            // Back from a screen that covered the chat: the chain stands where it was left.
            if (place.opened) {
                handoff.reshow()
                return@LaunchedEffect
            }
            val index = view.rows.indexOfFirst { it.key == view.row }.takeIf { it >= 0 }
                ?: view.rows.indexOfFirst { it.key.startsWith("${view.anchor}:") }.coerceAtLeast(0)
            val tapped = view.rows.getOrNull(index)
            val gap = tapped?.let { with(density) { rowGap(it).roundToPx() } } ?: 0
            val mainGap = chatRows.firstOrNull { it.key == view.row }?.let { with(density) { rowGap(it).roundToPx() } } ?: gap
            val at = mainRowTop(main, view.row, mainGap) ?: with(density) { (top + 12.dp).roundToPx() }
            // In a list with `room` above its first row, a row scrolled `s` past sits at `room - s`.
            list.scrollToItem(index, (height - at + gap).coerceAtLeast(0))
            // The chat stays on screen until the chain is laid out under it, still, with the
            // tapped row in place: a picture or a card can settle a few frames late.
            // The rows on screen in both lists now are the ones that glide; settling takes the frame they need.
            handoff.pair()
            settle(list, tapped?.key ?: view.row, gap, at)
            reading = Reading(tapped?.key ?: view.row, at - gap)
            handoff.move(toLayer = true, paired = true)
            place.opened = true
        }
        // The guardian's own scroll moves the reading row to the top row they see once it stops.
        val dragged by list.interactionSource.collectIsDraggedAsState()
        LaunchedEffect(dragged) { if (dragged) reading = null }
        val headerPx = with(density) { top.roundToPx() }
        LaunchedEffect(list.isScrollInProgress, reading == null, handoff.shown) {
            if (list.isScrollInProgress || reading != null || !handoff.shown) return@LaunchedEffect
            val info = list.layoutInfo
            reading = info.visibleItemsInfo.firstOrNull { info.beforeContentPadding + it.offset + it.size > headerPx }
                ?.let { Reading(it.key, info.beforeContentPadding + it.offset) }
        }
        // A read that fills the chain, a bubble that grows, or the keyboard keeps the reading row where it is.
        LaunchedEffect(view.rows, height) {
            repeat(3) {
                withFrameNanos {}
                val held = reading ?: return@LaunchedEffect
                if (list.isScrollInProgress) return@LaunchedEffect
                val item = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == held.key } ?: return@LaunchedEffect
                val off = list.layoutInfo.beforeContentPadding + item.offset - held.top
                if (off != 0) list.scrollBy(off.toFloat())
            }
        }
        // A message that joins the chain's end, such as the guardian's send and its answer,
        // comes into view above the composer. The margin is read as each frame comes: back from under
        // a screen over the chat, the composer is measured a frame after the chain is drawn.
        val margin by rememberUpdatedState(with(density) { (bottom + 12.dp).roundToPx() })
        val lastRow = view.rows.lastOrNull()?.key
        LaunchedEffect(lastRow) {
            // Only a row that came in moves it: back from under a screen over the chat, the chain stays where it was read.
            val seen = place.lastRow
            place.lastRow = lastRow
            if (!handoff.shown || seen == lastRow) return@LaunchedEffect
            repeat(3) {
                withFrameNanos {}
                val info = list.layoutInfo
                val last = info.visibleItemsInfo.lastOrNull()?.takeIf { it.index == info.totalItemsCount - 1 } ?: return@LaunchedEffect
                val over = info.beforeContentPadding + last.offset + last.size - (height - margin)
                if (over > 0) {
                    reading = null
                    list.animateScrollBy(over.toFloat())
                }
            }
        }
        val ready = view.read == null
        val nearTop by remember { derivedStateOf { list.layoutInfo.visibleItemsInfo.firstOrNull()?.index == 0 } }
        val nearBottom by remember { derivedStateOf { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index == list.layoutInfo.totalItemsCount - 1 } }
        LaunchedEffect(nearTop, ready, view.hasOlder, view.rows.size) { if (nearTop && ready && view.hasOlder) onLoad(ThreadFocus.Side.Before) }
        LaunchedEffect(nearBottom, ready, view.hasNewer, view.rows.size) { if (nearBottom && ready && view.hasNewer) onLoad(ThreadFocus.Side.After) }

        DisposableEffect(list) {
            handoff.layer = list
            onDispose { if (handoff.layer === list) handoff.layer = null }
        }
        LazyColumn(
            state = list,
            contentPadding = PaddingValues(start = side, end = side, top = room, bottom = room),
            modifier = Modifier
                .fillMaxSize()
                .endsTextSelectionOnTap(selection)
                // Rows take their own taps; one on blank space closes the chain, or ends select mode first.
                .pointerInput(Unit) { detectTapGestures(onPress = { pressedSelecting = selection.isActive }) { if (!pressedSelecting) onClose() } },
        ) {
            items(view.rows, key = { it.key }) { item ->
                Box(Modifier.padding(top = rowGap(item)).graphicsLayer { alpha = handoff.alpha(item.key, inLayer = true) }.handoff(handoff, item.key, inLayer = true)) {
                    CompositionLocalProvider(LocalTextSelection provides selection) { row(item) }
                }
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
