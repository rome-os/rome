package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.material3.adaptive.HingeInfo
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.max
import androidx.window.core.layout.WindowSizeClass

object Layout {
    // A new topic needs a scrollable strip for its folder, app and error above the draft.
    // Leave the editor one line and its controls even when the keyboard fills most of the pane.
    fun composerLimit(available: Dp, newTopic: Boolean): Dp =
        if (newTopic) (available - 60.dp).coerceAtLeast(112.dp).coerceAtMost(available) else available

    /** The pinned chat list's width (iOS's sidebar is 318 pt). */
    val ListWidth = 320.dp

    /** The widest a conversation runs, its page padding included (iOS `Metrics.readableWidth`). */
    val ReadableWidth = 720.dp

    /** A conversation's page padding on each side. */
    val PagePadding = 16.dp

    /**
     * The side padding that keeps a page's conversation in one centered column: the page
     * padding, plus whatever the page has beyond the readable width, split between the sides.
     */
    fun side(pageWidth: Dp, padding: Dp = PagePadding): Dp = padding + max(0.dp, (pageWidth - ReadableWidth) / 2)
}

/** Insets from the window edges to each pane. Sheets use the same page as the chat. */
internal data class FoldPanes(val list: PaddingValues, val page: PaddingValues)

// A keyboard below the pane has already been accounted for by its bottom padding.
internal fun Modifier.inPane(insets: PaddingValues): Modifier =
    padding(insets).consumeWindowInsets(insets).clipToBounds()

internal val LocalFold = staticCompositionLocalOf<FoldPanes?> { null }
val LocalWide = staticCompositionLocalOf { false }

internal fun windowIsWide(size: WindowSizeClass): Boolean =
    size.isAtLeastBreakpoint(WindowSizeClass.WIDTH_DP_EXPANDED_LOWER_BOUND, WindowSizeClass.HEIGHT_DP_MEDIUM_LOWER_BOUND)

internal fun foldPanes(
    hinges: List<HingeInfo>,
    window: IntSize,
    density: Density,
    direction: LayoutDirection,
): FoldPanes? {
    // During rotation the previous hinge can outlive its window. A crease can have zero thickness.
    val hinge = hinges.firstOrNull {
        val b = it.bounds
        (it.isSeparating || it.isOccluding) && if (it.isVertical) {
            b.left > 0 && b.right < window.width && b.top == 0f && b.bottom == window.height.toFloat()
        } else {
            b.top > 0 && b.bottom < window.height && b.left == 0f && b.right == window.width.toFloat()
        }
    } ?: return null
    val b = hinge.bounds
    return with(density) {
        if (hinge.isVertical) {
            val fromRight = (window.width - b.left).toDp()
            val fromLeft = b.right.toDp()
            val rtl = direction == LayoutDirection.Rtl
            FoldPanes(
                list = PaddingValues(end = if (rtl) fromLeft else fromRight),
                page = PaddingValues(start = if (rtl) fromRight else fromLeft),
            )
        } else {
            // In tabletop posture the keyboard covers the lower display. Keep the editor above it.
            FoldPanes(PaddingValues(top = b.bottom.toDp()), PaddingValues(bottom = (window.height - b.top).toDp()))
        }
    }
}

/**
 * Keeps a page's content in one centered column of [Layout.ReadableWidth] at most, its page
 * padding included (iOS `readableColumn()`). Put after a modifier that fills the width.
 */
fun Modifier.readableColumn(): Modifier =
    wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = Layout.ReadableWidth).fillMaxWidth()
