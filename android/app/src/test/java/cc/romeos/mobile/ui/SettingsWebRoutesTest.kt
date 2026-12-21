package cc.romeos.mobile.ui

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SettingsWebRoutesTest {
    private val origin = "https://rome.example".toHttpUrl()

    @Test fun settingsLinksRetainTheirRouteAndQuery() {
        assertEquals("https://rome.example/settings/general?hideSidebar=1", route("https://rome.example/settings/?hideSidebar=1"))
        assertEquals("https://rome.example/settings/connections/github_app?installed=1#account",
            route("https://rome.example/settings/connections/github_app?installed=1#account"))
        assertEquals("https://rome.example/settings/general", route("https://rome.example/settings/general?romePrerender=1"))
    }

    @Test fun theInstanceOriginAndTheSettingsPathMustBothMatch() {
        for (url in listOf(
            "https://another.example/settings/general",
            "http://rome.example/settings/general",
            "https://rome.example:8443/settings/general",
            "https://user@rome.example/settings/general",
            "https://rome.example/settings-copy",
            "https://rome.example/settings/../api/auth/login",
        )) assertNull(route(url))
    }

    private fun route(url: String) = SettingsWeb.settingsUrl(url, origin)?.toString()
}
