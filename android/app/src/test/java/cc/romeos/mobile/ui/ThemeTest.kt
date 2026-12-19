package cc.romeos.mobile.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeTest {
    @Test fun raisedControlsStayAboveTheChatPage() {
        for ((scheme, surfaces) in listOf(Light to LightSurfaces, Dark to DarkSurfaces)) {
            val page = scheme.background
            val glass = surfaces.glass.compositeOver(page)
            assertTrue(glass.luminance() > page.luminance())
            assertTrue(surfaces.elevated.luminance() > page.luminance())
        }
    }

    @Test fun floatingControlsUseTheIosGlassAndAvatarColors() {
        assertEquals(Color.White.copy(alpha = 0.78f), LightSurfaces.glass)
        assertEquals(Color(0xFF1E1A17).copy(alpha = 0.80f), DarkSurfaces.glass)
        assertEquals(Color.White, LightSurfaces.elevated)
        assertEquals(Color(0xFF191513), DarkSurfaces.elevated)
    }

    @Test fun theOpenDrawerKeepsThePageDistinctFromTheBoardAndBubbles() {
        assertEquals(Color(0xFFE4DED4), LightDrawer.page)
        assertEquals(Color(0xFF151210), DarkDrawer.page)
        assertTrue(LightDrawer.page.luminance() < LightDrawer.board.luminance())
        assertTrue(DarkDrawer.board.luminance() < Dark.background.luminance())
        assertTrue(Dark.background.luminance() < DarkDrawer.page.luminance())
        assertTrue(DarkDrawer.page.luminance() < Dark.surfaceContainerHigh.luminance())
    }
}
