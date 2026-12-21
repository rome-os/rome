package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.net.AccountIdentity
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.WorkingFolder
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A new topic chat starts in the working folders and with the app its blank page picked (BlankChatTests on iOS). */
class NewTopicStartTest {
    private val server = MockWebServer()
    // One thread, as the app's main thread runs the workspace.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    private val dir: File = Files.createTempDirectory("new-topic").toFile()
    @Volatile private var startFails = false
    /** A start of a topic chat waits for it. */
    @Volatile private var holdStart: CountDownLatch? = null
    @Volatile private var me = """{"kind":"guardian","userId":"g","displayName":"Ada Lovelace"}"""

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                return when {
                    // No live socket: its retries run on the test's one thread, and nothing stays open.
                    path == "/ws/events" -> json("{}", 404)
                    path == "/api/concierge/chats" && request.method == "POST" ->
                        if (holdStart?.await(10, TimeUnit.SECONDS) == false) json("{}", 500)
                        else if (startFails) json("""{"error":"Device is offline"}""", 400) else json("""{"id":"topic-1","name":""}""")
                    path == "/api/concierge/chats" -> json("""{"chats":[{"id":"main","main":true}]}""")
                    path == "/api/auth/me" -> json(me)
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") && request.method == "GET" -> json("[]")
                    path == "/api/chat/sessions" -> json("[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        holdStart?.countDown()
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun drafts() = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))

    private fun workspace(drafts: DraftStore = drafts()): Workspace {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        return Workspace("Test", api, scope, drafts = drafts)
    }

