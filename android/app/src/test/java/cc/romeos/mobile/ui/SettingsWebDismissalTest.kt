package cc.romeos.mobile.ui

import android.content.Context
import android.os.Looper
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.SettingsWebSupport
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class SettingsWebDismissalTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()
    @After fun stop() = server.close()

    @Test fun nativeDismissalKeepsTheWebViewUntilTheDashboardSignalsClose() = runTest {
        val (settings, web) = openSettings()
        try {
            settings.requestClose()
            assertNotNull(settings.shown)
            assertTrue(shadowOf(web).lastEvaluatedJavascript.contains("rome:host-close-settings"))

            val url = server.url("/settings/general#rome-close-settings").toString()
            web.webViewClient.doUpdateVisitedHistory(web, url, false)
            assertNull(settings.shown)
        } finally {
            settings.dispose()
        }
    }

    @Test fun nativeDismissalFinishesWhenTheDashboardDoesNotAnswer() = runTest {
        val (settings, _) = openSettings()
        try {
            settings.requestClose()
            assertNotNull(settings.shown)
            advanceTimeBy(1_000)
            runCurrent()
            assertNull(settings.shown)
        } finally {
            settings.dispose()
        }
    }

    private suspend fun TestScope.openSettings(): Pair<SettingsWeb, WebView> {
        server.enqueue(MockResponse.Builder().body("rome-settings-prerender-v1").build())
        val origin = server.url("/").toString()
        val session = InstanceSession(origin, "fixture", renew = { null })
        val support = SettingsWebSupport(origin, backgroundScope)
        assertTrue(support.check())
        val context = ApplicationProvider.getApplicationContext<Context>()
        val host = FrameLayout(context)
        val settings = SettingsWeb(context, session, support, backgroundScope, { 0 }, {}, {})
        settings.attach(host, foreground = true)
        val url = server.url("/settings/general").toString()
        assertTrue(settings.open(url))
        shadowOf(Looper.getMainLooper()).idle()
        val web = host.getChildAt(0) as WebView
        assertEquals(url, web.url)
        return settings to web
    }
}
