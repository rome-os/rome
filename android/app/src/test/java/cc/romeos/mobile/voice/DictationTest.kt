package cc.romeos.mobile.voice

import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class DictationTest {
    private class Session(scope: CoroutineScope) : WebSocket, Microphone {
        val sent = mutableListOf<Any>()
        val words = mutableListOf<String>()
        val ends = mutableListOf<VoiceStop?>()
        var releases = 0
        var canceled = false
        lateinit var audio: (ByteString?) -> Unit
        lateinit var listener: WebSocketListener
        val dictation = Dictation(scope, this, { listener = it; this }, words::add, ends::add)

        override fun start(onAudio: (ByteString?) -> Unit) { audio = onAudio }
        var reading = false
        override fun stop() {
            releases++
            if (!reading) audio(null)
        }
        override fun request() = Request.Builder().url("https://example.com/ws/voice-input").build()
        override fun queueSize() = 0L
        override fun send(text: String) = sent.add(text)
        override fun send(bytes: ByteString) = sent.add(bytes)
        override fun close(code: Int, reason: String?) = true
        override fun cancel() { canceled = true }

        fun open() = listener.onOpen(this, Response.Builder().request(request()).protocol(Protocol.HTTP_1_1).code(101).message("Switching Protocols").build())
        fun message(text: String) = listener.onMessage(this, text)
    }

    private fun chunk(index: Int) = ByteArray(3200) { index.toByte() }.toByteString()

    @Test fun delayedConnectionsSendEveryChunkInOrderBeforeLiveAudio() = runTest {
        for (seconds in listOf(2, 6)) {
            val session = Session(backgroundScope)
            session.dictation.start()
            val early = List(seconds * 10, ::chunk)
            for (chunk in early) {
                advanceTimeBy(100)
                session.audio(chunk)
            }
            assertTrue(session.sent.isEmpty())
            session.open()
            runCurrent()
            session.audio(chunk(99))
            session.dictation.stop()
            session.audio(chunk(100))
            assertEquals("""{"type":"start","sampleRate":16000,"bufferedMs":${seconds * 1000}}""", session.sent.first())
            assertEquals(early + chunk(99), session.sent.drop(1).dropLast(1))
            assertEquals(VoiceWire.STOP, session.sent.last())
            session.message("""{"type":"ended"}""")
            runCurrent()
            assertEquals(listOf(null), session.ends)
            assertEquals(1, session.releases)
        }
    }

    @Test fun stopBeforeOpenFlushesOnlyWhatWasRecordedAndWaitsForFinalText() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        session.audio(chunk(1))
        session.dictation.stop()
        assertTrue(session.dictation.finishing)
        session.dictation.stop()
        session.audio(chunk(2))
        assertEquals(1, session.releases)
        assertTrue(session.sent.isEmpty())
        advanceTimeBy(6_000)
        session.open()
        runCurrent()
        assertEquals(listOf("""{"type":"start","sampleRate":16000,"bufferedMs":100}""", chunk(1), VoiceWire.STOP), session.sent)
        advanceTimeBy(4_000)
        session.message("""{"type":"text","settled":"last word"}""")
        session.message("""{"type":"ended"}""")
        runCurrent()
        assertEquals(listOf("last word"), session.words)
        assertEquals(listOf(null), session.ends)
    }

    @Test fun lateHandshakeAllowsTimeForTheFirstHeartbeat() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        advanceTimeBy(7_500)
        session.open()
        advanceTimeBy(1_000)
        session.message("""{"type":"alive"}""")
        runCurrent()
        assertTrue(session.ends.isEmpty())
        session.dictation.cancel()
    }

    @Test fun stopDrainsTheLastReadButBackgroundDiscardsIt() = runTest {
        for (background in listOf(false, true)) {
            val session = Session(backgroundScope)
            session.dictation.start()
            session.reading = true
            session.dictation.stop()
            session.open()
            runCurrent()
            assertEquals(listOf(VoiceWire.start(0)), session.sent)
            if (background) session.dictation.cancel()
            session.audio(chunk(1))
            session.audio(null)
            if (background) {
                assertEquals(listOf(VoiceWire.start(0)), session.sent)
                assertTrue(session.canceled)
            } else {
                assertEquals(listOf(VoiceWire.start(0), chunk(1), VoiceWire.STOP), session.sent)
            }
            assertEquals(1, session.releases)
        }
    }

    @Test fun cancelDuringConnectDropsAudioAndIgnoresLateOpen() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        session.audio(chunk(1))
        session.open()
        session.dictation.cancel()
        runCurrent()
        assertTrue(session.sent.isEmpty())
        assertTrue(session.canceled)
        assertEquals(1, session.releases)
        assertEquals(listOf(null), session.ends)
    }

    @Test fun backgroundKeepsTheLastDraftAndIgnoresLateCallbacks() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        session.open()
        session.message("""{"type":"text","pending":"heard"}""")
        runCurrent()
        session.dictation.cancel()
        session.message("""{"type":"text","settled":"late"}""")
        session.listener.onFailure(session, IOException(), null)
        session.audio(chunk(2))
        runCurrent()
        assertEquals(listOf(VoiceWire.start(0)), session.sent)
        assertEquals(listOf("heard"), session.words)
        assertEquals(listOf(null), session.ends)
        assertEquals(1, session.releases)
        assertTrue(session.canceled)
    }

    @Test fun unopenedSocketTimesOutEvenAfterStop() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        advanceTimeBy(6_000)
        session.dictation.stop()
        advanceTimeBy(2_000)
        session.open()
        runCurrent()
        assertEquals(listOf(VoiceStop.ConnectionLost), session.ends)
        assertTrue(session.sent.isEmpty())
        assertTrue(session.canceled)
    }

    @Test fun captureIsBoundedEvenIfTheStartupTimerHasNotRun() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        repeat(80) { session.audio(chunk(it)) }
        assertTrue(session.ends.isEmpty())
        session.audio(chunk(80))
        assertEquals(listOf(VoiceStop.ConnectionLost), session.ends)
        assertEquals(1, session.releases)
    }

    @Test fun heartbeatsResetTheSilenceTimeoutButCannotExtendStopForever() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        session.open()
        session.message("""{"type":"alive"}""")
        advanceTimeBy(2_000)
        session.message("""{"type":"alive"}""")
        advanceTimeBy(2_000)
        assertTrue(session.ends.isEmpty())
        advanceTimeBy(1_001)
        assertEquals(listOf(VoiceStop.ConnectionLost), session.ends)

        val stopping = Session(backgroundScope)
        stopping.dictation.start()
        stopping.open()
        runCurrent()
        stopping.dictation.stop()
        advanceTimeBy(19_000)
        stopping.message("""{"type":"alive"}""")
        advanceTimeBy(1_001)
        assertEquals(listOf(VoiceStop.ConnectionLost), stopping.ends)
    }

    @Test fun failedCaptureOrConnectionReleasesTheMicrophone() = runTest {
        val session = Session(backgroundScope)
        session.dictation.start()
        session.audio(null)
        assertEquals(listOf(VoiceStop.MicrophoneFailed), session.ends)
        assertEquals(1, session.releases)
        val offline = Session(backgroundScope)
        offline.dictation.start()
        offline.listener.onFailure(offline, IOException(), null)
        runCurrent()
        assertEquals(listOf(VoiceStop.ConnectionLost), offline.ends)
        assertEquals(1, offline.releases)
    }

    @Test fun aHoldActsOnceTheLastWordsAreIn() = runTest {
        val session = Session(backgroundScope)
        val order = mutableListOf<String>()
        val dictation = Dictation(backgroundScope, session, { session.listener = it; session }, { order += it }, { order += "end" })
        dictation.start()
        session.open()
        dictation.stop { order += "act" }
        session.message("""{"type":"text","settled":"call mom"}""")
        runCurrent()
        assertEquals(listOf("call mom"), order)
        session.message("""{"type":"ended"}""")
        runCurrent()
        assertEquals(listOf("call mom", "end", "act"), order)
    }

    @Test fun aHoldActsOnNothingWhenNothingWasHeardOrListeningEndsAnotherWay() = runTest {
        val ends = listOf<(Session) -> Unit>(
            { it.message("""{"type":"ended"}""") },
            { it.message("""{"type":"text","settled":" "}"""); it.message("""{"type":"ended"}""") },
            { it.message("""{"type":"text","settled":"call"}"""); it.message("""{"type":"error","reason":"time-limit"}""") },
            { it.message("""{"type":"text","settled":"call"}"""); it.listener.onFailure(it, IOException(), null) },
            { it.message("""{"type":"text","settled":"call"}"""); runCurrent(); it.dictation.cancel() },
        )
        for (end in ends) {
            val session = Session(backgroundScope)
            var acted = false
            session.dictation.start()
            session.open()
            session.dictation.stop { acted = true }
            end(session)
            runCurrent()
            assertEquals(1, session.ends.size)
            assertTrue(!acted)
        }
    }

    /** The header's phone starts its conversation after listening, words or none, but not over an error. */
    @Test fun aCallWaitsForListeningToEndButNotForWords() = runTest {
        for (failed in listOf(false, true)) {
            val session = Session(backgroundScope)
            var acted = false
            session.dictation.start()
            session.open()
            assertTrue(!session.dictation.acts)
            session.dictation.stop(needsWords = false) { acted = true }
            assertTrue(session.dictation.acts)
            session.message(if (failed) """{"type":"error","reason":"time-limit"}""" else """{"type":"ended"}""")
            runCurrent()
            assertEquals(!failed, acted)
        }
    }

    @Test fun soundComesInEvenStepsAndNeverLagsBehind() {
        val sound = SoundSteps()
        val loud = ByteArray(1600) { if (it % 2 == 1) 0x40 else 0 }
        sound.take((ByteArray(1600) + loud).toByteString())
        assertEquals(0f, sound.next())
        assertTrue(sound.next()!! > 0.5f)
        assertEquals(null, sound.next())
        repeat(10) { sound.take(chunk(1)) }
        assertEquals(8, generateSequence { sound.next() }.count())
    }
}