    private fun starts() = requests.filter { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" }

    private fun sendsTo(chat: String) = requests.filter { it.method == "POST" && it.url.encodedPath == "/api/chat/sessions/$chat/turns" }

    private val website = WorkingFolder.project("website")
    private val mac = WorkingFolder.device("mac-1", "MacBook", "/Users/ada/rome")

    @Test fun aNewTopicChatIsInWhatTheNextLaunchShows() = runBlocking {
        val transcripts = TranscriptCache(File(dir, "Transcripts"), "rome", scope)
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val space = Workspace("Test", api, scope, drafts = drafts(), transcripts = transcripts)
        space.load()
        space.newChat()
        space.current.value!!.send("Plan the trip")
        waitFor { sendsTo("topic-1").isNotEmpty() }
        // No read of the chat list since: the launch record has it all the same.
        TranscriptCache.settle()
        assertEquals(listOf("main", "topic-1"), TranscriptCache(File(dir, "Transcripts"), "rome", scope).launch()!!.chats.map { it.id })
        space.close()
    }

    @Test fun leavingABlankPageCancelsThePickAndTheNextPageIsEmpty() = runBlocking {
        val drafts = drafts()
        val space = workspace(drafts)
        space.newChat()
        val first = space.current.value!!.composer
        first.open()
        waitFor { first.ready }
        first.text = "abandoned"
        val started = CompletableDeferred<Unit>()
        val job = first.pick(listOf("slow"), photos = false) {
            started.complete(Unit)
            kotlinx.coroutines.awaitCancellation()
        }!!
        withTimeout(5_000) { started.await() }
        space.open("concierge")
        withTimeout(5_000) { job.join() }
        assertTrue(job.isCancelled)
        space.newChat()
        val fresh = space.current.value!!.composer
        fresh.open()
        waitFor { fresh.ready }
        assertTrue(fresh.draft.isEmpty)
        assertNull(drafts.unsent(Workspace.NEW_CHAT, emptySet()))
        space.close()
    }

    @Test fun theFirstSendReplacesTheBlankChatUnderSearchAndItsTask() = runBlocking {
        holdStart = CountDownLatch(1)
        val space = workspace()
        space.load()
        space.newChat()
        space.current.value!!.send("Plan the trip")
        waitFor { starts().size == 1 }
        space.openSearch()
        val search = space.search.value!!
        search.type("trip")
        space.openTask("task")
        val task = space.task.value!!

        holdStart!!.countDown()
        waitFor { sendsTo("topic-1").isNotEmpty() }
        assertSame(task, space.task.value)
        space.back()
        assertSame(search, space.search.value)
        assertEquals("trip", search.state.value.query)
        space.back()
        assertNull(space.search.value)
        assertEquals("topic-1", space.current.value?.sessionId)
        space.close()
    }

    @Test fun theFirstSendDismissesTheBlankChatsAgentPage() = runBlocking {
        holdStart = CountDownLatch(1)
        val space = workspace()
        space.load()
        space.newChat()
        space.current.value!!.send("Plan the trip")
        waitFor { starts().size == 1 }
        space.openAgentPage(AgentTab.Outputs)
        assertEquals(AgentTab.Outputs, space.agentPage.value)
        holdStart!!.countDown()
        waitFor { sendsTo("topic-1").isNotEmpty() }
        assertNull(space.agentPage.value)
        assertEquals("topic-1", space.current.value?.sessionId)
        space.close()
    }

    @Test fun aChatStartedAfterTheWorkspaceClosedOnlySends() = runBlocking {
        holdStart = CountDownLatch(1)
        val space = workspace()
        space.load()
        space.newChat()
        val blank = space.current.value!!
        val file = space.drafts!!.workingFile()!!.apply { writeText("attachment body") }
        blank.send("Hello", listOf(PickedFile(OutgoingFile("notes.txt", "text/plain", file), "")))
        waitFor { starts().size == 1 }
        space.close()
        // Wait for all disk work queued by close before the new chat takes the send.
        drafts().flush()
        assertTrue(file.exists())
        holdStart!!.countDown()
        // The message still goes to its new chat, but nothing opens it: no live topic, no retries.
        waitFor { sendsTo("topic-1").isNotEmpty() }
        assertTrue(sendsTo("topic-1").single().body!!.utf8().contains("attachment body"))
        waitFor { !file.exists() }
        assertTrue(space.current.value === blank)
    }

    @Test fun aBlankTopicChatStartsInItsPickedFoldersAndAppThenForgetsThem() = runBlocking {
        val space = workspace()
        space.load()
        space.pickNewFolders(listOf(website, mac))
        space.pickNewApp(InstalledApp("notes", "Notes", fullHref = "/full/apps/notes"))
        space.newChat()
        space.current.value!!.send("Fix the build")
        waitFor { sendsTo("topic-1").isNotEmpty() }
        assertEquals(
            """{"appId":"notes","workingFolders":[{"kind":"project","path":"website"},{"kind":"device","deviceId":"mac-1","path":"/Users/ada/rome"}]}""",
            starts().single().body!!.utf8(),
        )
        assertTrue(space.newFolders.value.isEmpty())
        assertNull(space.newApp.value)
        // The next blank page starts plain.
        space.newChat()
        space.current.value!!.send("Hello")
        waitFor { starts().size == 2 }
        assertEquals("{}", starts()[1].body!!.utf8())
        space.close()
    }

    @Test fun aRefusedStartGivesTheMessageBackAndKeepsThePicksToChange() = runBlocking {
        startFails = true
        val drafts = drafts()
        val space = workspace(drafts)
        space.load()
        space.pickNewFolders(listOf(website, mac))
        space.pickNewApp(InstalledApp("notes", "Notes", fullHref = "/full/apps/notes"))
        space.newChat()
        val page = space.current.value!!
        page.send("Fix the build")
        waitFor { page.state.value.startFailure != null }
        // The blank page again: no bubble, the server's reason, the message back for the composer.
        assertEquals("Device is offline", page.state.value.startFailure)
        assertTrue(page.state.value.rows.isEmpty())
        assertTrue(BlankChat.shows(page.state.value, page.concierge))
        assertEquals("Fix the build", page.composer.text)
        assertEquals(listOf(website, mac), space.newFolders.value)
        assertEquals("notes", space.newApp.value?.id)

        // New chat still works: a fresh page, without the reason, the message still in its draft.
        space.newChat()
        val fresh = space.current.value!!
        assertTrue(fresh !== page && fresh.blank)
        assertNull(fresh.state.value.startFailure)
        drafts.flush()
        assertEquals("Fix the build", drafts.live(Workspace.NEW_CHAT)?.text)

        // A computer folder dropped, the next send starts the chat with what is left.
        startFails = false
        space.pickNewFolders(listOf(website))
        fresh.send("Fix the build")
        waitFor { sendsTo("topic-1").isNotEmpty() }
        assertEquals(
            """{"appId":"notes","workingFolders":[{"kind":"project","path":"website"}]}""",
            starts().last().body!!.utf8(),
        )
        space.close()
    }

    @Test fun pickedFoldersStayOnThisPhoneUntilTheChatStarts() = runBlocking {
        val first = drafts()
        val space = workspace(first)
        space.load()
        space.pickNewFolders(listOf(website))
        first.flush()
        space.close()
        // Opened again, as after a restart: the blank page still has them.
        val again = workspace(drafts())
        // As every open does: what the phone kept first, then the reads.
        again.restore()
        again.load()
        assertEquals(listOf(website), again.newFolders.value)
        again.close()
    }

    @Test fun theGreetingNamesWhoIsSignedIn() = runBlocking {
        val space = workspace()
        space.load()
        waitFor { space.account.value != null }
        assertEquals(AccountIdentity(guardian = true, name = "Ada Lovelace"), space.account.value)
        space.close()

        // With no display name, the guardian is "Guardian"; a visitor goes by their email.
        me = """{"kind":"guardian","userId":"g","displayName":null}"""
        val unnamed = workspace()
        unnamed.load()
        waitFor { unnamed.account.value != null }
        assertEquals(AccountIdentity(guardian = true, name = null), unnamed.account.value)
        unnamed.close()

        me = """{"kind":"visitor","email":"lin@example.com","displayName":"Lin"}"""
        val visitor = workspace()
        visitor.load()
        waitFor { visitor.account.value != null }
        assertEquals(AccountIdentity(guardian = false, name = "lin@example.com"), visitor.account.value)
        visitor.close()
    }

    @Test fun theAccountKeepsHttpsPicturesForGuardiansAndVisitors() = runBlocking {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val url = "https://images.example.com/portrait.jpg?size=96"
        me = """{"kind":"guardian","displayName":"Ada","avatarUrl":"$url"}"""
        assertEquals(AccountIdentity(true, "Ada", url), api.account())
        me = """{"kind":"visitor","email":"lin@example.com","avatarUrl":"$url"}"""
        assertEquals(AccountIdentity(false, "lin@example.com", url), api.account())
    }

    @Test fun anUnusablePictureDoesNotHideTheAccount() = runBlocking {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        for (value in listOf("null", "\" \"", "\"https://\"", "\"http://example.com/a.png\"", "\"file:///photo.jpg\"")) {
            me = """{"kind":"guardian","displayName":"Ada","avatarUrl":$value}"""
            assertEquals(value, AccountIdentity(true, "Ada"), api.account())
        }
    }

    @Test fun aComputersFolderIsReadWithItsHiddenFolders() = runBlocking {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        runCatching { api.deviceFolder("mac 1", "/Users/a+b") }
        val read = requests.last()
        assertEquals("/api/devices/mac%201/files", read.url.encodedPath)
        // A `+` in a folder name reaches the server as itself.
        assertEquals("/Users/a+b", read.url.queryParameter("path"))
        assertEquals("1", read.url.queryParameter("includeHidden"))
    }
}
