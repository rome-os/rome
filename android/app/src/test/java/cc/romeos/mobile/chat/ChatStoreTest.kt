package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.Connectivity
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.upload
import cc.romeos.mobile.ui.Picked
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ChatStoreTest {
    private val server = MockWebServer()
    // Deliver socket events in order, as the main dispatcher does on the phone.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    /** While set, a read of the newest page waits for it. */
    @Volatile private var holdPage: CountDownLatch? = null
    @Volatile private var holdAsset: CountDownLatch? = null
    @Volatile private var holdNextSend: CountDownLatch? = null
    private val olderStarted = CountDownLatch(1)
    @Volatile private var holdOlder: CountDownLatch? = null
    /** What a POST to a path answers; GETs answer an empty page. */
    private val answers = mutableMapOf<String, ArrayDeque<MockResponse>>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                if (path.startsWith("/api/assets/")) holdAsset?.await(10, TimeUnit.SECONDS)
                if (path.endsWith("/messages")) holdPage?.await(10, TimeUnit.SECONDS)
                answers[path]?.removeFirstOrNull()?.let {
                    if (request.method == "POST") holdNextSend?.let { gate ->
                        holdNextSend = null
                        gate.await(10, TimeUnit.SECONDS)
                    }
                    if (request.url.queryParameter("before") != null) {
                        olderStarted.countDown()
                        holdOlder?.await(10, TimeUnit.SECONDS)
                    }
                    return it
                }
                if (path == "/ws/events") return MockResponse.Builder().webSocketUpgrade(socketListener).build()
                return when {
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") && request.method == "GET" -> json("[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    /** The server's side of the live socket, once the store opened it, and the topics it subscribed. */
    @Volatile private var socket: WebSocket? = null
    private val subscribed = CopyOnWriteArrayList<String>()
    private val socketListener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            socket = webSocket
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
            subscribed += text
        }
    }

    @After fun stop() {
        Connectivity.offline = { false }
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun answer(path: String, vararg responses: MockResponse) {
        answers.getOrPut(path) { ArrayDeque() }.addAll(responses)
    }

    private val dir: File = Files.createTempDirectory("drafts").toFile()

    private companion object {
        const val MESSAGES = "/api/chat/sessions/c1/messages"
    }

    private fun session() = InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })

    private fun api() = InstanceApi(session())

    private fun store(drafts: DraftStore? = null, cache: TranscriptCache? = null): ChatStore {
        val api = api()
        return ChatStore("c1", api, LiveEvents(api, scope), scope, drafts = drafts, cache = cache)
    }

    private fun cache() = TranscriptCache(File(dir, "Transcripts"), "rome", scope)

    private fun kept(vararg ids: String) = ids.map { ChatMessage(it, "c1", "t1", "assistant", "[{\"type\":\"text\",\"content\":\"$it\"}]", "2026-12-17T10:00:00Z") }

    private fun page(vararg ids: String, cursor: String? = "older"): MockResponse {
        val text = """[{\"type\":\"text\",\"content\":\"hi\"}]"""
        return json("""{"messages":[${ids.joinToString(",") { """{"id":"$it","sessionId":"c1","turnId":"t1","role":"assistant","content":"$text","createdAt":"2026-12-17T10:00:00Z"}""" }}],"nextCursor":${JsonPrimitive(cursor)}}""")
    }

    private fun ids(store: ChatStore) = store.state.value.rows.filterIsInstance<Row.AgentText>().map { it.messageId }

    @Test fun keptMessagesShowBeforeTheFirstReadWhichReplacesThem() = runBlocking {
        cache().apply { save("c1", kept("k1", "deleted")) }.close()
        TranscriptCache.settle()
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        answer("/api/chat/sessions/c1/messages", page("k1", "n2"))
        val cache = cache()
        val store = store(cache = cache)
        store.start()
        waitFor { store.state.value.loaded }
        assertEquals(listOf("k1", "deleted"), ids(store))
        assertFalse(store.state.value.hasOlder)
        pageHeld.countDown()
        // The server wins: a kept message it no longer has was deleted; its paging shows.
        waitFor { ids(store) == listOf("k1", "n2") }
        waitFor { store.state.value.hasOlder }
        // What the read brought is kept for next time.
        cache.flush()
        TranscriptCache.settle()
        assertEquals(listOf("k1", "n2"), cache().messages("c1")!!.map { it.id })
        store.stop()
    }

    private fun insert(id: String, text: String = id, rewritten: Boolean? = null) {
        val flag = rewritten?.let { ""","rewritten":$it""" }.orEmpty()
        val data = """{"id":"$id","sessionId":"c1","turnId":"t2","role":"assistant","content":"[{\"type\":\"text\",\"content\":\"$text\"}]","createdAt":"2026-12-17T10:01:00Z"$flag}"""
        socket!!.send("""{"type":"event","topic":"chat.session:c1","event":"message_insert","data":$data}""")
    }

    @Serializable
    private data class Fixture(val initial: List<String>, val steps: List<Step>) {
        @Serializable
        data class Step(val id: String, val rewritten: Boolean? = null, val ids: List<String>, val arrivals: Int)
    }

    @Test fun sharedLiveMessages() = runBlocking {
        val fixture = RomeJson.decodeFromString<Fixture>(File("../../tests/fixtures/chat-messages.json").readText())
        answer(MESSAGES, page(*fixture.initial.toTypedArray()))
        val cache = cache()
        val api = api()
        val live = LiveEvents(api, scope)
        val store = ChatStore("c1", api, live, scope, cache = cache)
        val delivered = AtomicInteger()
        scope.launch {
            store.start()
            // A second subscriber sees each insert after the store, even a rewrite it ignored.
            live.subscribe(LiveTopic.chat("c1")) { if (it is LiveEvent.MessageInsert) delivered.incrementAndGet() }
        }.join()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } && requests.any { it.url.encodedPath == readPath } }
        for ((i, step) in fixture.steps.withIndex()) {
            insert(step.id, "edit $i", step.rewritten)
            waitFor { delivered.get() == i + 1 }
            assertEquals(step.ids, ids(store))
            assertEquals(step.arrivals, store.state.value.arrivals)
            if (step.id in step.ids) {
                val row = store.state.value.rows.filterIsInstance<Row.AgentText>().single { it.messageId == step.id }
                assertEquals("edit $i", row.text)
            }
            if (step.arrivals == 0) assertEquals(1, requests.count { it.url.encodedPath == readPath })
        }
        cache.flush()
        TranscriptCache.settle()
        assertEquals(fixture.steps.last().ids, cache().messages("c1")!!.map { it.id })
        store.stop()
    }

    @Test fun approvingElsewhereUpdatesTheSameCardWithoutANewArrival() = runBlocking {
        fun message(status: String, rewritten: Boolean): String {
            val content = JsonPrimitive("""[{"type":"approval_card","approvalId":"ap","actionName":"mail:send","status":"$status"}]""")
            return """{"id":"card","sessionId":"c1","role":"assistant","content":$content,"createdAt":"2026-12-17T10:00:00Z","rewritten":$rewritten}"""
        }
        answer(MESSAGES, json("""{"messages":[${message("pending", false)}]}"""))
        val store = store()
        fun card() = store.state.value.rows.filterIsInstance<Row.Approval>().single()
        store.start()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } }
        val key = card().key
        assertNull(card().part.status)
        for ((wire, expected) in listOf("executing" to ApprovalStatus.Running, "executed" to ApprovalStatus.Executed)) {
            socket!!.send("""{"type":"event","topic":"chat.session:c1","event":"message_insert","data":${message(wire, true)}}""")
            waitFor { card().part.status == expected }
            assertEquals(key, card().key)
            assertEquals(0, store.state.value.arrivals)
        }
        store.stop()
    }

    @Test fun aSuggestionHoldsUntilTheServerOrASendEndsIt() = runBlocking {
        answer(MESSAGES, page("a"))
        val api = api()
        val live = LiveEvents(api, scope)
        val store = ChatStore("c1", api, live, scope)
        store.start()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } }
        fun suggest(text: String?) = socket!!.send(
            """{"type":"event","topic":"chat.session:c1","event":"prompt_suggestion","data":{"sessionId":"c1","text":${JsonPrimitive(text)}}}""",
        )
        suggest("run the tests")
        waitFor { store.state.value.suggestion == "run the tests" }
        // The server sends it once per connection: a later listener gets the one that holds.
        val late = CopyOnWriteArrayList<LiveEvent>()
        live.subscribe(LiveTopic.chat("c1")) { late += it }
        assertEquals(listOf<LiveEvent>(LiveEvent.PromptSuggestion("c1", "run the tests")), late.toList())
        suggest(null)
        waitFor { store.state.value.suggestion == null }
        suggest("again")
        waitFor { store.state.value.suggestion == "again" }
        store.send("something else")
        assertNull(store.state.value.suggestion)
        store.stop()
    }

    @Test fun aSuggestionWaitsForTheNewestPageAndOneThatComesTooLateIsNotKept() = runBlocking {
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        answer(MESSAGES, page("a"))
        val live = LiveEvents(api(), scope)
        val store = ChatStore("c1", api(), live, scope)
        store.start()
        waitFor { subscribed.any { it.contains("chat.session:c1") } }
        val heard = CopyOnWriteArrayList<LiveEvent>()
        val token = live.subscribe(LiveTopic.chat("c1")) { heard += it }
        // A second topic keeps the socket's order visible once the first has no listener.
        val other = CopyOnWriteArrayList<LiveEvent>()
        live.subscribe("other") { other += it }
        fun suggest(topic: String) = socket!!.send(
            """{"type":"event","topic":"$topic","event":"prompt_suggestion","data":{"sessionId":"c1","text":"run the tests"}}""",
        )
        suggest("chat.session:c1")
        waitFor { heard.isNotEmpty() }
        // A card that waits may be on the page still being read.
        assertNull(store.state.value.suggestion)
        pageHeld.countDown()
        waitFor { store.state.value.suggestion == "run the tests" }

        live.unsubscribe(token)
        store.stop()
        suggest("chat.session:c1")
        suggest("other")
        waitFor { other.isNotEmpty() }
        heard.clear()
        live.subscribe(LiveTopic.chat("c1")) { heard += it }
        assertTrue(heard.isEmpty())
    }

    @Test fun aReadFromBeforeAReconnectOffersNoSuggestion() = runBlocking {
        val before = CountDownLatch(1)
        holdPage = before
        answer(MESSAGES, page("a"), page("a", "b"))
        val live = LiveEvents(api(), scope)
        val store = ChatStore("c1", api(), live, scope)
        store.start()
        waitFor { requests.any { it.url.encodedPath == MESSAGES } && subscribed.any { it.contains("chat.session:c1") } }
        val dropped = socket!!
        subscribed.clear()
        live.pause()
        dropped.close(1000, null)
        live.resume()
        waitFor { subscribed.any { it.contains("chat.session:c1") } }
        val heard = CopyOnWriteArrayList<LiveEvent>()
        live.subscribe(LiveTopic.chat("c1")) { heard += it }
        socket!!.send("""{"type":"subscribed","topic":"chat.session:c1"}""")
        socket!!.send("""{"type":"event","topic":"chat.session:c1","event":"prompt_suggestion","data":{"sessionId":"c1","text":"run the tests"}}""")
        waitFor { heard.size == 2 }
        val after = CountDownLatch(1)
        holdPage = after
        before.countDown()
        waitFor { ids(store) == listOf("a") }
        assertNull(store.state.value.suggestion)
        after.countDown()
        waitFor { store.state.value.suggestion == "run the tests" }
        assertEquals(listOf("a", "b"), ids(store))
        store.stop()
    }

    @Test fun anEditKeepsTheReplyChainInTheCachedChat() = runBlocking {
        answer(MESSAGES, json("""{"messages":[
            {"id":"reply","sessionId":"c1","role":"assistant","content":"[]","createdAt":"2026-12-17T10:00:00Z","chatThreadId":"root"}
        ]}"""))
        val cache = cache()
        val store = store(cache = cache)
        store.start()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } }
        insert("reply", "updated", rewritten = true)
        waitFor { store.state.value.rows.any { it is Row.AgentText && it.text == "updated" } }
        cache.flush()
        TranscriptCache.settle()
        val reply = cache().messages("c1")!!.single()
        assertTrue(reply.content.contains("updated"))
        assertEquals("root", reply.chatThreadId)
        store.stop()
    }

    @Test fun aRewriteCanReachOnlyTheReplyChain() = runBlocking {
        answer(MESSAGES, page("anchor"))
        answer("$MESSAGES/anchor/thread", json("""{"messages":[
            {"id":"older","sessionId":"c1","role":"assistant","content":"[]","createdAt":"2026-12-17T10:00:00Z","chatThreadId":"anchor"}
        ],"hasOlder":false,"hasNewer":false}"""))
        val store = store()
        store.start()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } }
        store.openThread("anchor", "anchor:0", "anchor")
        insert("older", "edited", rewritten = true)
        waitFor { store.state.value.thread?.rows?.any { it is Row.AgentText && it.text == "edited" } == true }
        assertEquals(listOf("anchor"), ids(store))
        assertEquals(0, store.state.value.arrivals)
        store.stop()
    }

    @Test fun refreshInvalidatesAnOlderPage() = stalePage(jump = false)

    @Test fun jumpingToAQuoteInvalidatesAnOlderPage() = stalePage(jump = true)

    @Test fun aNetworkErrorDoesNotRestartPaging() = runBlocking {
        answer(MESSAGES, page("a"), json("{}", 503))
        val store = store()
        store.start()
        waitFor { store.state.value.hasOlder }
        store.loadOlder()
        waitFor { !store.state.value.loadingOlder }
        assertTrue(store.state.value.hasOlder)
        assertEquals(0, store.state.value.olderPageResets)
        store.stop()
    }

    private fun stalePage(jump: Boolean) = runBlocking {
        val release = CountDownLatch(1)
        holdOlder = release
        val latest = if (jump) listOf("b", "a") else listOf("b", "c")
        answer(MESSAGES, page("a"), page("stale"), page(*latest.toTypedArray(), cursor = "fresh"), page("earlier", cursor = null))
        val store = store()
        store.start()
        waitFor { store.state.value.hasOlder }
        store.loadOlder()
        try {
            assertTrue(olderStarted.await(5, TimeUnit.SECONDS))
            if (jump) assertTrue(store.reveal("b")) else store.refresh()
            waitFor { ids(store) == latest }
            // The user reaches the top of the new history before the old page returns.
            store.loadOlder()
            assertTrue(store.state.value.loadingOlder)
            scope.launch {
                store.state.first { it.olderPageResets > 0 && it.hasOlder }
                store.loadOlder()
            }
        } finally {
            release.countDown()
        }
        waitFor { !store.state.value.hasOlder }
        assertEquals(1, store.state.value.olderPageResets)
        assertEquals(listOf("older", "fresh"), requests.filter { it.url.encodedPath == MESSAGES }.mapNotNull { it.url.queryParameter("before") })
        assertEquals(listOf("earlier") + latest, ids(store))
        assertFalse(store.state.value.hasOlder)
        store.stop()
    }

    @Test fun aLiveReplyWhileTheFirstReadIsOutStaysWhenAnOlderPageLands() = runBlocking {
        cache().apply { save("c1", kept("k1", "deleted")) }.close()
        TranscriptCache.settle()
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        // The server read its page before the reply came.
        answer("/api/chat/sessions/c1/messages", page("k1"))
        val cache = cache()
        val store = store(cache = cache)
        store.start()
        waitFor { store.state.value.loaded && subscribed.any { it.contains("chat.session:c1") } }
        insert("live")
        waitFor { ids(store) == listOf("k1", "deleted", "live") }
        pageHeld.countDown()
        waitFor { ids(store) == listOf("k1", "live") }
        cache.flush()
        TranscriptCache.settle()
        assertEquals(listOf("k1", "live"), cache().messages("c1")!!.map { it.id })
        store.stop()
    }

    @Test fun keptRowsShowTheChatButOnlyTheServersPageChecksTheUnsentDrafts() = runBlocking {
        cache().apply { save("c1", kept("k1")) }.close()
        TranscriptCache.settle()
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        answer("/api/chat/sessions/c1/messages", page("k1"))
        val store = store(cache = cache())
        store.start()
        waitFor { store.state.value.loaded }
        assertFalse(store.state.value.readOnce)
        pageHeld.countDown()
        waitFor { store.state.value.readOnce }
        store.stop()
    }

    @Test fun aLiveReplyBeforeTheKeptCopyJoinsIt() = runBlocking {
        cache().apply { save("c1", kept("k1")) }.close()
        TranscriptCache.settle()
        answer("/api/chat/sessions/c1/messages", *Array(5) { json("{}", 503) })
        val disk = TranscriptCache.holdDisk()
        val cache = cache()
        val store = store(cache = cache)
        store.start()
        waitFor { subscribed.any { it.contains("chat.session:c1") } }
        insert("live")
        waitFor { requests.any { it.url.encodedPath == "/api/chat/sessions/c1/messages" } }
        delay(200)
        disk.countDown()
        store.cachedShown()
        assertEquals(listOf("k1", "live"), ids(store))
        assertTrue(store.state.value.loaded)
        cache.flush()
        TranscriptCache.settle()
        assertEquals(listOf("k1", "live"), cache().messages("c1")!!.map { it.id })
        store.stop()
    }

    @Test fun aStoreThatLeftTheScreenKeepsNothingOverTheOneThatReplacedIt() = runBlocking {
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        // A held read takes its answer once let go: the second store's read takes the first one.
        answer("/api/chat/sessions/c1/messages", page("new"), page("old"))
        val cache = cache()
        val first = store(cache = cache)
        first.start()
        waitFor { requests.count { it.url.encodedPath == "/api/chat/sessions/c1/messages" } == 1 }
        first.stop()
        holdPage = null
        val second = store(cache = cache)
        second.start()
        // The second read answers first, then the first store's.
        waitFor { requests.count { it.url.encodedPath == "/api/chat/sessions/c1/messages" } == 2 }
        pageHeld.countDown()
        waitFor { ids(second) == listOf("new") }
        delay(300)
        cache.flush()
        TranscriptCache.settle()
        assertEquals(listOf("new"), cache().messages("c1")!!.map { it.id })
        second.stop()
    }

    @Test fun aChatTheServerNoLongerHasLosesItsKeptCopy() = runBlocking {
        cache().apply { save("c1", kept("k1")) }.close()
        TranscriptCache.settle()
        answer("/api/chat/sessions/c1/messages", json("""{"error":"Session not found"}""", 404))
        val store = store(cache = cache())
        store.start()
        // Gone for good: the bar shows at once, and the read is not tried again.
        waitFor { store.state.value.loadError == LoadError.Failed }
        assertTrue(ids(store).isEmpty())
        TranscriptCache.settle()
        assertEquals(null, cache().messages("c1"))
        store.stop()
    }

    @Test fun aCoverLiftedBeforeTheNewestPageMarksNothingReadUntilItComes() = runBlocking {
        cache().apply { save("c1", kept("k1")) }.close()
        TranscriptCache.settle()
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        val store = store(cache = cache())
        val seen = MutableStateFlow(false)
        store.start(visibility = seen)
        waitFor { store.state.value.loaded }
        // The cover lifts: the read mark is read; the newest page is not in yet, so nothing is read.
        seen.value = true
        waitFor { requests.any { it.url.encodedPath == "/api/chat/sessions/c1" } }
        delay(300)
        assertFalse(requests.any { it.url.encodedPath == "/api/chat/sessions/c1/read" })
        pageHeld.countDown()
        waitFor { requests.any { it.url.encodedPath == "/api/chat/sessions/c1/read" } }
        store.stop()
    }

    @Test fun aReadThatLandsBeforeTheKeptCopyWins() = runBlocking {
        cache().apply { save("c1", kept("old")) }.close()
        TranscriptCache.settle()
        answer("/api/chat/sessions/c1/messages", page("new"))
        val disk = TranscriptCache.holdDisk()
        val store = store(cache = cache())
        store.start()
        waitFor { ids(store) == listOf("new") }
        disk.countDown()
        store.cachedShown()
        assertEquals(listOf("new"), ids(store))
        store.stop()
    }

    @Test fun aFailedReadKeepsTheKeptMessagesUnderItsBar() = runBlocking {
        cache().apply { save("c1", kept("k1")) }.close()
        TranscriptCache.settle()
        answer(MESSAGES, *Array(5) { json("{}", 503) })
        val store = store(cache = cache())
        store.autoRetryFirst = 50
        store.start()
        waitFor { store.state.value.loadError == LoadError.Failed }
        assertTrue(store.state.value.loaded)
        assertEquals(listOf("k1"), ids(store))
        store.stop()
    }

    // The load bar (iOS `readFailed`, `retryLoad`).

    private fun reads() = requests.count { it.url.encodedPath == MESSAGES }

    // The mock server answers on its own thread. Keep calls and timers on one scheduler
    // so runCurrent finishes each response before the test advances the retry clock.
    private fun TestScope.retryStore(): ChatStore {
        val api = InstanceApi(session(), callDispatcher = StandardTestDispatcher(testScheduler))
        val live = LiveEvents(api, this).apply { pause() }
        return ChatStore("c1", api, live, this)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun onlyTheSecondFailedReadInARowShowsItsBarAndTheReadIsTriedAgainUntilItWorks() = runTest {
        answer(MESSAGES, json("{}", 503), json("{}", 503))
        val store = retryStore()
        store.start()
        runCurrent()
        assertNull(store.state.value.loadError)
        assertFalse(store.state.value.loaded)
        advanceTimeBy(1_000)
        // advanceTimeBy leaves work at the deadline queued until runCurrent.
        assertEquals(1, reads())
        runCurrent()
        assertEquals(2, reads())
        assertEquals(LoadBar.Failed(busy = false), LoadBar.of(store.state.value))
        advanceTimeBy(2_000)
        assertEquals(2, reads())
        runCurrent()
        assertEquals(3, reads())
        assertTrue(store.state.value.loaded)
        assertNull(store.state.value.loadError)
        store.stop()
    }

    @Test fun withNoNetworkTheBarSaysSo() = runBlocking {
        Connectivity.offline = { true }
        // Nothing listens there: the read fails before any answer, as with no network.
        val api = InstanceApi(InstanceSession("http://127.0.0.1:1", "tok", renew = { null }))
        val store = ChatStore("c1", api, LiveEvents(api, scope), scope)
        store.autoRetryFirst = 50
        store.start()
        waitFor { store.state.value.loadError == LoadError.Offline }
        assertEquals(LoadBar.Offline, LoadBar.of(store.state.value))
        // The network is back but the Rome does not answer: the bar says that now.
        Connectivity.offline = { false }
        waitFor { store.state.value.loadError == LoadError.Failed }
        store.stop()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun aLostSessionShowsAtOnceAndIsNotTriedAgain() = runTest {
        answer(MESSAGES, json("{}", 401))
        val store = retryStore()
        store.start()
        runCurrent()
        assertEquals(LoadError.Failed, store.state.value.loadError)
        advanceUntilIdle()
        assertEquals(1, reads())
        store.stop()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun aLostSessionDuringABackoffCancelsTheWaitingTry() = runTest {
        answer(MESSAGES, json("{}", 503), json("{}", 401))
        val store = retryStore()
        store.start()
        runCurrent()
        advanceTimeBy(store.autoRetryFirst / 2)
        assertEquals(1, reads())
        assertNull(store.state.value.loadError)

        store.refresh()
        runCurrent()
        assertEquals(2, reads())
        assertEquals(LoadError.Failed, store.state.value.loadError)
        advanceUntilIdle()
        assertEquals(2, reads())
        store.stop()
    }

    private val readPath = "/api/chat/sessions/c1/read"

    @Test fun aRetryThatLandsAfterTheChatLeftMarksNothingRead() = runBlocking {
        answer(MESSAGES, json("{}", 503))
        val store = store()
        val seen = MutableStateFlow(true)
        store.autoRetryFirst = 600
        store.start(visibility = seen)
        waitFor { reads() == 1 }
        // The automatic try's answer waits until the chat has left the screen.
        val held = CountDownLatch(1)
        holdPage = held
        waitFor { reads() == 2 }
        seen.value = false
        held.countDown()
        waitFor { store.state.value.loaded }
        delay(300)
        assertFalse(requests.any { it.url.encodedPath == readPath })
        store.stop()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun aChatOutOfViewFromTheStartTriesNothingAgainUntilItIsSeen() = runTest {
        answer(MESSAGES, json("{}", 503), json("{}", 503))
        val store = retryStore()
        val seen = MutableStateFlow(false)
        store.start(visibility = seen)
        advanceUntilIdle()
        assertEquals(1, reads())
        seen.value = true
        runCurrent()
        assertEquals(2, reads())
        advanceUntilIdle()
        assertEquals(3, reads())
        assertTrue(store.state.value.loaded)
        assertTrue(requests.any { it.url.encodedPath == readPath })
        store.stop()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun offScreenNothingIsTriedAgainAndComingBackReadsAtOnce() = runTest {
        answer(MESSAGES, json("{}", 503), json("{}", 503))
        val store = retryStore()
        val seen = MutableStateFlow(true)
        store.start(visibility = seen)
        advanceTimeBy(store.autoRetryFirst)
        runCurrent()
        assertEquals(LoadError.Failed, store.state.value.loadError)
        seen.value = false
        advanceUntilIdle()
        assertEquals(2, reads())
        seen.value = true
        runCurrent()
        assertEquals(3, reads())
        assertTrue(store.state.value.loaded)
        assertNull(store.state.value.loadError)
        store.stop()
    }

    @Test fun aChatLeftWhileRetrySpinsReadsAndTriesAgainWhenSeenAgain() = runBlocking {
        answer(MESSAGES, *Array(8) { json("{}", 503) })
        val store = store()
        val seen = MutableStateFlow(true)
        store.autoRetryFirst = 300
        store.retryHold = 2_000
        store.start(visibility = seen)
        waitFor { store.state.value.loadError == LoadError.Failed }
        seen.value = false
        val before = reads()
        // Retry, then away while its spinner still shows: its read fails out of view, and nothing waits.
        store.retryLoad()
        waitFor { reads() == before + 1 }
        delay(200)
        assertTrue(store.state.value.retrying)
        seen.value = true
        // Seen again: it reads at once, and a failure waits for its automatic try.
        waitFor { reads() >= before + 2 }
        waitFor { reads() >= before + 3 }
        store.stop()
    }

    @Test fun retrySpinsAtLeastItsHoldAndAFailureShakesTheBar() = runBlocking {
        answer(MESSAGES, *Array(3) { json("{}", 503) })
        val store = store()
        val seen = MutableStateFlow(true)
        store.autoRetryFirst = 300
        store.retryHold = 300
        store.start(visibility = seen)
        waitFor { store.state.value.loadError == LoadError.Failed }
        // Out of view: only Retry reads from here on.
        seen.value = false
        delay(100)
        assertEquals(2, reads())
        val rows = store.state.value.rows
        val started = System.currentTimeMillis()
        store.retryLoad()
        assertSame(rows, store.state.value.rows)
        assertEquals(LoadBar.Failed(busy = true), LoadBar.of(store.state.value))
        waitFor { !store.state.value.retrying }
        assertTrue(System.currentTimeMillis() - started >= 300)
        assertEquals(1, store.state.value.retryFailures)
        assertSame(rows, store.state.value.rows)
        assertEquals(LoadBar.Failed(busy = false), LoadBar.of(store.state.value))
        // The next Retry works: the bar goes once its spinner has shown.
        store.retryLoad()
        waitFor { !store.state.value.retrying }
        assertNull(LoadBar.of(store.state.value))
        assertEquals(1, store.state.value.retryFailures)
        store.stop()
    }

    private fun drafts() = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun sends() = requests.filter { it.method == "POST" && it.url.encodedPath == "/api/chat/sessions/c1/turns" }

    private fun inputIdOf(send: RecordedRequest): String =
        Regex("inputId\"[\\s\\S]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})").find(send.body!!.utf8())!!.groupValues[1]

    private val routineCard: RoutineDraftPart = RoutineDraftPart.of(
        cc.romeos.mobile.net.RomeJson.parseToJsonElement(
            """{"type":"routine_draft_card","toolUseId":"tu1","routineKey":"chat-routine:1","draft":{"name":"Daily","watchLabel":"Every day","thenSummary":"Say hi","trigger":{"type":"schedule"},"actionName":"concierge:run_prompt","args":{}}}""",
        ) as JsonObject,
    )!!

    @Test fun turnItOnMakesTheRoutineInThisChatAndShowsItOn() = runBlocking {
        answer("/api/routines", json("[]"), json("""{"id":"r1","name":"Daily","key":"chat-routine:1","enabled":true}""", code = 201))
        val store = store()
        store.loadRoutines()
        assertEquals(RoutineStatus.NotOn, store.routineCards.value.status(routineCard))
        store.turnOn(routineCard)
        val made = requests.single { it.method == "POST" && it.url.encodedPath == "/api/routines" }
        val body = cc.romeos.mobile.net.RomeJson.parseToJsonElement(made.body!!.utf8()) as JsonObject
        assertEquals(JsonPrimitive("c1"), body["chatId"])
        assertEquals(JsonPrimitive("chat-routine:1"), body["key"])
        assertEquals(RoutineStatus.On("r1"), store.routineCards.value.status(routineCard))
        assertTrue(store.routineCards.value.turningOn.isEmpty())
        // Read a moment ago: a second card shares that read.
        store.loadRoutines()
        assertEquals(1, requests.count { it.method == "GET" && it.url.encodedPath == "/api/routines" })
    }

    @Test fun aRoutineMadeElsewhereIsReadBackAndAFailureSaysWhy() = runBlocking {
        answer(
            "/api/routines",
            json("[]"),
            json("""{"error":"A routine with this key already exists","id":"r9"}""", code = 409),
            json("""[{"id":"r9","key":"chat-routine:1","enabled":false}]"""),
        )
        val store = store()
        store.loadRoutines()
        store.turnOn(routineCard)
        // Made by another press and paused there: shown as it is, not as on.
        assertEquals(RoutineStatus.Paused("r9"), store.routineCards.value.status(routineCard))
        assertNull(store.routineCards.value.failures["tu1"])

        answer("/api/routines", json("[]"), json("""{"error":"Unknown action"}""", code = 400))
        val other = store()
        other.loadRoutines()
        other.turnOn(routineCard)
        assertEquals(TurnOnFailure.Said("Unknown action"), other.routineCards.value.failures["tu1"])
        assertEquals(RoutineStatus.NotOn, other.routineCards.value.status(routineCard))
    }

    @Test fun aReportOpensOnTheReplyAndGoesAsFeedback() = runBlocking {
        val store = store()
        store.beginReport("m1", "The reply.")
        val target = store.reporting.value!!
        assertEquals(ReportTarget("c1", "m1", "The reply."), target)
        answer("/api/feedback", json("""{"ok":true}""", 201))
        store.sendReport(target, "Wrong")
        val sent = requests.first { it.url.encodedPath == "/api/feedback" }
        val body = sent.body!!.utf8()
        assertTrue(body.contains("Reported reply (Android)\\nReason: Wrong\\nChat: c1\\nMessage: m1"))
        assertTrue(body.contains(""""kind":"report","chatId":"c1","messageId":"m1","app":"android""""))
        store.endReport()
        assertNull(store.reporting.value)
    }

    @Test fun aRefusedReportThrows() = runBlocking {
        answer("/api/feedback", json("""{"error":"pantheon_unconfigured"}""", 503))
        val store = store()
        store.beginReport("m1", "The reply.")
        val failed = runCatching { store.sendReport(store.reporting.value!!, "") }
        assertTrue(failed.isFailure)
    }

    @Test fun everyPressGoesToCoreByTheCardsMessage() = runBlocking {
        answer("/api/chat/widgets/m1/events", json("""{"answered":true}"""))
        val reply = store().cardEvent("m1", "meals/42/eaten", JsonObject(mapOf("n" to JsonPrimitive(1))))
        assertTrue(reply.answered)
        val press = requests.first { it.method == "POST" }
        assertEquals("/api/chat/widgets/m1/events", press.url.encodedPath)
        assertEquals("""{"name":"meals/42/eaten","context":{"n":1}}""", press.body!!.utf8())
        assertTrue(requests.none { it.url.encodedPath.startsWith("/api/apps/") })
    }

    @Test fun aLinkLeavesTheCardOpenAndARefusalSaysWhy() = runBlocking {
        answer("/api/chat/widgets/m1/events", json("""{"open":"https://romeos.cc/connect"}"""), json("""{"error":"No location was sent."}""", 400))
        val link = store().cardEvent("m1", "connect", null)
        assertEquals(CardReply(ok = true, answered = false, open = "https://romeos.cc/connect"), link)
        val refused = store().cardEvent("m1", "share", null)
        assertEquals(CardReply(ok = false, error = "No location was sent."), refused)
    }

    @Test fun aCardAnsweredElsewhereIsDone() = runBlocking {
        answer("/api/chat/widgets/m1/events", json("""{"error":"This card was already answered"}""", 400))
        assertTrue(store().cardEvent("m1", "send", null).answered)
    }

    @Test fun aFailedStopSaysSoAndLetsStopGoAgain() {
        val running = """[{"turnId":"t1","status":"running"}]"""
        answer(MESSAGES, page("first"))
        answer("/api/chat/sessions/c1/turns", json(running), json(running))
        answer("/api/chat/turns/t1/interrupt", json("{}", 500))
        val store = store()
        store.refresh()
        waitFor { store.state.value.running }
        val rows = store.state.value.rows
        val gate = CountDownLatch(1)
        holdNextSend = gate
        try {
            store.stopTurn()
            assertTrue(store.state.value.stopping)
            assertSame(rows, store.state.value.rows)
        } finally {
            gate.countDown()
        }
        waitFor { store.state.value.notice == ChatNotice.StopFailed }
        assertFalse(store.state.value.stopping)
        assertSame(rows, store.state.value.rows)
    }

    @Test fun recreationDuringTheFirstPickKeepsTheReplyUntilSend() = runBlocking {
        val drafts = drafts()
        val store = store(drafts)
        val composer = store.composer
        composer.open()
        waitFor { composer.ready }
        composer.replyTo = Quote("original-id", "agent", null, "Where?")
        val gate = CompletableDeferred<Unit>()
        val job = composer.pick(listOf("photo.jpg"), photos = true) {
            gate.await()
            Picked.Ok(PickedFile(dir.upload(it, "image/jpeg", byteArrayOf(1)), ""))
        }!!
        repeat(3) { store.composer.open() }
        assertTrue(store.composer.files.preparing)
        assertFalse(store.composer.send())
        gate.complete(Unit)
        job.join()
        assertTrue(store.composer.send())
        waitFor { sends().isNotEmpty() }
        val body = sends().single().body!!.utf8()
        assertTrue(body.contains("name=\"replyToMessageId\""))
        assertTrue(body.contains("original-id"))
        assertEquals(1, body.lines().count { it.contains("filename=\"photo.jpg\"") })
        assertTrue(store.composer.draft.isEmpty)
        assertNull(store.composer.replyTo)
        store.stop()
    }

    @Test fun recreationKeepsTextAndFinishedPicksWhileClosingCancelsOnlyTheRemainingRead() = runBlocking {
        val drafts = drafts()
        val store = store(drafts)
        val composer = store.composer
        composer.open()
        waitFor { composer.ready }
        composer.text = "look"
        composer.replyTo = Quote("original-id", "agent", null, "Where?")
        val readingSecond = CompletableDeferred<Unit>()
        val job = composer.pick(listOf("first.txt", "second.txt"), photos = false) {
            if (it == "second.txt") {
                readingSecond.complete(Unit)
                kotlinx.coroutines.awaitCancellation()
            }
            Picked.Ok(PickedFile(dir.upload(it, "text/plain", byteArrayOf(1)), ""))
        }!!
        withTimeout(5_000) { readingSecond.await() }
        repeat(3) { store.composer.open() }
        val current = store.composer.draft
        assertEquals("look", current.text)
        assertEquals("original-id", current.replyTo?.messageId)
        assertEquals(listOf("first.txt"), current.files.map { it.file.name })
        store.stop()
        job.join()
        assertTrue(job.isCancelled)
        val reopened = drafts.open("c1")!!
        assertEquals(current.text, reopened.text)
        assertEquals(current.replyTo, reopened.replyTo)
        assertEquals(listOf("first.txt"), reopened.files.map { it.file.name })
    }

    @Test fun aFailedSendLeavesAnExistingTurnRunning() {
        answer("/api/chat/sessions/c1/turns", json("""[{"turnId":"t1","status":"running"}]"""), json("{}", 503))
        val store = store()
        store.refresh()
        waitFor { store.state.value.running }
        store.send("one more")
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        assertTrue(store.state.value.running)
    }

    @Test fun aLateFailureOnlyChangesItsOwnBubble() {
        val gate = CountDownLatch(1)
        holdNextSend = gate
        answer("/api/chat/sessions/c1/turns", json("{}", 503))
        val store = store()
        fun states() = store.state.value.rows.filterIsInstance<Row.UserText>().map { it.state }
        try {
            store.send("first")
            waitFor { holdNextSend == null }
            store.send("second")
            waitFor { states() == listOf(SendState.Sending, SendState.Sent) }
        } finally {
            gate.countDown()
        }
        waitFor { states() == listOf(SendState.Failed, SendState.Sent) }
    }

    @Test fun anAcceptedSendLooksSentEvenIfReadingItBackFails() {
        answer(MESSAGES, json("{}", 503))
        val store = store()
        store.send("hello")
        waitFor { requests.any { it.url.encodedPath == MESSAGES } }
        val bubble = store.state.value.rows.filterIsInstance<Row.UserText>().single()
        assertEquals(SendState.Sent, bubble.state)
        assertFalse(store.state.value.running)
    }

    @Test fun closingAfterAFailedSaveKeepsTheOnlyCameraCopyUntilStorageRecovers() = runBlocking {
        val drafts = drafts()
        val chat = store(drafts)
        val editor = chat.composer
        editor.open()
        waitFor { editor.ready }
        val live = File(dir, "Drafts/rome/c1/live")
        live.parentFile!!.mkdirs()
        live.writeText("blocked")
        val file = drafts.workingFile()!!.apply { writeText("only copy") }
        val photo = PickedFile(OutgoingFile("shot.jpg", "image/jpeg", file), "file://$file")
        editor.files.picked = listOf(photo)
        editor.text = "photo"
        chat.stop()
        drafts.flush()
        assertTrue(file.isFile)
        drafts.close()
        assertTrue(live.delete())
        val next = drafts()
        val restored = next.live("c1")!!
        assertEquals("photo", restored.text)
        assertEquals("only copy", restored.files.single().file.content.readText())
        next.flush()
        assertTrue(File(live, "draft.json").isFile)
        assertFalse(file.exists())
    }

    @Test fun whatAnotherAppSharedWaitsForTheDraftAndGoesAfterIt() = runBlocking {
        val drafts = drafts()
        drafts.save("c1", Draft("look", listOf(PickedFile(dir.upload("kept.pdf", "application/pdf", byteArrayOf(1)), ""))))
        drafts.flush()
        val composer = store(drafts).composer
        val read: suspend (String, Boolean) -> Picked = { name, photo ->
            Picked.Ok(PickedFile(dir.upload(name, if (photo) "image/jpeg" else "application/pdf", byteArrayOf(2)), ""))
        }
        // The chat just opened: its draft is not read yet.
        assertFalse(composer.canEdit)
        composer.receive("https://example.com", photos = (1..5).map { "$it.jpg" }, files = listOf("new.pdf"), read = read)
        assertTrue(composer.draft.isEmpty)
        composer.open()
        waitFor { composer.ready && !composer.files.preparing && composer.draft.files.size == 6 }
        assertEquals("look\nhttps://example.com", composer.text)
        // Photos keep their own limit, so the fifth stays out.
        assertEquals(setOf("kept.pdf", "new.pdf", "1.jpg", "2.jpg", "3.jpg", "4.jpg"), composer.draft.files.map { it.file.name }.toSet())
        assertTrue(sends().isEmpty())
    }

    @Test fun aRestoredDraftIsReadOnceEvenAcrossMultipleRecreations() = runBlocking {
        val drafts = drafts()
        val file = PickedFile(dir.upload("photo.jpg", "image/jpeg", byteArrayOf(1)), "")
        val quote = Quote("original-id", "agent", null, "Where?")
        drafts.save("c1", Draft("look", listOf(file), quote))
        drafts.flush()
        val chat = store(drafts)
        chat.composer.open()
        waitFor { chat.composer.ready }
        val restored = chat.composer.draft
        assertEquals(quote, restored.replyTo)
        assertEquals("look", restored.text)
        assertEquals(1, restored.files.size)
        chat.composer.text = "edited"
        repeat(3) { chat.composer.open() }
        drafts.flush()
        assertEquals(restored.copy(text = "edited"), chat.composer.draft)
        assertEquals(1, File(dir, "shown").walk().count { it.isFile })
        chat.stop()
    }

    @Test fun aMissingAttachmentCanBeSetAsideWithoutLosingTheDraftOrBlockingSend() = runBlocking {
        val drafts = drafts()
        val file = PickedFile(dir.upload("photo.jpg", "image/jpeg", byteArrayOf(1)), "")
        drafts.save("c1", Draft("keep me", listOf(file)))
        drafts.flush()
        val folder = File(dir, "Drafts/rome/c1")
        assertTrue(File(folder, "live/" + file.id).delete())
        val first = store(drafts)
        first.composer.open()
        waitFor { first.composer.failed }
        assertFalse(first.composer.canEdit)
        first.composer.text = "dictated words"
        assertTrue(first.composer.text.isEmpty())
        assertNull(first.composer.pick(listOf("a.jpg"), photos = true) { error("must not read") })
        assertFalse(first.composer.send())
        first.stop()
        drafts.flush()
        assertTrue(File(folder, "live/draft.json").readText().contains("keep me"))

        val chat = store(drafts)
        val composer = chat.composer
        composer.open()
        waitFor { composer.failed }
        composer.retry()
        waitFor { composer.failed }
        assertFalse(composer.canEdit)
        composer.retry(setAside = true)
        waitFor { composer.ready }
        assertTrue(composer.canEdit)
        composer.text = "new message"
        assertTrue(composer.send())
        waitFor { sends().isNotEmpty() }
        assertTrue(sends().single().body!!.utf8().contains("new message"))
        drafts.flush()
        assertTrue(folder.walk().any { it.name == "draft.json" && it.readText().contains("keep me") })
        assertNull(drafts.live("c1"))
        chat.stop()
    }

    @Test fun delayedDictationCannotReplaceAnInterruptedSendRecoveredAfterTheFirstPage() = runBlocking {
        val drafts = drafts()
        drafts.sending("c1", "one", "recover me", emptyList(), null, fromComposer = true)
        drafts.release("one")
        drafts.save("c1", Draft("editing", emptyList()))
        drafts.flush()
        val page = CountDownLatch(1)
        holdPage = page
        val chat = store(drafts)
        chat.start()
        val composer = chat.composer
        composer.open()
        try {
            waitFor { composer.ready && composer.text == "editing" }
            val write = composer.dictationWriter()
            assertTrue(write("first"))
            assertTrue(write("first words"))
            page.countDown()
            waitFor { composer.text.contains("recover me") }
            assertFalse(write("late transcript"))
            assertEquals("editing first words\n\nrecover me", composer.text)
        } finally {
            page.countDown()
            chat.stop()
        }
        assertEquals("editing first words\n\nrecover me", drafts.open("c1")!!.text)
    }

    @Test fun wordsAreNotSentWithAnInterruptedSendThatComesBackAfterTheLastOfThem() = runBlocking {
        val drafts = drafts()
        val file = PickedFile(dir.upload("photo.jpg", "image/jpeg", byteArrayOf(1)), "")
        // Files alone: the field's text does not show that they came back.
        drafts.sending("c1", "one", "", listOf(file), null, fromComposer = true)
        drafts.release("one")
        drafts.flush()
        val page = CountDownLatch(1)
        holdPage = page
        val chat = store(drafts)
        chat.start()
        val composer = chat.composer
        composer.open()
        try {
            waitFor { composer.ready }
            val unmixed = composer.unmixed()
            assertTrue(composer.dictationWriter()("the last words"))
            assertTrue(unmixed())
            page.countDown()
            waitFor { composer.files.picked.isNotEmpty() }
            assertFalse(unmixed())
            assertTrue("listening that starts now sends them all", composer.unmixed()())
            assertEquals("the last words", composer.text)
        } finally {
            page.countDown()
            chat.stop()
        }
    }

    @Test fun settingAsideOneBrokenSendKeepsTheLiveDraftAndTheOtherSend() = runBlocking {
        val drafts = drafts()
        drafts.sending("c1", "one", "one", emptyList(), null, fromComposer = true)
        drafts.sending("c1", "two", "two", emptyList(), null, fromComposer = true)
        drafts.release("one")
        drafts.release("two")
        drafts.save("c1", Draft("editing", emptyList()))
        drafts.flush()
        File(dir, "Drafts/rome/c1/sending-one/draft.json").writeText("broken")
        val chat = store(drafts)
        chat.start()
        val composer = chat.composer
        composer.open()
        waitFor { composer.failed }
        assertTrue(composer.canEdit)
        assertEquals("editing", composer.text)
        composer.retry(setAside = true)
        waitFor { composer.ready }
        assertEquals("editing\n\ntwo", composer.text)
        chat.stop()
        assertEquals("editing\n\ntwo", drafts.open("c1")!!.text)
    }

    @Test fun retryingTheLiveDraftReenablesEditsAndPicks() = runBlocking {
        val drafts = drafts()
        val file = PickedFile(dir.upload("a.jpg", "image/jpeg", byteArrayOf(7)), "")
        drafts.save("c1", Draft("saved", listOf(file)))
        drafts.flush()
        val missing = File(dir, "Drafts/rome/c1/live/" + file.id)
        assertTrue(missing.delete())
        val chat = store(drafts)
        val editor = chat.composer
        editor.open()
        waitFor { editor.failed }
        assertFalse(editor.canEdit)
        missing.writeBytes(byteArrayOf(7))
        editor.retry()
        waitFor { editor.ready }
        assertEquals("saved", editor.text)
        assertTrue(editor.canEdit)
        editor.text = "changed"
        editor.pick(listOf("b.jpg"), photos = true) {
            Picked.Ok(PickedFile(dir.upload(it, "image/jpeg", byteArrayOf(8)), ""))
        }!!.join()
        chat.stop()
        val reopened = drafts.live("c1")!!
        assertEquals("changed", reopened.text)
        assertEquals(listOf("a.jpg", "b.jpg"), reopened.files.map { it.file.name })
    }

    @Test fun receiptReplacesLocalPhotosAndFilesBeforeTheMessageListCatchesUp() {
        checkUploadedFiles(withReceipt = true)
    }

    @Test fun withoutReceiptContentOnlyLocalPhotosStayAvailableUntilRefresh() {
        checkUploadedFiles(withReceipt = false)
    }

    private fun checkUploadedFiles(withReceipt: Boolean) = runBlocking {
        val drafts = drafts()
        val chat = store(drafts)
        val photo = drafts.workingFile()!!.apply { writeText("photo") }
        val pdf = drafts.workingFile()!!.apply { writeText("pdf") }
        val imageLink = "/api/assets/0123456789abcdef0123456789abcdef.png"
        val pdfLink = "/api/assets/0123456789abcdef0123456789abcdef.pdf"
        val stored = listOf(Upload("photo.png", imageLink), Upload("report.pdf", pdfLink))
        val content = """[{"type":"text","content":"here\n\n- File 1: [photo.png](<$imageLink>)\n- File 2: [report.pdf](<$pdfLink>)"}]"""
        if (withReceipt) {
            answer("/api/chat/sessions/c1/turns", json(JsonObject(mapOf("content" to JsonPrimitive(content))).toString()))
        }
        val page = CountDownLatch(1)
        holdPage = page
        try {
            chat.send("here", listOf(
                PickedFile(OutgoingFile("photo.png", "application/octet-stream", photo), "file://$photo"),
                PickedFile(OutgoingFile("report.pdf", "application/pdf", pdf), "file://$pdf"),
            ))
            waitFor { requests.any { it.url.encodedPath == MESSAGES } }
            drafts.flush()
            val row = chat.state.value.rows.filterIsInstance<Row.UserText>().single()
            assertEquals(SendState.Sent, row.state)
            if (withReceipt) assertEquals(stored, row.uploads)
            else assertNull(ChatLinks.attachment(row.uploads.last()))
            assertEquals(!withReceipt, photo.isFile)
            assertFalse(pdf.exists())
            val id = inputIdOf(sends().single())
            val encoded = JsonPrimitive(content)
            answer(MESSAGES, json("""{"messages":[{"id":"$id","sessionId":"c1","role":"user","createdAt":"2026-12-15T10:00:00Z","content":$encoded}]}"""))
        } finally {
            page.countDown()
        }
        waitFor { chat.state.value.rows.any { it is Row.UserText && it.messageId != null } }
        drafts.flush()
        assertEquals(stored, chat.state.value.rows.filterIsInstance<Row.UserText>().single().uploads)
        assertFalse(photo.exists())
        chat.stop()
    }

    @Test fun anOpenGalleryCanShareAfterTheStoredRowReplacesThePhoto() = runBlocking {
        val drafts = drafts()
        val chat = store(drafts)
        val file = drafts.workingFile()!!.apply { writeText("original bytes") }
        val pick = PickedFile(OutgoingFile("shot.jpg", "image/jpeg", file), "file://$file")
        val gate = CountDownLatch(1)
        holdNextSend = gate
        answer("/api/chat/sessions/c1/turns", json("{}"))
        chat.send("photo", listOf(pick))
        waitFor { holdNextSend == null }
        val row = chat.state.value.rows.filterIsInstance<Row.UserText>().single()
        val picture = row.uploads.single().picture(pick.localUri)
        val viewer = DraftStore.holdPictures(listOf(picture))
        try {
            val id = inputIdOf(sends().single())
            answer(MESSAGES, json("""{"messages":[{"id":"$id","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-15T10:00:00Z","content":"[{\"type\":\"text\",\"content\":\"photo\"}]"}]}"""))
            gate.countDown()
            waitFor { chat.state.value.rows.any { it is Row.UserText && it.messageId == id } }
            drafts.flush()
            assertEquals("original bytes", picture.picked!!.content.readText())
        } finally {
            gate.countDown()
            viewer.close()
        }
        drafts.flush()
        assertFalse(file.exists())
        chat.stop()
    }

    @Test fun pendingAndFailedPhotosCarryThePickedOriginalForSharing() {
        val gate = CountDownLatch(1)
        holdNextSend = gate
        answer("/api/chat/sessions/c1/turns", json("{}", 503))
        val chat = store()
        val file = dir.upload("photo.jpg", "image/jpeg", byteArrayOf(3, 2, 1))
        val address = "file://" + file.content.absolutePath
        fun checkPhoto(state: SendState) {
            waitFor { chat.state.value.rows.any { it is Row.UserText && it.state == state } }
            val row = chat.state.value.rows.filterIsInstance<Row.UserText>().single()
            val picture = row.uploads.single().picture(address)
            assertTrue(picture.picked === file)
            assertTrue(picture.picked!!.content.readBytes().contentEquals(byteArrayOf(3, 2, 1)))
            // The same address in a message cannot provide a local original.
            assertNull(Upload("photo.jpg", address).picture(address).picked)
            assertNull(Pictures.ofMarkdown("![photo]($address)", "Image").single().picked)
        }
        try {
            chat.send("look", listOf(PickedFile(file, address)))
            checkPhoto(SendState.Sending)
        } finally {
            gate.countDown()
        }
        checkPhoto(SendState.Failed)
        chat.stop()
    }

    @Test fun aFailedSendGoesAgainWhole() {
        answer("/api/chat/sessions/c1/turns", json("{}", 500))
        val store = store()
        val photo = PickedFile(dir.upload("photo-1.jpg", "image/jpeg", byteArrayOf(1, 2, 3)), "content://media/1")
        store.send("look", listOf(photo), Quote("m0", "agent", null, "Where?"))
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        val failed = store.state.value.rows.first { it is Row.UserText } as Row.UserText
        assertEquals("m0", failed.quote?.messageId)
        assertFalse(store.state.value.running)

        store.retry(failed.key)
        waitFor { sends().size == 2 }
        val again = sends()[1].body!!.utf8()
        assertTrue(again.contains("name=\"files\"; filename=\"photo-1.jpg\""))
        assertTrue(again.contains("name=\"replyToMessageId\""))
        assertTrue(again.contains("m0"))
        assertTrue(again.contains("look"))
        assertTrue(again.contains(String(byteArrayOf(1, 2, 3))))
        // Under the same id, so the server takes it once.
        assertEquals(inputIdOf(sends()[0]), inputIdOf(sends()[1]))
        // The failed bubble gives way to the one going out.
        waitFor { store.state.value.rows.none { it is Row.UserText && it.state == SendState.Failed } }
    }

    @Test fun aRetryOfASendThatGotThroughShowsOnce() {
        // The server took the message, but its answer was lost.
        answer("/api/chat/sessions/c1/turns", json("{}", 500))
        val store = store()
        store.send("look")
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        val id = inputIdOf(sends()[0])
        val stored = """{"messages":[{"id":"$id","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-16T10:00:00Z",
            "content":"[{\"type\":\"text\",\"content\":\"look\"}]"}]}"""
        answer("/api/chat/sessions/c1/messages", json(stored), json(stored), json(stored))
        // The server answers a second send of an id it holds with the first.
        answer("/api/chat/sessions/c1/turns", json("""{"inputId":"$id","turnId":"t1","disposition":"queued"}"""))
        val key = store.state.value.rows.first { it is Row.UserText }.key
        store.retry(key)
        // A second tap while it goes sends nothing more.
        store.retry(key)
        waitFor { store.state.value.rows.any { it is Row.UserText && it.messageId == id } }
        assertEquals(2, sends().size)
        assertEquals(id, inputIdOf(sends()[1]))
        assertEquals(1, store.state.value.rows.count { it is Row.UserText })
    }

    @Test fun aSendOfFilesAloneGoesAgainToo() {
        answer("/api/chat/sessions/c1/turns", json("{}", 500))
        val store = store()
        store.send("", listOf(PickedFile(dir.upload("notes.pdf", "application/pdf", byteArrayOf(9)), "content://docs/1")))
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        val failed = store.state.value.rows.first { it is Row.UserText } as Row.UserText
        assertEquals(listOf("notes.pdf"), failed.uploads.map { it.name })
        store.retry(failed.key)
        waitFor { sends().size == 2 }
        assertTrue(sends()[1].body!!.utf8().contains("filename=\"notes.pdf\""))
    }

    @Test fun aStoredFailedMessageGoesAgainWithItsFilesAndGivesWay() = runBlocking {
        val asset = "/api/assets/0123456789abcdef0123456789abcdef.png"
        val stored = """{"messages":[{"id":"u1","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-15T10:00:00Z","inputState":"failed",
            "content":"[{\"type\":\"reply_to\",\"messageId\":\"m0\",\"author\":\"agent\",\"text\":\"Where?\"},{\"type\":\"text\",\"content\":\"here\\n\\n- File 1: [map.png](<$asset>)\"}]"}]}"""
        answer("/api/chat/sessions/c1/messages", json(stored), json(stored), json(stored))
        answer(asset, MockResponse.Builder().code(200).body("PNG").build())
        val store = store(drafts())
        store.refresh()
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        val failed = store.state.value.rows.first { it is Row.UserText } as Row.UserText
        assertEquals("u1", failed.messageId)

        // Both taps arrive before the download can finish on the UI dispatcher.
        scope.launch {
            store.retry(failed.key)
            store.retry(failed.key)
        }.join()
        waitFor { sends().isNotEmpty() }
        val again = sends()[0].body!!.utf8()
        assertTrue(again.contains("filename=\"map.png\""))
        assertTrue(again.contains("PNG"))
        assertTrue(again.contains("m0"))
        // The stored message gives way to its copy, so it never shows twice.
        waitFor { store.state.value.rows.none { it is Row.UserText && it.messageId == "u1" } }
        assertFalse(requests.any { it.url.encodedPath.startsWith("/api/apps/") })
        assertEquals(1, requests.count { it.url.encodedPath == asset })
        assertEquals(1, sends().size)
    }

    @Test fun switchingRomesDuringTheFirstDownloadStillResendsBothFiles() = runBlocking {
        val first = "/api/assets/0123456789abcdef0123456789abcdef.png"
        val second = "/api/assets/0123456789abcdef0123456789abcdef.pdf"
        val stored = """{"messages":[{"id":"u1","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-15T10:00:00Z","inputState":"failed",
            "content":"[{\"type\":\"text\",\"content\":\"here\\n\\n- File 1: [map.png](<$first>)\\n- File 2: [notes.pdf](<$second>)\"}]"}]}"""
        answer(MESSAGES, json(stored))
        answer(first, MockResponse.Builder().code(200).body("map bytes").build())
        answer(second, MockResponse.Builder().code(200).body("notes bytes").build())
        val drafts = drafts()
        val chat = store(drafts)
        chat.refresh()
        waitFor { chat.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        val gate = CountDownLatch(1)
        holdAsset = gate
        try {
            chat.retry(chat.state.value.rows.filterIsInstance<Row.UserText>().single().key)
            waitFor { requests.any { it.url.encodedPath == first } }
            chat.stop()
            drafts.close()
            drafts().flush()
            assertEquals(2, File(dir, "shown").walk().count { it.isFile })
        } finally {
            gate.countDown()
        }
        waitFor { sends().isNotEmpty() }
        val body = sends().single().body!!.utf8()
        assertTrue(body.contains("map bytes"))
        assertTrue(body.contains("notes bytes"))
        waitFor { File(dir, "shown").walk().none { it.isFile } }
    }

    @Test fun aFailedDownloadLeavesTheOriginalReadyForAnotherTry() {
        val asset = "/api/assets/0123456789abcdef0123456789abcdef.png"
        val second = "/api/assets/0123456789abcdef0123456789abcdef.pdf"
        val stored = """{"messages":[{"id":"u1","sessionId":"c1","role":"user","createdAt":"2026-12-15T10:00:00Z","inputState":"failed",
            "content":"[{\"type\":\"text\",\"content\":\"here\\n\\n- File 1: [map.png](<$asset>)\\n- File 2: [notes.pdf](<$second>)\"}]"}]}"""
        answer(MESSAGES, json(stored), json(stored))
        answer(asset, MockResponse.Builder().body("PNG").build(), MockResponse.Builder().body("PNG").build())
        answer(second, json("{}", 503), MockResponse.Builder().body("PDF").build())
        val store = store(drafts())
        store.refresh()
        waitFor { store.state.value.loaded }
        val original = store.state.value.rows.filterIsInstance<Row.UserText>().single()
        store.retry(original.key)
        waitFor { store.state.value.notice == ChatNotice.ResendFailed }
        waitFor { File(dir, "shown").walk().none { it.isFile } }
        assertTrue(sends().isEmpty())
        assertTrue(original in store.state.value.rows)
        store.retry(original.key)
        waitFor { sends().isNotEmpty() }
        assertEquals(2, requests.count { it.url.encodedPath == asset })
    }

    @Test fun aReplyAReadBringsCountsAsArrivedButTheFirstReadAndTheGuardiansOwnDoNot() {
        val text = """[{\"type\":\"text\",\"content\":\"hi\"}]"""
        fun msg(id: String, role: String) = """{"id":"$id","sessionId":"c1","turnId":"t1","role":"$role","content":"$text","createdAt":"2026-12-15T10:00:00Z"}"""
        fun page(vararg messages: String) = json("""{"messages":[${messages.joinToString(",")}]}""")
        answer(
            "/api/chat/sessions/c1/messages",
            page(msg("a1", "assistant")),
            page(msg("a1", "assistant"), msg("u2", "user"), msg("t2", "trace")),
            page(msg("a1", "assistant"), msg("u2", "user"), msg("t2", "trace"), msg("a3", "assistant")),
        )
        val store = store()
        fun reads() = requests.count { it.url.encodedPath == "/api/chat/sessions/c1/turns" && it.method == "GET" }
        store.refresh()
        waitFor { store.state.value.loaded }
        assertEquals(0, store.state.value.arrivals)
        store.refresh()
        waitFor { reads() == 2 }
        waitFor { store.state.value.rows.any { it is Row.UserText && it.messageId == "u2" } }
        assertEquals(0, store.state.value.arrivals)
        store.refresh()
        waitFor { store.state.value.arrivals == 1 }
    }

    @Test fun aReadAsksForTheTurnsWithoutWaitingForThePage() {
        // The page is held back until the turns were asked: a read that waited for it would never ask them.
        val pageHeld = CountDownLatch(1)
        holdPage = pageHeld
        answer("/api/chat/sessions/c1/turns", json("""[{"turnId":"t1","status":"running"}]"""))
        val store = store()
        store.refresh()
        waitFor { requests.any { it.method == "GET" && it.url.encodedPath == "/api/chat/sessions/c1/turns" } }
        assertFalse(store.state.value.loaded)
        pageHeld.countDown()
        // The page and the running turn show together.
        waitFor { store.state.value.loaded }
        assertTrue(store.state.value.running)
    }

    @Test fun aFailedReadOfTheTurnsStillShowsThePage() {
        answer("/api/chat/sessions/c1/turns", json("{}", 500))
        val store = store()
        store.refresh()
        waitFor { store.state.value.loaded }
        assertNull(store.state.value.loadError)
        assertFalse(store.state.value.running)
    }

    @Test fun aChatTheUpdatePageCoversMarksNothingReadUntilItShows() {
        val text = """[{\"type\":\"text\",\"content\":\"hi\"}]"""
        answer(
            "/api/chat/sessions/c1/messages",
            json("""{"messages":[{"id":"a1","sessionId":"c1","turnId":"t1","role":"assistant","content":"$text","createdAt":"2026-12-15T10:00:05Z"}]}"""),
        )
        val store = store()
        val seen = MutableStateFlow(false)
        store.start(visibility = seen)
        waitFor { store.state.value.loaded }
        Thread.sleep(300)
        assertFalse(requests.any { it.url.encodedPath == "/api/chat/sessions/c1/read" })
        // The page lifts: what the chat shows is read now.
        seen.value = true
        waitFor { requests.any { it.url.encodedPath == "/api/chat/sessions/c1/read" } }
        store.stop()
    }

    @Test fun anOpenReadsTheReadMarkBeforeItMarksTheChatReadAndDrawsTheLine() {
        val text = """[{\"type\":\"text\",\"content\":\"hi\"}]"""
        fun msg(id: String, role: String, at: String) = """{"id":"$id","sessionId":"c1","turnId":"t1","role":"$role","content":"$text","createdAt":"$at"}"""
        answer("/api/chat/sessions/c1", json("""{"id":"c1","lastSeenActivityAt":"2026-12-15T10:00:02.000Z"}"""))
        answer(
            "/api/chat/sessions/c1/messages",
            json("""{"messages":[${msg("u1", "user", "2026-12-15T10:00:01Z")},${msg("a1", "assistant", "2026-12-15T10:00:02Z")},${msg("a2", "assistant", "2026-12-15T10:00:05Z")}]}"""),
        )
        val store = store()
        val seen = MutableStateFlow(true)
        store.start(visibility = seen)
        waitFor { store.state.value.unread != null }
        assertEquals(UnreadSummary("a2", 1, false), store.state.value.unread)
        assertTrue(store.state.value.rows.map { it.key }.let { it.indexOf("unread-divider") == it.indexOf("a2:0") - 1 })
        waitFor { requests.any { it.url.encodedPath == "/api/chat/sessions/c1/read" } }
        val paths = requests.map { it.method + " " + it.url.encodedPath }
        assertTrue(paths.indexOf("GET /api/chat/sessions/c1") < paths.indexOf("POST /api/chat/sessions/c1/read"))

        // Leaving the chat drops the line; the next open looks again.
        seen.value = false
        waitFor { store.state.value.unread == null }
        assertFalse(store.state.value.rows.any { it is Row.UnreadDivider })
        store.stop()
    }

    @Test fun aChatReadThatFailsAtTheOpenIsTriedAgainForTheModel() {
        answer("/api/chat/sessions/c1", json("{}", 500), json("""{"id":"c1","followsDefault":true,"nextModel":"next-9"}"""))
        val store = store()
        store.start()
        waitFor { store.state.value.chat?.nextModel == "next-9" }
        assertEquals(2, requests.count { it.method == "GET" && it.url.encodedPath == "/api/chat/sessions/c1" })
        store.stop()
    }

    @Test fun aFailureCardsButtonGoesToTheServerByItsMessage() {
        answer(MESSAGES, page("m1"))
        answer("/api/ai-tools/provider-failures/m1/continue", json("{}", 409))
        answer("/api/ai-tools/provider-failures/m1/switch", json("""{"ok":true}"""))
        val store = store()
        store.failurePendingLimit = 200
        store.start()
        waitFor { store.state.value.loaded && requests.any { it.url.encodedPath == readPath } }
        val rows = store.state.value.rows
        // Retry fails: the card says so and its buttons come back.
        store.pressFailure(FailureAction.Retry, "m1")
        waitFor { store.state.value.failureErrors["m1"] == FailureAction.Retry }
        assertFalse("m1" in store.state.value.failurePending)
        assertSame(rows, store.state.value.rows)
        // A switch goes through: the card waits for the server to settle it, then its buttons come back.
        store.pressFailure(FailureAction.SwitchTo("openai"), "m1")
        assertTrue("m1" in store.state.value.failurePending)
        assertNull(store.state.value.failureErrors["m1"])
        waitFor { requests.any { it.url.encodedPath == "/api/ai-tools/provider-failures/m1/switch" } }
        val sent = requests.last { it.url.encodedPath == "/api/ai-tools/provider-failures/m1/switch" }
        assertEquals("""{"kind":"provider","provider":"openai","makeDefault":false}""", sent.body?.utf8())
        waitFor { "m1" !in store.state.value.failurePending }
        store.stop()
    }

    @Test fun aFailedSendComesBackAsTheDraftOnceItsBubbleLeaves() = runBlocking {
        answer("/api/chat/sessions/c1/turns", json("{}", 500))
        val drafts = drafts()
        val store = store(drafts)
        val photo = PickedFile(dir.upload("photo-1.jpg", "image/jpeg", byteArrayOf(1, 2, 3)), "content://media/1")
        store.send("look", listOf(photo), Quote("m0", "agent", null, "Where?"))
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        // Its bubble shows, with Retry: the composer does not take it back too.
        assertNull(drafts.open("c1"))

        store.stop()
        val draft = drafts.open("c1")!!
        assertEquals("look", draft.text)
        assertEquals(listOf("photo-1.jpg"), draft.files.map { it.file.name })
        assertEquals("m0", draft.replyTo?.messageId)
    }

    @Test fun aSendTheServerTookLeavesNoDraft() {
        val drafts = drafts()
        val store = store(drafts)
        drafts.save("c1", Draft("hello", emptyList()))
        store.send("hello")
        waitFor { sends().size == 1 }
        runBlocking { drafts.flush() }
        // The slot is removed once the server takes the message, and the composer's draft went at once.
        waitFor { !File(dir, "Drafts/rome/c1").exists() }
        runBlocking { assertNull(drafts().open("c1")) }
    }

    @Test fun aRetryOfAFailedResendKeepsNoDraft() = runBlocking {
        val stored = """{"messages":[{"id":"u1","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-15T10:00:00Z","inputState":"failed",
            "content":"[{\"type\":\"text\",\"content\":\"here\"}]"}]}"""
        answer("/api/chat/sessions/c1/messages", json(stored), json(stored), json(stored), json(stored))
        val drafts = drafts()
        val store = store(drafts)
        store.refresh()
        waitFor { store.state.value.loaded && store.state.value.rows.any { it is Row.UserText && it.messageId == "u1" } }
        // GET and POST share the path: the sends fail only from here on.
        answer("/api/chat/sessions/c1/turns", json("{}", 500), json("{}", 500))
        // The stored message goes again as a copy, which fails; then its retry fails too.
        store.retry(store.state.value.rows.first { it is Row.UserText }.key)
        waitFor { store.state.value.rows.any { it is Row.UserText && it.messageId == null && it.state == SendState.Failed } }
        store.retry(store.state.value.rows.first { it is Row.UserText && it.messageId == null }.key)
        waitFor { sends().size == 2 && store.state.value.rows.any { it is Row.UserText && it.messageId == null && it.state == SendState.Failed } }
        store.stop()
        drafts.flush()
        // The stored message stays in the chat with its own retry: nothing comes back into the composer.
        assertNull(drafts.open("c1"))
        assertFalse(File(dir, "Drafts/rome/c1").exists())
    }

    @Test fun aFailedSendRetriedAndFailedAgainComesBackOnce() = runBlocking {
        answer("/api/chat/sessions/c1/turns", json("{}", 500), json("{}", 500))
        val drafts = drafts()
        val store = store(drafts)
        store.send("look", replyTo = Quote("m0", "agent", null, "Where?"))
        waitFor { store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        store.retry(store.state.value.rows.first { it is Row.UserText }.key)
        waitFor { sends().size == 2 && store.state.value.rows.any { it is Row.UserText && it.state == SendState.Failed } }
        drafts.flush()
        // One slot: the send's own, written again by its retry.
        assertEquals(1, File(dir, "Drafts/rome/c1").listFiles()!!.count { it.name.startsWith("sending-") })
        store.stop()
        val draft = drafts.open("c1")!!
        assertEquals("look", draft.text)
        assertEquals("m0", draft.replyTo?.messageId)
    }

    /** A new chat's blank page, whose `make` answers the store of chat c1 once it is made (`failures` times it fails first). */
    private fun blank(drafts: DraftStore?, made: MutableList<ChatStore>, failures: Int = 0): ChatStore {
        val api = api()
        var left = failures
        return ChatStore(Workspace.NEW_CHAT, api, LiveEvents(api, scope), scope, drafts = drafts, make = {
            if (left-- > 0) error("no chat")
            store(drafts).also { made += it }
        })
    }

    @Test fun aBlankPageReadsNothingAndItsFirstSendMakesTheChat() = runBlocking {
        val drafts = drafts()
        val made = CopyOnWriteArrayList<ChatStore>()
        val page = blank(drafts, made)
        page.start()
        // Shown at once, empty, with no request: nothing exists on the server yet.
        assertTrue(page.state.value.loaded)
        assertTrue(page.state.value.rows.isEmpty())
        delay(100)
        assertTrue(requests.isEmpty())

        page.send("plan the trip")
        waitFor { sends().size == 1 }
        assertEquals(1, made.size)
        assertTrue(sends()[0].body!!.utf8().contains("plan the trip"))
        // The message is the chat's now: the blank page keeps no copy of it.
        waitFor {
            runBlocking { drafts.flush() }
            !File(dir, "Drafts/rome/${Workspace.NEW_CHAT}").exists()
        }
        page.stop()
        assertNull(drafts.open(Workspace.NEW_CHAT))
        drafts.flush()
    }

    @Test fun aChatThatCouldNotBeMadeGivesItsMessageBackToTheComposer() = runBlocking {
        val drafts = drafts()
        val made = CopyOnWriteArrayList<ChatStore>()
        val page = blank(drafts, made, failures = 1)
        page.start()
        val photo = PickedFile(dir.upload("photo-1.jpg", "image/jpeg", byteArrayOf(1, 2, 3)), "content://media/1")
        page.send("first", listOf(photo))
        waitFor { page.state.value.startFailure != null }
        // No failed bubble stays: the page is blank again, with the message and its photo back in the composer.
        assertTrue(page.state.value.rows.isEmpty())
        assertEquals("first", page.composer.text)
        assertEquals(listOf("photo-1.jpg"), page.composer.files.picked.map { it.file.name })
        assertTrue(sends().isEmpty())
        // Kept as the page's draft, not as a send that would come back a second time.
        drafts.flush()
        val kept = drafts.open(Workspace.NEW_CHAT)!!
        assertEquals("first", kept.text)
        assertEquals(1, kept.files.size)

        // The next send starts the chat, and the reason goes.
        page.send("second")
        waitFor { sends().size == 1 }
        assertEquals(1, made.size)
        assertNull(page.state.value.startFailure)
        assertTrue(sends()[0].body!!.utf8().contains("second"))
        drafts.flush()
    }

    @Test fun aRefusedStartSaysTheServersReason() = runBlocking {
        val api = api()
        val page = ChatStore(Workspace.NEW_CHAT, api, LiveEvents(api, scope), scope, make = {
            throw cc.romeos.mobile.net.ApiException(400, """{"error":"MacBook Pro is offline"}""")
        })
        page.start()
        page.send("plan the trip")
        waitFor { page.state.value.startFailure != null }
        assertEquals("MacBook Pro is offline", page.state.value.startFailure)
    }

    @Test fun aFirstSendWhoseChatCouldNotBeMadeComesBackOnTheNextBlankPage() = runBlocking {
        val drafts = drafts()
        val page = blank(drafts, CopyOnWriteArrayList(), failures = 1)
        page.start()
        page.send("plan the trip")
        waitFor { page.state.value.startFailure != null }
        page.stop()
        assertEquals("plan the trip", drafts.open(Workspace.NEW_CHAT)?.text)
        // Its adoption is written before the test's folder goes.
        drafts.flush()
    }

    private val chain = """{"messages":[
        {"id":"a","sessionId":"c1","role":"assistant","createdAt":"2026-12-16T10:00:00Z","chatThreadId":"a","content":"[{\"type\":\"text\",\"content\":\"Which day?\"}]"},
        {"id":"x","sessionId":"c1","role":"assistant","createdAt":"2026-12-16T10:01:00Z","chatThreadId":"x","content":"[{\"type\":\"text\",\"content\":\"Other\"}]"},
        {"id":"b","sessionId":"c1","role":"user","createdAt":"2026-12-16T10:02:00Z","chatThreadId":"a","content":"[{\"type\":\"text\",\"content\":\"Friday\"}]"}]}"""

    @Test fun aQuoteOpensItsChainAndASendJoinsIt() = runBlocking {
        answer("/api/chat/sessions/c1/messages", json(chain))
        answer("/api/chat/sessions/c1/messages/b/thread", json("""{"messages":[
            {"id":"a","sessionId":"c1","role":"assistant","createdAt":"2026-12-16T10:00:00Z","chatThreadId":"a","content":"[{\"type\":\"text\",\"content\":\"Which day?\"}]"},
            {"id":"b","sessionId":"c1","role":"user","createdAt":"2026-12-16T10:02:00Z","chatThreadId":"a","content":"[{\"type\":\"text\",\"content\":\"Friday\"}]"}],
            "hasOlder":false,"hasNewer":false}"""))
        val store = store()
        store.start()
        waitFor { store.state.value.rows.size >= 3 }
        assertNull(store.openThread("b", "b:0", "a"))
        val thread = store.state.value.thread!!
        assertEquals(null, thread.read)
        assertEquals(listOf("a", "b"), thread.rows.mapNotNull { (it as? Row.AgentText)?.messageId ?: (it as? Row.UserText)?.messageId })
        val read = requests.first { it.url.encodedPath.endsWith("/thread") }
        assertEquals("10", read.url.queryParameter("limit"))

        // No reply picked: the send answers the chain's last message.
        store.send("Make it Saturday")
        waitFor { sends().isNotEmpty() }
        assertTrue(sends()[0].body!!.utf8().contains("\"replyToMessageId\":\"b\""))
        waitFor { store.state.value.thread!!.rows.any { it is Row.UserText && it.text == "Make it Saturday" } }

        store.closeThread()
        assertNull(store.state.value.thread)
    }

    @Test fun aServerWithoutChainsGoesToTheOriginal() = runBlocking {
        answer("/api/chat/sessions/c1/messages", json(chain))
        answer("/api/chat/sessions/c1/messages/b/thread", json("""{"error":"Not found"}""", 404))
        val store = store()
        store.start()
        waitFor { store.state.value.rows.size >= 3 }
        assertEquals("a", store.openThread("b", "b:0", "a"))
        assertNull(store.state.value.thread)
    }

    @Test fun aFailedReadOffersRetry() = runBlocking {
        answer("/api/chat/sessions/c1/messages", json(chain))
        answer("/api/chat/sessions/c1/messages/b/thread", json("{}", 500))
        val store = store()
        store.start()
        waitFor { store.state.value.rows.size >= 3 }
        assertNull(store.openThread("b", "b:0", "a"))
        assertEquals(ThreadRead.Failed, store.state.value.thread?.read)
        // What the chat held of the chain still shows.
        assertEquals(2, store.state.value.thread!!.rows.count { it is Row.UserText || it is Row.AgentText })
        store.retryThread()
        waitFor { store.state.value.thread?.read == null }
    }

    @Test fun aTurnStartsWithTheSameRowsThenShowsTheOtherDevicesMessage() {
        answer(MESSAGES, page("first"))
        val store = store()
        store.start()
        waitFor {
            ids(store) == listOf("first") && subscribed.any { it.contains("chat.session:c1") } &&
                requests.any { it.url.encodedPath == readPath }
        }
        val rows = store.state.value.rows
        // Sent from another device: the server never announces it, only that a turn runs.
        val page = """{"messages":[{"id":"elsewhere","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-16T10:00:00Z",
            "content":"[{\"type\":\"text\",\"content\":\"from the laptop\"}]","inputState":"submitted"}]}"""
        answer("/api/chat/sessions/c1/messages", json(page))
        answer("/api/chat/sessions/c1/turns", json("""[{"turnId":"t1","status":"running"}]"""))
        val gate = CountDownLatch(1)
        holdPage = gate
        try {
            socket!!.send("""{"type":"event","topic":"chat.session:c1","event":"session_running","data":{"sessionId":"c1","running":true}}""")
            waitFor { store.state.value.running && reads() == 2 }
            assertSame(rows, store.state.value.rows)
        } finally {
            gate.countDown()
        }
        waitFor { store.state.value.rows.any { it is Row.UserText && it.messageId == "elsewhere" } }
        assertTrue(store.state.value.running)
        store.stop()
    }
}
