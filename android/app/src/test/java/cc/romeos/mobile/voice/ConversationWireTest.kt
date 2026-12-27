package cc.romeos.mobile.voice

import cc.romeos.mobile.voice.ConversationWire.Frame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConversationWireTest {
    @Test fun readsWhatRomeSays() {
        val frames = mapOf(
            """{"type":"ready","sampleRate":24000}""" to Frame.Ready(24_000),
            """{"type":"state","state":"thinking"}""" to Frame.State(ConversationState.Thinking),
            """{"type":"heard","settled":"What is ","pending":"next"}""" to Frame.Heard("What is next"),
            """{"type":"heard","settled":"","pending":""}""" to Frame.Heard(""),
            """{"type":"turn","text":"What is next?","inputId":"i1"}""" to Frame.Turn("What is next?", "i1"),
            """{"type":"clear"}""" to Frame.Clear,
            """{"type":"alive"}""" to Frame.Alive,
            """{"type":"ended"}""" to Frame.Ended(null),
            """{"type":"ended","reason":"idle"}""" to Frame.Ended(ConversationStop.Idle),
            """{"type":"error","reason":"chat-refused"}""" to Frame.Error(ConversationStop.ChatRefused),
            // A reason added later still ends the conversation.
            """{"type":"error","reason":"moon-phase"}""" to Frame.Error(ConversationStop.BadRequest),
        )
        for ((text, frame) in frames) assertEquals(text, frame, ConversationWire.parse(text))
    }

    @Test fun leavesWhatItDoesNotActOn() {
        for (text in listOf(
            """{"type":"caption","text":"Hello"}""",
            """{"type":"state","state":"dreaming"}""",
            """{"type":"ready"}""",
            """{"type":"turn","text":"No id"}""",
            "[]", "not json", "",
        )) assertNull(text, ConversationWire.parse(text))
    }

    @Test fun startNamesTheChat() {
        assertEquals("""{"type":"start","chatId":"chat-1","sampleRate":16000}""", ConversationWire.start("chat-1"))
    }
}
