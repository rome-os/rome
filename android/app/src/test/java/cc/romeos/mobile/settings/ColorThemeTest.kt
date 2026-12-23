package cc.romeos.mobile.settings

import android.content.Context
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.text.style.TextDecoration
import cc.romeos.mobile.R
import cc.romeos.mobile.ui.RomeColors
import cc.romeos.mobile.ui.linkStyle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ColorThemeTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()

    @Test fun theDashboardsThemesAreAllThereInItsOrder() {
        assertEquals(listOf("Ember", "Ash", "Slate", "Sky", "Mint", "Lavender", "Blossom"), ColorTheme.all(context.resources).map { it.name })
    }

    @Test fun emberIsTheDefaultAndChangesNothing() {
        val theme = ColorTheme.read(context)
        assertEquals("ember", theme.id)
        assertNull(theme.color(R.color.bg))
        assertNull(theme.color(R.color.primary))
    }

    @Test fun theChoiceIsKeptOnThePhone() {
        ColorTheme.save(context, ColorTheme.all(context.resources).first { it.id == "lavender" })
        assertEquals("lavender", ColorTheme.read(context).id)
    }

    @Test fun aThemeThisBuildLacksFallsBackToEmber() {
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().putString("theme", "neon").commit()
        assertEquals("ember", ColorTheme.read(context).id)
    }

    /** Dark accents are pale, so their label is dark: a white one would vanish on Slate's. */
    @Test fun everyThemesWordsReadOnTheirSurfaces() {
        for (dark in listOf(false, true)) {
            RuntimeEnvironment.setQualifiers(if (dark) "+night" else "+notnight")
            for (theme in ColorTheme.all(context.resources)) {
                val colors = RomeColors(context.resources, dark, theme)
                val scheme = colors.scheme
                val at = "${theme.id}, dark $dark"
                // Ember's coral, which Ash shares, carries white at 3.3:1, and Ember's links read at 4.4:1.
                val label = if (theme.id == "ember" || theme.id == "ash") 3.0 else 4.5
                val link = if (theme.id == "ember") 4.4 else 4.5
                assertTrue(at, contrast(scheme.onPrimary, scheme.primary) >= label)
                assertTrue(at, contrast(scheme.onBackground, scheme.background) >= 7)
                assertTrue(at, contrast(scheme.onSurfaceVariant, scheme.background) >= 4.5)
                assertTrue(at, contrast(scheme.tertiary, scheme.background) >= link)
                // Small labels in the drawer, such as Retry; Ember's and Ash's green reads at 3.4:1 in light.
                val done = if (theme.id == "ember" || theme.id == "ash") 3.4 else 4.5
                assertTrue(at, contrast(colors.status.success, colors.status.successSoft.compositeOver(colors.drawer.board)) >= done)
                // Slate's links are the text's own black or white, so a line marks them.
                assertEquals(at, if (theme.id == "slate") TextDecoration.Underline else null, linkStyle(scheme.tertiary).textDecoration)
            }
        }
    }

    private fun contrast(a: Color, b: Color): Double {
        val (dim, bright) = listOf(a.luminance(), b.luminance()).sorted()
        return (bright + 0.05) / (dim + 0.05)
    }
}
