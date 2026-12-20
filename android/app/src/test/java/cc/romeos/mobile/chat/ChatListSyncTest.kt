package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveTopic
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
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
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ChatListSyncTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val server = MockWebServer()
    private val status = CompletableDeferred<WebSocket>()
    private val reads = AtomicInteger()
    private val marks = AtomicInteger()
    private val fetchingMessages = CompletableDeferred<Unit>()
    private lateinit var space: Workspace
    private var sequence = 0
    @Volatile private var row = ""
    @Volatile private var archived = ""
    @Volatile private var code = 200
    @Volatile private var hold: CountDownLatch? = null
    @Volatile private var holdUpgrade: CountDownLatch? = null
    @Volatile private var holdMessages: CountDownLatch? = null
    @Volatile private var holdMark: CountDownLatch? = null

    @Before fun start() = runBlocking(scope.coroutineContext) {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                if (path == "/api/chat/sessions/existing/messages") {
                    fetchingMessages.complete(Unit)
                    holdMessages?.await(5, TimeUnit.SECONDS)
                }
                if (path == "/api/chat/sessions/existing/read") {
                    marks.incrementAndGet()
                    holdMark?.await(5, TimeUnit.SECONDS)
                }
                if (path == "/ws/events") holdUpgrade?.await(5, TimeUnit.SECONDS)
                if (path == "/ws/events") return MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if ("chat.status" in text) {
                            status.complete(webSocket)
                            webSocket.send("""{"type":"subscribed","topic":"chat.status"}""")
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(1000, null)
                    }
                }).build()
                if (path == "/api/concierge/chats" && request.url.queryParameter("status") == "archived") {
                    return MockResponse.Builder().body("""{"chats":[$archived]}""").build()
                }
                if (path == "/api/concierge/chats" && request.url.query == null) {
                    val response = MockResponse.Builder().code(code).body("""{"chats":[{"id":"main","main":true}$row]}""").build()
                    val gate = hold
                    reads.incrementAndGet()
                    gate?.await(5, TimeUnit.SECONDS)
                    return response
                }
                return MockResponse.Builder().body(when {
                    path.endsWith("/turns") || path == "/api/chat/sessions" -> "[]"
                    path.endsWith("/messages") -> """{"messages":[]}"""
                    else -> "{}"
                }).build()
            }
        }
        server.start()
        val session = InstanceSession("http://127.0.0.1:${server.port}", "test", renew = { null })
        space = Workspace("Test", InstanceApi(session), scope)
    }

    private suspend fun load() {
        space.load()
        val confirmed = CompletableDeferred<Unit>()
        space.live.subscribe(LiveTopic.STATUS) { if (it == LiveEvent.Subscribed) confirmed.complete(Unit) }
        withTimeout(5_000) { confirmed.await() }
    }

    @After fun stop() {
        hold?.countDown()
        holdUpgrade?.countDown()
        holdMessages?.countDown()
        holdMark?.countDown()
        runBlocking(scope.coroutineContext) { space.close() }
        scope.cancel()
        server.close()
    }

    private suspend fun waitFor(check: () -> Boolean) = withTimeout(5_000) {
        while (!check()) delay(10)
    }

    // The name event follows the status on the same socket, so its arrival proves delivery.
    private suspend fun running(id: String, running: Boolean) {
        val socket = status.await()
        val name = "agent-${++sequence}"
        socket.send("""{"type":"event","topic":"chat.status","event":"session_running","data":{"sessionId":"$id","running":$running}}""")
        socket.send("""{"type":"event","topic":"chat.status","event":"agent_name_changed","data":{"agentName":"$name"}}""")
        waitFor { space.agentName.value == name }
    }

    private suspend fun showList(unread: Int = 3) {
        row = """,{"id":"existing","unread":$unread}"""
        space.showChatList(true)
        waitFor { space.chats.value.size == 2 }
    }

    @Test fun aTopicStartedElsewhereAppearsWithoutReopeningTheList() = runBlocking(scope.coroutineContext) {
        load()
        running("hidden", true)
        assertEquals(1, reads.get())
        showList()
        row += """,{"id":"trip","name":"Trip","unread":2}"""
        running("trip", true)
        waitFor { space.chats.value.last().id == "trip" }
        assertEquals(2, space.chats.value.last().unread)
        assertEquals("main", space.current.value?.sessionId)
        row = """,{"id":"trip","name":"Changed"}"""
        running("trip", false)
        waitFor { space.chats.value.last().name == "Changed" }
        space.showChatList(false)
        running("another", false)
        assertEquals(4, reads.get())
    }

    @Test fun showingTheListDuringLaunchCatchesUpAfterTheFirstSnapshot() = runBlocking(scope.coroutineContext) {
        val gate = CountDownLatch(1)
        hold = gate
        val opening = launch { load() }
        waitFor { reads.get() == 1 }
        space.showChatList(true)
        row = """,{"id":"missed"}"""
        gate.countDown()
        opening.join()
        waitFor { space.chats.value.last().id == "missed" }
        assertEquals(2, reads.get())
    }

    @Test fun theFirstStatusConfirmationClosesTheGapAfterTheListOpened() = runBlocking(scope.coroutineContext) {
        val gate = CountDownLatch(1)
        holdUpgrade = gate
        space.load()
        showList()
        row = """,{"id":"late"}"""
        gate.countDown()
        waitFor { space.chats.value.last().id == "late" }
        assertEquals(3, reads.get())
    }

    @Test fun leavingBeforeTheMessagesArriveKeepsTheUnreadBadge() = runBlocking(scope.coroutineContext) {
        load()
        showList(unread = 0)
        val gate = CountDownLatch(1)
        hold = gate
        holdMessages = gate
        row = """,{"id":"existing","unread":1}"""
        running("existing", false)
        waitFor { reads.get() == 3 }
        space.open("existing")
        withTimeout(5_000) { fetchingMessages.await() }
        space.open("main")
        gate.countDown()
        waitFor { space.chats.value.last().unread == 1 }
        assertEquals(0, marks.get())
    }

    @Test fun aLateReadReplyCannotClearANewerUnreadMessage() = runBlocking(scope.coroutineContext) {
        load()
        showList(unread = 0)
        val gate = CountDownLatch(1)
        holdMark = gate
        space.open("existing")
        waitFor { marks.get() > 0 }
        space.open("main")
        row = """,{"id":"existing","unread":1}"""
        running("existing", false)
        waitFor { space.chats.value.last().unread == 1 }
        row = """,{"id":"existing","name":"Latest","unread":1}"""
        gate.countDown()
        waitFor { space.chats.value.last().name == "Latest" }
        assertEquals(1, space.chats.value.last().unread)
    }

    @Test fun reconnectRestoresTheUnreadDotWithTheDrawerClosed() = runBlocking(scope.coroutineContext) {
        row = """,{"id":"existing","unread":0}"""
        load()
        row = """,{"id":"existing","unread":1}"""
        status.await().close(1000, null)
        waitFor { TopicList.hasUnread(space.chats.value, "main") }
        assertEquals(2, reads.get())
    }

    @Test fun aServerReadMarkProtectsAZeroBadgeAcrossAChatSwitch() = runBlocking(scope.coroutineContext) {
        load()
        showList(unread = 0)
        val gate = CountDownLatch(1)
        hold = gate
        row = """,{"id":"existing","name":"Updated","unread":1}"""
        running("existing", false)
        waitFor { reads.get() == 3 }
        space.open("existing")
        waitFor { marks.get() > 0 }
        delay(200)
        space.open("main")
        gate.countDown()
        waitFor { space.chats.value.last().name == "Updated" }
        assertEquals(0, space.chats.value.last().unread)
        assertEquals(3, reads.get())
    }

    @Test fun aConfirmedReconnectCatchesUpThePinnedListWithoutAnotherTurn() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        row = """,{"id":"missed"}"""
        status.await().close(1000, null)
        waitFor { space.chats.value.last().id == "missed" }
        assertEquals(3, reads.get())
    }

    @Test fun aTurnEndingWhileArchivedCannotHideARemotelyRestoredTopic() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        running("existing", true)
        archived = """{"id":"existing","archived":true}"""
        assertTrue(space.archiveTopic("existing", stoppingWork = false))
        row = """,{"id":"other"}"""
        running("existing", false)
        waitFor { space.chats.value.last().id == "other" }
        archived = ""
        row += """,{"id":"existing","unread":1}"""
        running("existing", true)
        waitFor { space.chats.value.last().id == "existing" }
        assertEquals(1, space.chats.value.last().unread)
        assertTrue(TopicList.archivedRows(space.chats.value, space.archived.value).isEmpty())
    }

    @Test fun onlyASuccessfulLookupRulesOutATaskChat() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        code = 503
        running("task", true)
        waitFor { reads.get() == 3 }
        code = 200
        row = """,{"id":"existing","name":"Latest"}"""
        running("task", false)
        waitFor { space.chats.value.last().name == "Latest" }
        running("task", true)
        running("task", false)
        running("existing", true)
        delay(200)
        assertEquals(4, reads.get())
    }

    @Test fun aRepeatedStartSharesTheLookupButAnEndCatchesUpOnItsUnreadCount() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        val gate = CountDownLatch(1)
        hold = gate
        row = """,{"id":"trip","unread":0}"""
        running("trip", true)
        waitFor { reads.get() == 3 }
        running("trip", true)
        row = """,{"id":"trip","unread":2}"""
        running("trip", false)
        hold = null
        gate.countDown()
        waitFor { space.chats.value.last().unread == 2 }
        assertEquals(4, reads.get())
    }

    @Test fun aLateListCannotBringBackAnUnreadBadgeEvenIfTheFollowUpFails() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        val gate = CountDownLatch(1)
        hold = gate
        val read = space.refreshChats()
        waitFor { reads.get() == 3 }
        space.open("existing")
        waitFor { space.chats.value.last().unread == 0 }
        space.refreshChats()
        code = 503
        gate.countDown()
        read.join()
        assertEquals(4, reads.get())
        assertEquals(0, space.chats.value.last().unread)
    }

    @Test fun overlappingReadsShareOneFollowUpAndCannotUndoALocalRead() = runBlocking(scope.coroutineContext) {
        load()
        showList()
        val gate = CountDownLatch(1)
        hold = gate
        val read = space.refreshChats()
        waitFor { reads.get() == 3 }
        space.open("existing")
        waitFor { space.chats.value.last().unread == 0 }
        row = """,{"id":"existing","unread":0},{"id":"new"}"""
        repeat(4) { assertSame(read, space.refreshChats()) }
        assertEquals(3, reads.get())
        hold = null
        gate.countDown()
        read.join()
        assertEquals(4, reads.get())
        assertEquals(0, space.chats.value[1].unread)
        assertTrue(space.chats.value.any { it.id == "new" })
    }
}
