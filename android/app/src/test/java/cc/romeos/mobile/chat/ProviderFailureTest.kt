package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.TraceSummary
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderFailureTest {
    private val now = Instant.parse("2026-12-18T10:00:00Z")
    private val utc = ZoneOffset.UTC

    private fun failure(json: String) = ProviderFailurePart.of(RomeJson.parseToJsonElement(json) as JsonObject)!!

    @Test fun readsACardAsTheServerWritesIt() {
        val part = failure(
            """{"type":"provider_failure","provider":"anthropic","reason":"quota","until":"2026-12-18T14:20:00Z","continues":true,
            "alternatives":["openai","rome_credits"],"alternativeModels":{"openai":"gpt-6.3-astra"},"chatId":"c1","card":"wait",
            "detail":"429 Too Many Requests"}""",
        )
        assertEquals("anthropic", part.provider)
        assertEquals(ProviderFailurePart.Kind.Wait, part.kind)
        assertEquals(listOf("openai", "rome_credits"), part.alternatives)
        assertEquals(mapOf("openai" to "gpt-6.3-astra"), part.alternativeModels)
        assertEquals("429 Too Many Requests", part.detail)
        // An older card has no `card`: its reason says.
        assertEquals(ProviderFailurePart.Kind.Account, failure("""{"provider":"openai","reason":"login"}""").kind)
        assertEquals(ProviderFailurePart.Kind.Model, failure("""{"provider":"openai","reason":"model_unavailable"}""").kind)
        assertEquals(ProviderFailurePart.Kind.Wait, failure("""{"provider":"openai","reason":"capacity"}""").kind)
    }

    @Test fun offersTheButtonsInTheWebsOrder() {
        // A quota before its reset: switch first, Retry last.
        val quota = ProviderFailurePart("anthropic", "quota", until = "2026-12-18T14:20:00Z", alternatives = listOf("openai", "rome_credits"))
        assertEquals(listOf(FailureAction.SwitchTo("openai"), FailureAction.Retry), FailureAction.of(quota, now))
        // Once its reset has passed, Continue leads.
        assertEquals(listOf(FailureAction.ContinueTurn, FailureAction.SwitchTo("openai")), FailureAction.of(quota, Instant.parse("2026-12-18T15:00:00Z")))
        // A temporary wait leads with Retry.
        val temporary = ProviderFailurePart("anthropic", "temporary", alternatives = listOf("openai"))
        assertEquals(listOf(FailureAction.Retry, FailureAction.SwitchTo("openai")), FailureAction.of(temporary, now))
        // An account: Log in, the other account, Rome credits, then Retry; a member gets no Log in.
        val account = ProviderFailurePart("anthropic", "login", alternatives = listOf("openai"), credits = true)
        assertEquals(listOf(FailureAction.LogIn, FailureAction.SwitchTo("openai"), FailureAction.UseCredits, FailureAction.Retry), FailureAction.of(account, now))
        assertEquals(listOf(FailureAction.SwitchTo("openai"), FailureAction.UseCredits, FailureAction.Retry), FailureAction.of(account, now, member = true))
        // A model: its replacement, then Retry; no other account.
        val replacement = ProviderFailurePart.Replacement("sonnet", "claude-sonnet-5-5")
        val model = ProviderFailurePart("anthropic", "model_unavailable", alternatives = listOf("openai"), replacement = replacement)
        assertEquals(listOf(FailureAction.SwitchModel(replacement), FailureAction.Retry), FailureAction.of(model, now))
    }

    @Test fun sendsEachSwitchAsTheWebDoes() {
        fun body(action: FailureAction) = action.switchBody?.mapValues { (it.value as JsonPrimitive).content }
        assertEquals(mapOf("kind" to "provider", "provider" to "openai", "makeDefault" to "false"), body(FailureAction.SwitchTo("openai")))
        assertEquals(mapOf("kind" to "provider", "provider" to "openai", "makeDefault" to "true", "moveExisting" to "true"), body(FailureAction.SwitchAndMakeDefault("openai")))
        assertEquals(mapOf("kind" to "provider", "provider" to "rome_credits", "makeDefault" to "true"), body(FailureAction.UseCredits))
        assertEquals(mapOf("kind" to "model", "selection" to "sonnet"), body(FailureAction.SwitchModel(ProviderFailurePart.Replacement("sonnet", "claude-sonnet-5-5"))))
        assertNull(FailureAction.Retry.switchBody)
        assertTrue(FailureAction.SwitchTo("openai").confirms)
        assertTrue(FailureAction.UseCredits.confirms)
    }

    @Test fun aSwitchNamesTheModelItRunsOn() {
        val part = ProviderFailurePart("anthropic", "quota", alternativeModels = mapOf("openai" to "gpt-6.3-astra"))
        assertEquals(Words(R.string.failure_switch_to_model, Words.Arg.Provider("openai"), Words.Arg.Text("GPT-6.3 Astra")), FailureAction.SwitchTo("openai").title(part))
        assertEquals(Words(R.string.failure_switch_to, Words.Arg.Provider("openai")), FailureAction.SwitchTo("openai").title(ProviderFailurePart("anthropic", "quota")))
    }

    @Test fun saysWhenAWaitEnds() {
        val today = ProviderFailurePart("anthropic", "quota", until = "2026-12-18T14:20:00Z", continues = true)
        assertEquals(Words(R.string.failure_paused_continues, Words.Arg.Time(Instant.parse("2026-12-18T14:20:00Z"))), FailureCopy.status(today, now, utc))
        val tomorrow = today.copy(until = "2026-12-19T09:00:00Z", continues = false)
        assertEquals(Words(R.string.failure_paused_until_tomorrow, Words.Arg.Time(Instant.parse("2026-12-19T09:00:00Z"))), FailureCopy.status(tomorrow, now, utc))
        val later = today.copy(until = "2026-12-21T09:00:00Z")
        val at = Instant.parse("2026-12-21T09:00:00Z")
        assertEquals(Words(R.string.failure_paused_continues_date, Words.Arg.Day(at), Words.Arg.Time(at)), FailureCopy.status(later, now, utc))
        // Passed, or none known: Paused.
        assertEquals(Words(R.string.failure_paused), FailureCopy.status(today.copy(until = "2026-12-18T09:00:00Z"), now, utc))
        assertEquals(Words(R.string.failure_needs_you), FailureCopy.status(ProviderFailurePart("openai", "login"), now, utc))
        assertEquals(Words(R.string.failure_model_unavailable), FailureCopy.status(ProviderFailurePart("openai", "model_unavailable"), now, utc))
    }

    @Test fun saysWhatStopped() {
        val claude = Words.Arg.Provider("anthropic")
        assertEquals(Words(R.string.failure_quota_used_up, claude), FailureCopy.reason(ProviderFailurePart("anthropic", "quota"), now, utc))
        assertEquals(Words(R.string.failure_unavailable_for_now, Words.Arg.Text("Opus 5.5")), FailureCopy.reason(ProviderFailurePart("anthropic", "capacity", model = "claude-opus-5-5"), now, utc))
        assertEquals(Words(R.string.failure_log_in_again, claude), FailureCopy.reason(ProviderFailurePart("anthropic", "login"), now, utc))
        assertEquals(Words(R.string.failure_credits_used_up), FailureCopy.reason(ProviderFailurePart("rome_credits", "credits_used_up"), now, utc))
        assertEquals(Words(R.string.failure_cannot_run, claude), FailureCopy.reason(ProviderFailurePart("anthropic", "something_new"), now, utc))
        // A wait with an unknown reason reads as unavailable for now.
        assertEquals(Words(R.string.failure_unavailable_for_now, claude), FailureCopy.reason(ProviderFailurePart("anthropic", "something_new", card = ProviderFailurePart.Kind.Wait), now, utc))
        val at = Instant.parse("2026-12-18T14:20:00Z")
        assertEquals(
            Words(R.string.failure_limit_rome_continues, claude, Words.Arg.Time(at)),
            FailureCopy.text("anthropic", "quota", "2026-12-18T14:20:00Z", continues = true, card = null, model = null, now = now, zone = utc),
        )
    }

    @Test fun aSettledCardReadsAsOneLine() {
        val switched = ProviderFailurePart.Resolution("switched", provider = "openai", model = "gpt-6.3-astra")
        assertEquals(Words(R.string.failure_switched_continued, Words.Arg.Text("GPT-6.3 Astra")), FailureCopy.resolved(switched))
        assertEquals(Words(R.string.switch_to, Words.Arg.Provider("openai")), FailureCopy.resolved(ProviderFailurePart.Resolution("switched", provider = "openai", continued = false)))
        assertEquals(Words(R.string.failure_recovered_continued), FailureCopy.resolved(ProviderFailurePart.Resolution("recovered")))
        assertEquals(Words(R.string.failure_recovered), FailureCopy.resolved(ProviderFailurePart.Resolution("recovered", continued = false)))
    }

    private fun msg(id: String, role: String, content: String, turn: String? = "t1", trace: TraceSummary? = null, inputState: String? = null) =
        ChatMessage(id = id, sessionId = "c1", turnId = turn, role = role, content = content, createdAt = "2026-12-15T10:00:00Z", traceSummary = trace, inputState = inputState)

    private fun rows(messages: List<ChatMessage>) = Transcript.rows(messages, emptyList(), true, utc).filter { it !is Row.Time }

    @Test fun aCardTakesThePlaceOfItsTurnsErrorAndFailedLine() {
        val card = """{"type":"provider_failure","provider":"anthropic","reason":"login","alternatives":["openai"]}"""
        val rows = rows(
            listOf(
                msg("u1", "user", """[{"type":"text","content":"hi"}]""", inputState = "failed"),
                msg("tr", "trace", "", trace = TraceSummary(turnStatus = "error", terminalError = "not logged in")),
                msg("a1", "assistant", """[{"type":"error","error":"Claude is not logged in"},$card]"""),
            ),
        )
        assertEquals(2, rows.size)
        assertEquals(SendState.Sent, (rows[0] as Row.UserText).state)
        val shown = rows[1] as Row.ProviderFailure
        assertEquals("a1", shown.messageId)
        assertEquals("login", shown.part.reason)
        assertTrue(rows.none { it is Row.Error })
    }

    @Test fun aCardedTurnsMessageShowsNoFailureButKeepsItsReaction() {
        val card = """[{"type":"provider_failure","provider":"anthropic","reason":"login"}]"""
        fun user(id: String, turn: String, inputState: String? = null, status: String? = null, reaction: String? = null) =
            ChatMessage(id = id, sessionId = "c1", turnId = turn, role = "user", content = """[{"type":"text","content":"hi"}]""", createdAt = "2026-12-15T10:00:00Z", inputState = inputState, status = status, reaction = reaction)
        val rows = rows(
            listOf(
                // A carded turn: neither the failed send nor the ⚠️ status shows; a reaction stays.
                user("u1", "t1", inputState = "failed"),
                msg("a1", "assistant", card, turn = "t1"),
                user("u2", "t2", status = "failed"),
                msg("a2", "assistant", card, turn = "t2"),
                user("u3", "t3", status = "failed", reaction = "👍"),
                msg("a3", "assistant", card, turn = "t3"),
                // A turn without a card keeps both.
                user("u4", "t4", inputState = "failed", status = "failed"),
            ),
        ).filterIsInstance<Row.UserText>()
        assertEquals(listOf(SendState.Sent, SendState.Sent, SendState.Sent, SendState.Failed), rows.map { it.state })
        assertEquals(listOf(null, null, "👍", "⚠️"), rows.map { it.mark })
    }

    @Test fun aSettledCardIsALineAndAQuietOneIsNothing() {
        val settled = """[{"type":"provider_failure","provider":"anthropic","reason":"quota","resolved":{"by":"switched","provider":"openai","continued":true}}]"""
        val quiet = """[{"type":"provider_failure","provider":"anthropic","reason":"temporary","retrying":true}]"""
        val moved = """[{"type":"provider_failure","provider":"anthropic","reason":"quota","resolved":{"by":"moved"}}]"""
        val rows = rows(listOf(msg("a1", "assistant", settled), msg("a2", "assistant", quiet, turn = "t2"), msg("a3", "assistant", moved, turn = "t3")))
        assertEquals(listOf(Row.Notice("a1:0", Words(R.string.failure_switched_continued, Words.Arg.Provider("openai")))), rows)
    }

    @Test fun anOutageIsANoticeUntilItsTasksRanAgain() {
        val open = """[{"type":"provider_outage","outageId":"o1","provider":"anthropic","reason":"quota","chatIds":["t-1","t-2"]}]"""
        val done = """[{"type":"provider_outage","outageId":"o2","provider":"anthropic","reason":"quota","chatIds":["t-1"],"resolvedAt":"2026-12-18T11:00:00Z"}]"""
        val rows = rows(listOf(msg("a1", "assistant", open), msg("a2", "assistant", done, turn = "t2")))
        assertEquals(listOf("t-1", "t-2"), (rows[0] as Row.ProviderOutage).part.chatIds)
        assertEquals(Row.Notice("a2:0", Words(R.string.failure_recovered)), rows[1])
    }

    @Test fun aPinnedChatSaysWhereItRuns() {
        assertNull(PinnedHint.of(ChatSession("c1", followsDefault = true)))
        assertNull(PinnedHint.of(ChatSession("c1")))
        val kept = ChatSession("c1", followsDefault = false, pinnedModel = ChatSession.PinnedModel("kept", "openai", "gpt", "gpt-6.3-astra"))
        assertEquals(Words(R.string.pinned_on, Words.Arg.Provider("openai")), PinnedHint.of(kept)!!.text)
        val owner = ChatSession("c1", followsDefault = false, pinnedModel = ChatSession.PinnedModel("owner", "anthropic", "haiku", "claude-haiku-5-5"))
        assertEquals(Words(R.string.pinned_you_picked, Words.Arg.Text("Haiku 5.5")), PinnedHint.of(owner)!!.text)
        assertEquals(
            Words(R.string.pinned_confirm_moves, Words.Arg.Provider("openai"), Words.Arg.Provider("anthropic")),
            PinnedHint.confirm(kept, "anthropic"),
        )
        assertEquals(
            Words(R.string.pinned_confirm_stops, Words.Arg.Text("Haiku 5.5"), Words.Arg.Provider("openai")),
            PinnedHint.confirm(owner, "openai"),
        )
        assertEquals(Words(R.string.pinned_confirm_follows), PinnedHint.confirm(owner, null))
        val newer = ChatSession("c1", followsDefault = false, pinnedModel = ChatSession.PinnedModel("owner", "anthropic", model = "next-a", modelName = "Next A"))
        assertEquals(Words(R.string.pinned_you_picked, Words.Arg.Text("Next A")), PinnedHint.of(newer)!!.text)
    }

    @Test fun aModelNewerThanTheAppReadsByTheNameTheServerSends() {
        val part = ProviderFailurePart.of(
            RomeJson.parseToJsonElement(
                """{"provider":"anthropic","reason":"model_unavailable","card":"model","model":"next-a","modelName":"Next A",
                "alternativeModels":{"openai":"next-c"},"alternativeModelNames":{"openai":"Next C"},
                "replacement":{"selection":"s","model":"next-b","modelName":"Next B"},
                "resolved":{"by":"switched","model":"next-b","modelName":"Next B"}}""",
            ) as JsonObject,
        )!!
        assertEquals(Words(R.string.failure_model_is_unavailable, Words.Arg.Text("Next A")), FailureCopy.reason(part))
        assertEquals(Words(R.string.failure_switch_to_model, Words.Arg.Provider("openai"), Words.Arg.Text("Next C")), FailureAction.SwitchTo("openai").title(part))
        assertEquals(Words(R.string.failure_switch_to, Words.Arg.Text("Next B")), FailureAction.SwitchModel(part.replacement!!).title)
        assertEquals(Words(R.string.failure_switched_continued, Words.Arg.Text("Next B")), FailureCopy.resolved(part.resolved!!))
    }

    @Test fun readsWhetherAChatFollowsTheDefault() {
        val session = RomeJson.decodeFromString<ChatSession>(
            """{"id":"c1","name":"x","followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai","selection":null,"model":null},"lastSeenActivityAt":"2026-12-18T10:00:00.000Z"}""",
        )
        assertEquals(ChatSession.PinnedModel("kept", "openai"), session.pinnedModel)
        assertEquals("2026-12-18T10:00:00.000Z", session.lastSeenActivityAt)
    }

    @Test fun writesATaskLinkAsIosDoes() {
        assertEquals("#rome-task=abc-1", TaskLinks.href("abc-1"))
        assertEquals("t 1", TaskLinks.chatId(TaskLinks.href("t 1")))
    }
}
