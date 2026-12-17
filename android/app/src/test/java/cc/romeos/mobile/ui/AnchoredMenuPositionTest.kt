package cc.romeos.mobile.ui

import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import org.junit.Assert.assertEquals
import org.junit.Test

class AnchoredMenuPositionTest {
    private val window = IntSize(1080, 2205)
    private val menu = IntSize(360, 264)
    private val position = AnchoredMenuPosition(gap = 5, margin = 21)

    private fun place(anchor: IntRect, direction: LayoutDirection = LayoutDirection.Ltr) =
        position.calculatePosition(anchor, window, direction, menu)

    @Test fun opensBelowItsButtonWhenItFits() {
        // The header's ⋮, at the window's top right: below it, its end on the button's end.
        assertEquals(IntOffset(1048 - 360, 288 + 5), place(IntRect(933, 172, 1048, 288)))
    }

    @Test fun opensJustAboveAButtonAtTheWindowsBottom() {
        // The composer's +, a few pixels off the window's bottom: the gap above it, not 48 dp.
        assertEquals(IntOffset(60, 2203 - 5 - 264), place(IntRect(60, 2203, 155, 2298)))
    }

    @Test fun startsOnTheAnchorsRightInRightToLeft() {
        assertEquals(IntOffset(500 - 360, 1005), place(IntRect(400, 900, 500, 1000), LayoutDirection.Rtl))
    }

    @Test fun keepsOffTheWindowsEdgesWhenNeitherSideFits() {
        val tall = IntSize(360, 2100)
        assertEquals(IntOffset(60, 2205 - 21 - 2100), position.calculatePosition(IntRect(60, 1000, 155, 1095), window, LayoutDirection.Ltr, tall))
    }
}
