package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * The launch's preview: the workspace of the Rome opened last, built from what the phone kept, with
 * its session held. It shows and writes what is kept, and asks the Rome nothing until the open picks
 * it; dropped, what it held fails and a send comes back as a draft.
 */
class CachedLaunchTest {
    private val server = MockWebServer()
    // One thread, as the app's main thread runs the workspace.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    private val dir: File = Files.createTempDirectory("cached-launch").toFile()
    /** The Rome's topic chats; a delete takes one out. */
    private val topics = java.util.concurrent.CopyOnWriteArrayList(listOf("t1"))
    /** While set, a read of the chat list answers only once it opens, with the list as it stood. */
    @Volatile private var holdList: java.util.concurrent.CountDownLatch? = null

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                if (path == "/api/concierge/chats" && request.method == "GET") {
                    // The list as it stands when the request came: a delete after it is not in it.
                    val listed = topics.toList()
                    holdList?.await(10, java.util.concurrent.TimeUnit.SECONDS)
                    return json("""{"chats":[{"id":"concierge","main":true}${listed.joinToString("") { """,{"id":"$it","name":"$it"}""" }}]}""")
                }
                if (request.method == "DELETE" && path.startsWith("/api/chat/sessions/")) topics.remove(path.substringAfterLast('/'))
                return when {
                    // No live socket: its retries run on the test's one thread, and nothing stays open.
                    path == "/ws/events" -> json("{}", 404)
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") && request.method == "GET" -> json("[]")
                    path.endsWith("/turns") -> json("""{"turnId":"t9"}""")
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
        dir.deleteRecursively()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun cache() = TranscriptCache(File(dir, "Transcripts"), "rome", scope)

    private fun drafts() = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))

    private fun held() = InstanceSession("http://127.0.0.1:${server.port}", "", held = true, renew = { null })

    private fun workspace(session: InstanceSession) = Workspace("Mine", InstanceApi(session), scope, drafts = drafts(), transcripts = cache())

    private fun message(id: String, chat: String) = ChatMessage(id, chat, "t1", "assistant", """[{"type":"text","content":"$id"}]""", "2026-12-17T10:00:00Z")

    /** What the last open left on the phone: the chats, the microphone, the agent's name, two chats' messages. */
    private suspend fun keptFromLastTime() {
        cache().apply {
            keepLaunch(TranscriptCache.Launch(listOf(ConciergeChat("concierge", main = true), ConciergeChat("t1", "Trip")), voiceInput = true, agentName = "Hex"))
            save("concierge", listOf(message("k1", "concierge")))
            save("t1", listOf(message("trip", "t1")))
        }.close()
        TranscriptCache.settle()
    }

    private fun Workspace.rows() = current.value!!.state.value.rows.filterIsInstance<Row.AgentText>().map { it.messageId }

    private fun sends() = requests.filter { it.method == "POST" && it.url.encodedPath.endsWith("/turns") }

    @Test fun aLate503CannotReplaceSignOutWithALoadFailure() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                return json("{}", 503)
            }
        }
        val session = held()
        val space = workspace(session)
        session.open("fresh")
        var failure: Throwable? = null
        val opening = scope.launch { failure = runCatching { space.load() }.exceptionOrNull() }
        try {
            waitFor { requests.any { it.url.encodedPath == "/api/concierge/chats" } }
            opening.cancel()
            space.close()
        } finally {
            release.countDown()
        }
        opening.join()
        assertTrue("Got $failure after cancellation", failure is CancellationException)
    }

    @Test fun thePreviewShowsWhatWasKeptAndAsksTheRomeNothing() = runBlocking {
        keptFromLastTime()
        val session = held()
        val space = workspace(session)
        val main = space.restore()!!
        space.open(main)
        space.current.value!!.cachedShown()
        assertEquals(listOf("k1"), space.rows())
        assertEquals(listOf("concierge", "t1"), space.chats.value.map { it.id })
        assertTrue(space.voiceInput.value)
        assertEquals("Hex", space.agentName.value)
        // Everything the phone kept can be read: another chat in the drawer too.
        space.open("t1")
        space.current.value!!.cachedShown()
        assertEquals(listOf("trip"), space.rows())
        // A send waits as a pending bubble.
        space.current.value!!.send("Book the train")
        waitFor { space.current.value!!.state.value.rows.any { it is Row.UserText && it.text == "Book the train" } }
        delay(300)
        assertEquals(emptyList<RecordedRequest>(), requests.toList())
        space.close()
    }

    @Test fun theOpenLetsWhatWaitedGoOnItsSession() = runBlocking {
        keptFromLastTime()
        val session = held()
        val space = workspace(session)
        space.open(space.restore()!!)
        space.current.value!!.send("Book the train")
        delay(200)
        assertTrue(requests.isEmpty())
        // The open picked this Rome, with its session: the reads and the send go, signed with it.
        session.open("fresh")
        space.load()
        waitFor { sends().size == 1 }
        assertTrue(requests.all { it.headers["Cookie"] == "rome_session=fresh" || it.url.encodedPath == "/ws/events" })
        waitFor { requests.any { it.method == "GET" && it.url.encodedPath == "/api/chat/sessions/concierge/messages" } }
        delay(300)
        assertEquals(1, sends().size)
        space.close()
    }

    @Test fun theReadMarksWaitStartsOnceTheRomeMayBeAsked() = runBlocking {
        keptFromLastTime()
        val session = held()
        val space = workspace(session)
        space.open(space.restore()!!)
        space.current.value!!.readMarkWait = 100
        // Held far longer than the read mark's wait: it is still asked once the session opens.
        delay(400)
        session.open("fresh")
        waitFor { requests.any { it.method == "GET" && it.url.encodedPath == "/api/chat/sessions/concierge" } }
        space.close()
    }

    @Test fun theOpenGivesThePreviewRomeCloudsName() = runBlocking {
        keptFromLastTime()
        val space = workspace(held())
        space.restore()
        assertEquals("Mine", space.name.value)
        space.renamed("Renamed")
        assertEquals("Renamed", space.name.value)
        space.close()
    }

    @Test fun aTopicDeletedWhileTheListIsReadStaysGone() = runBlocking {
        keptFromLastTime()
        val session = held()
        val space = workspace(session)
        space.open(space.restore()!!)
        session.open("fresh")
        holdList = java.util.concurrent.CountDownLatch(1)
        val load = launch(kotlinx.coroutines.Dispatchers.Default) { runCatching { space.load() } }
        waitFor { requests.any { it.method == "GET" && it.url.encodedPath == "/api/concierge/chats" } }
        // Deleted while the list, read before, is still on its way: the old list does not bring it back.
        assertTrue(space.deleteTopic("t1", stoppingWork = false))
        holdList!!.countDown()
        load.join()
        waitFor { requests.count { it.method == "GET" && it.url.encodedPath == "/api/concierge/chats" } >= 2 }
        delay(300)
        assertEquals(listOf("concierge"), space.chats.value.map { it.id })
        space.close()
    }

    @Test fun aDroppedPreviewSendsNothingAndItsSendComesBackAsADraft() = runBlocking {
        keptFromLastTime()
        val session = held()
        val space = workspace(session)
        space.open(space.restore()!!)
        space.current.value!!.send("Book the train")
        delay(300)
        // The open picked something else: the preview closes, then what it held fails.
        space.close()
        session.drop()
        delay(500)
        assertTrue(requests.isEmpty())
        // The next time this chat opens, the send is back in its composer.
        val unsent = drafts().unsent("concierge", sent = emptySet())
        assertEquals("Book the train", unsent?.draft?.text)
    }
}
