package cc.romeos.mobile.net

import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class SubscriptionRetryTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val frames = LinkedBlockingQueue<String>()
    private val closed = CountDownLatch(1)
    private val delivered = LinkedBlockingQueue<Unit>()
    private lateinit var live: LiveEvents
    private lateinit var socket: WebSocket

    @Before fun open() {
        server.start()
        val upgrade = MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                socket = webSocket
                frames.add(text)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closed.countDown()
            }
        }).build()
        repeat(2) { server.enqueue(upgrade) }
        val session = InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })
        live = LiveEvents(InstanceApi(session), scope)
        live.subscribe(LiveTopic.STATUS) { if (it is LiveEvent.AgentName) delivered.add(Unit) }
        next()
    }

    @After fun stop() {
        live.close()
        closed.await(2, TimeUnit.SECONDS)
        scope.cancel()
        server.close()
    }

    private fun next() = checkNotNull(frames.poll(5, TimeUnit.SECONDS))

    private fun reject(topic: String, reason: String = "Subscribe failed") {
        socket.send("""{"type":"error","topic":"$topic","message":"$reason"}""")
    }

    /** The other topic keeps delivering events while a subscription is missing. */
    private fun throughStatus() {
        socket.send("""{"type":"event","topic":"chat.status","event":"agent_name_changed","data":{"agentName":"Hex"}}""")
        checkNotNull(delivered.poll(5, TimeUnit.SECONDS))
    }

    @Test fun aSharedTopicRetriesAloneAndRefetchesOnceAfterConfirmation() = runBlocking {
        val topic = LiveTopic.chat("c")
        val reads = AtomicInteger()
        val first = live.subscribe(topic) {}
        live.subscribe(topic) { if (it == LiveEvent.Reconnected) reads.incrementAndGet() }
        val subscribe = next()
        reject(topic)
        throughStatus()
        withContext(scope.coroutineContext) { live.unsubscribe(first) }
        assertNull(frames.poll(250, TimeUnit.MILLISECONDS))
        assertEquals(subscribe, next())
        reject(topic)
        throughStatus()
        assertNull(frames.poll(1200, TimeUnit.MILLISECONDS))
        assertEquals(subscribe, next())
        assertEquals(0, reads.get())
        repeat(2) { socket.send("""{"type":"subscribed","topic":"$topic"}""") }
        throughStatus()
        assertEquals(1, reads.get())
        assertEquals(1, server.requestCount)
    }

    @Test fun aRetryFromTheOldSocketCannotSubscribeAgainAfterResume() = runBlocking {
        reject(LiveTopic.STATUS)
        throughStatus()
        withContext(scope.coroutineContext) {
            live.pause()
            live.resume()
        }
        assertTrue(next().contains(LiveTopic.STATUS))
        assertNull(frames.poll(1300, TimeUnit.MILLISECONDS))
        assertEquals(2, server.requestCount)
    }

    @Test fun permanentErrorsAndReleasedOrConfirmedTopicsDoNotRetry() = runBlocking {
        for (reason in listOf("Not found", "Unknown topic", "Too many subscriptions")) {
            val topic = LiveTopic.chat(reason)
            withContext(scope.coroutineContext) { live.subscribe(topic) {} }
            next()
            reject(topic, reason)
        }
        val gone = LiveTopic.chat("gone")
        val token = withContext(scope.coroutineContext) { live.subscribe(gone) {} }
        next()
        reject(gone)
        throughStatus()
        withContext(scope.coroutineContext) { live.unsubscribe(token) }
        assertTrue(next().contains("unsubscribe"))
        reject(LiveTopic.STATUS)
        socket.send("""{"type":"subscribed","topic":"chat.status"}""")
        throughStatus()
        assertNull(frames.poll(1300, TimeUnit.MILLISECONDS))
    }
}
