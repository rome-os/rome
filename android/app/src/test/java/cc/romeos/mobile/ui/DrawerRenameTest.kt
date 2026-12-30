package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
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

/** Rename in a drawer row's menu, offered as on the web. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DrawerRenameTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    @Volatile private var chats = """{"chats":[{"id":"concierge","main":true},{"id":"trips","name":"Trips"},
        {"id":"habits","name":"Habits","appId":"habits","appMain":true},
        {"id":"plans","name":"plans","connection":{"platform":"discord","reachable":true}},
        {"id":"old","name":"Old notes","archived":true}]}"""

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = if (path == "/api/concierge/chats") chats else "{}"
                return MockResponse.Builder().code(200).body(body).build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    @Test fun renameIsOfferedOnlyWhereTheNameCanChange() {
        val session = InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })
        val space = Workspace("Mine", InstanceApi(session), scope, front = MutableStateFlow(true))
        runBlocking { space.refreshChats().join() }
        val actions = TopicActions(space, scope) { error("Nothing is written") }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    ChatDrawer(space, actions, currentId = null, onOpen = {}, onNewChat = {}, onSearch = {}, onAppSettings = {})
                }
            }
            for (row in listOf("Habits", "plans")) {
                hold(row)
                item("Pin").assertExists()
                item("Rename").assertDoesNotExist()
                item("Delete").assertDoesNotExist()
                // An app's main chat is archived, and a chat on a connection stays.
                if (row == "Habits") item("Archive").assertExists() else item("Archive").assertDoesNotExist()
                // A chat's Settings are in its header's menu only.
                item("Settings").assertDoesNotExist()
                item("Pin").performClick()
                compose.waitUntil(5_000) { actions.enabled }
            }
            hold("Trips")
            item("Rename").performClick()
            compose.runOnIdle { assertEquals("Trips", (actions.asking as? TopicActions.Ask.Rename)?.chat?.name) }

            compose.onNodeWithText("Archived · 1").performClick()
            hold("Old notes")
            item("Unarchive").assertExists()
            item("Delete").assertExists()
            item("Rename").assertDoesNotExist()
        }
        space.close()
    }

    @Test fun anArchivedAppsMainChatOffersNoDelete() {
        chats = """{"chats":[{"id":"concierge","main":true},
            {"id":"sleep","name":"Sleep","appId":"sleep","appMain":true,"archived":true}]}"""
        val session = InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })
        val space = Workspace("Mine", InstanceApi(session), scope, front = MutableStateFlow(true))
        runBlocking { space.refreshChats().join() }
        val actions = TopicActions(space, scope) { error("Nothing is written") }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    ChatDrawer(space, actions, currentId = null, onOpen = {}, onNewChat = {}, onSearch = {}, onAppSettings = {})
                }
            }
            compose.onNodeWithText("Archived · 1").performClick()
            hold("Sleep")
            item("Unarchive").assertExists()
            item("Delete").assertDoesNotExist()
        }
        space.close()
    }

    /** A menu item, which speaks its label. */
    private fun item(label: String) = compose.onNodeWithContentDescription(label)

    private fun hold(row: String) = compose.onNodeWithText(row).performTouchInput { longClick() }
}
