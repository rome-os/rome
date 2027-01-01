import Foundation
import Testing
@testable import Rome

/// What the guardian may well write next (docs/domains/chats.md#prompt-suggestion).
@MainActor
@Suite struct PromptSuggestionTests {
    private let topic = LiveTopic.chat("c")

    private func message(_ id: String, _ content: String, role: String = "assistant", turn: String = "t1", at seconds: TimeInterval = 0) throws -> ChatMessage {
        let stored: [String: Any] = [
            "id": id, "sessionId": "c", "turnId": turn, "role": role, "content": content,
            "createdAt": Date(timeIntervalSince1970: 1_800_000_000 + seconds).ISO8601Format(),
        ]
        return try JSONDecoder().decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: stored))
    }

    private let words = #"[{"type":"text","text":"Done"}]"#
    private let question = #"[{"type":"pending_interaction","toolUseId":"q","appId":"core","render":{"componentId":"question-card","props":{"questions":[]}}}]"#

    private func open(_ messages: [ChatMessage]) async -> (FakeBackend, TranscriptStore) {
        let backend = FakeBackend()
        backend.stored = messages
        let store = TranscriptStore(sessionId: "c", kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<100 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        backend.bus.emit(topic, .promptSuggestion(sessionId: "c", text: "run the tests"))
        return (backend, store)
    }

    @Test func theEventIsDecoded() {
        let read = { (text: JSONValue) in
            LiveEventsSocket.decode(name: "prompt_suggestion", data: .object(["sessionId": .string("c"), "text": text]))
        }
        guard case .promptSuggestion("c", "run the tests")? = read(.string("run the tests")),
              case .promptSuggestion("c", nil)? = read(.null) else { Issue.record("not read"); return }
    }

    /// The server sends it once per connection, as the topic is subscribed.
    @Test func aLaterListenerGetsTheOneThatHolds() {
        let events = LiveEventsSocket(client: APIClient(origin: URL(string: "http://127.0.0.1:9")!, token: { nil }))
        _ = events.subscribe(topic) { _ in }
        var heard: [String?] = []
        func listen() {
            _ = events.subscribe(topic) { event in
                if case .promptSuggestion(_, let text) = event { heard.append(text) }
            }
        }
        events.handle(.event(topic: topic, .promptSuggestion(sessionId: "c", text: "run the tests")))
        listen()
        #expect(heard == ["run the tests"])
        events.handle(.event(topic: topic, .promptSuggestion(sessionId: "c", text: nil)))
        heard = []
        listen()
        #expect(heard.isEmpty)
        events.handle(.event(topic: topic, .promptSuggestion(sessionId: "c", text: "again")))
        events.pause()
        heard = []
        listen()
        #expect(heard.isEmpty)
    }

    /// The server says nothing of its end to a client that left the topic.
    @Test func oneThatComesAfterTheLastListenerLeftIsNotKept() {
        let events = LiveEventsSocket(client: APIClient(origin: URL(string: "http://127.0.0.1:9")!, token: { nil }))
        events.unsubscribe(events.subscribe(topic) { _ in })
        events.handle(.event(topic: topic, .promptSuggestion(sessionId: "c", text: "run the tests")))
        var heard = 0
        _ = events.subscribe(topic) { event in
            if case .promptSuggestion = event { heard += 1 }
        }
        #expect(heard == 0)
    }

    /// A card that waits may be on the page still being read.
    @Test func itWaitsForTheNewestPage() async throws {
        let backend = FakeBackend()
        backend.stored = [try message("a", words)]
        let store = TranscriptStore(sessionId: "c", kind: .concierge, backend: backend)
        store.start()
        backend.bus.emit(topic, .promptSuggestion(sessionId: "c", text: "run the tests"))
        #expect(store.suggestion == nil)
        for _ in 0..<100 where store.suggestion == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.suggestion == "run the tests")
        store.stop()
    }

    @Test func itHoldsUntilTheServerOrASendEndsIt() async throws {
        let (backend, store) = await open([try message("a", words)])
        #expect(store.suggestion == "run the tests")
        backend.bus.emit(topic, .promptSuggestion(sessionId: "c", text: nil))
        #expect(store.suggestion == nil)
        backend.bus.emit(topic, .promptSuggestion(sessionId: "c", text: "again"))
        backend.bus.emit(topic, .reconnected)
        #expect(store.suggestion == nil)
        backend.bus.emit(topic, .promptSuggestion(sessionId: "c", text: "again"))
        #expect(store.suggestion == nil)
        for _ in 0..<100 where store.suggestion == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.suggestion == "again")
        store.send("something else")
        #expect(store.suggestion == nil)
        store.stop()
    }

    @Test func aReplyBeingWrittenHidesIt() async throws {
        let (_, store) = await open([try message("a", words)])
        store.reply(to: "a")
        #expect(store.suggestion == nil)
        store.stop()
    }

    @Test func aQuestionHidesItUntilItIsAnsweredOrPassed() async throws {
        let asked = [try message("a", question), try message("b", words, at: 1)]
        #expect(await open(asked).1.suggestion == nil)
        let answer = try message("c", #"[{"type":"interaction_result","toolUseId":"q","output":{}}]"#, role: "user", at: 2)
        #expect(await open(asked + [answer]).1.suggestion == "run the tests")
        #expect(await open(asked + [try message("d", words, turn: "t2", at: 2)]).1.suggestion == "run the tests")
    }

    @Test func aPendingApprovalHidesItFromAnyTurn() async throws {
        func approval(_ status: String) throws -> ChatMessage {
            try message("a", #"[{"type":"approval_card","approvalId":"ap","actionName":"gmail:send","status":"\#(status)","preview":{}}]"#)
        }
        let later = try message("b", words, turn: "t2", at: 1)
        #expect(await open([try approval("pending"), later]).1.suggestion == nil)
        #expect(await open([try approval("rejected"), later]).1.suggestion == "run the tests")
    }

    @Test func aTasksNewestCardHidesItWhileItWaits() async throws {
        func card(_ id: String, outcome: String, at seconds: TimeInterval) throws -> ChatMessage {
            try message(id, #"[{"type":"task_chat","chatId":"task","title":"T","show":"ask","card":{"kind":"approval","id":"\#(id)","title":"Send","actionName":"gmail:send","preview":{},"outcome":\#(outcome)}}]"#, turn: id, at: seconds)
        }
        let waits = try card("a", outcome: "null", at: 0)
        #expect(await open([waits]).1.suggestion == nil)
        #expect(await open([waits, try card("b", outcome: #"{"kind":"approved"}"#, at: 1)]).1.suggestion == "run the tests")
    }

    /// It fills Send's place only while nothing else has it, and a double tap
    /// on it never sends.
    @Test func itsButtonTakesAnEmptyPlace() {
        #expect(Composer.slotControl(hasDraft: false, turnRuns: false, listening: false, suggests: true) == .suggestion)
        #expect(Composer.slotControl(hasDraft: true, turnRuns: false, listening: false, suggests: true) == .send)
        #expect(Composer.slotControl(hasDraft: false, turnRuns: true, listening: false, suggests: true) == .stop)
        let now = Date()
        #expect(Composer.dropsSlotTap(.send, at: now.addingTimeInterval(0.2), after: .init(control: .suggestion, at: now)))
    }
}
