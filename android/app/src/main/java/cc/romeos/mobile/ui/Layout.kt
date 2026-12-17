package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfoV2
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.max
import androidx.window.core.layout.WindowSizeClass

/**
 * Width decides the layout, never the device, as on iOS (`ios/DESIGN.md` 11): a window at
 * least Material's medium width (an unfolded foldable, a tablet) pins the chat list beside the
 * page; a narrower one (a phone, a foldable's outer screen, half of a split screen) slides it
 * out as a drawer. A conversation never runs wider than one readable column.
 */
object Layout {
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

/** Whether the app's window is wide ([windowIsWide]); the root provides it, dialogs included. */
val LocalWide = staticCompositionLocalOf { false }

/** Whether the app's window is at least Material's medium width (600 dp): the chat list is pinned from there. */
@Composable
fun windowIsWide(): Boolean =
    currentWindowAdaptiveInfoV2().windowSizeClass.isWidthAtLeastBreakpoint(WindowSizeClass.WIDTH_DP_MEDIUM_LOWER_BOUND)

/**
 * Keeps a page's content in one centered column of [Layout.ReadableWidth] at most, its page
 * padding included (iOS `readableColumn()`). Put after a modifier that fills the width.
 */
fun Modifier.readableColumn(): Modifier =
    wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = Layout.ReadableWidth).fillMaxWidth()
