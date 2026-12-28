package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The devices an `@` in the composer offers, and what a pick leaves in the draft. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DeviceMentionMenuTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = when {
                    path == "/api/devices" || path == "/api/devices/last" -> """{"devices":[
                        {"id":"d1","name":"Pixel","platform":"android","status":"not_connected","lastSeenAt":"2026-12-01T00:00:00Z"},
                        {"id":"d2","name":"Mac mini","platform":"macos","status":"connected","actions":[]}]}"""
                    path.endsWith("/messages") -> """{"messages":[]}"""
                    else -> "{}"
                }
                return MockResponse.Builder().code(200).body(body).build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    @Test fun anAtOffersTheDevicesAndAPickIsALinkInTheDraft() {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val space = Workspace("Mine", api, scope, front = MutableStateFlow(true))
        val live = LiveEvents(api, scope)
        val store = ChatStore("c1", api, live, scope)
        val task = ChatStore("c1", api, live, scope, concierge = false)
        var shown by mutableStateOf(store)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { Composer(shown, space, running = false) {} } }
            val field = compose.onNode(hasSetTextAction())
            field.performClick()
            field.performTextInput("Run it on @")
            // The main looper runs the read's start only once idle.
            compose.waitForIdle()
            compose.waitUntil(5_000) { space.devices.all.value != null }
            compose.onNodeWithText("Pixel", useUnmergedTree = true).assertExists()
            // Typing on narrows it; the field keeps the keyboard.
            field.performTextInput("mac")
            compose.onNodeWithText("Pixel", useUnmergedTree = true).assertDoesNotExist()
            field.assertIsFocused()
            compose.onNodeWithText("Mac mini", useUnmergedTree = true).performClick()
            field.assertTextEquals("Run it on @Mac mini ")
            compose.onNodeWithText("Mac mini", useUnmergedTree = true).assertDoesNotExist()
            compose.runOnIdle { assertEquals("Run it on [@Mac mini](#rome-device=d2) ", store.composer.text) }

            // A draft put back shows the name again, and dictation goes on after it.
            compose.runOnIdle {
                store.composer.text = "[@Pixel](#rome-device=d1)"
                assertEquals("@Pixel", store.composer.textField.text.toString())
                assertEquals(true, store.composer.dictationWriter()("check it"))
                assertEquals("[@Pixel](#rome-device=d1) check it", store.composer.text)
            }

            // A task chat's composer offers none.
            compose.runOnIdle { shown = task }
            field.performClick()
            field.performTextInput("@")
            compose.onNodeWithText("Mac mini", useUnmergedTree = true).assertDoesNotExist()
        }
        space.close()
        live.close()
    }
}
