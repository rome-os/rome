package cc.romeos.mobile.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ThemeTest {
    private fun colors(dark: Boolean): RomeColors {
        RuntimeEnvironment.setQualifiers(if (dark) "+night" else "+notnight")
        return RomeColors(RuntimeEnvironment.getApplication().resources, dark)
    }

    @Test fun raisedControlsStayAboveTheChatPage() {
        for (colors in listOf(colors(dark = false), colors(dark = true))) {
            val page = colors.scheme.background
            val glass = colors.surfaces.glass.compositeOver(page)
            assertTrue(glass.luminance() > page.luminance())
            assertTrue(colors.surfaces.elevated.luminance() > page.luminance())
        }
    }

    @Test fun floatingControlsUseTheIosGlassAndAvatarColors() {
        val light = colors(dark = false).surfaces
        val dark = colors(dark = true).surfaces
        assertEquals(Color.White.copy(alpha = 0.78f), light.glass)
        assertEquals(Color(0xFF1E1A17).copy(alpha = 0.80f), dark.glass)
        assertEquals(Color.White, light.elevated)
        assertEquals(Color(0xFF191513), dark.elevated)
    }

    @Test fun theChatPageStaysDistinctFromTheDrawerAndBubbles() {
        val light = colors(dark = false)
        val dark = colors(dark = true)
        assertTrue(light.drawer.board.luminance() < light.scheme.background.luminance())
        assertTrue(light.scheme.surfaceContainerHigh.luminance() < light.scheme.background.luminance())
        assertTrue(dark.drawer.board.luminance() < dark.scheme.background.luminance())
        assertTrue(dark.scheme.background.luminance() < dark.scheme.surfaceContainerHigh.luminance())
    }
}
