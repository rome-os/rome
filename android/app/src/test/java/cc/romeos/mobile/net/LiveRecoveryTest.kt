package cc.romeos.mobile.net

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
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
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveRecoveryTest {
    private val server = MockWebServer().apply { start() }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val renewals = AtomicInteger()
    private val renewing = CountDownLatch(1)
    private val proceed = CompletableDeferred<Unit>()
    private val subscriptions = LinkedBlockingQueue<WebSocket>()
    private val closed = CountDownLatch(1)
    private lateinit var live: LiveEvents

    private fun connect(refusal: Int? = null, held: Boolean = false, holdRenewal: Boolean = false): InstanceSession {
        val session = InstanceSession("http://127.0.0.1:${server.port}", "old", held = held) {
            renewals.incrementAndGet()
            renewing.countDown()
            if (holdRenewal) proceed.await()
            "fresh"
        }
        if (refusal != null) server.enqueue(MockResponse.Builder().code(refusal).build())
        server.enqueue(MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                subscriptions.add(webSocket)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closed.countDown()
            }
        }).build())
        live = LiveEvents(InstanceApi(session), scope)
        return session
    }

    private fun cookie() = server.takeRequest(5, TimeUnit.SECONDS)!!.headers["Cookie"]

    @After fun stop() {
        runBlocking(scope.coroutineContext) { live.close() }
        closed.await(2, TimeUnit.SECONDS)
        scope.cancel()
        server.close()
    }

    @Test fun theClientAnswersAServerInitiatedClose() {
        connect()
        live.subscribe(LiveTopic.STATUS) {}
        subscriptions.poll(5, TimeUnit.SECONDS)!!.close(1000, null)
        assertTrue(closed.await(5, TimeUnit.SECONDS))
    }

    @Test fun refusedUpgradeRenewsTheCookieActuallySentAfterACachedLaunch() {
        val session = connect(401, held = true)
        live.subscribe(LiveTopic.STATUS) {}
        session.open("opened")
        assertEquals("rome_session=opened", cookie())
        assertEquals("rome_session=fresh", cookie())
        assertEquals(1, renewals.get())
    }

    @Test fun anotherSubscriptionWaitsForRenewalAndJoinsTheNewSocket() = runBlocking {
        connect(401, holdRenewal = true)
        live.subscribe(LiveTopic.STATUS) {}
        assertEquals("rome_session=old", cookie())
        assertTrue(renewing.await(5, TimeUnit.SECONDS))
        val reads = AtomicInteger()
        val delivered = CountDownLatch(1)
        withContext(scope.coroutineContext) {
            live.subscribe(LiveTopic.chat("c1")) {
                if (it == LiveEvent.Reconnected) reads.incrementAndGet()
                if (it is LiveEvent.Running) delivered.countDown()
            }
        }
        proceed.complete(Unit)
        assertEquals("rome_session=fresh", cookie())
        val socket = List(2) { subscriptions.poll(5, TimeUnit.SECONDS)!! }.first()
        repeat(2) { socket.send("""{"type":"subscribed","topic":"chat.session:c1"}""") }
        socket.send("""{"type":"event","topic":"chat.session:c1","event":"session_running","data":{"sessionId":"c1","running":true}}""")
        assertTrue(delivered.await(5, TimeUnit.SECONDS))
        assertEquals(1, reads.get())
        assertEquals(1, renewals.get())
    }

    @Test fun aForbiddenUpgradeDoesNotRenew() {
        connect(403)
        live.subscribe(LiveTopic.STATUS) {}
        repeat(2) { assertEquals("rome_session=old", cookie()) }
        assertEquals(0, renewals.get())
    }

    @Test fun foregroundWaitsForEachConfirmationAndDeliversItOnlyOnce() = runBlocking {
        connect()
        val reads = CopyOnWriteArrayList<String>()
        val delivered = CountDownLatch(1)
        val topics = listOf(LiveTopic.chat("c1"), LiveTopic.tasks("c1"), LiveTopic.STATUS)
        withContext(scope.coroutineContext) {
            live.pause()
            for (topic in topics) live.subscribe(topic) {
                if (it == LiveEvent.Reconnected) reads.add(topic)
                if (it is LiveEvent.AgentName) delivered.countDown()
            }
            live.resume()
        }
        val socket = List(topics.size) { subscriptions.poll(5, TimeUnit.SECONDS)!! }.first()
        assertTrue(reads.isEmpty())
        for (topic in topics + topics.last()) socket.send("""{"type":"subscribed","topic":"$topic"}""")
        socket.send("""{"type":"event","topic":"chat.status","event":"agent_name_changed","data":{"agentName":"Hex"}}""")
        assertTrue(delivered.await(5, TimeUnit.SECONDS))
        assertEquals(topics, reads.toList())
    }
}
