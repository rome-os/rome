package cc.romeos.mobile.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VoiceWireTest {
    @Test fun readsTheInstancesFrames() {
        assertEquals(VoiceWire.Frame.Text("Hello ", "wor"), VoiceWire.parse("""{"type":"text","settled":"Hello ","pending":"wor"}"""))
        assertEquals(VoiceWire.Frame.Alive, VoiceWire.parse("""{"type":"alive"}"""))
        assertEquals(VoiceWire.Frame.Ended, VoiceWire.parse("""{"type":"ended"}"""))
        assertEquals(VoiceWire.Frame.Error("service-refused", "insufficient_credits"), VoiceWire.parse("""{"type":"error","reason":"service-refused","detail":"insufficient_credits"}"""))
        assertNull(VoiceWire.parse("""{"type":"other"}"""))
    }

    @Test fun stopReasonsNameRomeCloudsRefusals() {
        assertEquals(VoiceStop.Credits, VoiceStop.of("service-refused", "insufficient_credits"))
        assertEquals(VoiceStop.NoSpeech, VoiceStop.of("no-speech", null))
        assertEquals(VoiceStop.Error, VoiceStop.of("provider-refused", null))
    }

    @Test fun dictatedWordsJoinTheDraft() {
        assertEquals("Book it for Tuesday", VoiceWire.join("Book it", "for Tuesday"))
        assertEquals("Tuesday", VoiceWire.join("", " Tuesday "))
        assertEquals("Note: buy milk", VoiceWire.join("Note: ", "buy milk"))
        assertEquals("明天下午三点", VoiceWire.join("明天", "下午三点"))
        assertEquals("Book it", VoiceWire.join("Book it", " "))
    }

    @Test fun audioGoesInTenthsOfASecond() {
        assertEquals(3200, VoiceWire.CHUNK_BYTES)
    }
}
