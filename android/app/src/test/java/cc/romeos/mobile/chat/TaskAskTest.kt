package cc.romeos.mobile.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TaskAskTest {
    private fun card(json: String) = Json.parseToJsonElement(json) as JsonObject

    @Test fun aCardWaitsOnlyWhileOpenAndNewest() {
        val open = card("""{"kind":"question","id":"q","messageId":"m","expired":false}""")
        assertEquals(AskMode.Waiting, AskMode.of(open, latest = true))
        assertEquals(AskMode.Open, AskMode.of(open, latest = false))
        assertNull(AskEnd.of(open, latest = true))
        assertEquals(AskMode.Expired, AskMode.of(card("""{"kind":"question","id":"q","expired":true}"""), latest = true))
        assertEquals(AskMode.Closed, AskMode.of(card("""{"kind":"approval","id":"a","closed":true}"""), latest = true))
    }

    @Test fun aCardRomeCouldNotFindShowsNothingToAnswer() {
        assertEquals(AskMode.Unavailable, AskMode.of(null, latest = true))
        assertEquals(AskMode.Unavailable, AskMode.of(card("""{"kind":"unavailable"}"""), latest = true))
        assertNull(AskEnd.of(card("""{"kind":"unavailable"}"""), latest = true))
    }

    @Test fun foldsToHowItEnded() {
        fun end(outcome: String) = AskEnd.of(card("""{"kind":"approval","id":"a","title":"Send","outcome":$outcome}"""), latest = true)
        assertEquals(AskEnd.Approved, end("""{"kind":"approved"}"""))
        assertEquals(AskEnd.ApprovedRunning, end("""{"kind":"approved","execution":{"state":"running"}}"""))
        assertEquals(AskEnd.ApprovedFailed, end("""{"kind":"approved","execution":{"state":"failed"}}"""))
        assertEquals(AskEnd.Rejected, end("""{"kind":"rejected"}"""))
        assertEquals(AskEnd.TurnedDownNoAnswer, end("""{"kind":"turned_down","reason":"no_response"}"""))
        assertEquals(AskEnd.TurnedDownStopped, end("""{"kind":"turned_down","reason":"task_stopped"}"""))
        assertEquals(
            AskEnd.Answer(Outcome.Dismissed),
            AskEnd.of(card("""{"kind":"question","id":"q","outcome":{"kind":"dismissed"}}"""), latest = true),
        )
    }

    @Test fun titledByWhatItAsked() {
        assertEquals(
            "A? · B?",
            askTitle(card("""{"kind":"question","render":{"props":{"questions":[{"question":"A?"},{"question":"B?"}]}}}""")),
        )
        assertEquals("Send it", askTitle(card("""{"kind":"approval","id":"a","title":"Send it"}""")))
        assertEquals("send message", askTitle(card("""{"kind":"approval","id":"a","title":"","actionName":"core:send_message"}""")))
    }
}
