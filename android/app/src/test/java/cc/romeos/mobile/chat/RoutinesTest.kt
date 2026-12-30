package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.RoutineRef
import java.io.IOException
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoutinesTest {
    private fun card(draft: String, key: String? = "chat-routine:1") =
        """{"type":"routine_draft_card","toolUseId":"t1"${key?.let { ""","routineKey":"$it"""" } ?: ""},"draft":$draft}"""

    private fun draft(trigger: String, extra: String = "") =
        """{"name":"Friday summary","sentence":"","watchLabel":"Every Friday at 9:00 AM","thenSummary":"Summarize the week","trigger":{"type":"$trigger","rrule":"FREQ=WEEKLY"},"actionName":"concierge:run_prompt","args":{"prompt":"hi"}$extra}"""

    private fun part(json: String): RoutineDraftPart =
        (Part.parse("[$json]").single() as Part.RoutineDraft).part

    private val words: (RoutineCard.Word) -> String = { it.name }

    @Test fun aCardReadsItsRoutineAndWhatToMakeItFrom() {
        val part = part(card(draft("schedule", ",\"filterSummary\":\"\"")))
        assertEquals("Friday summary", part.name)
        assertEquals(RoutineDraftPart.Trigger.Schedule, part.trigger)
        assertEquals("chat-routine:1", part.routineKey)
        assertNull(part.filterSummary)
        assertEquals("concierge:run_prompt", part.spec!!.actionName)
        assertEquals("FREQ=WEEKLY", (part.spec.trigger["rrule"] as JsonPrimitive).content)
    }

    @Test fun aCardWithoutANameShowsOnlyOnTheWebAndOneWithoutAnActionCannotBeTurnedOn() {
        assertEquals(Part.WebOnly(), Part.parse("""[{"type":"routine_draft_card","toolUseId":"t1","draft":{}}]""").single())
        val part = part(card("""{"name":"Old","trigger":{"type":"event"}}""", key = null))
        assertNull(part.spec)
        assertFalse(RoutineCard.offersTurnOn(part, RoutineStatus.NotOn))
        assertNull(RoutineCard.createBody(part, "c1"))
    }

    @Test fun thePreviewSaysWhatRunsBeforeItIsOn() {
        val generic = part(card(draft("event", ""","filterSummary":"from Dana","preview":{"kind":"generic","title":"Text you","summary":"A short summary","fields":[{"label":"To","value":"Telegram"}]}""")))
        assertEquals(
            listOf(
                RoutineCard.Line(RoutineCard.Label.Watches, "Every Friday at 9:00 AM"),
                RoutineCard.Line(RoutineCard.Label.OnlyWhen, "from Dana"),
                RoutineCard.Line(RoutineCard.Label.Then, "Text you"),
            ),
            RoutineCard.lines(generic, details = false, words = words),
        )
        assertEquals(
            listOf(
                RoutineCard.Line(RoutineCard.Label.Details, "A short summary"),
                RoutineCard.Line(RoutineCard.Label.Field("To"), "Telegram"),
                RoutineCard.Line(RoutineCard.Label.Action, "concierge:run_prompt", code = true),
            ),
            RoutineCard.lines(generic, details = true, words = words).drop(3),
        )
        val message = part(card(draft("manual", ""","watchLabel":"","preview":{"kind":"sensitive_message","text":"Good morning","channel":"telegram"}""")))
        assertEquals(
            listOf(
                RoutineCard.Line(RoutineCard.Label.Runs, "WhenYouRunIt"),
                RoutineCard.Line(RoutineCard.Label.Then, "SendAMessage"),
                RoutineCard.Line(RoutineCard.Label.Details, "Good morning"),
                RoutineCard.Line(RoutineCard.Label.Channel, "telegram"),
                RoutineCard.Line(RoutineCard.Label.Action, "concierge:run_prompt", code = true),
            ),
            RoutineCard.lines(message, details = true, words = words),
        )
    }

    @Test fun theStatusFindsTheRoutineByKeyElseByNameAmongUnkeyedOnes() {
        val keyed = part(card(draft("schedule")))
        assertEquals(RoutineStatus.NotOn, RoutineStatus.find(keyed, listOf(RoutineRef("r0", "Friday summary"))))
        assertEquals(RoutineStatus.On("r1"), RoutineStatus.find(keyed, listOf(RoutineRef("r1", "Other", "chat-routine:1"))))
        assertEquals(RoutineStatus.Paused("r1"), RoutineStatus.find(keyed, listOf(RoutineRef("r1", key = "chat-routine:1", enabled = false))))
        val old = part(card(draft("schedule"), key = null))
        assertEquals(RoutineStatus.NotOn, RoutineStatus.find(old, listOf(RoutineRef("r2", "Friday summary", "chat-routine:x"))))
        assertEquals(RoutineStatus.On("r3"), RoutineStatus.find(old, listOf(RoutineRef("r3", "Friday summary"))))
        assertTrue(RoutineCard.offersTurnOn(keyed, RoutineStatus.NotOn))
        // Unread routines could hide one already made: no Turn it on yet.
        assertFalse(RoutineCard.offersTurnOn(keyed, null))
        assertFalse(RoutineCard.offersTurnOn(keyed, RoutineStatus.On("r1")))
    }

    @Test fun turnItOnSendsTheSpecTheKeyAndTheChat() {
        val body = RoutineCard.createBody(part(card(draft("schedule"))), "concierge")!!
        assertEquals(
            RomeJson.parseToJsonElement(
                """{"name":"Friday summary","trigger":{"type":"schedule","rrule":"FREQ=WEEKLY"},"actionName":"concierge:run_prompt","args":{"prompt":"hi"},"enabled":true,"key":"chat-routine:1","chatId":"concierge"}""",
            ),
            body,
        )
        val noKey = RoutineCard.createBody(part(card(draft("event", ""","args":null"""), key = null)), "")!!
        assertFalse("key" in noKey || "chatId" in noKey)
    }

    @Test fun aFailureSaysTheServersReasonElseWhetherTheRomeWasReached() {
        assertEquals(TurnOnFailure.Said("Unknown action"), TurnOnFailure.of(ApiException(400, """{"error":"Unknown action"}""")))
        assertEquals(TurnOnFailure.Failed, TurnOnFailure.of(ApiException(500, "oops")))
        assertEquals(TurnOnFailure.Offline, TurnOnFailure.of(IOException("down")))
    }

    @Test fun theTranscriptDrawsTheCardAsAReply() {
        val message = cc.romeos.mobile.net.ChatMessage("m1", "c1", "t1", "assistant", "[" + card(draft("schedule")) + "]", "2026-12-18T10:00:00Z")
        val rows = Transcript.rows(listOf(message), emptyList())
        assertTrue(rows.any { it is Row.RoutineDraft && it.part.name == "Friday summary" })
        assertTrue(UnreadAtOpen.isReply(message))
    }
}
