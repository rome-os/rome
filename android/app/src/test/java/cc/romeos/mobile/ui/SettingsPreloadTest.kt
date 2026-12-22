package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SettingsPreloadTest {
    @Test fun thePageSaysWhenItsDownloadsSettle() {
        assertEquals(true, SettingsPreload.outcome("rome-settings-preload-done"))
        assertEquals(false, SettingsPreload.outcome("rome-settings-preload-failed"))
        assertNull(SettingsPreload.outcome("Rome"))
        assertNull(SettingsPreload.outcome(null))
    }

    @Test fun eachReadOfTheListHasItsOwnAddress() {
        assertEquals("https://ada.example.com/static/settings-preload.html?t=7", SettingsPreload.page("https://ada.example.com/", 7))
    }
}
