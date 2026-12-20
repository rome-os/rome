package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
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
    private lateinit var space: Workspace
    private var sequence = 0
    @Volatile private var row = ""
    @Volatile private var code = 200
    @Volatile private var hold: CountDownLatch? = null

    @Before fun start() = runBlocking(scope.coroutineContext) {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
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
        space.load()
        withTimeout(5_000) { status.await() }
        Unit
    }

    @After fun stop() {
        hold?.countDown()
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

    private suspend fun showList() {
        row = """,{"id":"existing","unread":3}"""
        space.showChatList(true)
        waitFor { space.chats.value.size == 2 }
    }

    @Test fun aTopicStartedElsewhereAppearsWithoutReopeningTheList() = runBlocking(scope.coroutineContext) {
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

    @Test fun aConfirmedReconnectCatchesUpThePinnedListWithoutAnotherTurn() = runBlocking(scope.coroutineContext) {
        showList()
        row = """,{"id":"missed"}"""
        status.await().close(1000, null)
        waitFor { space.chats.value.last().id == "missed" }
        assertEquals(3, reads.get())
    }

    @Test fun onlyASuccessfulLookupRulesOutATaskChat() = runBlocking(scope.coroutineContext) {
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
        showList()
        val gate = CountDownLatch(1)
        hold = gate
        val read = space.refreshChats()
        waitFor { reads.get() == 3 }
        space.noteRead("existing")
        code = 503
        gate.countDown()
        read.join()
        assertEquals(4, reads.get())
        assertEquals(0, space.chats.value.last().unread)
    }

    @Test fun overlappingReadsShareOneFollowUpAndCannotUndoALocalRead() = runBlocking(scope.coroutineContext) {
        showList()
        val gate = CountDownLatch(1)
        hold = gate
        val read = space.refreshChats()
        waitFor { reads.get() == 3 }
        space.noteRead("existing")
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
