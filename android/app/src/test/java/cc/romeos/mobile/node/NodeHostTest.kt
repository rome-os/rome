package cc.romeos.mobile.node

import android.Manifest
import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudCredential
import cc.romeos.mobile.auth.MemoryStore
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The device against a Gateway of its own: real sockets, with the backoff's waits skipped. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NodeHostTest {
    @get:Rule val folder = TemporaryFolder()
    private val gateway = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val store = MemoryStore()
    private val sockets = LinkedBlockingQueue<WebSocket>()
    private val frames = LinkedBlockingQueue<JsonObject>()
    private val waits = CopyOnWriteArrayList<Long>()

    private val upgrades = CopyOnWriteArrayList<Call>()
    private val credential = CloudCredential("romemob_token", "DEV-1")
    @Volatile private var cloudDown = false

    /** The wait before the next try lasts until it is cut short. */
    @Volatile private var endless = false

    /** How far the host's clock is ahead. */
    private val later = AtomicLong()

    /** Runs before Rome Cloud says where the Gateway is. */
    @Volatile private var lookup: suspend () -> Unit = {}
    private val lookups = AtomicInteger()
    private val hold = CompletableDeferred<Unit>()

    /** A capability whose `slow.read` waits for [hold]. */
    private val slow = object : NodeCapability {
        override val id = "slow"
        override val prefix = "slow"
        override val name = "Slow"
        override val title = cc.romeos.mobile.R.string.device_capability
        override val summary = cc.romeos.mobile.R.string.device_capability_summary
        override val personal = true
        override val actions = listOf(NodeAction("slow.read", "", JsonObject(emptyMap()), emptyList()))
        override suspend fun run(action: String, args: JsonElement?): NodeResult {
            hold.await()
            return NodeResult.Ok(JsonObject(emptyMap()))
        }
    }
    private val device = DeviceCapability(DeviceKind.Phone) { DeviceStatus(0.18, "unplugged", false, "wifi", false, false, "nominal", "16", "1.0") }

    @Before fun start() = gateway.start()

    @After fun stop() {
        scope.cancel()
        gateway.close()
    }

    /** Answers with a socket that closes when it is asked to: the server cannot stop over one left open. */
    private fun upgrade() = MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            sockets.add(webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            frames.add(RomeJson.parseToJsonElement(text).jsonObject)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }
    }).build()

    private fun accept(times: Int = 1) = repeat(times) { gateway.enqueue(upgrade()) }

    private fun host(vararg capabilities: NodeCapability = arrayOf(device)) = NodeHost(
        store = store,
        audit = NodeAuditLog(File(folder.root, "audit.jsonl")),
        capabilities = capabilities.toList(),
        kind = DeviceKind.Phone,
        deviceName = "Pixel",
        gatewayUrl = {
            lookups.incrementAndGet()
            lookup()
            if (cloudDown) throw AuthException(AuthError.Network) else "ws://127.0.0.1:${gateway.port}/connect"
        },
        http = OkHttpClient.Builder().addInterceptor { chain ->
            upgrades.add(chain.call())
            chain.proceed(chain.request())
        }.build(),
        pause = {
            waits.add(it)
            if (endless) awaitCancellation() else delay(5)
        },
        nanoTime = { System.nanoTime() + later.get() },
    )

    /** Runs on the host's own thread, as the app runs it on the main one. */
    private fun <T> on(block: suspend () -> T): T = runBlocking { withContext(scope.coroutineContext) { block() } }

    private fun NodeHost.awaits(status: NodeHost.Status) = runBlocking { withTimeout(5_000) { this@awaits.status.first { it == status } } }

    private fun socket(): WebSocket = sockets.poll(5, TimeUnit.SECONDS)!!

    private fun ask(socket: WebSocket, action: String, id: String = "r1", args: String = "{}") =
        socket.send("""{"id":"$id","from":"inst-1","payload":{"type":"request","action":"$action","args":$args}}""")

    private fun reply(): JsonObject = frames.poll(5, TimeUnit.SECONDS)!!
    private val JsonObject.payload get() = getValue("payload").jsonObject
    private val JsonObject.error get() = payload.getValue("error").jsonObject.getValue("code").jsonPrimitive.content

    private fun serve(host: NodeHost): Job = scope.launch { host.serve(credential) }

    private fun online(host: NodeHost): WebSocket {
        accept()
        on { host.setLive("device", true) }
        serve(host)
        host.awaits(NodeHost.Status.Online)
        return socket()
    }

    @Test fun connectsOnlyWhileItsLiveAccessIsOn() {
        val host = host()
        val serving = serve(host)
        assertEquals(NodeHost.Status.Off, host.status.value)
        accept()
        on { host.setLive("device", true) }
        host.awaits(NodeHost.Status.Online)
        assertEquals("Bearer romemob_token", gateway.takeRequest().headers["Authorization"])
        // The switch is remembered for the next launch.
        assertEquals(true, host().live.value["device"])
        on { host.setLive("device", false) }
        host.awaits(NodeHost.Status.Off)
        assertEquals(1, gateway.requestCount)
        accept()
        on { host.setLive("device", true) }
        host.awaits(NodeHost.Status.Online)
        on { serving.cancelAndJoin() }
        assertEquals(NodeHost.Status.Off, host.status.value)
    }

    @Test fun answersWithTheBatteryAndNetworkAndWritesItDown() {
        val host = host()
        val socket = online(host)
        ask(socket, "device.status")
        val reply = reply()
        assertEquals("inst-1", reply.getValue("to").jsonPrimitive.content)
        assertEquals(JsonPrimitive(0.18), reply.payload.getValue("result").jsonObject["batteryLevel"])
        ask(socket, "device.status", args = """{"x":1}""")
        assertEquals("invalid_args", reply().error)
        ask(socket, "health.stats")
        assertEquals("unsupported_action", reply().error)
        runBlocking { withTimeout(5_000) { host.answered.first { it == 3 } } }
        on { host.reloadRecent() }
        assertEquals(listOf("unsupported_action", "invalid_args", null), host.recent.value.map { it.errorCode })
    }

    @Test fun systemInfoSaysWhatThePhoneCanDoAndIsNotRecorded() {
        val host = host(device, slow)
        val socket = online(host)
        ask(socket, "system.info")
        val info = reply().payload.getValue("result").jsonObject
        assertEquals("android", info.getValue("platform").jsonPrimitive.content)
        assertEquals("Pixel", info.getValue("name").jsonPrimitive.content)
        assertEquals(listOf("system.info", "device.status", "slow.read"), info.getValue("actions").jsonArray.map { it.jsonPrimitive.content })
        assertEquals(listOf("on", "off"), info.getValue("capabilities").jsonArray.map { it.jsonObject.getValue("state").jsonPrimitive.content })
        ask(socket, "slow.read")
        assertEquals("live_off", reply().error)
        on { host.reloadRecent() }
        assertEquals(listOf("slow.read"), host.recent.value.map { it.action })
    }

    @Test fun overFourAtOnceAreBusy() {
        val host = host(device, slow)
        val socket = online(host)
        on { host.setLive("slow", true) }
        repeat(4) { ask(socket, "slow.read", id = "s$it") }
        ask(socket, "device.status", id = "over")
        val refused = reply()
        assertEquals("over", refused.getValue("id").jsonPrimitive.content)
        assertEquals("busy", refused.error)
        ask(socket, "system.info", id = "info")
        assertEquals("info", reply().getValue("id").jsonPrimitive.content)
        hold.complete(Unit)
        assertEquals(setOf("s0", "s1", "s2", "s3"), List(4) { reply().getValue("id").jsonPrimitive.content }.toSet())
    }

    @Test fun aRequestCutOffWithItsConnectionHasNoOutcome() {
        val host = host(device, slow)
        accept()
        on { host.setLive("slow", true) }
        val serving = serve(host)
        ask(socket(), "slow.read")
        runBlocking { withTimeout(5_000) { while (host.recent.value.isEmpty()) on { host.reloadRecent() } } }
        on {
            serving.cancelAndJoin()
            host.reloadRecent()
        }
        hold.complete(Unit)
        assertNull(host.recent.value.single().outcome)
    }

    @Test fun aSocketStillConnectingIsCutSoItNeverTakesTheNextOnesPlace() {
        val held = CountDownLatch(1)
        gateway.dispatcher = object : Dispatcher() {
            private val asked = AtomicInteger()
            override fun dispatch(request: RecordedRequest): MockResponse {
                // The first upgrade is answered only after the second one opened.
                if (asked.getAndIncrement() == 0) held.await(5, TimeUnit.SECONDS)
                return upgrade()
            }
        }
        val host = host()
        on { host.setLive("device", true) }
        val first = serve(host)
        runBlocking { withTimeout(5_000) { while (gateway.requestCount == 0) delay(5) } }
        on { first.cancelAndJoin() }
        assertTrue(upgrades.single().isCanceled())
        serve(host)
        host.awaits(NodeHost.Status.Online)
        held.countDown()
    }

    @Test fun connectsAgainAfterADropAndWhileRomeCloudIsDown() {
        cloudDown = true
        val host = host()
        on { host.setLive("device", true) }
        serve(host)
        runBlocking { withTimeout(5_000) { while (waits.size < 3) delay(5) } }
        assertTrue("backs off: $waits", waits[0] in 750..1250 && waits[1] in 1500..2500 && waits[2] in 3000..5000)
        cloudDown = false
        accept(2)
        host.awaits(NodeHost.Status.Online)
        socket().close(1001, null)
        socket()
        host.awaits(NodeHost.Status.Online)
        assertEquals(2, gateway.requestCount)
    }

    @Test fun aNetworkThatArrivesEndsTheWaitAndLeavesAConnectionAlone() {
        cloudDown = true
        endless = true
        val host = host()
        on { host.setLive("device", true) }
        serve(host)
        runBlocking { withTimeout(5_000) { while (waits.isEmpty()) delay(5) } }
        cloudDown = false
        accept()
        on { host.retry() }
        host.awaits(NodeHost.Status.Online)
        on { host.retry() }
        ask(socket(), "device.status")
        assertEquals("true", reply().payload.getValue("ok").jsonPrimitive.content)
        assertEquals(1, gateway.requestCount)
    }

    @Test fun aRetryLeavesATryUnderWayAndFollowsOneThatFails() {
        endless = true
        val answer = CompletableDeferred<Unit>()
        lookup = { answer.await() }
        val host = host()
        on { host.setLive("device", true) }
        serve(host)
        runBlocking { withTimeout(5_000) { while (lookups.get() == 0) delay(5) } }
        on { host.retry() }
        on { host.retry() }
        assertEquals(1, lookups.get())
        // It fails, and the next one does not wait, though this one's wait would never end.
        lookup = {}
        accept()
        answer.completeExceptionally(AuthException(AuthError.Network))
        host.awaits(NodeHost.Status.Online)
        assertEquals(2, lookups.get())
        // One that lands leaves nothing to follow: a later drop waits.
        socket().close(1001, null)
        runBlocking { withTimeout(5_000) { while (waits.isEmpty()) delay(5) } }
        assertEquals(2, lookups.get())
    }

    @Test fun aRetryLeavesATryThatLandsAlone() {
        endless = true
        val answer = CompletableDeferred<Unit>()
        lookup = { answer.await() }
        val host = host()
        accept()
        on { host.setLive("device", true) }
        serve(host)
        runBlocking { withTimeout(5_000) { while (lookups.get() == 0) delay(5) } }
        on { host.retry() }
        answer.complete(Unit)
        host.awaits(NodeHost.Status.Online)
        socket().close(1001, null)
        runBlocking { withTimeout(5_000) { while (waits.isEmpty()) delay(5) } }
        host.awaits(NodeHost.Status.Connecting)
        assertEquals(1, lookups.get())
    }

    @Test fun replacedItComesBackAfterAWaitThatGrowsUntilOneHolds() {
        val host = host()
        accept(9)
        on { host.setLive("device", true) }
        serve(host)
        val minute = 60_000L
        repeat(7) { socket().close(4002, null) }
        val held = socket()
        host.awaits(NodeHost.Status.Online)
        assertEquals(listOf(1, 2, 4, 8, 16, 30, 30).map { it * minute }, waits.toList())
        later.set(TimeUnit.MINUTES.toNanos(10))
        held.close(4002, null)
        socket()
        assertEquals(minute, waits.last())
    }

    @Test fun replacedItSaysSoAndLastsWhileItWaitsAndComesToTheFrontAtOnce() {
        endless = true
        val host = host()
        accept()
        on { host.setLive("device", true) }
        serve(host)
        socket().close(4002, null)
        host.awaits(NodeHost.Status.Stopped(NodeStop.Superseded))
        assertTrue(host.status.value.lasts)
        accept()
        on { host.retry() }
        host.awaits(NodeHost.Status.Online)
    }

    @Test fun removedItStopsUntilItIsAskedAgain() {
        val host = host()
        accept()
        on { host.setLive("device", true) }
        serve(host)
        socket().close(4001, null)
        host.awaits(NodeHost.Status.Stopped(NodeStop.Revoked))
        assertFalse(host.status.value.lasts)
        accept()
        on { host.retry() }
        socket().close(4001, null)
        host.awaits(NodeHost.Status.Stopped(NodeStop.Revoked))
        // Or a switch is turned on.
        accept()
        on { host.setLive("device", true) }
        host.awaits(NodeHost.Status.Online)
        assertTrue(waits.isEmpty())
        assertEquals(3, gateway.requestCount)
    }

    @Test fun theAccountsEndTurnsEverythingOffAndEmptiesTheLog() {
        val host = host()
        ask(online(host), "device.status")
        reply()
        on {
            host.forgetAccount()
            host.clearLog()
        }
        host.awaits(NodeHost.Status.Off)
        assertEquals(mapOf("device" to false), host.live.value)
        assertTrue(store.keys().isEmpty())
        on { host.reloadRecent() }
        assertEquals(emptyList<NodeAuditEntry>(), host.recent.value)
    }

    @Test fun theLogIsEmptyAtOnceWhileTheOldAccountsWorkIsStillEnding() {
        val host = host(slow)
        accept()
        on { host.setLive("slow", true) }
        serve(host)
        ask(socket(), "slow.read")
        runBlocking { withTimeout(5_000) { while (File(folder.root, "audit.jsonl").length() == 0L) delay(5) } }
        on { host.forgetAccount() }
        on { host.reloadRecent() }
        assertEquals(emptyList<NodeAuditEntry>(), host.recent.value)
        hold.complete(Unit)
        Thread.sleep(50)
        on { host.reloadRecent() }
        assertEquals(emptyList<NodeAuditEntry>(), host.recent.value)
    }

    // Reports

    private val reports = CopyOnWriteArrayList<JsonObject>()
    @Volatile private var lands = true

    private fun connections(host: NodeHost) = DeviceConnections(
        context = ApplicationProvider.getApplicationContext<Context>(),
        node = host,
        store = store,
        deviceName = "Pixel",
        installId = "install-1",
        pause = {
            waits.add(it)
            delay(5)
        },
    )

    private fun report(connections: DeviceConnections): Job = scope.launch {
        connections.serve("dev-1") {
            reports.add(it)
            lands
        }
    }

    private fun awaitReports(count: Int) = runBlocking { withTimeout(5_000) { while (reports.size < count) delay(5) } }
    private val JsonObject.device get() = getValue("device").jsonObject
    private val JsonObject.listed get() = getValue("connections").jsonArray

    @Test fun tellsTheRomeOfEachConnectionInBothLanguages() {
        report(connections(host()))
        awaitReports(1)
        val report = reports.single()
        assertEquals("dev-1", report.device.getValue("id").jsonPrimitive.content)
        assertEquals("android", report.device.getValue("platform").jsonPrimitive.content)
        assertEquals("install-1", report.device.getValue("originId").jsonPrimitive.content)
        val device = report.listed.single().jsonObject
        assertEquals("device", device.getValue("capability").jsonPrimitive.content)
        assertEquals(JsonPrimitive(false), device["live"])
        assertEquals("not_needed", device.getValue("permission").jsonPrimitive.content)
        assertEquals("设备", device.getValue("labels").jsonObject.getValue("zh-CN").jsonObject.getValue("title").jsonPrimitive.content)
        assertEquals("Device", device.getValue("labels").jsonObject.getValue("en").jsonObject.getValue("title").jsonPrimitive.content)
        assertEquals("device.status", device.getValue("operations").jsonArray.single().jsonObject.getValue("name").jsonPrimitive.content)
    }

    @Test fun tellsTheRomeOfEachChangeAndAgainUntilItLands() {
        val host = host()
        val reporting = report(connections(host))
        awaitReports(1)
        lands = false
        on { host.setLive("device", true) }
        awaitReports(3)
        lands = true
        awaitReports(4)
        Thread.sleep(50)
        // Landed: nothing more goes until something changes, or another Rome opens.
        val sent = reports.size
        assertEquals(JsonPrimitive(true), reports.last().listed.single().jsonObject["live"])
        Thread.sleep(50)
        assertEquals(sent, reports.size)
        on { reporting.cancelAndJoin() }
        report(connections(host))
        awaitReports(sent + 1)
    }

    @Test fun aReportGoesAgainWhenTheSessionCouldNotBeRenewed() {
        val cookies = CopyOnWriteArrayList<String>()
        gateway.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                cookies.add(request.headers["Cookie"].orEmpty())
                return MockResponse.Builder().code(if (cookies.last() == "rome_session=new") 200 else 401).body("{}").build()
            }
        }
        // The network is away for the first renewal.
        val renewals = AtomicInteger()
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${gateway.port}", "old") { if (renewals.getAndIncrement() == 0) null else "new" })
        val host = host()
        on { host.setLive("device", true) }
        val connections = connections(host)
        scope.launch { connections.serve("dev-1") { api.lands(it) } }
        // Returns once the Rome was told.
        on { connections.connect("device") }
        assertEquals(listOf("rome_session=old", "rome_session=old", "rome_session=new"), cookies)
        assertEquals(listOf(30_000L), waits)
    }

    @Test fun connectingTurnsLiveAccessOnAndWaitsForTheReport() {
        val host = host()
        val connections = connections(host)
        report(connections)
        on { connections.connect("device") }
        assertEquals(true, host.live.value["device"])
        assertEquals(JsonPrimitive(true), reports.last().listed.single().jsonObject["live"])
    }

    @Test fun aPermissionIsReportedAsAndroidHasIt() {
        val app = shadowOf(ApplicationProvider.getApplicationContext<Application>())
        val permissions = arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
        val host = host(CalendarCapability(DeviceKind.Phone, ApplicationProvider.getApplicationContext()))
        val connections = connections(host)
        fun reported() = reports.last().listed.single().jsonObject
        report(connections)
        awaitReports(1)
        assertEquals("unknown", reported().getValue("permission").jsonPrimitive.content)
        assertEquals("calendar", reported().getValue("icon").jsonPrimitive.content)
        assertEquals(listOf("read", "write"), reported().getValue("operations").jsonArray.map { it.jsonObject.getValue("access").jsonPrimitive.content })

        app.grantPermissions(*permissions)
        on { connections.connect("apple_calendar") }
        assertEquals(setOf("apple_calendar"), connections.connected.value)
        assertEquals("granted", reported().getValue("permission").jsonPrimitive.content)
        assertEquals(JsonPrimitive(true), reported()["live"])

        // Its switch off leaves it connected. Android taking the permission back does not.
        val sent = reports.size
        on { host.setLive("apple_calendar", false) }
        awaitReports(sent + 1)
        assertEquals(setOf("apple_calendar"), connections.connected.value)
        on { host.setLive("apple_calendar", true) }
        awaitReports(sent + 2)
        app.denyPermissions(*permissions)
        on { connections.refresh() }
        awaitReports(sent + 3)
        assertEquals(emptySet<String>(), connections.connected.value)
        assertEquals("denied", reported().getValue("permission").jsonPrimitive.content)
        assertEquals(JsonPrimitive(false), reported()["live"])
        assertEquals(false, host.live.value["apple_calendar"])

        on { connections.forgetAccount() }
        app.grantPermissions(*permissions)
        assertEquals(emptySet<String>(), connections.connected.value)
    }

    @Test fun signingOutLeavesTheRomeNoConnection() {
        val none = connections(host()).none("dev-1")
        assertEquals(JsonArray(emptyList()), none.listed)
        assertEquals("dev-1", none.device.getValue("id").jsonPrimitive.content)
    }

    @Test fun aCardWaitsForItsSheet() {
        val connections = connections(host())
        val first = scope.async { connections.ask("device") }
        val one = runBlocking { withTimeout(5_000) { connections.request.first { it != null } } }!!
        // A second card takes the sheet: the first was declined.
        val second = scope.async { connections.ask("device") }
        assertFalse(runBlocking { first.await() })
        val two = runBlocking { withTimeout(5_000) { connections.request.first { it != null && it !== one } } }!!
        on { two.finish(true) }
        assertTrue(runBlocking { second.await() })
        assertNull(connections.request.value)
    }
}
