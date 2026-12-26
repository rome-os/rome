package cc.romeos.mobile.node

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudCredential
import cc.romeos.mobile.auth.MemoryStore
import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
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
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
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
    @Volatile private var credential: CloudCredential? = CloudCredential("romemob_token", "DEV-1")
    @Volatile private var cloudDown = false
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

    private fun accept(times: Int = 1) = repeat(times) {
        gateway.enqueue(
            MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    sockets.add(webSocket)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    frames.add(RomeJson.parseToJsonElement(text).jsonObject)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
            }).build(),
        )
    }

    private fun host(vararg capabilities: NodeCapability = arrayOf(device)) = NodeHost(
        scope = scope,
        store = store,
        audit = NodeAuditLog(File(folder.root, "audit.jsonl")),
        capabilities = capabilities.toList(),
        kind = DeviceKind.Phone,
        deviceName = "Pixel",
        credential = { credential },
        gatewayUrl = { if (cloudDown) throw AuthException(AuthError.Network) else "ws://127.0.0.1:${gateway.port}/connect" },
        http = OkHttpClient(),
        pause = {
            waits.add(it)
            delay(5)
        },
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

    private fun online(host: NodeHost): WebSocket {
        accept()
        on {
            host.setLive("device", true)
            host.setFront(true)
        }
        host.awaits(NodeHost.Status.Online)
        return socket()
    }

    @Test fun connectsOnlyOnceItsLiveAccessIsOnAndTheAppIsInFront() {
        val host = host()
        on { host.setFront(true) }
        assertEquals(NodeHost.Status.Off, host.status.value)
        accept()
        on { host.setLive("device", true) }
        host.awaits(NodeHost.Status.Online)
        assertEquals("Bearer romemob_token", gateway.takeRequest().headers["Authorization"])
        // The switch is remembered for the next launch.
        assertEquals(true, host().live.value["device"])
        on { host.setLive("device", false) }
        assertEquals(NodeHost.Status.Off, host.status.value)
        assertEquals(1, gateway.requestCount)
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

    @Test fun leavingTheAppSendsTheRepliesUnderWayFirst() {
        val host = host(device, slow)
        val socket = online(host)
        on { host.setLive("slow", true) }
        ask(socket, "slow.read")
        ask(socket, "system.info")
        reply()
        on { host.setFront(false) }
        assertEquals(NodeHost.Status.Online, host.status.value)
        hold.complete(Unit)
        assertEquals(JsonPrimitive(true), reply().payload["ok"])
        host.awaits(NodeHost.Status.Off)
    }

    @Test fun connectsAgainAfterADropAndWhileRomeCloudIsDown() {
        cloudDown = true
        val host = host()
        on {
            host.setLive("device", true)
            host.setFront(true)
        }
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

    @Test fun removedOrReplacedItStopsUntilTheAppIsBackInFront() {
        val host = host()
        online(host).close(4002, null)
        host.awaits(NodeHost.Status.Stopped(NodeStop.Superseded))
        on { host.sync() }
        assertEquals(NodeHost.Status.Stopped(NodeStop.Superseded), host.status.value)
        accept()
        on {
            host.setFront(false)
            host.setFront(true)
        }
        host.awaits(NodeHost.Status.Online)
        socket().close(4001, null)
        host.awaits(NodeHost.Status.Stopped(NodeStop.Revoked))
        assertEquals(2, gateway.requestCount)
    }

    @Test fun theAccountsEndTurnsEverythingOff() {
        val host = host()
        ask(online(host), "device.status")
        reply()
        on { host.forgetAccount() }
        assertEquals(NodeHost.Status.Off, host.status.value)
        assertEquals(mapOf("device" to false), host.live.value)
        assertTrue(store.keys().isEmpty())
        runBlocking { withTimeout(5_000) { host.answered.first { it == 2 } } }
        on { host.reloadRecent() }
        assertEquals(emptyList<NodeAuditEntry>(), host.recent.value)
    }

    @Test fun withoutTheConsentOrASignInItStaysOff() {
        val host = host()
        credential = null
        on {
            host.setLive("device", true)
            host.setFront(true)
        }
        assertEquals(NodeHost.Status.Off, host.status.value)
        accept()
        credential = CloudCredential("romemob_token", "DEV-1")
        on { host.sync() }
        host.awaits(NodeHost.Status.Online)
        credential = null
        on { host.sync() }
        assertEquals(NodeHost.Status.Off, host.status.value)
    }

    // Reports

    private val reports = CopyOnWriteArrayList<JsonObject>()
    @Volatile private var lands = true
    @Volatile private var clock = 0L
    private val newlyConnected = CopyOnWriteArrayList<String>()

    private fun connections(host: NodeHost) = DeviceConnections(
        context = ApplicationProvider.getApplicationContext<Context>(),
        scope = scope,
        node = host,
        store = store,
        deviceName = "Pixel",
        installId = "install-1",
        deviceId = { credential?.deviceSessionId?.lowercase() },
        send = {
            reports.add(it)
            lands
        },
        onConnected = { newlyConnected.add(it.id) },
        now = { clock },
    )

    private val JsonObject.device get() = getValue("device").jsonObject
    private val JsonObject.listed get() = getValue("connections").jsonArray

    @Test fun tellsTheRomeOfEachConnectionInBothLanguages() {
        val connections = connections(host())
        on { connections.report().join() }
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

    @Test fun aPermissionIsReportedAsAndroidHasIt() {
        val phone = FakeCalendar().apply { granted = false }
        val host = host(CalendarCapability(DeviceKind.Phone, phone))
        val connections = connections(host)
        fun reported() = reports.last().listed.single().jsonObject
        on { connections.report().join() }
        assertEquals("unknown", reported().getValue("permission").jsonPrimitive.content)
        assertEquals("apple_calendar", reported().getValue("feeds").jsonPrimitive.content)
        assertEquals("calendar", reported().getValue("icon").jsonPrimitive.content)
        assertEquals(
            listOf("read", "read", "read", "write", "write", "write"),
            reported().getValue("operations").jsonArray.map { it.jsonObject.getValue("access").jsonPrimitive.content },
        )

        phone.granted = true
        on { connections.connect("apple_calendar") }
        assertEquals(setOf("apple_calendar"), connections.connected.value)
        assertEquals(listOf("apple_calendar"), newlyConnected)
        assertEquals("granted", reported().getValue("permission").jsonPrimitive.content)
        assertEquals(JsonPrimitive(true), reported()["live"])

        // Its switch off leaves it connected; Android taking the permission back does not.
        on {
            host.setLive("apple_calendar", false)
            connections.report().join()
        }
        assertEquals(setOf("apple_calendar"), connections.connected.value)
        on { host.setLive("apple_calendar", true) }
        phone.granted = false
        on { connections.report().join() }
        assertEquals(emptySet<String>(), connections.connected.value)
        assertEquals("denied", reported().getValue("permission").jsonPrimitive.content)
        assertEquals(JsonPrimitive(false), reported()["live"])

        on { connections.forgetAccount() }
        phone.granted = true
        on { connections.report().join() }
        assertEquals(emptySet<String>(), connections.connected.value)
    }

    @Test fun theSameReportGoesAgainOnlyWhenForcedLostOrOld() {
        val connections = connections(host())
        lands = false
        on { connections.report().join() }
        lands = true
        on { connections.report().join() }
        on { connections.report().join() }
        assertEquals(2, reports.size)
        on { connections.report(force = true).join() }
        assertEquals(3, reports.size)
        clock += DeviceConnections.RESEND_AFTER_MILLIS
        on { connections.report().join() }
        assertEquals(4, reports.size)
    }

    @Test fun connectingTurnsLiveAccessOnAndWaitsForTheReport() {
        val host = host()
        val connections = connections(host)
        on { connections.connect("device") }
        assertEquals(true, host.live.value["device"])
        assertEquals(JsonPrimitive(true), reports.last().listed.single().jsonObject["live"])
    }

    @Test fun signingOutLeavesTheRomeNoConnection() {
        val connections = connections(host())
        val last = CopyOnWriteArrayList<JsonObject>()
        on { connections.reportNone("dev-1") { last.add(it) } }
        assertEquals(JsonArray(emptyList()), last.single().listed)
        assertEquals("dev-1", last.single().device.getValue("id").jsonPrimitive.content)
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
