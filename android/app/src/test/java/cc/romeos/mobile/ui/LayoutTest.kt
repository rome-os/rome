package cc.romeos.mobile.ui

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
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
}
