package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

/** A task chat's ⋮ menu: what it does goes on after the guardian has left the chat. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TaskChatMenuTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val asked = CopyOnWriteArrayList<String>()
    @Volatile private var hold = CountDownLatch(1)

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method != "PATCH" && request.method != "DELETE") return MockResponse.Builder().code(404).build()
                val gate = hold
                asked += "${request.method} ${request.url.encodedPath}"
                gate.await(10, TimeUnit.SECONDS)
                return MockResponse.Builder().code(503).body("{}").build()
            }
        }
        server.start()
    }

    @After fun stop() {
        hold.countDown()
        scope.cancel()
        server.close()
    }

    @Test fun aRefusedArchiveOrDeleteIsSaidAfterTheChatWasLeft() {
        val space = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope)
        val failures = CopyOnWriteArrayList<Int>()
        val actions = TopicActions(space, scope) { failures += it }
        var shown by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { if (shown) TaskChatMenu(actions, "t1", "Book a table", session = null) } }

            compose.onNodeWithContentDescription("More options").performClick()
            compose.onNodeWithContentDescription("Archive").performClick()
            compose.waitUntil(5_000) { asked.size == 1 }
            compose.runOnIdle { shown = false }
            compose.waitForIdle()
            hold.countDown()
            compose.waitUntil(5_000) { failures.size == 1 && actions.enabled }

            hold = CountDownLatch(1)
            compose.runOnIdle { shown = true }
            compose.onNodeWithContentDescription("More options").performClick()
            compose.onNodeWithContentDescription("Delete").performClick()
            // The question's own button.
            compose.onNodeWithText("Delete").performClick()
            compose.waitUntil(5_000) { asked.size == 2 }
            compose.runOnIdle { shown = false }
            compose.waitForIdle()
            hold.countDown()
            compose.waitUntil(5_000) { failures.size == 2 }
        }
        assertEquals(listOf("PATCH /api/chat/sessions/t1/archive", "DELETE /api/chat/sessions/t1"), asked)
        assertEquals(listOf(R.string.archive_failed, R.string.delete_chat_failed), failures)
        space.close()
    }
}
