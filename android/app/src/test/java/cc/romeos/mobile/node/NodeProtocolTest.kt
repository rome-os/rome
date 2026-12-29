package cc.romeos.mobile.node

import android.os.BatteryManager
import android.os.PowerManager
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class NodeProtocolTest {
    @Test fun readsARequest() {
        val request = NodeProtocol.request("""{"id":"r1","from":"inst-1","payload":{"type":"request","action":"device.status","args":{}}}""")!!
        assertEquals(NodeRequest("r1", "inst-1", "device.status", buildJsonObject {}), request)
        assertNull(NodeProtocol.request("""{"id":"r1","from":"a","payload":{"type":"request","action":"system.info","args":null}}""")!!.args)
    }

    @Test fun ignoresWhatIsNotARequest() {
        for (text in listOf(
            "not json",
            "[1,2]",
            """{"id":"r1","type":"error","code":"target_unavailable"}""",
            """{"id":"r1","from":"a","payload":{"type":"response","ok":true,"result":1}}""",
            """{"id":"r1","from":"a","payload":"request"}""",
            """{"id":"r1","from":"a","payload":{"type":"request"}}""",
            """{"id":"r1","from":"a","payload":{"type":"request","action":7}}""",
            """{"id":"r1","payload":{"type":"request","action":"system.info"}}""",
            """{"from":"a","payload":{"type":"request","action":"system.info"}}""",
            """{"id":"a b","from":"a","payload":{"type":"request","action":"system.info"}}""",
        )) assertNull(text, NodeProtocol.request(text))
    }

    @Test fun idsFollowTheGatewaysRules() {
        assertEquals(true, NodeProtocol.isValidId("a".repeat(128)))
        for (id in listOf("", "a".repeat(129), "a b", "a\nb")) assertEquals(id, false, NodeProtocol.isValidId(id))
    }

    @Test fun repliesToTheSender() {
        val request = NodeRequest("r1", "inst-1", "x")
        assertEquals(
            RomeJson.parseToJsonElement("""{"id":"r1","to":"inst-1","payload":{"type":"response","ok":true,"result":{"steps":5}}}"""),
            RomeJson.parseToJsonElement(NodeProtocol.reply(request, NodeResult.Ok(buildJsonObject { put("steps", 5) }))),
        )
        assertEquals(
            RomeJson.parseToJsonElement("""{"id":"r1","to":"inst-1","payload":{"type":"response","ok":false,"error":{"code":"invalid_args","message":"No."}}}"""),
            RomeJson.parseToJsonElement(NodeProtocol.reply(request, NodeResult.Failed("invalid_args", "No."))),
        )
    }

    @Test fun theGatewayIsSecureOrThisDevice() {
        for (url in listOf("wss://gateway.romeos.cc/ws", "wss://gw.example:8443/a/b", "ws://localhost:8787/ws", "ws://127.0.0.1:8787/ws", "ws://[::1]:8787/ws")) assertEquals(url, GatewayUrl.parse(url))
        for (url in listOf(
            "ws://gateway.romeos.cc/ws", "ws://localhost.evil.example/ws", "ws://192.168.1.5:8787/ws", "wss://user:pw@gw.example/ws", "wss://user@gw.example/ws",
            "wss://gw.example/ws?token=abc", "wss://gw.example/ws#frag", "https://gw.example/ws", "wss://", "", "gw.example", null,
        )) assertNull(url, GatewayUrl.parse(url))
    }

    @Test fun backsOffFromOneSecondToAMinute() {
        assertEquals(listOf(1L, 2, 4, 8, 16, 32, 60, 60, 60), (0..8).map { NodeBackoff.millis(it, 0.5) / 1000 })
        assertEquals(3000, NodeBackoff.millis(2, 0.0))
        assertEquals(60_000, NodeBackoff.millis(400, 0.5))
    }

    @Test fun onlyRevokedAndReplacedStop() {
        assertEquals(NodeStop.Revoked, NodeStop.of(4001))
        assertEquals(NodeStop.Superseded, NodeStop.of(4002))
        for (code in listOf(1000, 1005, 1008, 4003, 4004, null)) assertNull(NodeStop.of(code))
    }

    @Test fun aCardsLinkNamesAConnectionOfTheOpenRome() {
        val origin = "https://me.romeos.cc".toHttpUrl()
        assertEquals("device", DeviceConnections.linked("https://me.romeos.cc/connections/device/device", origin))
        assertEquals("device", DeviceConnections.linked("https://me.romeos.cc/connections/device/device/", origin))
        for (link in listOf(
            "https://other.romeos.cc/connections/device/device", "https://me.romeos.cc/connections/device/", "https://me.romeos.cc/connections/device/a/b",
            "https://me.romeos.cc/connections", "https://github.com/login", "nonsense",
        )) assertNull(link, DeviceConnections.linked(link, origin))
    }

    @Test fun deviceStatusSaysWhatTheSystemTells() {
        assertEquals(0.18, DeviceStatus.level(18, 100)!!, 0.0)
        assertEquals(0.67, DeviceStatus.level(2, 3)!!, 0.0)
        assertNull(DeviceStatus.level(-1, 100))
        assertEquals("charging", DeviceStatus.batteryState(BatteryManager.BATTERY_STATUS_CHARGING, plugged = true))
        assertEquals("full", DeviceStatus.batteryState(BatteryManager.BATTERY_STATUS_FULL, plugged = true))
        assertEquals("unplugged", DeviceStatus.batteryState(BatteryManager.BATTERY_STATUS_DISCHARGING, plugged = false))
        // Held at a charge limit.
        assertEquals("not_charging", DeviceStatus.batteryState(BatteryManager.BATTERY_STATUS_NOT_CHARGING, plugged = true))
        assertEquals("unknown", DeviceStatus.batteryState(-1, plugged = false))
        assertEquals("none", DeviceStatus.network(null))
        assertEquals(
            listOf("nominal", "fair", "fair", "serious", "critical", "critical"),
            listOf(
                PowerManager.THERMAL_STATUS_NONE, PowerManager.THERMAL_STATUS_LIGHT, PowerManager.THERMAL_STATUS_MODERATE,
                PowerManager.THERMAL_STATUS_SEVERE, PowerManager.THERMAL_STATUS_CRITICAL, PowerManager.THERMAL_STATUS_SHUTDOWN,
            ).map(DeviceStatus::thermalState),
        )
        val status = DeviceStatus(null, "unknown", false, "wifi", false, false, null, "9", "1.0")
        assertNull(status.json["batteryLevel"])
        assertNull(status.json["thermalState"])
        assertEquals(JsonPrimitive("wifi"), status.json["network"])
        assertNotNull(status.json["osVersion"])
    }
}
