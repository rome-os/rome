package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * The Apps page, an app full screen, its main chat over it and a task chat from that chat: where
 * each goes on the back stack, and what back closes first.
 */
class AppsNavigationTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    @Volatile private var chats = """{"chats":[{"id":"concierge","main":true}]}"""
    @Volatile private var apps = """{"apps":[{"id":"habits","displayName":"Habits","origin":"local","fullHref":"/full/apps/habits"}]}"""

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                return when {
                    path == "/api/concierge/chats" && request.method == "POST" -> json("""{"id":"am","appId":"habits","appMain":true,"name":"Habits"}""")
                    path == "/api/concierge/chats" -> json(chats)
                    path == "/api/apps" -> json(apps)
                    path == "/ws/events" -> json("{}", 404)
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/tasks") -> json("""{"groups":[]}""")
                    path == "/api/chat/sessions" -> json("[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun workspace() = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope)

    private val habits = InstalledApp("habits", displayName = "Habits", fullHref = "/full/apps/habits")

    private fun Workspace.stack() = Screen.stack(
        current.value, agentPage.value != null, task.value, search.value, appsPage.value, web.value, appChat.value, taskOverWeb.value,
    ).map { it::class.simpleName }

    @Test fun theAppItsChatAndATaskFromItGoOverTheAppsPageAndBackUndoesThemInTurn() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        assertEquals(listOf("Chat", "Apps"), space.stack())
        space.openApp(habits)
        assertEquals("http://127.0.0.1:${server.port}/full/apps/habits", space.web.value?.url)
        assertEquals(listOf("Chat", "Apps", "Web"), space.stack())
        space.openAppChat(habits)
        waitFor { space.appChat.value != null }
        assertEquals("am", space.appChat.value?.sessionId)
        // Made at its first open, with `main`, and listed.
        val made = requests.single { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" }
        assertEquals("""{"appId":"habits","main":true}""", made.body!!.utf8())
        assertTrue(space.chats.value.any { it.id == "am" && it.appMain })
        space.openTask("t1")
        assertEquals(listOf("Chat", "Apps", "Web", "AppChat", "Task"), space.stack())
        space.back()
        assertEquals(listOf("Chat", "Apps", "Web", "AppChat"), space.stack())
        space.back()
        assertEquals(listOf("Chat", "Apps", "Web"), space.stack())
        space.back()
        assertEquals(listOf("Chat", "Apps"), space.stack())
        space.back()
        assertEquals(listOf("Chat"), space.stack())
        space.close()
    }

    @Test fun aTaskChatOpenUnderAnAppStaysUnderIt() = runBlocking {
        val space = workspace()
        space.load()
        space.openTask("t1")
        space.openPage("http://127.0.0.1:${server.port}/routines/r1")
        assertEquals(listOf("Chat", "Task", "Web"), space.stack())
        space.back()
        assertEquals(listOf("Chat", "Task"), space.stack())
        space.close()
    }

    @Test fun theListedAppChatOpensAtOnceAndItsOwnLinkBringsTheAppBack() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openApp(habits)
        val page = space.web.value
        space.openAppChat(habits)
        assertEquals("am", space.appChat.value?.sessionId)
        assertTrue(requests.none { it.method == "POST" })
        // A link in the app's chat to the app itself: the app, as it was.
        space.openApp(habits)
        assertNull(space.appChat.value)
        assertSame(page, space.web.value)
        space.close()
    }

    @Test fun theAppChatUnderTheAppClosesTheAppOntoIt() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.open("am")
        space.openApp(habits)
        var given: ChatStore? = null
        space.openAppChat(habits) { given = it }
        assertNull(space.web.value)
        assertNull(space.appChat.value)
        assertSame(space.current.value, given)
        space.close()
    }

    @Test fun aLinkedAppNotListedYetIsReadAgainElseItsPageOpens() = runBlocking {
        val space = workspace()
        space.load()
        space.openLinkedApp("habits", page = null, start = "http://127.0.0.1:${server.port}/full/apps/habits/week")
        waitFor { space.web.value != null }
        assertEquals("habits", space.web.value?.app?.id)
        assertEquals("http://127.0.0.1:${server.port}/full/apps/habits/week", space.web.value?.url)
        space.openLinkedApp("gone", page = "http://127.0.0.1:${server.port}/apps/gone", start = null)
        waitFor { space.web.value?.app == null }
        assertEquals("http://127.0.0.1:${server.port}/apps/gone", space.web.value?.url)
        space.close()
    }

    @Test fun aChatFromTheDrawerClosesTheAppsPageAndTheApp() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        space.openApp(habits)
        space.open("concierge")
        assertEquals(listOf("Chat"), space.stack())
        assertFalse(space.appsPage.value)
        space.close()
    }

    @Test fun anIdeaGoesIntoTheMainChatsComposer() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        space.startInChat("Make me an app: a reading log")
        assertEquals(listOf("Chat"), space.stack())
        assertEquals("Make me an app: a reading log", space.current.value!!.composer.text)
        space.close()
    }
}
