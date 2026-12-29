package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import java.util.concurrent.CopyOnWriteArrayList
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

/** The chat's model in the open composer, and its menu. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerModelTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val picks = CopyOnWriteArrayList<String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = when (request.url.encodedPath) {
                    "/api/chat/sessions/c1" -> """{"id":"c1","followsDefault":true,"nextModel":"gpt-6.3-astra","nextModelName":"GPT-6.3 Astra"}"""
                    "/api/chat/sessions/c1/model" -> {
                        picks += request.body!!.utf8()
                        """{"id":"c1","followsDefault":false,"pinnedModel":{"by":"owner","providerId":"anthropic","selection":"anthropic/claude-haiku-5-5"},
                            "nextModel":"claude-haiku-5-5","nextModelName":"Haiku 5.5","autoModel":"gpt-6.3-astra","autoModelName":"GPT-6.3 Astra"}"""
                    }
                    "/api/models" -> """{"models":[
                        {"id":"anthropic/claude-opus-5-6[1m]","name":"Opus 5.6","common":true,"available":true},
                        {"id":"openai/gpt-6.3-astra","name":"GPT-6.3 Astra","common":true,"available":true},
                        {"id":"anthropic/claude-haiku-5-5","name":"Haiku 5.5","common":false,"available":true},
                        {"id":"openai/gpt-5.4","name":"GPT-5.4","common":false,"available":false}]}"""
                    else -> if (request.url.encodedPath.endsWith("/messages")) """{"messages":[]}""" else "{}"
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

    private fun item(label: String) = compose.onNodeWithContentDescription(label)

    private fun says(value: String) = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, value)

    @Test fun theOpenComposerShowsTheModelAndItsMenuPicksOne() {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val space = Workspace("Mine", api, scope, front = MutableStateFlow(true))
        val live = LiveEvents(api, scope)
        val store = ChatStore("c1", api, live, scope)
        val task = ChatStore("c1", api, live, scope, concierge = false)
        store.readChat()
        task.readChat()
        var shown by mutableStateOf(store)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { Composer(shown, space, running = false, hold = rememberHoldPress(), holdFits = true) {} } }
            compose.waitUntil(5_000) { store.state.value.chat != null && task.state.value.chat != null && space.modelOptions.value != null }
            // At rest the composer says nothing about the model.
            item("Model").assertDoesNotExist()
            compose.onNode(hasSetTextAction()).performClick()
            item("Model").assert(says("Auto (GPT-6.3 Astra)")).performClick()

            item("Auto (GPT-6.3 Astra)").assertIsSelected()
            item("Opus 5.6").assertExists()
            item("Haiku 5.5").assertDoesNotExist()
            // More models opens in place, without the ones no account runs.
            item("More models").performClick()
            item("More models").assertDoesNotExist()
            item("GPT-5.4").assertDoesNotExist()
            item("Haiku 5.5").performClick()
            item("Opus 5.6").assertDoesNotExist()
            compose.waitUntil(5_000) { store.state.value.chat?.followsDefault == false && store.state.value.pickingModel == null }
            assertEquals(listOf("""{"largeModelSelection":"anthropic/claude-haiku-5-5"}"""), picks)
            item("Model").assert(says("Haiku 5.5")).performClick()

            // Typing on closes the menu.
            item("Opus 5.6").assertExists()
            compose.onNode(hasSetTextAction()).performTextInput("Hi")
            item("Opus 5.6").assertDoesNotExist()

            // A task chat's composer has none.
            compose.runOnIdle { shown = task }
            compose.onNode(hasSetTextAction()).performClick()
            item("Model").assertDoesNotExist()
        }
        space.close()
        live.close()
    }
}
