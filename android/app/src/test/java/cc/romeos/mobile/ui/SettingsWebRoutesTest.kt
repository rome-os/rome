package cc.romeos.mobile.ui

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    @Test fun theRequestedNavigationMayCompleteAtItsCanonicalRoute() {
        val target = "/settings/connections/github?installed=1"
        val canonical = "/settings/connections/github_app?installed=1"
        assertTrue(SettingsWeb.matchesReadyRoute(target, canonical, "request", "request"))
        assertFalse(SettingsWeb.matchesReadyRoute(target, "/settings/general", "request", ""))
        assertFalse(SettingsWeb.matchesReadyRoute(target, canonical, "request", "old-request"))
        assertTrue(SettingsWeb.matchesReadyRoute("/settings/general", "/settings/general", null, ""))
        assertFalse(SettingsWeb.matchesReadyRoute(target, canonical, null, ""))
    }

    @Test fun hiddenSettingsOnlyAllowsTheDashboardFontEndpoints() {
        assertTrue(SettingsWeb.isDashboardFont("https://fonts.googleapis.com/css2?family=Funnel+Sans".toHttpUrl()))
        assertTrue(SettingsWeb.isDashboardFont("https://fonts.gstatic.com/s/funnelsans/v2/font.woff2".toHttpUrl()))
        assertFalse(SettingsWeb.isDashboardFont("https://fonts.googleapis.com.example/css2".toHttpUrl()))
        assertFalse(SettingsWeb.isDashboardFont("https://fonts.googleapis.com/another-path".toHttpUrl()))
        assertFalse(SettingsWeb.isDashboardFont("http://fonts.googleapis.com/css2".toHttpUrl()))
    }

    @Test fun aServerErrorOnTheDirectFallbackOffersRetry() {
        assertTrue(SettingsWeb.failsSettingsLoad(503, preparing = true, directSettings = false))
        assertTrue(SettingsWeb.failsSettingsLoad(503, preparing = false, directSettings = true))
        assertFalse(SettingsWeb.failsSettingsLoad(401, preparing = false, directSettings = true))
        assertFalse(SettingsWeb.failsSettingsLoad(503, preparing = false, directSettings = false))
    }

    private fun route(url: String) = SettingsWeb.settingsUrl(url, origin)?.toString()
}
