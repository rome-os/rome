package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.apps.ChatApps
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.SettingsPage
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * The pages over the chat (`Workspace.pages`): the Apps page, an app full screen, its main chat,
 * task chats and dashboard pages, each over the one it was opened from, and what back closes.
 * A chat is one store wherever it shows.
 */
class AppsNavigationTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    @Volatile private var chats = """{"chats":[{"id":"concierge","main":true}]}"""
    @Volatile private var apps = """{"apps":[{"id":"habits","displayName":"Habits","origin":"local","fullHref":"/full/apps/habits"}]}"""
    @Volatile private var holdApps: CountDownLatch? = null
    @Volatile private var holdTopic: CountDownLatch? = null
    @Volatile private var holdAppChat: CountDownLatch? = null
    @Volatile private var me = 500
    @Volatile private var appChatCode = 200

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                return when {
                    path == "/api/concierge/chats" && request.method == "POST" -> {
                        if (request.body?.utf8()?.contains("\"main\":true") == true) {
                            holdAppChat?.await(10, TimeUnit.SECONDS)
                            json("""{"id":"am","appId":"habits","appMain":true,"name":"Habits"}""", appChatCode)
                        } else {
                            holdTopic?.await(10, TimeUnit.SECONDS)
                            json("""{"id":"new","name":"New"}""")
                        }
                    }
                    path == "/api/concierge/chats" -> json(chats)
                    path == "/api/apps" -> {
                        holdApps?.await(10, TimeUnit.SECONDS)
                        json(apps)
                    }
                    path == "/ws/events" -> json("{}", 404)
                    path == "/api/auth/me" -> json("""{"kind":"guardian","displayName":"Ray"}""", me)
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
        holdApps?.countDown()
        holdTopic?.countDown()
        holdAppChat?.countDown()
        scope.cancel()
        server.close()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private val front = kotlinx.coroutines.flow.MutableStateFlow(true)

    private fun workspace() = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope, front = front)

    private val origin get() = "http://127.0.0.1:${server.port}"

    private val habits = InstalledApp("habits", displayName = "Habits", fullHref = "/full/apps/habits")

    private fun Workspace.stack() = Screen.stack(current.value, agentPage.value != null, search.value, pages.value).map { it::class.simpleName }

    /** The app's chat button, once the server has answered. */
    private fun Workspace.openAppChatNow(app: InstalledApp, from: AppPage, then: (ChatStore) -> Unit = {}) {
        openAppChat(app, from, then)
        waitFor { appChatOpening.value == null }
    }

    /** The topmost app or dashboard page. */
    private fun Workspace.topPage(): AppPage = pages.value.filterIsInstance<Screen.Web>().last().page

    @Test fun theAppItsChatAndATaskFromItGoOverTheAppsPageAndBackUndoesThemInTurn() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        assertEquals(listOf("Chat", "Apps"), space.stack())
        space.openApp(habits)
        assertEquals("$origin/full/apps/habits", space.topPage().url)
        assertEquals(listOf("Chat", "Apps", "Web"), space.stack())
        space.openAppChat(habits, space.topPage())
        waitFor { space.pages.value.lastOrNull() is Screen.AppChat }
        // Made at its first open, with `main`, and listed.
        val made = requests.single { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" }
        assertEquals("""{"appId":"habits","main":true}""", made.body!!.utf8())
        assertTrue(space.chats.value.any { it.id == "am" && it.appMain })
        space.openTask("t1")
        assertEquals(listOf("Chat", "Apps", "Web", "AppChat", "Task"), space.stack())
        repeat(4) { space.back() }
        assertEquals(listOf("Chat"), space.stack())
        space.close()
    }

    @Test fun theChatButtonUnarchivesTheAppsChat() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits","archived":true}]}"""
        val space = workspace()
        space.load()
        waitFor { space.archived.value.any { it.id == "am" } }
        space.openApp(habits)
        // The server lists it with the others from the open on.
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        space.openAppChatNow(habits, space.topPage())
        assertEquals("am", space.pages.value.last().chat?.sessionId)
        assertTrue(space.archived.value.isEmpty())
        assertTrue(space.chats.value.any { it.id == "am" })
        space.close()
    }

    @Test fun aListedAppChatOpensOnlyOnceTheServerAnswered() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"trip"},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val hold = CountDownLatch(1)
        holdAppChat = hold
        val space = workspace()
        space.load()
        space.openApp(habits)
        var given: ChatStore? = null
        space.openAppChat(habits, space.topPage()) { given = it }
        waitFor { requests.any { it.method == "POST" } }
        // It may have been archived elsewhere: no composer to send from yet.
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertNull(given)
        hold.countDown()
        waitFor { space.appChatOpening.value == null }
        assertEquals(listOf("Chat", "Web", "AppChat"), space.stack())
        assertEquals("am", given?.sessionId)
        // Its place in the list stays.
        assertEquals(listOf("concierge", "trip", "am"), space.chats.value.map { it.id })
        space.close()
    }

    @Test fun aListedAppChatOpensWhenTheServerCannotAnswer() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        appChatCode = 500
        val space = workspace()
        space.load()
        space.openApp(habits)
        // Archived elsewhere meanwhile: the list says so, and the chat reads only.
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits","archived":true}]}"""
        space.openAppChatNow(habits, space.topPage())
        assertEquals(listOf("Chat", "Web", "AppChat"), space.stack())
        waitFor { space.archived.value.any { it.id == "am" } }
        space.close()
    }

    @Test fun aTaskUnderAnAppStaysWhenAnotherTaskOpensOverIt() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openTask("a")
        val a = space.task.value!!
        space.openApp(habits)
        space.openAppChatNow(habits, space.topPage())
        space.openTask("b")
        assertEquals(listOf("Chat", "Task", "Web", "AppChat", "Task"), space.stack())
        assertEquals("b", space.task.value?.sessionId)
        repeat(3) { space.back() }
        assertEquals(listOf("Chat", "Task"), space.stack())
        // The same task chat, where it was.
        assertSame(a, space.task.value)
        space.close()
    }

    @Test fun aTaskAlreadyOnTheStackOpensOnTopAgainAndBackWalksThroughEveryPage() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openTask("a")
        val a = space.task.value!!
        space.openApp(habits)
        space.openAppChatNow(habits, space.topPage())
        val appChat = space.pages.value.last()
        space.openTask("a")
        assertEquals(listOf("Chat", "Task", "Web", "AppChat", "Task"), space.stack())
        // One store, two entries, each its own on the back stack.
        val tasks = space.pages.value.filterIsInstance<Screen.Task>()
        assertSame(a, tasks.last().store)
        assertNotEquals(tasks.first(), tasks.last())
        assertNotEquals(tasks.first().toString(), tasks.last().toString())
        space.back()
        // Its top entry left; the store stays for the entry under it.
        assertSame(appChat, space.pages.value.last())
        space.back()
        assertEquals("habits", (space.pages.value.last() as Screen.Web).page.app?.id)
        space.back()
        assertEquals(listOf("Chat", "Task"), space.stack())
        assertSame(a, space.task.value)
        space.close()
    }

    @Test fun aPageRightUnderTheOneOnScreenIsBackToIt() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openApp(habits)
        val app = space.topPage()
        space.openAppChatNow(habits, app)
        // The app's link in its own chat: the app under it, as it was.
        space.openApp(habits)
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertSame(app, space.topPage())
        // A task right under the app.
        space.back()
        space.openTask("a")
        space.openApp(habits)
        space.openTask("a")
        assertEquals(listOf("Chat", "Task"), space.stack())
        space.close()
    }

    @Test fun anAppChatMadeSlowlyOpensOverThePageOpenedMeanwhile() = runBlocking {
        val space = workspace()
        space.load()
        space.openApp(habits)
        holdAppChat = CountDownLatch(1)
        space.openAppChat(habits, space.topPage())
        waitFor { requests.any { it.method == "POST" } }
        space.openPage("$origin/app-details/habits")
        holdAppChat!!.countDown()
        waitFor { space.pages.value.lastOrNull() is Screen.AppChat }
        assertEquals(listOf("Chat", "Web", "Web", "AppChat"), space.stack())
        space.back()
        assertEquals("$origin/app-details/habits", space.topPage().url)
        space.close()
    }

    @Test fun anUninstalledAppsPageLeavesWhatWasOpenedOverIt() = runBlocking {
        val space = workspace()
        space.load()
        space.openApp(habits)
        val app = space.topPage()
        space.openPage("$origin/app-details/habits")
        space.closePage(app)
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertEquals("$origin/app-details/habits", space.topPage().url)
        space.close()
    }

    @Test fun archivingTheChatUnderTheAppsPageKeepsThePage() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"t","name":"Topic"}]}"""
        val space = workspace()
        space.load()
        space.open("t")
        space.openApps()
        assertTrue(space.archiveTopic("t", stoppingWork = false))
        assertEquals(listOf("Chat", "Apps"), space.stack())
        assertEquals("concierge", space.current.value?.sessionId)
        space.close()
    }

    @Test fun whoIsSignedInIsReadAgainUntilOneReadAnswers() = runBlocking {
        val space = workspace()
        space.load()
        waitFor { requests.any { it.url.encodedPath == "/api/auth/me" } }
        delay(200)
        assertNull(space.account.value)
        me = 200
        front.value = false
        delay(100)
        front.value = true
        waitFor { space.account.value?.guardian == true }
        val reads = requests.count { it.url.encodedPath == "/api/auth/me" }
        front.value = false
        delay(100)
        front.value = true
        delay(300)
        // Known now: not read again.
        assertEquals(reads, requests.count { it.url.encodedPath == "/api/auth/me" })
        space.close()
    }

    @Test fun aDashboardPageOpensOverTheAppAndBackReturnsToTheSameApp() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openApp(habits)
        val app = space.topPage()
        space.openPage("$origin/app-details/habits")
        assertEquals(listOf("Chat", "Web", "Web"), space.stack())
        space.back()
        assertSame(app, space.topPage())
        // From the app's chat too: Back returns to the chat, then to the app.
        space.openAppChatNow(habits, app)
        space.openPage("$origin/routines/r1")
        assertEquals(listOf("Chat", "Web", "AppChat", "Web"), space.stack())
        space.back()
        space.back()
        assertSame(app, space.topPage())
        space.close()
    }

    @Test fun theAppsMainChatOnScreenIsTheSameStoreOverTheApp() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.open("am")
        val root = space.current.value!!
        space.openApps()
        space.openApp(habits)
        var given: ChatStore? = null
        space.openAppChatNow(habits, space.topPage()) { given = it }
        // Not a second editor on the chat's draft: the chat on screen, shown over the app.
        assertSame(root, given)
        assertSame(root, (space.pages.value.last() as Screen.AppChat).store)
        given!!.prefill("> quote\n\n")
        space.back()
        space.back()
        space.back()
        assertEquals(listOf("Chat"), space.stack())
        assertSame(root, space.current.value)
        assertEquals("> quote\n\n", root.composer.text)
        space.close()
    }

    @Test fun theAppChatUnderTheAppAloneClosesTheAppOntoIt() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.open("am")
        space.openApp(habits)
        var given: ChatStore? = null
        space.openAppChatNow(habits, space.topPage()) { given = it }
        assertEquals(listOf("Chat"), space.stack())
        assertSame(space.current.value, given)
        space.close()
    }

    @Test fun theAgentPageOfAnAppsChatOpensOverItAndATaskOverThat() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        val space = workspace()
        space.load()
        space.openApp(habits)
        val app = space.topPage()
        space.openAppChatNow(habits, app)
        val chat = space.pages.value.last() as Screen.AppChat
        // The chat's own tasks, not those of the chat on screen under the app.
        waitFor { requests.any { it.url.encodedPath.endsWith("/chats/am/tasks") } }
        space.openAppAgent(chat, AgentTab.Tasks)
        // Another tab is the same page.
        space.openAppAgent(chat, AgentTab.Outputs)
        assertEquals(listOf("Chat", "Web", "AppChat", "AppAgent"), space.stack())
        assertEquals(AgentTab.Outputs, space.agentTab.value)
        assertNull(space.agentPage.value)
        space.openTask("t1")
        // Its header is under the task: nothing opens there.
        space.openAppAgent(chat, AgentTab.Tasks)
        assertEquals(listOf("Chat", "Web", "AppChat", "AppAgent", "Task"), space.stack())
        space.back()
        space.closeAppAgent(space.pages.value.last() as Screen.AppAgent)
        assertSame(chat, space.pages.value.last())
        // Its avatar: the app right under it, as it was.
        space.openApp(habits)
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertSame(app, space.topPage())
        space.close()
    }

    @Test fun anAppChatsAvatarOpensTheAppAndItsChatButtonComesBack() = runBlocking {
        chats = """{"chats":[{"id":"concierge","main":true},{"id":"am","appId":"habits","appMain":true,"name":"Habits"}]}"""
        me = 200
        val space = workspace()
        space.load()
        // The guardian's apps are read at the open, for the header's name and tap.
        waitFor { space.apps.value != null }
        space.open("am")
        val chat = space.current.value
        space.openApp(ChatApps.of(space.chats.value.first { it.id == "am" }, space.apps.value)!!)
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertEquals("$origin/full/apps/habits", space.topPage().url)
        space.openAppChatNow(habits, space.topPage())
        assertEquals(listOf("Chat"), space.stack())
        assertSame(chat, space.current.value)
        space.close()
    }

    @Test fun anAppChatForAClosedAppOpensNothing() = runBlocking {
        val space = workspace()
        space.load()
        space.openApp(habits)
        val page = space.topPage()
        holdApps = null
        space.back()
        space.openAppChat(habits, page)
        waitFor { requests.any { it.method == "POST" } }
        delay(200)
        assertEquals(listOf("Chat"), space.stack())
        space.close()
    }

    @Test fun aLinkedAppNotListedYetIsReadAgainElseItsPageOpens() = runBlocking {
        val space = workspace()
        space.load()
        space.openLinkedApp("habits", page = null, start = "$origin/full/apps/habits/week")
        waitFor { space.pages.value.isNotEmpty() }
        assertEquals("habits", space.topPage().app?.id)
        assertEquals("$origin/full/apps/habits/week", space.topPage().url)
        space.openLinkedApp("gone", page = "$origin/apps/gone", start = null)
        waitFor { space.topPage().app == null }
        assertEquals("$origin/apps/gone", space.topPage().url)
        space.close()
    }

    @Test fun aSlowLinkLookupOpensNothingOnceAnotherPageOpened() = runBlocking {
        val space = workspace()
        space.load()
        holdApps = CountDownLatch(1)
        space.openLinkedApp("habits", page = "$origin/apps/habits", start = null)
        waitFor { requests.any { it.url.encodedPath == "/api/apps" } }
        space.openPage("$origin/routines")
        holdApps!!.countDown()
        delay(300)
        assertEquals(listOf("Chat", "Web"), space.stack())
        assertEquals("$origin/routines", space.topPage().url)
        space.close()
    }

    @Test fun aFirstSendKeepsTheAppsPageOpenedMeanwhile() = runBlocking {
        val space = workspace()
        space.load()
        space.newChat()
        val blank = space.current.value!!
        holdTopic = CountDownLatch(1)
        blank.send("hello")
        waitFor { requests.any { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" } }
        space.openApps()
        holdTopic!!.countDown()
        waitFor { space.current.value?.sessionId == "new" }
        assertEquals(listOf("Chat", "Apps"), space.stack())
        space.close()
    }

    @Test fun aChatFromTheDrawerClosesTheAppsPageAndTheApp() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        space.openApp(habits)
        space.open("concierge")
        assertEquals(listOf("Chat"), space.stack())
        assertNull(space.task.value)
        space.close()
    }

    @Test fun aShareOpensItsChatOverWhateverWasOpen() = runBlocking {
        val space = workspace()
        space.load()
        space.openApps()
        space.openSettings()
        assertEquals("concierge", space.openForShare("concierge")!!.sessionId)
        assertEquals(listOf("Chat"), space.stack())
        assertTrue(space.settings.value.isEmpty())
        assertTrue(space.openForShare(null)!!.blank)
        space.close()
    }

    @Test fun aConnectionLinkOpensItsPageOverTheChatAndBackClosesIt() = runBlocking {
        val space = workspace()
        space.load()
        val name: String? = "microsoft"
        for ((link, page) in listOf(null to SettingsPage.Connections, name to SettingsPage.LinkedConnection("microsoft"))) {
            space.openConnections(link)
            assertEquals(listOf(page), space.settings.value)
            space.openSettingsPage(SettingsPage.Service("microsoft#m-2"))
            space.settingsBack()
            assertEquals(listOf(page), space.settings.value)
            space.settingsBack()
            assertTrue(space.settings.value.isEmpty())
        }
        assertEquals(listOf("Chat"), space.stack())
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
