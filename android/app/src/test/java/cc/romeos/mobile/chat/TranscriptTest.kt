package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.MessageSender
import cc.romeos.mobile.net.TraceSummary
import java.io.File
import java.time.ZoneOffset
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TranscriptTest {
    private fun msg(
        id: String,
        role: String,
        content: String,
        turn: String? = "t1",
        trace: TraceSummary? = null,
        sender: MessageSender? = null,
        inputState: String? = null,
        at: String = "2026-12-15T10:00:00Z",
        reaction: String? = null,
        status: String? = null,
    ) = ChatMessage(id = id, sessionId = "c1", turnId = turn, role = role, content = content, createdAt = at, traceSummary = trace, sender = sender, inputState = inputState, reaction = reaction, status = status)

    private fun text(value: String) = """[{"type":"text","content":"$value"}]"""

    /** The rows without their time lines. */
    private fun rows(messages: List<ChatMessage>, pending: List<PendingSend> = emptyList(), concierge: Boolean = true) =
        Transcript.rows(messages, pending, concierge, ZoneOffset.UTC).filter { it !is Row.Time }

    @Test fun drawsEachKindOfPart() {
        val rows = rows(
            listOf(
                msg("u1", "user", text("hi")),
                msg(
                    "a1",
                    "assistant",
                    """[{"type":"text","content":"hello"},{"type":"task_chat","chatId":"x","title":"Book a table","show":"task"},
                    {"type":"approval_card","approvalId":"y","actionName":"core:send_message","preview":{"kind":"generic","title":"Send it","fields":[{"label":"To","value":"Ann"}]},"status":"pending"},
                    {"type":"connect_card","service":"x"},{"type":"error","error":"boom"}]""",
                ),
            ),
        )
        assertEquals(Row.UserText("u1:0", "u1", "hi", emptyList(), SendState.Sent, null, null), rows[0])
        assertEquals(Row.AgentText("a1:0", "a1", "hello", null, Position.Single), rows[1])
        assertEquals(Row.TaskCard("a1:1", "x", "Book a table", null, latest = true), rows[2])
        val approval = (rows[3] as Row.Approval).part
        assertEquals("Send it", approval.title)
        assertEquals(listOf("To" to "Ann"), approval.fields)
        assertEquals(Row.Connect("a1:3", ConnectCardPart("x", "x", connect = ConnectEntry.Dashboard), "c1"), rows[4])
        assertEquals(Row.Error("a1:4", TurnError("boom")), rows[5])
    }

    @Test fun liveApprovalUpdatesChangeTheRowEvenWhenTheIdAndPreviewStayTheSame() {
        fun row(status: String): Row.Approval {
            val card = """[{"type":"approval_card","approvalId":"ap","actionName":"mail:send","status":"$status"}]"""
            return Transcript.rows(listOf(msg("card", "assistant", card)), emptyList(), concierge = true)
                .filterIsInstance<Row.Approval>().single()
        }
        val waiting = row("pending")
        val running = row("executing")
        val done = row("executed")
        assertEquals(waiting.key, done.key)
        assertTrue(waiting != running)
        assertTrue(running != done)
    }

    @Test fun aQuestionWaitsUntilItIsAnsweredOrPassed() {
        val question = msg("q", "assistant", """[{"type":"pending_interaction","toolUseId":"u","appId":"core","render":{"componentId":"question-card"}}]""")
        val asked = listOf(question, msg("a", "assistant", text("Pick one")))
        assertTrue(Transcript.waitsOnGuardian(asked))
        assertTrue(Transcript.waitsOnGuardian(asked + msg("s", "assistant", """[{"type":"status_line","text":{"en":"Renamed"}}]""", turn = "t2")))
        assertFalse(Transcript.waitsOnGuardian(asked + msg("r", "user", """[{"type":"interaction_result","toolUseId":"u","output":{}}]""")))
        assertFalse(Transcript.waitsOnGuardian(asked + msg("b", "assistant", text("Done"), turn = "t2")))
    }

    @Test fun anApprovalWaitsFromAnyTurn() {
        fun chat(status: String) = listOf(
            msg("ap", "assistant", """[{"type":"approval_card","approvalId":"ap","actionName":"mail:send","status":"$status"}]"""),
            msg("b", "assistant", text("Done"), turn = "t2"),
        )
        assertTrue(Transcript.waitsOnGuardian(chat("pending")))
        assertFalse(Transcript.waitsOnGuardian(chat("rejected")))
    }

    @Test fun onlyATasksNewestCardWaits() {
        fun card(id: String, outcome: String) = msg(
            id,
            "assistant",
            """[{"type":"task_chat","chatId":"task","title":"T","show":"ask","card":{"kind":"approval","id":"$id","title":"Send","outcome":$outcome}}]""",
            turn = id,
        )
        val waits = card("a", "null")
        assertTrue(Transcript.waitsOnGuardian(listOf(waits)))
        assertFalse(Transcript.waitsOnGuardian(listOf(waits, card("b", """{"kind":"approved"}"""))))
    }

    /** Every kind of part a chat holds draws here, or its sample says Android does not draw it yet and it falls back. */
    @Test fun everyKindOfPartDrawsAsItsSampleSays() {
        val samples = Json.parseToJsonElement(File("../../tests/fixtures/transcript-parts.json").readText()).jsonArray.map { it.jsonObject }
        assertTrue(samples.isNotEmpty())
        for (sample in samples) {
            val part = sample.getValue("part").jsonObject
            val drawn = when (rows(listOf(msg("m", "assistant", "[$part]"))).firstOrNull()) {
                null -> "none"
                is Row.AgentText, is Row.UserText -> "bubble"
                is Row.Notice, is Row.StatusLine -> "line"
                is Row.WebOnly -> "fallback"
                else -> "card"
            }
            assertEquals(part.str("type"), sample.obj("clients")?.str("android") ?: sample.str("draws"), drawn)
        }
    }

    @Test fun aStatusLineSaysTheInstancesWordsAndSettlesNoError() {
        val line = """{"type":"status_line","text":{"en":"Paused","zh-CN":"已暂停"}}"""
        val words = Words(R.string.status_line, Words.Arg.Written(mapOf("en" to "Paused", "zh-CN" to "已暂停")))
        val error = """{"type":"error","error":"limit"}"""
        assertEquals(listOf(Row.Error("a1:0", TurnError("limit")), Row.StatusLine("a1:1", words)), rows(listOf(msg("a1", "assistant", "[$error,$line]"))))
        assertTrue(rows(listOf(msg("a2", "assistant", """[{"type":"status_line","text":{"en":" "}},{"type":"voice_call"}]"""))).isEmpty())
        assertEquals(listOf("0:07", "2:05", "1:02:05"), listOf(7L, 125L, 3725L).map(Part::callTime))
    }

    @Test fun anApprovalWithoutATitleIsNamedByItsAction() {
        val part = Part.approval(kotlinx.serialization.json.Json.parseToJsonElement("""{"actionName":"core:send_message"}""") as kotlinx.serialization.json.JsonObject, "y")
        assertEquals("send message", part.title)
    }

    @Test fun onlyTheNewestCardOfATaskTakesAnAnswer() {
        val card = """{"kind":"approval","id":"ap"}"""
        val rows = rows(
            listOf(
                msg("a1", "assistant", """[{"type":"task_chat","chatId":"x","title":"T","show":"ask","card":$card}]"""),
                msg("a2", "assistant", """[{"type":"task_chat","chatId":"x","title":"T","show":"ask","card":$card}]""", at = "2026-12-15T10:01:00Z"),
            ),
        ).filterIsInstance<Row.TaskAsk>()
        assertEquals(listOf(false, true), rows.map { it.latest })
    }

    @Test fun aForwardedQuestionIsTheCardItselfNotATaskCard() {
        val card = """{"kind":"question","id":"tu1","messageId":"m1","render":{"componentId":"question-card","props":{"questions":[{"question":"Which color?"}]}},"since":1,"expired":false,"outcome":{"kind":"answered","answer":{"text":"Dark","output":{"answers":[{"value":"Dark"}]}}}}"""
        val row = rows(listOf(msg("a1", "assistant", """[{"type":"task_chat","chatId":"x","title":"Build the app","show":"ask","waitedOn":{"kind":"question","id":"tu1","messageId":"m1"},"card":$card}]"""))).single()
        assertTrue(row is Row.TaskAsk)
        row as Row.TaskAsk
        assertEquals(AskEnd.Answer(Outcome.Answered("Dark")), AskEnd.of(row.card, row.latest))
        assertEquals("Which color?", askTitle(row.card))
    }

    @Test fun aTaskCardAfterAQuestionTakesTheAnswerAway() {
        val card = """{"kind":"approval","id":"ap","title":"Send it"}"""
        val rows = rows(
            listOf(
                msg("a1", "assistant", """[{"type":"task_chat","chatId":"x","title":"T","show":"ask","card":$card}]"""),
                msg("a2", "assistant", """[{"type":"task_chat","chatId":"x","title":"T","show":"task","card":$card}]""", at = "2026-12-15T10:01:00Z"),
            ),
        )
        val ask = rows[0] as Row.TaskAsk
        assertEquals(AskMode.Open, AskMode.of(ask.card, ask.latest))
        assertEquals(AskEnd.WaitingBelow, AskEnd.of(ask.card, ask.latest))
        // A task card shows what its task waits on only when it is from before `show`.
        assertEquals(Row.TaskCard("a2:0", "x", "T", null, latest = true), rows[1])
    }

    @Test fun aCardFromBeforeShowStillShowsItsQuestionInsideTheTaskCard() {
        val card = """{"kind":"approval","id":"ap"}"""
        val row = rows(listOf(msg("a1", "assistant", """[{"type":"task_chat","chatId":"x","title":"T","card":$card}]"""))).single()
        assertTrue(row is Row.TaskCard && row.card != null && row.latest)
    }

    @Test fun aQuestionCardFoldsOnceAnswered() {
        val card = """{"type":"pending_interaction","toolUseId":"tu1","appId":"core","render":{"componentId":"question-card","props":{"questions":[{"id":"q","question":"Tea or coffee?"}]},"ui":{"components":[{"id":"root","component":"Column","children":[]}],"data":{}}}}"""
        val waiting = rows(listOf(msg("a1", "assistant", "[$card]")))
        assertTrue(waiting.single() is Row.Widget)
        assertTrue((waiting.single() as Row.Widget).part.waits)
        val answer = """[{"type":"interaction_result","toolUseId":"tu1","messageId":"a1","output":{"answers":[{"questionId":"q","value":"Tea"}]}}]"""
        val answered = rows(listOf(msg("a1", "assistant", "[$card]"), msg("u1", "user", answer, turn = "t2")))
        assertEquals(Row.Settled("a1:0", "Tea or coffee?", Outcome.Answered("Tea")), answered.single())
    }

    @Test fun outcomesFoldLongAnswersAndDismissals() {
        val json = kotlinx.serialization.json.Json
        assertEquals(Outcome.Dismissed, Transcript.outcome(json.parseToJsonElement("""{"dismissed":true}""")))
        assertEquals(Outcome.Answered(null), Transcript.outcome(json.parseToJsonElement("""{"answers":[{"value":"a very long answer that goes on"}]}""")))
    }

    @Test fun aConnectCardKeepsItsContentsAndStoredResult() {
        val ui = """{"components":[{"id":"root","component":"Text","text":"设备"}]}"""
        val card = """[{"type":"pending_interaction","toolUseId":"tu","appId":"core","render":{"componentId":"connect-card","ui":$ui}}]"""
        val request = msg("a1", "assistant", card)
        val waiting = rows(listOf(request)).single() as Row.Widget
        assertNull(waiting.answer)
        for (output in listOf("""{"dismissed":true}""", """{"status":"connected"}""")) {
            val result = """[{"type":"interaction_result","toolUseId":"tu","messageId":"a1","output":$output}]"""
            val history = listOf(request, msg("u1", "user", result, turn = "t2"))
            assertEquals(waiting.copy(answer = kotlinx.serialization.json.Json.parseToJsonElement(output)), rows(history).single())
        }
    }

    @Test fun theLocationCardIsDrawnAndFoldsToHowItEnded() {
        fun card(app: String) = """[{"type":"pending_interaction","toolUseId":"tu","appId":"$app","render":{"componentId":"location-card",
            "props":{"reason":"To find coffee near you"},"ui":{"components":[{"id":"root","component":"Column","children":[]}]}}}]"""
        val request = msg("a1", "assistant", card("core"))
        assertTrue((rows(listOf(request)).single() as Row.Widget).part.asksLocation)
        // An app's card that names itself so gets no position.
        assertFalse((rows(listOf(msg("a1", "assistant", card("some-app")))).single() as Row.Widget).part.asksLocation)
        val ends = mapOf(
            """{"status":"shared","accuracyMeters":18,"fixedAt":"2026-12-30T02:00:00.000Z"}""" to Outcome.LocationShared("18 m"),
            """{"status":"shared","accuracyMeters":25400,"fixedAt":"2026-12-30T02:00:00.000Z"}""" to Outcome.LocationShared("25 km"),
            """{"status":"declined","dismissed":true}""" to Outcome.LocationNotShared,
            // A message sent instead closed it.
            """{"dismissed":true}""" to Outcome.LocationNotShared,
        )
        for ((output, outcome) in ends) {
            val answer = msg("u1", "user", """[{"type":"interaction_result","toolUseId":"tu","messageId":"a1","output":$output}]""", turn = "t2")
            assertEquals(Row.Settled("a1:0", "To find coffee near you", outcome), rows(listOf(request, answer)).single())
        }
    }

    /** Codex uses `item_0` again in each turn, and a typed reply dismisses a card by that id alone. */
    @Test fun anAnswerIsForTheCardBeforeItNeverALaterOne() {
        fun card(component: String, props: String) = """[{"type":"pending_interaction","toolUseId":"item_0","appId":"core","render":{"componentId":"$component",
            "props":$props,"ui":{"components":[{"id":"root","component":"Column","children":[]}]}}}]"""
        val location = card("location-card", """{"reason":"To find coffee near you"}""")
        val question = card("question-card", """{"questions":[{"id":"q","question":"Tea or coffee?","type":"single"}]}""")
        val ai = """[{"type":"pending_interaction","toolUseId":"item_0","appId":"core","render":{"componentId":"ai-tools-card"}}]"""
        fun typed(id: String) = msg(id, "user", """[{"type":"text","content":"never mind"},{"type":"interaction_result","toolUseId":"item_0","output":{"dismissed":true}}]""")
        for (later in listOf(location, question, ai)) {
            val rows = rows(listOf(msg("a1", "assistant", question), typed("u1"), msg("a2", "assistant", later)))
            assertEquals(Row.Settled("a1:0", "Tea or coffee?", Outcome.Dismissed), rows.first())
            val open = rows.last()
            assertTrue(open.toString(), (open is Row.Widget && open.answer == null) || (open is Row.AiTools && !open.done))
        }
        // The later card takes its own answer.
        val both = rows(listOf(msg("a1", "assistant", question), typed("u1"), msg("a2", "assistant", location), typed("u2")))
        assertEquals(listOf("Tea or coffee?" to Outcome.Dismissed, "To find coffee near you" to Outcome.LocationNotShared), both.filterIsInstance<Row.Settled>().map { it.title to it.outcome })
        // A named card is answered wherever its answer stands; an app's card the web draws takes its own.
        val named = msg("u3", "user", """[{"type":"interaction_result","toolUseId":"item_0","messageId":"a1","output":{"dismissed":true}}]""")
        val late = rows(listOf(msg("a1", "assistant", question), msg("a2", "assistant", location), named))
        assertTrue(late[0] is Row.Settled && late[1] is Row.Widget)
        val app = """[{"type":"pending_interaction","toolUseId":"item_0","appId":"some-app","render":{"componentId":"own"}}]"""
        assertTrue(rows(listOf(msg("a1", "assistant", question), msg("a2", "assistant", app), typed("u1"))).first() is Row.Widget)
    }

    @Test fun aConnectCardDescribedAsDataIsDrawn() {
        val connect = """[{"type":"pending_interaction","toolUseId":"tu","appId":"core","render":{"componentId":"connect-card",
            "ui":{"components":[{"id":"root","component":"Column","children":[]}]}}}]"""
        assertTrue(rows(listOf(msg("a2", "assistant", connect))).single() is Row.Widget)
    }

    /** Only what the web does draw sends the guardian there. */
    @Test fun aKindTheWebLeavesOutDrawsNothing() {
        for (kind in listOf("computer_access", "handoff", "submission_card", "tool_use", "thinking")) {
            assertTrue(kind, rows(listOf(msg("a1", "assistant", """[{"type":"$kind","status":"authorized"}]"""))).isEmpty())
        }
        val appCard = """[{"type":"widget","toolUseId":"tu","appId":"some-app","componentId":"picker","text":"Pick one"}]"""
        assertEquals(listOf<Row>(Row.WebOnly("a2:0")), rows(listOf(msg("a2", "assistant", appCard))))
        assertEquals(listOf<Row>(Row.WebOnly("a3:0")), rows(listOf(msg("a3", "assistant", """[{"type":"from_a_newer_rome"}]"""))))
    }

    @Test fun aConnectCardReadsItsServiceAndEntry() {
        val card = """[{"type":"connect_card","service":"github","label":"GitHub","iconUrl":"/api/icons/gh.png","iconDarkUrl":"/api/icons/gh-dark.png",
            "connect":{"kind":"rome_oauth","url":"/api/oauth/github/start","available":true}}]"""
        val row = rows(listOf(msg("a1", "assistant", card))).single() as Row.Connect
        assertEquals(ConnectCardPart("github", "GitHub", "/api/icons/gh.png", "/api/icons/gh-dark.png", ConnectEntry.RomeOAuth("/api/oauth/github/start", true, null)), row.part)
        val composio = """[{"type":"connect_card","service":"notion","label":"Notion",
            "connect":{"kind":"composio","path":"/api/apps/connector/connect","body":{"toolkit":"notion"},"needsLogin":true,"login":{"path":"/api/apps/connector/login/start"}}}]"""
        val entry = (rows(listOf(msg("a2", "assistant", composio))).single() as Row.Connect).part.connect as ConnectEntry.Composio
        // The old Composio sign-in's fields are left out: it connects as any Composio card.
        assertEquals(ConnectEntry.Composio("POST", "/api/apps/connector/connect", Json.parseToJsonElement("""{"toolkit":"notion"}""")), entry)
        // A card without a service draws nothing.
        assertTrue(rows(listOf(msg("a3", "assistant", """[{"type":"connect_card","service":""}]"""))).isEmpty())
    }

    @Test fun theAiCardIsDoneOnceAnswered() {
        val card = """{"type":"pending_interaction","toolUseId":"tu1","appId":"core","render":{"kind":"inline","componentId":"ai-tools-card","builtin":true}}"""
        assertEquals(listOf<Row>(Row.AiTools("a1:0", "tu1", "c1", done = false)), rows(listOf(msg("a1", "assistant", "[$card]"))))
        val answer = """[{"type":"interaction_result","toolUseId":"tu1","messageId":"a1","output":{"connected":true}}]"""
        val answered = rows(listOf(msg("a1", "assistant", "[$card]"), msg("u1", "user", answer, turn = "t2")))
        assertEquals(listOf<Row>(Row.AiTools("a1:0", "tu1", "c1", done = true)), answered)
        // Another built-in component stays on the web.
        val other = """[{"type":"pending_interaction","toolUseId":"tu2","appId":"core","render":{"componentId":"something-new"}}]"""
        assertEquals(listOf<Row>(Row.WebOnly("a2:0")), rows(listOf(msg("a2", "assistant", other))))
    }

    @Test fun aShowCardIsADrawnCard() {
        val widget = """[{"type":"widget","toolUseId":"tu","appId":"core","text":"Sleep","ui":{"components":[{"id":"root","component":"Text","text":"7 h"}]}}]"""
        val row = rows(listOf(msg("a1", "assistant", widget))).single() as Row.Widget
        assertEquals(false, row.part.waits)
        assertEquals("a1", row.messageId)
    }

    @Test fun aTurnThatFailedMidRunShowsItsTraceOnce() {
        val failed = TraceSummary(turnStatus = "error", terminalError = "limit", terminalErrorCode = "usage_limit", terminalErrorProvider = "openai")
        val alone = rows(listOf(msg("u1", "user", text("hi")), msg("tr", "trace", "[]", trace = failed)))
        assertEquals(Row.Error("failed-tr", TurnError("limit", "usage_limit", "openai", didntFinish = true)), alone.last())
        val withStoredError = rows(
            listOf(msg("u1", "user", text("hi")), msg("e1", "assistant", """[{"type":"error","error":"limit"}]"""), msg("tr", "trace", "[]", trace = failed)),
        )
        assertEquals(1, withStoredError.count { it is Row.Error })
    }

    @Test fun aFailedTurnALaterReplyRecoveredFromShowsNoLine() {
        val failed = TraceSummary(turnStatus = "error", terminalError = "boom")
        val out = rows(
            listOf(
                msg("u1", "user", text("hi")),
                msg("tr", "trace", "[]", trace = failed),
                msg("u2", "user", text("again"), turn = "t2"),
                msg("a2", "assistant", text("done"), turn = "t2"),
            ),
        )
        assertTrue(out.none { it is Row.Error })
    }

    @Test fun aModelSwitchDrawsALineAndHidesTheErrorBeforeIt() {
        val out = rows(
            listOf(
                msg("u1", "user", text("hi")),
                msg("e1", "assistant", """[{"type":"error","error":"quota","provider":"anthropic","reason":"quota_exhausted"}]"""),
                msg("s1", "assistant", """[{"type":"quota_switch","from":"anthropic","to":"openai","model":"gpt-5.5"}]"""),
            ),
        )
        assertTrue(out.none { it is Row.Error })
        assertEquals(Row.Notice("s1:0", ModelSwitch.QuotaRanOut("Claude", "Codex").words), out.last())
        // With no switch after it, the stored error stays.
        val alone = rows(listOf(msg("e1", "assistant", """[{"type":"error","error":"quota","provider":"anthropic","reason":"quota_exhausted"}]""")))
        assertEquals(TurnError.Kind.Limit, (alone.single() as Row.Error).error.kind)
    }

    @Test fun automatedMessagesDrawNothingInAChat() {
        val automated = msg("r1", "user", text("digest"), sender = MessageSender(kind = "automated", sourceType = "routine"))
        assertEquals(emptyList<Row>(), rows(listOf(automated)))
        assertEquals(1, rows(listOf(automated), concierge = false).size)
    }

    @Test fun platformSpeakersAreNamedOncePerRun() {
        fun said(id: String, account: String, name: String) =
            msg(id, "user", text(id), sender = MessageSender(kind = "participant", name = name, accountId = account), reaction = "👍")
        val out = rows(
            listOf(
                said("p1", "discord:1", "Ann"),
                said("p2", "discord:1", "Ann"),
                msg("a1", "assistant", text("ok")),
                said("p3", "discord:1", "Ann"),
                said("p4", "discord:2", "Bo"),
                msg("u1", "user", text("mine")),
            ),
        ).filterIsInstance<Row.UserText>()
        assertEquals(listOf("Ann", null, null, "Bo", null), out.map { it.sender })
        // The platform's own reactions show there, not as the Concierge's mark.
        assertTrue(out.all { it.mark == null })
    }

    @Test fun pendingSendsGoLastUntilStored() {
        val pending = listOf(PendingSend("p1", "on its way"), PendingSend("p2", "lost", state = SendState.Failed))
        val out = rows(listOf(msg("p1", "user", text("on its way"))), pending)
        assertEquals(SendState.Sent, (out[0] as Row.UserText).state)
        assertEquals(Row.UserText("pending-p2", null, "lost", emptyList(), SendState.Failed, null, null), out[1])
    }

    @Test fun marksShowTheStatusOverTheReaction() {
        assertEquals("👀", (rows(listOf(msg("u1", "user", text("a"), reaction = "👍", status = "working"))).single() as Row.UserText).mark)
        assertEquals("👍", (rows(listOf(msg("u1", "user", text("a"), reaction = "👍"))).single() as Row.UserText).mark)
        assertNull((rows(listOf(msg("u1", "user", text("a"), reaction = "👍")), concierge = false).single() as Row.UserText).mark)
    }

    @Test fun uploadsSplitOffTheGuardiansText() {
        val stored = "Look\\n\\n- File 1: [photo-1.jpg](</api/assets/0123456789abcdef0123456789abcdef.jpg>)"
        val row = rows(listOf(msg("u1", "user", text(stored)))).single() as Row.UserText
        assertEquals("Look", row.text)
        assertEquals(listOf(Upload("photo-1.jpg", "/api/assets/0123456789abcdef0123456789abcdef.jpg")), row.uploads)
        assertTrue(row.uploads.single().isImage)
    }

    @Test fun repliesQuoteOnceAndRunTogether() {
        val q = """{"type":"reply_to","messageId":"u0","author":"guardian","text":"## What about **Tuesday**?\nmore"}"""
        val rows = rows(
            listOf(
                msg("u0", "user", text("first"), turn = "t0"),
                msg("x", "assistant", text("other"), turn = "t0"),
                msg("a1", "assistant", """[$q,{"type":"text","content":"one"}]"""),
                msg("a2", "assistant", """[$q,{"type":"text","content":"two"}]"""),
            ),
        ).filterIsInstance<Row.AgentText>()
        assertEquals(listOf(Position.Single, Position.First, Position.Last), rows.map { it.position })
        assertEquals("What about Tuesday?", rows[1].quote?.line)
        assertNull(rows[2].quote)
    }

    @Test fun aQuoteRightUnderItsMessageIsLeftOut() {
        val q = """{"type":"reply_to","messageId":"u0","author":"guardian","text":"first"}"""
        val rows = rows(listOf(msg("u0", "user", text("first")), msg("a1", "assistant", """[$q,{"type":"text","content":"one"}]""")))
        assertNull((rows[1] as Row.AgentText).quote)
    }

    @Test fun timeLinesSeparateMessagesAnHourApart() {
        val out = Transcript.rows(
            listOf(
                msg("a", "user", text("a"), at = "2026-12-15T10:00:00Z"),
                msg("b", "assistant", text("b"), at = "2026-12-15T10:30:00Z"),
                msg("c", "user", text("c"), at = "2026-12-15T11:31:00Z"),
            ),
            emptyList(),
            zone = ZoneOffset.UTC,
        )
        assertEquals(listOf("time-a", "a:0", "b:0", "time-c", "c:0"), out.map { it.key })
    }

    /** A message that draws nothing gets no time line, and the next one's still counts from what was drawn. */
    @Test fun aMessageThatDrawsNothingGetsNoTimeLine() {
        val hidden = """[{"type":"turn_recap"}]"""
        val history = listOf(
            msg("a", "user", text("a"), at = "2026-12-15T10:00:00Z"),
            msg("h", "assistant", hidden, at = "2026-12-15T12:00:00Z"),
            msg("b", "assistant", text("b"), at = "2026-12-15T12:30:00Z"),
            msg("end", "assistant", hidden, at = "2026-12-16T12:00:00Z"),
        )
        fun keys(unread: String?) = Transcript.rows(history, emptyList(), zone = ZoneOffset.UTC, unreadFrom = unread).map { it.key }
        assertEquals(listOf("time-a", "a:0", "time-b", "b:0"), keys(null))
        assertEquals(listOf("time-a", "a:0", "time-b", "unread-divider", "b:0"), keys("h"))
        assertEquals(listOf("time-a", "a:0", "time-b", "b:0"), keys("end"))
    }

    @Test fun newestPageReplacesFromItsFirstHeldMessage() {
        val a = msg("a", "user", text("a"))
        val b = msg("b", "assistant", text("b"))
        val live = msg("live", "assistant", text("early"))
        val c = msg("c", "assistant", text("c"))
        val merged = Transcript.mergeLatest(listOf(a, b, live), listOf(b, c), pageHasOlder = true)
        assertEquals(listOf("a", "b", "c", "live"), merged.messages.map { it.id })
    }

    @Test fun aPageWithNothingHeldStartsOverWhenOlderRemain() {
        val held = listOf(msg("a", "user", text("a")))
        val page = listOf(msg("x", "user", text("x")))
        assertTrue(Transcript.mergeLatest(held, page, pageHasOlder = true).restarted)
        assertEquals(listOf("x", "a"), Transcript.mergeLatest(held, page, pageHasOlder = false).messages.map { it.id })
    }

    @Test fun aPageOverTheKeptCopyDropsWhatTheServerNoLongerHas() {
        val a = msg("a", "user", text("a"))
        val b = msg("b", "assistant", text("b"))
        val deleted = msg("deleted", "assistant", text("gone"))
        val c = msg("c", "assistant", text("c"))
        val live = msg("live", "assistant", text("came while it read"))
        val kept = setOf("a", "b", "deleted")
        // Kept above the page's first message while older history remains: it stays. A live message stays too.
        val merged = Transcript.mergeLatest(listOf(a, b, deleted, live), listOf(b, c), pageHasOlder = true, dropping = kept)
        assertEquals(listOf("a", "b", "c", "live"), merged.messages.map { it.id })
        // The page holds the whole history: a kept message above it that it does not list was deleted.
        assertEquals(listOf("b"), Transcript.mergeLatest(listOf(deleted, b), listOf(b), pageHasOlder = false, dropping = setOf("deleted", "b")).messages.map { it.id })
        // A page sharing nothing, with nothing older: the page, and the live message.
        assertEquals(listOf("x", "live"), Transcript.mergeLatest(listOf(a, live), listOf(msg("x", "user", text("x"))), pageHasOlder = false, dropping = setOf("a")).messages.map { it.id })
    }

    @Test fun liveAndOlderMerges() {
        val a = msg("a", "user", text("a"))
        val b = msg("b", "assistant", text("b"))
        val b2 = msg("b", "assistant", text("b2"))
        assertEquals(listOf(a, b2), Transcript.mergeLive(listOf(a, b), b2))
        val z = msg("z", "user", text("z"))
        assertEquals(listOf("z", "a", "b"), Transcript.prepend(listOf(a, b), listOf(z, a)).map { it.id })
    }
}
