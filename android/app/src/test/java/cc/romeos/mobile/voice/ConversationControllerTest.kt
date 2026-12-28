package cc.romeos.mobile.voice

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Rome's one conversation, as the pages and the notification see it. */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationControllerTest {
    private val sockets = mutableListOf<FakeSocket>()
    private val front = MutableStateFlow(true)
    private val shown = mutableSetOf("a", "b", "made")
    private val words = mutableListOf<String>()

    private val phone = object : ConversationPhone {
        val log = mutableListOf<String>()
        val sound = FakeAudio()
        lateinit var interruptions: AudioInterruptions
        override fun audio(interruptions: AudioInterruptions) = sound.also { this.interruptions = interruptions }
        override fun watchNetwork(onChange: (Boolean) -> Unit): () -> Unit = {}
        override fun show(control: ConversationControl) { log += "show" }
        override fun setMuted(muted: Boolean) { log += "muted $muted" }
        override fun hide() { log += "hide" }
    }

    private inner class Words(val chat: String) : ConversationWords {
        override fun voiceHeard(words: String) { this@ConversationControllerTest.words += "$chat heard $words" }
        override fun voiceTurnSent(text: String, inputId: String) { this@ConversationControllerTest.words += "$chat sent $text $inputId" }
        override fun voiceTurnsRefused() { this@ConversationControllerTest.words += "$chat refused" }
    }

    private fun TestScope.controller() = ConversationController(
        backgroundScope, phone, front,
        words = { chat -> Words(chat).takeIf { chat in shown } },
        connect = { listener -> FakeSocket(listener).also { sockets += it } },
    )

    private fun TestScope.started() = controller().also {
        it.start("a")
        runCurrent()
        sockets.last().ready()
        runCurrent()
    }

    @Test fun oneAtATimeAndItGoesOnElsewhere() = runTest {
        val calls = started()
        calls.start("b")
        runCurrent()
        assertEquals(1, sockets.size)
        val call = calls.call.value
        assertTrue(call.runsIn("a"))
        assertFalse(call.runsIn("b"))
        assertTrue(call.runsElsewhere("b"))
        assertTrue(call.runsElsewhere(null))
        assertFalse(call.runsElsewhere("a"))
        calls.end()
        assertFalse(calls.call.value.active)
        assertNull(calls.call.value.notice)
        assertEquals(listOf("show", "hide"), phone.log)
    }

    @Test fun muteIsToldOnceToTheNotification() = runTest {
        val calls = started()
        calls.toggleMute()
        calls.setMuted(true)
        assertTrue(calls.call.value.muted)
        assertEquals(0f, calls.level())
        calls.setMuted(false)
        assertEquals(listOf("show", "muted true", "muted false"), phone.log)
        assertEquals(0.25f, calls.level())
        sockets.last().state("speaking")
        runCurrent()
        assertEquals(0.75f, calls.level())
    }

    @Test fun wordsShowInItsChatButNotWhileRomeSpeaks() = runTest {
        val calls = started()
        val rome = sockets.last()
        rome.says("""{"type":"heard","settled":"What","pending":""}""")
        rome.state("speaking")
        rome.state("listening")
        rome.says("""{"type":"turn","text":"What?","inputId":"i1"}""")
        runCurrent()
        assertEquals(listOf("a heard What", "a heard ", "a heard What", "a heard ", "a sent What? i1"), words)
        words.clear()
        // Its chat is closed: nothing to show them in, until a page shows it again.
        shown.clear()
        rome.says("""{"type":"heard","settled":"More","pending":""}""")
        runCurrent()
        assertTrue(words.isEmpty())
        shown += "a"
        calls.chatShown()
        assertEquals(listOf("a heard More"), words)
    }

    @Test fun aRefusedTurnIsTakenBack() = runTest {
        started()
        sockets.last().says("""{"type":"error","reason":"chat-refused"}""")
        runCurrent()
        assertEquals("a refused", words.last())
    }

    @Test fun aReasonWithNoFaultGoesAfterItWasSeen() = runTest {
        val calls = started()
        front.value = false
        sockets.last().says("""{"type":"ended","reason":"idle"}""")
        runCurrent()
        advanceTimeBy(60_000)
        assertEquals(ConversationStop.Idle, calls.call.value.notice)
        front.value = true
        advanceTimeBy(ConversationController.NOTICE_MS - 1)
        assertEquals(ConversationStop.Idle, calls.call.value.notice)
        advanceTimeBy(2)
        assertNull(calls.call.value.notice)
    }

    @Test fun aFaultStaysUntilTheGuardiansNextEditThere() = runTest {
        val calls = started()
        sockets.last().says("""{"type":"error","reason":"time-limit"}""")
        runCurrent()
        advanceTimeBy(60_000)
        calls.left("a")
        calls.edited("b")
        assertEquals(ConversationStop.TimeLimit, calls.call.value.notice)
        calls.edited("a")
        assertNull(calls.call.value.notice)
    }

    @Test fun aRefusedMicrophoneSaysSo() = runTest {
        val calls = controller()
        calls.blocked("a")
        assertEquals("a", calls.call.value.chatId)
        assertEquals(ConversationStop.MicrophoneBlocked, calls.call.value.notice)
        assertTrue(phone.log.isEmpty())
    }

    @Test fun anotherAppThatKeepsTheAudioEndsIt() = runTest {
        val calls = started()
        phone.interruptions.began()
        phone.interruptions.ended()
        assertTrue(calls.call.value.active)
        phone.interruptions.kept()
        assertEquals(ConversationStop.Interrupted, calls.call.value.notice)
    }

    @Test fun aBlankPagesConversationMovesToItsChat() = runTest {
        val calls = controller()
        calls.start("new") { "made" }
        assertTrue(calls.call.value.makingChat)
        assertTrue(calls.call.value.runsIn("new"))
        runCurrent()
        assertFalse(calls.call.value.makingChat)
        assertTrue(calls.call.value.runsIn("made"))
        assertEquals(listOf<Any>(ConversationWire.start("made")), sockets.single().sent)
    }
}
