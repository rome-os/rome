package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import cc.romeos.mobile.R
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

/**
 * When the back-to-bottom button shows (`BackToBottom` on iOS): once the newest rows are
 * more than a screen below, and until they are back within 0.6 of one, so it does not
 * flicker at the line; or at any distance once something new arrived while the guardian
 * reads above it.
 */
object BackToBottom {
    fun shows(showing: Boolean, distance: Float, height: Float): Boolean {
        if (height <= 0f) return false
        return distance > height * (if (showing) 0.6f else 1f)
    }

    fun visible(far: Boolean, unseen: Int, following: Boolean): Boolean = far || (unseen > 0 && !following)

    /**
     * How far the newest row's end is below the visible area, in a list laid out upward
     * from its newest row (item 0): the part of the bottom row out of view, and the rows
     * below it, each as tall as the rows on screen are on average.
     */
    fun distance(firstIndex: Int, firstOffset: Int, visibleSizes: List<Int>): Float {
        val average = if (visibleSizes.isEmpty()) 0f else visibleSizes.sum().toFloat() / visibleSizes.size
        return firstOffset + firstIndex * average
    }
}

/**
 * Where the transcript's scroll stands (`TranscriptScroll` on iOS). The list follows the
 * newest row at the start; a drag stops that, and coming to rest at the bottom, or a tap on
 * the button, starts it again.
 */
@Stable
class TranscriptScroll {
    /** The list keeps the newest row in view. */
    var following by mutableStateOf(true)
        private set
    /** Far above the newest rows: the button shows. */
    var far by mutableStateOf(false)
        private set
    /** What arrived while the guardian read above the newest rows. */
    var unseen by mutableIntStateOf(0)
        private set

    /**
     * The store's running count of replies and cards that arrived ([total]). What came since
     * the last count goes on the dot while the guardian reads above the newest rows, also what
     * came while the transcript was off screen under a task chat or the Agent page.
     */
    fun arrivals(total: Int) {
        val before = counted
        counted = total
        if (before != null && total > before && !following) unseen += total - before
    }

    /** The count [arrivals] last read; null until the first, which only sets where counting starts. */
    private var counted: Int? = null

    fun follow(on: Boolean) {
        following = on
        if (on) unseen = 0
    }

    fun read(distance: Float, height: Float) {
        far = BackToBottom.shows(far, distance, height)
    }
}

/**
 * Where one chat's transcript stands: its list's scroll and whether it follows the newest row.
 * It lives in the ViewModel of the chat's screen on the back stack, so it outlasts the screen
 * leaving composition under the Agent page or a task chat (iOS keeps the chat itself under them).
 * It stays the same list state, not a saved copy: that anchors on the first visible row's key,
 * so rows that arrive meanwhile do not shift the rows on screen, which a saved index would.
 */
@Stable
class TranscriptPlace(val list: LazyListState, val scroll: TranscriptScroll)

/** Holds a screen's [TranscriptPlace] for as long as the screen is on the back stack. */
class TranscriptPlaceModel : ViewModel() {
    val place = TranscriptPlace(LazyListState(), TranscriptScroll())
}

/** The transcript's place of the chat screen this is composed in. */
@Composable
fun rememberTranscriptPlace(): TranscriptPlace = viewModel { TranscriptPlaceModel() }.place

/** A transcript's scroll, read from its list as it moves. */
@Composable
fun rememberTranscriptScroll(place: TranscriptPlace): TranscriptScroll {
    val list = place.list
    val scroll = place.scroll
    val bottom = with(LocalDensity.current) { 7.dp.toPx() }
    LaunchedEffect(scroll, list) {
        snapshotFlow {
            val info = list.layoutInfo
            val distance = BackToBottom.distance(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset, info.visibleItemsInfo.map { it.size })
            distance to (info.viewportEndOffset - info.viewportStartOffset - info.beforeContentPadding - info.afterContentPadding).toFloat()
        }.collect { (distance, height) -> scroll.read(distance, height) }
    }
    LaunchedEffect(scroll, list) {
        list.interactionSource.interactions.collect { if (it is DragInteraction.Start) scroll.follow(false) }
    }
    // Only a scroll that comes to rest says whether the list follows. Coming back on screen is
    // not one: rows that arrived while it was covered sit below the kept place, and a list that
    // followed before still moves to them.
    LaunchedEffect(scroll, list) {
        snapshotFlow { list.isScrollInProgress }.drop(1).collect { moving ->
            if (!moving) scroll.follow(list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset < bottom)
        }
    }
    return scroll
}

/** The arrow over the composer, with a dot while something new waits below. */
@Composable
fun BackToBottomButton(scroll: TranscriptScroll, list: LazyListState, modifier: Modifier = Modifier) {
    val scope = rememberCoroutineScope()
    val dot = scroll.unseen > 0
    val label = stringResource(if (dot) R.string.new_messages_scroll_to_latest else R.string.scroll_to_latest)
    AnimatedVisibility(
        visible = BackToBottom.visible(scroll.far, scroll.unseen, scroll.following),
        enter = fadeIn() + scaleIn(initialScale = 0.8f),
        exit = fadeOut() + scaleOut(targetScale = 0.8f),
        modifier = modifier,
    ) {
        Box(Modifier.size(44.dp)) {
            Surface(
                onClick = {
                    scroll.follow(true)
                    scope.launch { list.animateScrollToItem(0) }
                },
                shape = CircleShape,
                color = glass(),
                shadowElevation = 4.dp,
                border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier
                    .align(Alignment.Center)
                    .size(40.dp)
                    .testTag("transcript-back-to-bottom")
                    .semantics { contentDescription = label },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(RomeIcons.ArrowDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(20.dp))
                }
            }
            AnimatedVisibility(
                visible = dot,
                enter = fadeIn() + scaleIn(),
                exit = fadeOut() + scaleOut(),
                modifier = Modifier.align(Alignment.TopEnd).offset(x = 2.dp, y = (-2).dp),
            ) {
                Box(
                    Modifier
                        .background(MaterialTheme.colorScheme.background, CircleShape)
                        .padding(2.dp)
                        .size(10.dp)
                        .background(MaterialTheme.colorScheme.primary, CircleShape),
                )
            }
        }
    }
}
