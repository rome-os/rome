package cc.romeos.mobile.ui

import android.app.Activity
import android.content.Context
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.AiModelStore
import cc.romeos.mobile.settings.SettingsWebSupport
import java.time.Duration
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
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
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))
            assertNull(settings.shown)
        } finally {
            settings.dispose()
        }
    }

    @Test fun closingWhileWarmingCancelsReadinessBeforeTheSheetIsDisposed() = runTest {
        val session = session()
        val support = SettingsWebSupport(session.origin, backgroundScope)
        val parent = Job()
        val scope = CoroutineScope(backgroundScope.coroutineContext + parent)
        server.enqueue(MockResponse.Builder().body("rome-settings-prerender-v1").build())

        Robolectric.buildActivity(Activity::class.java).setup().use { activity ->
            val context = activity.get()
            val background = FrameLayout(context)
            context.setContentView(background)
            val foreground = FrameLayout(context)
            val settings = SettingsWeb(context, session, support, scope, { 0 }, {}, {})
            try {
                settings.attach(background, foreground = false)
                settings.attach(foreground, foreground = true)
                settings.prepare()
                val warming = background.getChildAt(0) as WebView
                assertTrue(settings.open(server.url("/settings/general").toString()))
                val closing = requireNotNull(settings.shown)
                runCurrent()
                val probe = parent.children.single()
                assertTrue(probe.isActive)

                settings.requestClose()
                assertNull(settings.shown)
                assertTrue(probe.isCancelled)
                assertEquals(warming, foreground.getChildAt(0))

                assertTrue(settings.open(server.url("/settings/general").toString()))
                assertFalse(warming === foreground.getChildAt(0))
                settings.didClose(closing)
                assertEquals(1, foreground.childCount)
            } finally {
                settings.dispose()
                scope.cancel()
            }
        }
    }

    @Test fun aDiscardedPageLeavesTheSessionToAnOpenApp() = runTest {
        val session = session()
        val support = SettingsWebSupport(session.origin, backgroundScope)
        server.enqueue(MockResponse.Builder().body("rome-settings-prerender-v1").build())
        val cookies = CookieManager.getInstance()
        Robolectric.buildActivity(Activity::class.java).setup().use { activity ->
            val background = FrameLayout(activity.get())
            activity.get().setContentView(background)
            val settings = SettingsWeb(activity.get(), session, support, backgroundScope, { 0 }, {}, {})
            settings.attach(background, foreground = false)
            settings.prepare()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, background.childCount)
            assertEquals("rome_session=fixture", cookies.getCookie(session.origin))

            settings.cancelPreload()
            assertEquals(0, background.childCount)
            assertEquals("rome_session=fixture", cookies.getCookie(session.origin))
            settings.dispose()
            assertEquals("rome_session=fixture", cookies.getCookie(session.origin))

            AppWebView.forgetSession()
            shadowOf(Looper.getMainLooper()).idle()
            assertNull(cookies.getCookie(session.origin))
        }
    }

    @Test fun recreationLetsTheOldPageFinishBeforeTheWorkspaceOpensAnother() = runTest {
        val session = session()
        val support = SettingsWebSupport(session.origin, backgroundScope)
        val outgoingScope = CoroutineScope(backgroundScope.coroutineContext + Job())
        val (settings, web) = openSettings(session, support, outgoingScope)
        val main = shadowOf(Looper.getMainLooper())
        try {
            settings.detach(web.parent as FrameLayout)
            outgoingScope.cancel()
            settings.dispose(recreatingActivity = true)
            settings.cancelPreload()
            assertTrue(shadowOf(web).lastEvaluatedJavascript.contains("rome:host-close-settings"))
            assertFalse(shadowOf(web).wasDestroyCalled())

            Robolectric.buildActivity(Activity::class.java).setup().use { activity ->
                val background = FrameLayout(activity.get())
                activity.get().setContentView(background)
                assertTrue(background.isAttachedToWindow)
                val foreground = FrameLayout(activity.get())
                val replacement = SettingsWeb(activity.get(), session, support, backgroundScope, { 0 }, {}, {})
                try {
                    replacement.attach(background, foreground = false)
                    replacement.attach(foreground, foreground = true)
                    replacement.prepare()
                    assertEquals(0, background.childCount)

                    val destination = server.url("/settings/connections/feishu").toString()
                    assertTrue(replacement.open(destination))
                    runCurrent()
                    assertEquals(0, foreground.childCount)

                    val closeUrl = server.url("/settings/general#rome-close-settings").toString()
                    web.webViewClient.doUpdateVisitedHistory(web, closeUrl, false)
                    assertTrue(shadowOf(web).wasDestroyCalled())
                    runCurrent()
                    main.idle()
                    assertEquals(destination, (foreground.getChildAt(0) as WebView).url)
                } finally {
                    replacement.dispose()
                }
            }
        } finally {
            outgoingScope.cancel()
            settings.dispose()
            support.releaseClosingView()
        }
    }

    @Test fun recreationReleasesTheOldPageAtTheDeadlineWithoutAnAnswer() = runTest {
        val (settings, web) = openSettings()
        val main = shadowOf(Looper.getMainLooper())
        settings.dispose(recreatingActivity = true)
        main.idleFor(Duration.ofMillis(499))
        assertFalse(shadowOf(web).wasDestroyCalled())
        main.idleFor(Duration.ofMillis(1))
        assertTrue(shadowOf(web).wasDestroyCalled())
    }

    @Test fun aChatDefaultSwitchNotifiesTheVisibleSettingsPageWhenItCompletes() = runTest {
        val session = session()
        val api = InstanceApi(session)
        val aiModel = AiModelStore(api, backgroundScope)
        val (settings, web) = openSettings(session)
        backgroundScope.launch { aiModel.accountChanges.drop(1).collect { settings.refreshAiTools() } }
        try {
            runCurrent()
            server.enqueue(MockResponse.Builder().body("{}").bodyDelay(100, TimeUnit.MILLISECONDS).build())
            val switching = async {
                api.switchProviderFailure("card", JsonObject(mapOf("makeDefault" to JsonPrimitive(true))))
            }
            runCurrent()
            assertEquals(0, aiModel.accountRevision)
            assertNotNull(settings.shown)

            assertFalse(switching.await())
            runCurrent()
            assertEquals(1, aiModel.accountRevision)
            assertTrue(shadowOf(web).lastEvaluatedJavascript.contains("rome:ai-tools-changed"))
        } finally {
            settings.dispose()
        }
    }

    private fun session() = InstanceSession(server.url("/").toString(), "fixture", renew = { null })

    private suspend fun TestScope.openSettings(
        session: InstanceSession = session(),
        support: SettingsWebSupport = SettingsWebSupport(session.origin, backgroundScope),
        scope: CoroutineScope = backgroundScope,
    ): Pair<SettingsWeb, WebView> {
        server.enqueue(MockResponse.Builder().body("rome-settings-prerender-v1").build())
        assertTrue(support.check())
        val context = ApplicationProvider.getApplicationContext<Context>()
        val host = FrameLayout(context)
        val settings = SettingsWeb(context, session, support, scope, { 0 }, {}, {})
        settings.attach(host, foreground = true)
        val url = server.url("/settings/general").toString()
        assertTrue(settings.open(url))
        shadowOf(Looper.getMainLooper()).idle()
        val web = host.getChildAt(0) as WebView
        assertEquals(url, web.url)
        return settings to web
    }
}
