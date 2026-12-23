import Foundation
import Testing
@testable import Rome

/// The model entry of a chat's quick bar: what it names, what its menu lists
/// and marks, and how picks reach the server.
@MainActor
@Suite struct ChatModelChoiceTests {
    private func options() throws -> ModelOptions {
        let json = #"""
        {"auto":{"id":"auto","model":null,"modelName":null},"models":[
          {"id":"anthropic/claude-opus-5-6[1m]","name":"Opus 5.6","provider":"anthropic","common":true,"available":true},
          {"id":"anthropic/claude-haiku-5-5","name":"Haiku 5.5","provider":"anthropic","common":false,"available":true},
          {"id":"openai/gpt-6.3-astra","name":"GPT-6.3 Astra","provider":"openai","common":true,"available":false},
          {"id":"next/some-model","name":"Some Model","provider":"next","common":false,"available":true}]}
        """#
        return try JSONDecoder().decode(ModelOptions.self, from: Data(json.utf8))
    }

    private func session(_ fields: String) throws -> ChatSession {
        try JSONDecoder().decode(ChatSession.self, from: Data(#"{"id":"s","name":"n",\#(fields)}"#.utf8))
    }

    private let pinned = #""followsDefault":false,"pinnedModel":{"by":"owner","providerId":"openai","selection":"openai/gpt-6.3-astra","model":"gpt-6.3-astra","modelName":"GPT-6.3 Astra"},"nextModel":"gpt-6.3-astra","autoModel":"next-9","autoModelName":"Next 9""#

    @Test func aChatOnAutoNamesTheModelItsNextTurnRuns() throws {
        let choice = ChatModelChoice.of(try session(#""followsDefault":true,"nextModel":"next-9","nextModelName":"Next 9","autoModel":null"#), picking: nil, options: try options())
        #expect(choice == ChatModelChoice(label: "Next 9", autoName: "Next 9", selected: "auto"))
        // An older server sends no name: the app's own table has it.
        let older = ChatModelChoice.of(try session(#""followsDefault":true,"nextModel":"claude-opus-5-6[1m]""#), picking: nil, options: nil)
        #expect(older.label == "Opus 5.6" && older.autoProvider == .anthropic)
        // One that names no model never borrows a new chat's.
        #expect(ChatModelChoice.of(try session(#""followsDefault":true"#), picking: nil, options: try options()).label == "Auto")
    }

    @Test func aPinnedChatShowsItsModelAndWhatAutoWouldRun() throws {
        let choice = ChatModelChoice.of(try session(pinned), picking: nil, options: try options())
        #expect(choice == ChatModelChoice(label: "GPT-6.3 Astra", autoName: "Next 9", selected: "openai/gpt-6.3-astra"))
        #expect(!choice.isAuto)
        // The model that runs is named, and the pick stays marked.
        let served = ChatModelChoice.of(try session(pinned.replacingOccurrences(of: #""nextModel":"gpt-6.3-astra""#, with: #""nextModel":"gpt-6.2-sol","nextModelName":"GPT-6.2 Sol""#)), picking: nil, options: try options())
        #expect(served.label == "GPT-6.2 Sol" && served.selected == "openai/gpt-6.3-astra")
        // A kept chat has no pick of its own, and is off the default too.
        let kept = ChatModelChoice.of(try session(#""followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"}"#), picking: nil, options: nil)
        #expect(kept.label == "ChatGPT" && kept.selected == nil)
    }

    /// On Auto the composer shows only the logo of the provider that runs.
    @Test func autoKnowsTheProviderItRunsOn() throws {
        let on = { (model: String, options: ModelOptions?) throws in
            ChatModelChoice.of(try session(#""followsDefault":true,"nextModel":"\#(model)""#), picking: nil, options: options)
        }
        let codex = try on("gpt-6.2-sol", nil)
        #expect(codex.isAuto && codex.autoProvider == .openai)
        #expect(try on("claude-sonnet-5-6", nil).autoProvider == .anthropic)
        // A model with neither prefix goes by the instance's list, or has no logo.
        #expect(try on("some-model", options()).autoProvider == .unknown("next"))
        #expect(try on("some-model", nil).autoProvider == nil)
        // Going back to Auto shows Auto's provider at once, not the pick's.
        let back = ChatModelChoice.of(try session(pinned.replacingOccurrences(of: #""autoModel":"next-9""#, with: #""autoModel":"claude-opus-5-6[1m]""#)), picking: "auto", options: try options())
        #expect(back.isAuto && back.autoProvider == .anthropic)
    }

    @Test func aTaskChatSaysTheModelAndEffortItRunsAt() throws {
        #expect(try session(#""followsDefault":true,"nextModel":"next-9","nextModelName":"Next 9","savedReasoningEffort":"medium""#).runsAt == "Next 9 · medium")
        // An older server names no effort.
        #expect(try session(#""followsDefault":true,"nextModel":"claude-opus-5-6[1m]""#).runsAt == "Opus 5.6")
        // A chat kept on another provider names that when Rome cannot name the model.
        #expect(try session(#""followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"},"nextModel":null,"savedReasoningEffort":"high""#).runsAt == "ChatGPT · high")
        #expect(try session(#""followsDefault":true,"savedReasoningEffort":"high""#).runsAt == nil)
    }

    /// The Concierge moves a task to another depth with the turn it is for,
    /// while the task's chat stays open.
    @Test func aTurnInATaskChatReadsItsModelAgain() async throws {
        let backend = FakeBackend()
        backend.chatSessionRead = try session(#""nextModel":"claude-opus-5-6[1m]","savedReasoningEffort":"medium""#)
        let task = TranscriptStore(sessionId: "s", kind: .task, backend: backend)
        task.start()
        defer { task.stop() }
        try await until { task.loaded }
        await task.readChatSession()
        // What opening the chat asks for is read before the depth changes.
        try await Task.sleep(for: .milliseconds(100))
        #expect(task.chatSession?.runsAt == "Opus 5.6 · medium")
        backend.chatSessionRead = try session(#""nextModel":"claude-opus-5-6[1m]","savedReasoningEffort":"high""#)
        backend.bus.emit(LiveTopic.chatStatus, .sessionRunning(sessionId: "s", running: true))
        try await until { task.chatSession?.runsAt == "Opus 5.6 · high" }
    }

    @Test func aPickShowsBeforeTheServerHasIt() throws {
        let toAuto = ChatModelChoice.of(try session(pinned), picking: "auto", options: try options())
        #expect(toAuto.label == "Next 9" && toAuto.selected == "auto")
        let toModel = ChatModelChoice.of(try session(#""followsDefault":true,"nextModel":"x""#), picking: "anthropic/claude-haiku-5-5", options: try options())
        #expect(toModel.label == "Haiku 5.5" && toModel.selected == "anthropic/claude-haiku-5-5")
    }

    @Test func theMenuLeavesOutWhatNoAccountRunsUnlessTheChatIsOnIt() throws {
        let options = try options()
        let auto = ChatModelChoice(label: "", autoName: nil, selected: "auto").rows(options)
        #expect(auto.first.map(\.name) == ["Opus 5.6"])
        #expect(auto.more.map(\.name) == ["Haiku 5.5", "Some Model"])
        let astra = ChatModelChoice(label: "", autoName: nil, selected: "openai/gpt-6.3-astra").rows(options)
        #expect(astra.first.map(\.name) == ["Opus 5.6", "GPT-6.3 Astra"])
        // The chat's own model is never a level down.
        let haiku = ChatModelChoice(label: "", autoName: nil, selected: "anthropic/claude-haiku-5-5").rows(options)
        #expect(haiku.first.map(\.name) == ["Opus 5.6", "Haiku 5.5"])
    }

    @Test func ofQuickPicksTheLastOneStands() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        for pick in ["a", "b", "c"] { store.pickModel(pick) }
        #expect(store.pickingModel == "c" && !store.mayBeDropped)
        try await until { store.pickingModel == nil }
        #expect(backend.modelsSet == ["c"] && store.mayBeDropped)
        #expect(store.chatSession?.pinnedModel?.selection == "c")
        // One made while another is on its way goes after it.
        backend.duringSetModel = { backend.duringSetModel = nil; store.pickModel("auto") }
        store.pickModel("d")
        try await until { store.pickingModel == nil }
        #expect(backend.modelsSet == ["c", "d", "auto"])
        #expect(store.chatSession?.followsDefault == true)
    }

    @Test func aFailedPickGoesBackAndSaysSo() async throws {
        let backend = FakeBackend()
        backend.setModelFails = true
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        store.pickModel("a")
        try await until { store.pickingModel == nil }
        #expect(store.chatSession == nil)
        #expect(store.notice == "Could not change the model. Try again.")
        // A message sent on it stays here, to retry; the next one goes.
        store.pickModel("b")
        #expect(store.send("One"))
        try await until { if case .failed(let failure)? = store.pending.first?.state { failure.retryable } else { false } }
        #expect(backend.sentInputIds.isEmpty && store.pickingModel == nil)
        #expect(store.send("Two"))
        try await until { backend.sentInputIds.count == 1 }
    }

    @Test func sendsInOrderAndAReadGoAfterThePick() async throws {
        let backend = FakeBackend()
        backend.chatSessionRead = ChatSession(id: "s", name: "", followsDefault: true)
        var release: CheckedContinuation<Void, Never>?
        backend.setModelGate = { await withCheckedContinuation { release = $0 } }
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        store.pickModel("a")
        try await until { release != nil }
        for text in ["One", "Two", "Three"] { #expect(store.send(text)) }
        let sent = store.pending.map(\.id)
        let read = Task { await store.readChatSession() }
        try await Task.sleep(for: .milliseconds(50))
        #expect(backend.sentInputIds.isEmpty && backend.sessionReads == 0)
        backend.setModelGate = nil
        release?.resume()
        try await until { backend.sentInputIds.count == 3 }
        #expect(backend.sentInputIds == sent)
        await read.value
        try await until { backend.sessionReads == 1 }
        #expect(backend.modelsSet == ["a"])
    }

    @Test func aMessageRunsOnTheModelItWasSentWith() async throws {
        let backend = FakeBackend()
        var release: CheckedContinuation<Void, Never>?
        backend.setModelGate = { await withCheckedContinuation { release = $0 } }
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        store.pickModel("a")
        try await until { release != nil }
        #expect(store.send("One"))
        store.pickModel("b")
        store.pickModel("c")
        #expect(store.pickingModel == "c")
        // The later pick waits until the message is taken.
        var atSecondPick: Int?
        backend.duringSetModel = { atSecondPick = backend.sentInputIds.count }
        backend.setModelGate = nil
        release?.resume()
        try await until { store.pickingModel == nil }
        #expect(backend.modelsSet == ["a", "c"] && atSecondPick == 1)
        // One picked while a message is on its way waits for it too.
        #expect(store.send("Two"))
        store.pickModel("d")
        try await until { store.pickingModel == nil }
        #expect(backend.modelsSet == ["a", "c", "d"] && atSecondPick == 2)
    }

    /// A chat kept on another provider, with no pick to clear, goes back too.
    @Test func autoTakesAKeptChatBackToTheDefault() async throws {
        let backend = FakeBackend()
        backend.chatSessionRead = try session(#""followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"}"#)
        let store = TranscriptStore(sessionId: "s", kind: .concierge, backend: backend)
        await store.readChatSession()
        #expect(ChatModelChoice.of(try #require(store.chatSession), picking: nil, options: nil).selected != ModelOptions.auto)
        store.pickModel(ModelOptions.auto)
        try await until { store.pickingModel == nil }
        #expect(backend.modelsSet == ["auto"])
        #expect(store.chatSession?.followsDefault == true)
    }

    private func until(_ condition: () -> Bool) async throws {
        for _ in 0..<1000 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("Timed out")
    }
}
