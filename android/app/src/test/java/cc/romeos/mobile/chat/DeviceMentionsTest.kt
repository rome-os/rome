package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDevice
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.ui.copiedDevices
import cc.romeos.mobile.ui.inMenuOrder
import cc.romeos.mobile.ui.shownDevices
import java.io.File
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Naming a device in a message: its link, what the field shows for it, and the devices offered. */
class DeviceMentionsTest {
    /** The cases the dashboard and iOS read too. */
    @Test fun sharedCases() {
        val cases = RomeJson.decodeFromString<JsonArray>(File("../../tests/fixtures/device-mentions.json").readText())
        assertTrue(cases.isNotEmpty())
        for (example in cases) {
            example as JsonObject
            fun JsonObject.text(key: String) = (getValue(key) as JsonPrimitive).content
            val case = example.text("case")
            val text = example.text("text")
            val parts = (example.getValue("parts") as JsonArray).map {
                if (it is JsonObject) DeviceLinks.Piece.Device(it.text("id"), it.text("name")) else DeviceLinks.Piece.Text((it as JsonPrimitive).content)
            }
            assertEquals(case, parts, DeviceLinks.pieces(text))
            assertEquals(case, example.text("plain"), DeviceLinks.plain(text))
            // A copy of what the field shows reads the same.
            assertEquals(case, example.text("plain"), copiedDevices(shownDevices(text)))
        }
    }

    @Test fun readsADeviceLinkAndNoOther() {
        assertEquals("24674d86", DeviceLinks.deviceId("#rome-device=24674d86"))
        assertEquals("a b", DeviceLinks.deviceId("#rome-device=a%20b"))
        for (href in listOf("#rome-device=", "#rome-device=%FF", "#rome-task=c1", null)) assertEquals(null, DeviceLinks.deviceId(href))
    }

    @Test fun aNameWithSignsOfItsOwnIsReadBack() {
        val link = DeviceLinks.markdown("Ray's [old]\nMac (16\") \$1+", "a/b")
        assertEquals("[@Ray's old Mac (16\") \$1+](#rome-device=a%2Fb)", link)
        assertEquals(listOf(DeviceLinks.Piece.Device("a/b", "Ray's old Mac (16\") \$1+")), DeviceLinks.pieces(link))
        assertEquals("[@Device](#rome-device=a)", DeviceLinks.markdown("[]", "a"))
    }

    @Test fun aDeviceRightAfterAnExclamationMarkIsNotSentAsAnImage() {
        val mac = "[@Mac](#rome-device=a)"
        assertEquals("Use this! $mac and that!! $mac", DeviceLinks.sent("Use this!$mac and that!!$mac"))
        for (text in listOf("Use $mac!", "Hi! $mac$mac", "![cat](cat.png)", "Hi!@Mac")) assertEquals(text, DeviceLinks.sent(text))
    }

    @Test fun anAtStartsADeviceUnlessItIsInsideAWord() {
        for (text in listOf("@", "on @", "放到@", "on\n@")) assertTrue(text, startsDevice(text, text.length - 1))
        for (text in listOf("ray@", "", "a_@", "@a", "/@", "https://example.com/@")) assertFalse(text, startsDevice(text, text.length - 1))
    }

    @Test fun listsTheConnectedOnesFirst() {
        fun device(name: String, status: String) = ChatDevice(name, name, status = status)
        val devices = listOf(device("Tower", "not_connected"), device("phone", "connected"), device("Mac", "connected"), device("Air", "unknown"))
        assertEquals(listOf("Mac", "phone", "Air", "Tower"), devices.inMenuOrder().map { it.name })
    }
}
