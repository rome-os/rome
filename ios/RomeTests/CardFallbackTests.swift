import Foundation
import Testing
@testable import Rome

private func parts(_ items: [[String: Any]]) -> [MessagePart] {
    MessagePart.parse(String(data: try! JSONSerialization.data(withJSONObject: items), encoding: .utf8)!)
}

private func rows(_ items: [[String: Any]]) -> [TranscriptRow] {
    let content = String(data: try! JSONSerialization.data(withJSONObject: items), encoding: .utf8)!
    let message = ChatMessage(id: "m", sessionId: "s", role: "assistant", content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000)))
    return TranscriptBuilder.rows(messages: [message], pending: [], answers: [:], options: .init())
        .filter { if case .separator = $0 { return false } else { return true } }
}

/// Which parts the phone hides, which get the row that opens the web, and what that row says.
@Suite struct CardFallbackTests {
    @Test func partsTheWebHidesStayHidden() {
        let hidden = ["tool_use", "tool_result", "thinking", "result", "session_init", "system_input",
                      "subagent_start", "subagent_result", "reply_to", "handoff", "submission_card"]
        let parsed = parts(hidden.map { ["type": $0] } + [["type": "interaction_result", "toolUseId": "q", "output": [:]]])
        #expect(parsed.allSatisfy { !$0.isVisible })
        #expect(rows(hidden.map { ["type": $0] }).isEmpty)
    }

    @Test func cardsTheWebDrawsGetANamedRow() {
        let parsed = parts([
            ["type": "pending_interaction", "toolUseId": "a", "appId": "rome", "render": ["componentId": "ai-tools-card", "builtin": true]],
            ["type": "pending_interaction", "toolUseId": "b", "appId": "connector", "render": ["componentId": "connect-card", "props": ["toolkit": "gmail"]]],
            ["type": "pending_interaction", "toolUseId": "c", "appId": "connector", "render": ["componentId": "login-card"]],
            ["type": "pending_interaction", "toolUseId": "d", "appId": "habits", "render": ["componentId": "streak"]],
            ["type": "turn_recap", "turnId": "t", "content": "Done"],
            ["type": "quota_switch", "from": "claude", "to": "codex", "model": "GPT-5"],
        ])
        #expect(parsed == [
            .webOnly(.aiTools, toolUseId: "a"), .webOnly(.connectService, toolUseId: "b"), .webOnly(.connectorSignIn, toolUseId: "c"),
            .webOnly(.app("habits"), toolUseId: "d"), .webOnly(.turnSummary), .notice("Switched to GPT-5"),
        ])
        #expect(MessagePart.WebOnlyKind.aiTools.title() == "Connect Claude or ChatGPT")
        #expect(MessagePart.WebOnlyKind.connectService.title() == "A card to connect a service")
        #expect(MessagePart.WebOnlyKind.app("habits").title(appName: "Habits") == "A card from Habits")
        #expect(MessagePart.WebOnlyKind.app("habits").title() == "An app card")
    }

    /// An answered interactive card says it is done; an open one still asks to be opened.
    @Test func anAnsweredCardSaysDone() {
        let card: [String: Any] = ["type": "pending_interaction", "toolUseId": "tu-1", "appId": "connector", "render": ["componentId": "connect-card"]]
        let content = String(data: try! JSONSerialization.data(withJSONObject: [card]), encoding: .utf8)!
        let message = ChatMessage(id: "m", sessionId: "s", role: "assistant", content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000)))
        // Answers are keyed by the message that holds the card.
        func row(_ answers: [String: JSONValue]) -> TranscriptRow? {
            TranscriptBuilder.rows(messages: [message], pending: [], answers: answers, options: .init()).last
        }
        #expect(row([:]) == .webOnly(id: "m:0", kind: .connectService, done: false))
        #expect(row(["m": .object(["connected": .bool(true)])]) == .webOnly(id: "m:0", kind: .connectService, done: true))
        #expect(row(["other": .object([:])]) == .webOnly(id: "m:0", kind: .connectService, done: false))
    }

    /// A voice conversation leaves a line of text, not a card to open on the web.
    @Test func aVoiceConversationIsAQuietLine() {
        #expect(parts([["type": "voice_call", "seconds": 7]]) == [.statusLine("Voice conversation 0:07")])
        #expect(rows([["type": "voice_call", "seconds": 7]]) == [.statusLine(id: "m:0", text: "Voice conversation 0:07")])
        #expect(MessagePart.voiceCallText(seconds: 125) == "Voice conversation 2:05")
        #expect(MessagePart.voiceCallText(seconds: 3725) == "Voice conversation 1:02:05")
        // One without its length draws nothing, as on the web.
        #expect(rows([["type": "voice_call"]]).isEmpty)
    }

    /// It settles nothing: a failed turn before it still says so.
    @Test func aVoiceConversationKeepsTheErrorBeforeIt() {
        let error: [String: Any] = ["type": "error", "error": "limit"]
        #expect(rows([error, ["type": "voice_call", "seconds": 7]]).map(\.id) == ["m:0", "m:1"])
    }

    /// The words come from the instance, so a status this build never heard of still reads.
    @Test func aStatusLineSaysTheInstancesWords() {
        #expect(parts([["type": "status_line", "text": ["en": "Paused", "zh-CN": "已暂停"]]]) == [.statusLine("Paused")])
        #expect(rows([["type": "status_line", "text": ["en": " \n"]]]).isEmpty)
        #expect(rows([["type": "status_line"]]).isEmpty)
    }

    /// Every kind of part a chat holds draws here, or its sample says iOS
    /// does not draw it yet and it falls back (tests/fixtures/transcript-parts.json).
    @Test func everyKindOfPartDrawsAsItsSampleSays() throws {
        let file = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/transcript-parts.json")
        let samples = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: Any]])
        #expect(!samples.isEmpty)
        for sample in samples {
            let part = try #require(sample["part"] as? [String: Any])
            let type = try #require(part["type"] as? String)
            let expected = (sample["clients"] as? [String: String])?["ios"] ?? sample["draws"] as? String
            let drawn = rows([part])
            #expect(drawn.first.map(Self.kind) ?? "none" == expected, "\(type)")
            if let says = sample["says"] as? [String: String], case .statusLine(_, let text)? = drawn.first {
                #expect(text == says["en"])
            }
        }
    }

    private static func kind(_ row: TranscriptRow) -> String {
        switch row {
        case .agentText, .userText: "bubble"
        case .notice, .statusLine: "line"
        case .webOnly: "fallback"
        default: "card"
        }
    }

    /// A newer server's part this build does not know is a row, not a gap.
    @Test func anUnknownPartIsJustACard() {
        #expect(parts([["type": "poll_card", "question": "?"]]) == [.webOnly(.unknown)])
        #expect(rows([["type": "poll_card"]]) == [.webOnly(id: "m:0", kind: .unknown)])
        #expect(MessagePart.WebOnlyKind.unknown.title() == "View on the web")
    }
}

