package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.adaptive.HingeInfo
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.window.core.layout.WindowSizeClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LayoutTest {
    @Test fun aPhoneKeepsThePagePadding() {
        assertEquals(16.dp, Layout.side(412.dp))
    }

    @Test fun aPageAsWideAsTheColumnKeepsThePagePadding() {
        assertEquals(16.dp, Layout.side(720.dp))
    }

    @Test fun aWiderPageCentersTheColumn() {
        // A tablet's page beside the pinned list: 960 dp, 120 dp beyond the column on each side.
        assertEquals(136.dp, Layout.side(960.dp))
    }

    @Test fun theColumnIncludesThePagePadding() {
        val page = 1000.dp
        assertEquals(Layout.ReadableWidth, page - Layout.side(page) * 2 + Layout.PagePadding * 2)
    }

    @Test fun aLongDraftLeavesRoomForTheTranscriptOrTopicPickers() {
        assertEquals(180.dp, Layout.composerLimit(240.dp, newTopic = true))
        assertEquals(144.dp, Layout.composerLimit(240.dp, newTopic = false))
        assertEquals(112.dp, Layout.composerLimit(136.dp, newTopic = true))
        assertEquals(80.dp, Layout.composerLimit(80.dp, newTopic = true))
    }

    @Test fun onlyExpandedWindowsWithRoomForTheListPinItWhenFlat() {
        for (width in listOf(599, 600, 839)) assertFalse(windowIsWide(WindowSizeClass(width, 800)))
        assertTrue(windowIsWide(WindowSizeClass(840, 480)))
        assertFalse(windowIsWide(WindowSizeClass(920, 479)))
    }

    private val window = IntSize(1800, 1600)
    private val density = Density(2f)
    private val crease = Rect(800f, 0f, 800f, 1600f)

    @Test fun bookUsesTheActualCreaseEvenWhenItHasNoWidth() {
        val hinge = HingeInfo(crease, isFlat = false, isVertical = true, isSeparating = true, isOccluding = false)
        assertEquals(
            FoldPanes(PaddingValues(end = 500.dp), PaddingValues(start = 400.dp)),
            foldPanes(listOf(hinge), window, density, LayoutDirection.Ltr),
        )
    }

    @Test fun anOpaqueHingeLeavesAGapInBothReadingDirections() {
        val hinge = HingeInfo(Rect(800f, 0f, 840f, 1600f), isFlat = true, isVertical = true, isSeparating = false, isOccluding = true)
        assertEquals(
            FoldPanes(PaddingValues(end = 500.dp), PaddingValues(start = 420.dp)),
            foldPanes(listOf(hinge), window, density, LayoutDirection.Ltr),
        )
        assertEquals(
            FoldPanes(PaddingValues(end = 420.dp), PaddingValues(start = 500.dp)),
            foldPanes(listOf(hinge), window, density, LayoutDirection.Rtl),
        )
    }

    @Test fun tabletopKeepsTheComposerAboveTheHinge() {
        val hinge = HingeInfo(Rect(0f, 760f, 1800f, 800f), isFlat = false, isVertical = false, isSeparating = true, isOccluding = true)
        assertEquals(
            FoldPanes(PaddingValues(top = 400.dp), PaddingValues(bottom = 420.dp)),
            foldPanes(listOf(hinge), window, density, LayoutDirection.Ltr),
        )
    }

    @Test fun aFlatCreaseOrAStaleHingeAfterRotationDoesNotSplitTheWindow() {
        val flat = HingeInfo(crease, isFlat = true, isVertical = true, isSeparating = false, isOccluding = false)
        val book = HingeInfo(crease, isFlat = false, isVertical = true, isSeparating = true, isOccluding = false)
        assertNull(foldPanes(listOf(flat), window, density, LayoutDirection.Ltr))
        assertNull(foldPanes(listOf(book), IntSize(1600, 1800), density, LayoutDirection.Ltr))
        assertNull(foldPanes(listOf(book), IntSize(800, 1600), density, LayoutDirection.Ltr))
    }
}
