package cc.romeos.mobile.voice

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** One conversation, from its first call to its end (VoiceConversationTests on iOS). */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationTest {
    private val sockets = mutableListOf<FakeSocket>()
    private val audio = FakeAudio()
    private val states = mutableListOf<ConversationState>()
    private val heard = mutableListOf<String>()
    private val turns = mutableListOf<Pair<String, String>>()
    private val ends = mutableListOf<ConversationStop?>()
    private var network: (Boolean) -> Unit = {}

    private fun TestScope.conversation(makeChat: (suspend () -> String?)? = null) = Conversation(
        scope = backgroundScope,
        audio = audio,
        connect = { listener -> FakeSocket(listener).also { sockets += it } },
        chatId = "chat-1",
        makeChat = makeChat,
        watchNetwork = { network = it; {} },
        onState = states::add,
        onHeard = heard::add,
        onTurn = { text, id -> turns += text to id },
        onEnded = ends::add,
    )

    /** One that Rome answered. */
    private fun TestScope.running() = conversation().also {
        it.start()
        runCurrent()
        sockets.single().ready()
        runCurrent()
    }

    /** Rome's `alive` every second, for `seconds`. */
    private fun TestScope.goesOn(seconds: Int) = repeat(seconds) {
        advanceTimeBy(1_000)
        sockets.last().says("""{"type":"alive"}""")
        runCurrent()
    }

    @Test fun theFirstWordsGoRightBehindStart() = runTest {
        conversation().start()
        runCurrent()
        audio.microphone(sound("a"))
        audio.microphone(sound("b"))
        assertEquals(listOf(ConversationWire.start("chat-1"), sound("a"), sound("b")), sockets.single().sent)
    }

    @Test fun aSlowFirstConnectionKeepsOnlyTheFirstSeconds() = runTest {
        conversation().start()
        runCurrent()
        val rome = sockets.single()
        rome.opening = true
        // 100 ms at a time, for the 8 seconds the socket takes to open.
        val chunks = List(80) { ByteArray(VoiceWire.CHUNK_BYTES) { _ -> it.toByte() }.toByteString() }
        chunks.forEach(audio.microphone)
        assertEquals(chunks.take(30), rome.chunks)
        rome.opening = false
        rome.ready()
        runCurrent()
        audio.microphone(sound("now"))
        assertEquals(chunks.take(30) + sound("now"), rome.chunks)
        assertTrue(ends.isEmpty())
    }

    @Test fun aTurnIsHeardSentAndAnswered() = runTest {
        running()
        val rome = sockets.single()
        rome.says("""{"type":"heard","settled":"What is ","pending":"next"}""")
        rome.says("""{"type":"turn","text":"What is next?","inputId":"i1"}""")
        rome.state("thinking")
        rome.state("speaking")
        rome.plays(sound("reply"))
        rome.says("""{"type":"clear"}""")
        runCurrent()
        assertEquals(listOf("What is next", ""), heard)
        assertEquals(listOf("What is next?" to "i1"), turns)
        assertEquals(listOf(ConversationState.Thinking, ConversationState.Speaking), states)
        assertEquals(listOf(sound("reply")), audio.played)
        assertEquals("clear", audio.log.last())
    }

    @Test fun endSaysStopAndEndsOnce() = runTest {
        val conversation = running()
        conversation.end()
        conversation.end()
        assertEquals(ConversationWire.STOP, sockets.single().sent.last())
        assertTrue(sockets.single().closed)
        assertEquals(listOf<ConversationStop?>(null), ends)
        assertEquals(1, audio.log.count { it == "close" })
        // Nothing goes up after it, and nothing calls again.
        audio.microphone(sound("late"))
        advanceTimeBy(60_000)
        assertTrue(sockets.single().chunks.isEmpty())
        assertEquals(1, sockets.size)
    }

    @Test fun romeHangsUpWhenNoOneSpeaks() = runTest {
        running()
        goesOn(3)
        sockets.single().says("""{"type":"ended","reason":"idle"}""")
        runCurrent()
        assertEquals(listOf<ConversationStop?>(ConversationStop.Idle), ends)
    }

    @Test fun mutedAudioStaysOnThePhone() = runTest {
        val conversation = running()
        conversation.setMuted(true)
        audio.microphone(sound("secret"))
        conversation.setMuted(false)
        audio.microphone(sound("said"))
        assertEquals(listOf(sound("said")), sockets.single().chunks)
    }

    @Test fun aRefusalOrADropBeforeRomeAnswersEndsIt() = runTest {
        conversation().start()
        runCurrent()
        sockets.single().says("""{"type":"error","reason":"unavailable"}""")
        runCurrent()
        conversation().start()
        runCurrent()
        sockets.last().drop()
        runCurrent()
        assertEquals(listOf<ConversationStop?>(ConversationStop.Unavailable, ConversationStop.ConnectionLost), ends)
    }

    @Test fun aDroppedConnectionCallsAgainAndGoesOn() = runTest {
        running()
        sockets.single().drop()
        runCurrent()
        assertEquals(ConversationState.Thinking, states.last())
        advanceTimeBy(ConversationWire.RECONNECT_EVERY_MS + 1)
        assertEquals(2, sockets.size)
        // Until Rome is ready again, the microphone's audio is dropped, not queued up.
        audio.microphone(sound("early"))
        assertEquals(listOf<Any>(ConversationWire.start("chat-1")), sockets.last().sent)
        sockets.last().ready()
        runCurrent()
        audio.microphone(sound("on"))
        assertEquals(listOf(sound("on")), sockets.last().chunks)
        // The window is over with the answer: it goes on past it.
        goesOn(40)
        assertTrue(ends.isEmpty())
        // What the old connection says late is nobody's.
        sockets.first().says("""{"type":"ended"}""")
        runCurrent()
        assertTrue(ends.isEmpty())
    }

    @Test fun silenceIsADropAndTheWindowEnds() = runTest {
        running()
        advanceTimeBy(ConversationWire.QUIET_MS + 1)
        assertTrue(sockets.single().canceled)
        // Every call after it fails too.
        repeat(20) {
            advanceTimeBy(ConversationWire.RECONNECT_EVERY_MS + 1)
            if (!sockets.last().canceled) sockets.last().drop()
            runCurrent()
        }
        assertEquals(listOf<ConversationStop?>(ConversationStop.ConnectionLost), ends)
    }

    @Test fun offlineWaitsForTheNetwork() = runTest {
        running()
        network(false)
        advanceTimeBy(10_000)
        assertEquals(1, sockets.size)
        network(true)
        runCurrent()
        assertEquals(2, sockets.size)
    }

    @Test fun aPhoneCallPausesItAndItsEndResumesIt() = runTest {
        val conversation = running()
        conversation.interrupted()
        goesOn(60)
        assertTrue(ends.isEmpty())
        conversation.resumeAudio()
        assertEquals(listOf("start", "pause", "resume"), audio.log)
        goesOn(700)
        assertTrue(ends.isEmpty())
    }

    @Test fun aShortSoundThatPausedNothingLeavesTheAudioAlone() = runTest {
        val conversation = running()
        conversation.resumeAudio()
        assertEquals(listOf("start"), audio.log)
        // Nor does it once a phone call is over.
        conversation.interrupted()
        conversation.resumeAudio()
        conversation.resumeAudio()
        assertEquals(listOf("start", "pause", "resume"), audio.log)
    }

    @Test fun aPauseThatNeverEndsEndsIt() = runTest {
        val conversation = running()
        conversation.interrupted()
        // The phone is still in the call when the app comes to the front.
        audio.refuses = true
        conversation.cameToFront()
        goesOn(601)
        assertEquals(listOf<ConversationStop?>(ConversationStop.Interrupted), ends)
    }

    @Test fun aConnectionDroppedDuringAPhoneCallGetsAWholeWindowAfterIt() = runTest {
        val conversation = running()
        conversation.interrupted()
        network(false)
        advanceTimeBy(ConversationWire.RECONNECT_WINDOW_MS * 2)
        assertTrue(ends.isEmpty())
        conversation.resumeAudio()
        advanceTimeBy(ConversationWire.RECONNECT_WINDOW_MS - 1_000)
        assertTrue(ends.isEmpty())
        advanceTimeBy(2_000)
        assertEquals(listOf<ConversationStop?>(ConversationStop.ConnectionLost), ends)
    }

    @Test fun aMicrophoneThatFailsEndsIt() = runTest {
        audio.refuses = true
        conversation().start()
        runCurrent()
        assertEquals(listOf<ConversationStop?>(ConversationStop.MicrophoneFailed), ends)
        assertTrue(sockets.single().canceled)
        audio.refuses = false
        running2()
        audio.lost()
        assertEquals(2, ends.size)
    }

    private fun TestScope.running2() {
        conversation().start()
        runCurrent()
        sockets.last().ready()
        runCurrent()
    }

    @Test fun aNewChatIsMadeFirstAndEndsItWithoutAReasonWhenItCannotBe() = runTest {
        conversation(makeChat = { "made" }).start()
        runCurrent()
        assertEquals(listOf<Any>(ConversationWire.start("made")), sockets.single().sent)
        conversation(makeChat = { null }).start()
        runCurrent()
        assertEquals(listOf<ConversationStop?>(null), ends)
        assertEquals(1, sockets.size)
        assertFalse(audio.log.isEmpty())
    }
}