@Suite struct RoutineCardTests {
    private func draft(_ trigger: String, key: String? = "chat-routine:1", preview: [String: Any]? = nil, filter: String? = nil) -> MessagePart.RoutineDraftPart {
        var spec: [String: Any] = [
            "name": "Friday digest", "sentence": "Every Friday, Rome sends you a digest.",
            "watchLabel": trigger == "manual" ? "" : "Every Friday at 9:00 AM",
            "thenSummary": "summarize the week", "trigger": ["type": trigger], "actionName": "digest", "args": [:],
        ]
        if let preview { spec["preview"] = preview }
        if let filter { spec["filterSummary"] = filter }
        var part: [String: Any] = ["type": "routine_draft_card", "toolUseId": "t1", "draft": spec]
        if let key { part["routineKey"] = key }
        guard case .routineDraft(let parsed) = parts([part]).first else { fatalError("no routine card") }
        return parsed
    }

    @Test func aRoutineCardSaysWhenItRunsAndWhatItDoes() {
        let schedule = draft("schedule")
        #expect(schedule.name == "Friday digest")
        #expect(schedule.routineKey == "chat-routine:1")
        #expect(RoutineCardText.kind(schedule.trigger) == "Scheduled routine")
        #expect(RoutineCardText.rows(schedule) == [
            .init(label: "Runs", value: "Every Friday at 9:00 AM"),
            .init(label: "Then", value: "summarize the week"),
        ])
        let event = draft("event_bus", preview: ["kind": "generic", "title": "Text you on Telegram"], filter: "sender is dana@example.com")
        #expect(RoutineCardText.kind(event.trigger) == "Event routine")
        #expect(RoutineCardText.rows(event) == [
            .init(label: "Watches", value: "Every Friday at 9:00 AM"),
            .init(label: "Only when", value: "sender is dana@example.com"),
            .init(label: "Then", value: "Text you on Telegram"),
        ])
        let manual = draft("manual")
        #expect(RoutineCardText.kind(manual.trigger) == "Manual routine")
        #expect(RoutineCardText.rows(manual).first == .init(label: "Runs", value: "When you run it"))
    }

    /// The card finds its routine as the dashboard's does: by key, else by name among keyless routines.
    @Test func theStatusComesFromTheRoutineTheCardMade() {
        let keyed = draft("schedule")
        let routines = [
            RoutineRef(id: "r1", name: "Friday digest", key: nil, enabled: true),
            RoutineRef(id: "r2", name: "Other", key: "chat-routine:1", enabled: false),
        ]
        #expect(RoutineStatus.find(keyed, in: routines) == .paused(routineId: "r2"))
        #expect(RoutineStatus.find(keyed, in: [routines[0]]) == .notOn)
        let legacy = draft("schedule", key: nil)
        #expect(RoutineStatus.find(legacy, in: routines) == .on(routineId: "r1"))
        // A missing `enabled` reads as on, as the dashboard reads it.
        #expect(RoutineStatus.find(legacy, in: [RoutineRef(id: "r3", name: "Friday digest")]) == .on(routineId: "r3"))
        // A keyed routine never matches a legacy card by name.
        #expect(RoutineStatus.find(legacy, in: [RoutineRef(id: "r4", name: "Friday digest", key: "chat-routine:9")]) == .notOn)

        #expect(RoutineCardText.status(.notOn) == "Not on")
        #expect(RoutineCardText.status(.on(routineId: "r")) == "On")
        #expect(RoutineCardText.status(.paused(routineId: "r")) == "Paused")
    }

    /// Turn it on sends what the dashboard's card sends: the card's key, and
    /// the chat it is in. The main chat's stand-in id is no chat to name.
    @Test func turningItOnSendsTheCardsRoutine() {
        let card = draft("schedule")
        #expect(RoutineCardText.createBody(card, chatId: "topic-1") == .object([
            "name": .string("Friday digest"), "trigger": .object(["type": .string("schedule")]),
            "actionName": .string("digest"), "args": .object([:]), "enabled": .bool(true),
            "key": .string("chat-routine:1"), "chatId": .string("topic-1"),
        ]))
        // The guardian's main chat is `concierge` on the server too: named, so
        // the routine works for it and lists there.
        #expect(RoutineCardText.createBody(card, chatId: conciergeChatID)?["chatId"] == .string(conciergeChatID))
        #expect(RoutineCardText.createBody(draft("schedule", key: nil), chatId: "c")?["key"] == nil)
        // Offered only once the routines were read and none is the card's.
        #expect(RoutineCardText.offersTurnOn(card, status: .notOn))
        #expect(!RoutineCardText.offersTurnOn(card, status: nil))
        #expect(!RoutineCardText.offersTurnOn(card, status: .on(routineId: "r")))
    }

    /// Before it is turned on, the card says exactly what will run, as the
    /// web's Details does: the message and channel, or the summary and
    /// fields, and the action.
    @Test func aDraftSaysWhatWillRun() {
        let message = draft("schedule", preview: ["kind": "sensitive_message", "text": "Rent is due Friday", "channel": "telegram"])
        #expect(RoutineCardText.rows(message, details: true) == [
            .init(label: "Runs", value: "Every Friday at 9:00 AM"),
            .init(label: "Then", value: "Send a message"),
            .init(label: "Details", value: "Rent is due Friday"),
            .init(label: "Channel", value: "telegram"),
            .init(label: "Action", value: "digest", code: true),
        ])
        let generic = draft("schedule", preview: ["kind": "generic", "title": "Post to Slack", "summary": "Weekly digest", "fields": [["label": "Channel", "value": "#team"]]])
        #expect(RoutineCardText.rows(generic, details: true).suffix(3) == [
            .init(label: "Details", value: "Weekly digest"),
            .init(label: "Channel", value: "#team"),
            .init(label: "Action", value: "digest", code: true),
        ])
        // Once on, the card is its summary again.
        #expect(RoutineCardText.rows(message) == Array(RoutineCardText.rows(message, details: true).prefix(2)))
    }

    /// A card written without the action it fires cannot be made here.
    @Test func aCardWithoutItsActionOffersNoTurnOn() {
        let part: [String: Any] = ["type": "routine_draft_card", "toolUseId": "t1", "routineKey": "chat-routine:1",
                                   "draft": ["name": "Digest", "trigger": ["type": "schedule"], "watchLabel": "", "thenSummary": ""]]
        guard case .routineDraft(let parsed) = parts([part]).first else { Issue.record("no routine card"); return }
        #expect(parsed.spec == nil)
        #expect(!RoutineCardText.offersTurnOn(parsed, status: .notOn))
        #expect(RoutineCardText.createBody(parsed, chatId: "c") == nil)
    }

    @MainActor
    @Test func aRoutineTurnedOnShowsOnAtOnce() async {
        let backend = FakeBackend()
        backend.routineList = []
        backend.createReply = .success(RoutineRef(id: "r9", name: "Friday digest", key: "chat-routine:1", enabled: true))
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        await store.loadRoutines()
        let card = draft("schedule")
        #expect(store.routineStatus(card) == .notOn)
        await store.turnOn(card)
        #expect(backend.created.count == 1)
        #expect(store.routineStatus(card) == .on(routineId: "r9"))
        #expect(store.turningOn.isEmpty && store.turnOnErrors.isEmpty)
    }

    /// Made already elsewhere and paused since: the card reads it, not "On".
    @MainActor
    @Test func aRoutineMadeAlreadyShowsItsOwnState() async {
        let backend = FakeBackend()
        backend.routineList = []
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        await store.loadRoutines()
        backend.routineList = [RoutineRef(id: "r2", name: "Friday digest", key: "chat-routine:1", enabled: false)]
        backend.createReply = .failure(.server(status: 409, message: "A routine with this key already exists"))
        await store.turnOn(draft("schedule"))
        #expect(store.routineStatus(draft("schedule")) == .paused(routineId: "r2"))
        #expect(store.turnOnErrors.isEmpty)
    }

    /// Made already, but the list cannot be read back: the card says so
    /// rather than offer a press that is refused again.
    @MainActor
    @Test func aRoutineMadeAlreadyButUnreadSaysSo() async {
        let backend = FakeBackend()
        backend.routineList = []
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        await store.loadRoutines()
        backend.routineList = nil
        backend.createReply = .failure(.server(status: 409, message: "A routine with this key already exists"))
        await store.turnOn(draft("schedule"))
        #expect(store.turnOnErrors["t1"] == "Already on. Open Routines to see it.")
    }

    @MainActor
    @Test func aRefusedRoutineSaysWhy() async {
        let backend = FakeBackend()
        backend.routineList = []
        backend.createReply = .failure(.server(status: 400, message: "Unknown action: digest"))
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        await store.loadRoutines()
        await store.turnOn(draft("schedule"))
        #expect(store.turnOnErrors["t1"] == "Unknown action: digest")
        #expect(store.routineStatus(draft("schedule")) == .notOn)
        #expect(RoutineCardText.failure(APIError.decoding) == "Could not turn it on")
    }

    @MainActor
    @Test func aStatusThatCannotBeReadIsLeftOut() async {
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: FakeBackend())
        await store.loadRoutines()
        #expect(store.routineStatus(draft("schedule")) == nil)
    }
}

/// Dashboard pages open in the app's web view, which tells the dashboard it is the app.
@Suite struct InstancePageTests {
    let origin = URL(string: "https://me.romeos.cc")!

    @Test func pagesTheAppOpens() {
        #expect(InstancePages.routines(origin: origin).absoluteString == "https://me.romeos.cc/routines")
        #expect(InstancePages.routines(origin: origin, routineId: "r1").absoluteString == "https://me.romeos.cc/routines/r1")
        #expect(InstancePages.chat(origin: origin, sessionId: "c1").absoluteString == "https://me.romeos.cc/chat/c1")
    }

    @Test func theUserAgentNamesTheApp() {
        #expect(InstancePages.applicationName(webKitDefault: "Mobile/15E148", version: "1.0.0") == "Mobile/15E148 RomeiOS/1.0.0")
        #expect(InstancePages.applicationName(webKitDefault: nil, version: "1.0.0") == "RomeiOS/1.0.0")
    }

    @MainActor
    @Test func theOpenerHandsThePageToTheStack() {
        var opened: [URL] = []
        let action = OpenInstancePageAction { opened.append($0) }
        action(InstancePages.routines(origin: origin))
        #expect(opened == [URL(string: "https://me.romeos.cc/routines")!])
    }
}
