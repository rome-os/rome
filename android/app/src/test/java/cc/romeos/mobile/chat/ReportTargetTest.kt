package cc.romeos.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReportTargetTest {
    private val target = ReportTarget("chat-1", "msg-1", "The reply.")

    @Test fun theBodySaysWhatItIsTheNoteTheIdsThenTheReply() {
        assertEquals(
            "Reported reply (Android)\nReason: Made up facts\nChat: chat-1\nMessage: msg-1\n\nThe reply.",
            target.body("  Made up facts \n"),
        )
    }

    @Test fun noNoteSaysNoneGiven() {
        assertTrue(target.body(" ").contains("\nReason: none given\n"))
    }

    @Test fun theContextCarriesTheKindAndIds() {
        assertEquals(mapOf("kind" to "report", "chatId" to "chat-1", "messageId" to "msg-1"), target.context)
    }

    @Test fun aLongReplyIsCutToTheServersLimit() {
        val body = ReportTarget("c", "m", "a".repeat(10_000)).body("")
        assertEquals(ReportTarget.BODY_LIMIT, body.length)
        assertTrue(body.endsWith("a…"))
    }

    @Test fun theCutNeverSplitsAnEmoji() {
        // Each 😀 is two UTF-16 units; whatever the room, the cut lands between two of them.
        for (pad in 0..1) {
            val body = ReportTarget("c", "m", "x".repeat(pad) + "😀".repeat(3_000)).body("")
            assertTrue(body.length <= ReportTarget.BODY_LIMIT)
            val beforeEllipsis = body[body.length - 2]
            assertTrue("cut inside a surrogate pair", !beforeEllipsis.isHighSurrogate())
        }
    }

    @Test fun aLongNoteNeverPushesOutTheIds() {
        val body = target.body("n".repeat(5_000))
        assertTrue(body.contains("Reason: " + "n".repeat(ReportTarget.NOTE_LIMIT) + "\nChat: chat-1\nMessage: msg-1\n"))
        assertTrue(body.endsWith("The reply."))
    }

    @Test fun fitKeepsShortTextWhole() {
        assertEquals("abc", ReportTarget.fit("abc", 3))
        assertEquals("ab", ReportTarget.fit("abc", 2))
        assertEquals("", ReportTarget.fit("😀", 1))
    }
}
