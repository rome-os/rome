package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDevice
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.ui.inMenuOrder
import java.io.File
import kotlinx.serialization.Serializable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Naming a device in a message: the link, the field's `@name`, and the menu. */
class DeviceMentionsTest {
    @Serializable
    private data class Case(val case: String, val text: String, val picked: List<Picked>, val sent: String) {
        @Serializable
        data class Picked(val id: String, val label: String)
    }

    /** The cases the dashboard and iOS read too: what the field shows, and what it sends. */
    @Test fun sharedCases() {
        val cases = RomeJson.decodeFromString<List<Case>>(File("../../tests/fixtures/device-mentions.json").readText())
        assertTrue(cases.isNotEmpty())
        for (example in cases) {
            val picked = example.picked.map { PickedDevice(it.id, it.label) }
            assertEquals(example.case, example.sent, DeviceMentions.linked(example.text, picked))
            // The field shows the draft as it was typed.
            assertEquals(example.case, example.text, DeviceMentions.shown(example.sent).text)
            assertEquals(example.case, example.text, DeviceLinks.plain(example.sent))
        }
    }

    @Test fun readsADeviceLinkAndNoOther() {
        assertEquals("24674d86", DeviceLinks.deviceId("#rome-device=24674d86"))
        assertEquals("a b", DeviceLinks.deviceId("#rome-device=a%20b"))
        for (href in listOf("#rome-device=", "#rome-device=%FF", "#rome-task=c1", null)) assertEquals(null, DeviceLinks.deviceId(href))
    }

    @Test fun aNameWithSignsOfItsOwnIsReadBack() {
        val label = DeviceMentions.label("Ray's [old] Mac (16\") \$1+", "a/b", emptyList())
        assertEquals("Ray's old Mac (16\") \$1+", label)
        val sent = DeviceMentions.linked("On @$label now", listOf(PickedDevice("a/b", label)))
        assertEquals("On [@$label](#rome-device=a%2Fb) now", sent)
        assertEquals("On @$label now", DeviceLinks.plain(sent))
    }

    @Test fun twoDraftsWithOneNameKeepBothDevices() {
        val shown = DeviceMentions.shown("[@Pixel](#rome-device=a)\n\n[@Pixel](#rome-device=b)")
        assertEquals("@Pixel\n\n@Pixel (2)", shown.text)
        assertEquals("[@Pixel](#rome-device=a)\n\n[@Pixel (2)](#rome-device=b)", DeviceMentions.linked(shown.text, shown.picked))
    }

    @Test fun findsTheNameBeingTyped() {
        fun token(text: String, vararg picked: String) =
            DeviceMentions.token(text, text.length, picked.map { PickedDevice(it, it) })
        assertEquals(DeviceMentions.Token(0, ""), token("@"))
        assertEquals(DeviceMentions.Token(2, "mac"), token("放到@mac"))
        assertEquals(DeviceMentions.Token(3, "Mac mi"), token("😀 @Mac mi"))
        assertEquals(DeviceMentions.Token(0, "Macb"), token("@Macb", "Mac"))
        for (text in listOf("@Mac", "@Mac ")) assertEquals(text, null, token(text, "Mac"))
        for (text in listOf("ray@mac", "@ mac", "@mac\nmini", "")) assertEquals(text, null, token(text))
        assertEquals(null, DeviceMentions.token("@", 0, emptyList()))
    }

    @Test fun listsTheConnectedOnesFirst() {
        fun device(name: String, status: String) = ChatDevice(name, name, status = status)
        val devices = listOf(device("Tower", "not_connected"), device("phone", "connected"), device("Mac", "connected"), device("Air", "unknown"))
        assertEquals(listOf("Mac", "phone", "Air", "Tower"), devices.inMenuOrder().map { it.name })
    }
}
