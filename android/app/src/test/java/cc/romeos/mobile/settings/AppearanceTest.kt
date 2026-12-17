package cc.romeos.mobile.settings

import android.content.res.Configuration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppearanceTest {
    private fun system(night: Int) = Configuration().apply { uiMode = Configuration.UI_MODE_TYPE_NORMAL or night }

    @Test fun automaticLeavesTheSystemsChoice() {
        assertNull(Appearance.Automatic.over(system(Configuration.UI_MODE_NIGHT_YES)))
    }

    @Test fun lightAndDarkSetOnlyTheNightBits() {
        val dark = Appearance.Dark.over(system(Configuration.UI_MODE_NIGHT_NO))!!
        assertEquals(Configuration.UI_MODE_TYPE_NORMAL or Configuration.UI_MODE_NIGHT_YES, dark.uiMode)
        val light = Appearance.Light.over(system(Configuration.UI_MODE_NIGHT_YES))!!
        assertEquals(Configuration.UI_MODE_TYPE_NORMAL or Configuration.UI_MODE_NIGHT_NO, light.uiMode)
    }

    @Test fun anUnknownOrMissingKeyIsAutomatic() {
        assertEquals(Appearance.Dark, Appearance.of("dark"))
        assertEquals(Appearance.Automatic, Appearance.of("sepia"))
        assertEquals(Appearance.Automatic, Appearance.of(null))
    }
}
