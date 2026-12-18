package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * When the main Chat is open, as the app goes to the background and back while a Rome opens, and
 * while a task chat covers it: only the chat the guardian sees retries its failed reads and marks
 * what arrives read.
 */
class WorkspaceLifecycleTest {
    private val server = MockWebServer()
    // One thread, as the app's main thread runs the workspace.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    private val dir: File = Files.createTempDirectory("workspace-lifecycle").toFile()
    /** The chat list waits for it. */
    @Volatile private var holdChats: CountDownLatch? = null
    /** The main Chat's newest page waits for it. */
    @Volatile private var holdMain: CountDownLatch? = null
    /** The main Chat's newest page cannot be read. */
    @Volatile private var mainFails = false

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                if (path == "/api/concierge/chats") holdChats?.await(10, TimeUnit.SECONDS)
                if (path == MAIN_PAGE) {
                    holdMain?.await(10, TimeUnit.SECONDS)
                    if (mainFails) return json("{}", 503)
                }
                return when {
                    // No live socket: a try to open it is all a test looks for.
                    path == "/ws/events" -> json("{}", 404)
                    path == "/api/concierge/chats" -> json("""{"chats":[{"id":"concierge","main":true}]}""")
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
        holdChats?.countDown()
        holdMain?.countDown()
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private companion object {
        const val MAIN_PAGE = "/api/chat/sessions/concierge/messages"
        const val MAIN_READ = "/api/chat/sessions/concierge/read"
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun count(path: String) = requests.count { it.url.encodedPath == path }

    private fun cache() = TranscriptCache(File(dir, "Transcripts"), "rome", scope)

    private fun workspace(inFront: Boolean, transcripts: TranscriptCache? = null): Workspace {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        return Workspace("Mine", api, scope, transcripts = transcripts, inFront = inFront)
    }

    @Test fun madeInTheBackgroundAndBackBeforeItShowsItGoesLive() = runBlocking {
        mainFails = true
        holdChats = CountDownLatch(1)
        val space = workspace(inFront = false)
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        // Back in front while the chat list is read (the open forwards it to the workspace it starts).
        space.foreground(true)
        holdChats!!.countDown()
        // The live socket opens, and the main Chat, open, tries its failed read again.
        waitFor { count("/ws/events") > 0 }
        waitFor { count(MAIN_PAGE) >= 2 }
        space.close()
    }

    @Test fun madeInFrontAndLeftWhileItOpensItMarksNothingRead() = runBlocking {
        holdChats = CountDownLatch(1)
        val space = workspace(inFront = true)
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        space.foreground(false)
        holdChats!!.countDown()
        waitFor { count(MAIN_PAGE) == 1 }
        delay(1_000)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // Back in front: the chat opens and is read.
        space.foreground(true)
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        space.close()
    }

    @Test fun madeInFrontAndLeftWhileItOpensItTriesNoFailedReadAgain() = runBlocking {
        mainFails = true
        holdChats = CountDownLatch(1)
        val space = workspace(inFront = true)
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        space.foreground(false)
        holdChats!!.countDown()
        waitFor { count(MAIN_PAGE) == 1 }
        delay(2_500)
        assertEquals(1, count(MAIN_PAGE))
        space.close()
    }

    @Test fun aPreviewWhoseRestoreOutlastsTheAppsStartStillGoesLive() = runBlocking {
        cache().apply {
            keepLaunch(TranscriptCache.Launch(listOf(ConciergeChat("concierge", main = true)), voiceInput = false, agentName = "Hex"))
            save("concierge", listOf(ChatMessage("k1", "concierge", "t1", "assistant", """[{"type":"text","content":"kept"}]""", "2026-12-17T10:00:00Z")))
        }.close()
        TranscriptCache.settle()
        mainFails = true
        val space = workspace(inFront = false, transcripts = cache())
        // The app's start lands while the kept chats are still read from disk.
        val disk = TranscriptCache.holdDisk()
        val restored = scope.launch {
            val main = space.restore()!!
            space.open(main)
            space.current.value!!.cachedShown()
            // The open picked it: the chats are read, as `start` does.
            runCatching { space.load() }
        }
        space.foreground(true)
        disk.countDown()
        restored.join()
        waitFor { count("/ws/events") > 0 }
        waitFor { count(MAIN_PAGE) >= 2 }
        waitFor { space.current.value!!.state.value.loadError == LoadError.Failed }
        space.close()
    }

    @Test fun aReadThatLandsBehindATaskMarksTheChatUnderItNothing() = runBlocking {
        holdMain = CountDownLatch(1)
        val space = workspace(inFront = true)
        space.load()
        waitFor { count(MAIN_PAGE) == 1 }
        // A task card opens its task chat over the Chat while the Chat's read is still out.
        space.openTask("task-1")
        holdMain!!.countDown()
        waitFor { space.current.value!!.state.value.loaded }
        delay(800)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // Away and back: only the task, on top, opens again; the Chat under it may read, but marks nothing.
        space.foreground(false)
        space.foreground(true)
        delay(800)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // The task closes: the Chat shows, opens and reads.
        space.closeTask()
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        assertTrue(count(MAIN_PAGE) >= 2)
        space.close()
    }
}
