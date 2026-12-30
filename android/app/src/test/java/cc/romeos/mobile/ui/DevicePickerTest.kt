package cc.romeos.mobile.ui

import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.text.TextRange
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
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

/** The page of devices an `@` opens, and the block a pick leaves in the field. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DevicePickerTest {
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

    @Test fun anAtOpensThePageAndAPickIsABlockInTheField() = composer { store, space, show ->
        val field = compose.onNode(hasSetTextAction())
        val text = { compose.runOnIdle { store.composer.text } }
        field.performClick()
        field.performTextInput("Run it on ")
        field.performTextInput("@")
        // The main looper runs the read's start only once idle.
        compose.waitForIdle()
        compose.waitUntil(5_000) { space.devices.all.value != null }
        compose.onNodeWithText("Pixel").assertExists()

        // Cancel leaves the `@` as text, and typing on opens nothing.
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Pixel").assertDoesNotExist()
        field.performTextInput("m")
        compose.onNodeWithText("Pixel").assertDoesNotExist()
        assertEquals("Run it on @m", text())

        field.performTextReplacement("Run it on ")
        field.performTextInput("@")
        compose.onNodeWithText("Mac mini").performClick()
        compose.onNodeWithText("Pixel").assertDoesNotExist()
        assertEquals("Run it on [@Mac mini](#rome-device=d2) ", text())
        assertEquals("Run it on @Mac mini ", compose.runOnIdle { copiedDevices(field.fetchSemanticsNode().config[SemanticsProperties.EditableText]) })

        // The space goes, then the device, whole.
        field.performKeyInput { pressKey(Key.Backspace) }
        assertEquals("Run it on [@Mac mini](#rome-device=d2)", text())
        field.performKeyInput { pressKey(Key.Backspace) }
        assertEquals("Run it on ", text())

        // What is put back is a block again, and dictation goes on after it.
        compose.runOnIdle {
            store.composer.text = "[@Pixel](#rome-device=d1)"
            assertEquals(true, store.composer.dictationWriter()("check it"))
            assertEquals("[@Pixel](#rome-device=d1) check it", store.composer.text)
        }
        // What comes from outside the field is plain text.
        field.performTextInput(", [@Mac mini](#rome-device=d2)")
        assertEquals("[@Pixel](#rome-device=d1) check it, @Mac mini", text())
        compose.runOnIdle { store.composer.prefill("[@Pixel](#rome-device=d1)") }
        assertEquals(false, "check it, [@" in text())
        assertEquals(1, Regex("#rome-device").findAll(text()).count())

        // A task chat's composer offers none.
        compose.runOnIdle { show(false) }
        field.performClick()
        field.performTextInput("@")
        compose.onNodeWithText("Mac mini").assertDoesNotExist()
    }

    @Test fun aDeleteBesideADeviceLeavesIt() = composer { store, _, _ ->
        val field = compose.onNode(hasSetTextAction())
        compose.runOnIdle { store.composer.text = "a[@Mac mini](#rome-device=d2)b" }
        field.performClick()
        field.performTextInputSelection(TextRange(30))
        field.performKeyInput { pressKey(Key.Backspace) }
        assertEquals("a[@Mac mini](#rome-device=d2)", compose.runOnIdle { store.composer.text })
    }

    @Test fun aKeyboardsPlacesStayRightBesideADevice() {
        var keyboard: InputConnection? = null
        composer(wrap = { field ->
            InterceptPlatformTextInput({ request, _ ->
                keyboard = request.createInputConnection(EditorInfo())
                awaitCancellation()
            }, field)
        }) { store, _, _ ->
            val text = { compose.runOnIdle { store.composer.text } }
            fun type(edit: InputConnection.() -> Unit) = compose.runOnIdle { keyboard!!.run { beginBatchEdit(); edit(); endBatchEdit() } }
            val device = "[@Mac mini](#rome-device=d2)"
            compose.runOnIdle { store.composer.text = "on $device and more words after it" }
            compose.onNode(hasSetTextAction()).performClick()
            compose.waitForIdle()
            compose.waitUntil(5_000) { keyboard != null }

            // One batch makes the text shorter, then names places in what is left.
            type {
                setSelection(17, 17)
                deleteSurroundingText(0, 100)
                setSelection(100, 100)
                commitText("!", 1)
            }
            assertEquals("on $device!", text())
            type {
                deleteSurroundingTextInCodePoints(1, 0)
                commitText(" x", 1)
                setComposingRegion(0, 2)
                setComposingText("at", 1)
            }
            assertEquals("at $device x", text())
            // A delete by code points takes the device whole, not a part of its link.
            type {
                setSelection(100, 100)
                deleteSurroundingTextInCodePoints(2, 0)
            }
            assertEquals("at $device", text())
            type { deleteSurroundingTextInCodePoints(1, 0) }
            assertEquals("at ", text())
            // One that names a device and the text beside it takes both.
            compose.runOnIdle { store.composer.text = "on $device after" }
            var seen: CharSequence? = null
            type { seen = getTextBeforeCursor(100, 0) }
            type { deleteSurroundingText(100, 0) }
            assertEquals("", text())
            // An undo writes back what the keyboard saw: the device again, not the signs that show it.
            type { commitText(seen, 1) }
            assertEquals("on $device after", text())
            // Two devices with one name show the same: the undo brings back the names, not one device twice.
            compose.runOnIdle { store.composer.text = "[@Pixel](#rome-device=a) to [@Pixel](#rome-device=b)" }
            type {
                setSelection(100, 100)
                seen = getTextBeforeCursor(100, 0)
                deleteSurroundingText(100, 0)
            }
            assertEquals("", text())
            type { commitText(seen, 1) }
            assertEquals("@Pixel to @Pixel", text())
        }
    }

    private fun composer(wrap: @Composable (@Composable () -> Unit) -> Unit = { it() }, test: (store: ChatStore, space: Workspace, show: (concierge: Boolean) -> Unit) -> Unit) {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val space = Workspace("Mine", api, scope, front = MutableStateFlow(true))
        val live = LiveEvents(api, scope)
        val store = ChatStore("c1", api, live, scope)
        val task = ChatStore("c1", api, live, scope, concierge = false)
        var concierge by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { wrap { Composer(if (concierge) store else task, space, running = false, hold = rememberHoldPress(), holdFits = true) {} } } }
            host.windowFocusChanged(true)
            test(store, space) { concierge = it }
        }
        space.close()
        live.close()
    }
}
