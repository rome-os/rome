import Foundation
import Testing
@testable import Rome

/// A chat's working folders, as the message field's + menu names them and the
/// list it opens changes them.
@MainActor
@Suite final class ChatFoldersTests {
    /// The chat whose queue the changes go through.
    private var chat: TranscriptStore?

    private let site = WorkingFolder.project("site")
    private let notes = WorkingFolder.project("notes")
    private let blog = WorkingFolder.project("blog")

    private func folders(_ list: [WorkingFolder], _ backend: FakeBackend) async -> ChatFolders {
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: list)
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        chat = store
        await store.folders.read()
        return store.folders
    }

    private func saves(_ backend: FakeBackend) -> [String] { backend.calls.filter { $0.hasPrefix("save") } }

    private func waitForSaves(_ count: Int, _ backend: FakeBackend) async {
        for _ in 0..<200 where saves(backend).count < count { try? await Task.sleep(for: .milliseconds(10)) }
        try? await Task.sleep(for: .milliseconds(30))
    }

    @Test func theMenuNamesTheFirstFolderAndCountsTheOthers() {
        #expect(WorkingFolderCopy.summary(nil) == nil)
        #expect(WorkingFolderCopy.summary([]) == "None")
        #expect(WorkingFolderCopy.summary([site]) == "site")
        #expect(WorkingFolderCopy.summary([site, notes, blog]) == "site +2")
        let long = WorkingFolderCopy.summary([.project(String(repeating: "long-name-", count: 9)), notes])
        #expect(long?.hasSuffix("… +1") == true)
    }

    /// Quick taps show at once, and are saved in order, each on the list the
    /// one before left.
    @Test func eachChangeIsSavedInTurn() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        folders.change(.add(notes))
        folders.change(.remove(site))
        #expect(folders.folders == [notes])
        await waitForSaves(2, backend)
        #expect(saves(backend) == [
            "save topic-1 name=- folders=p:site,p:notes expected=p:site",
            "save topic-1 name=- folders=p:notes expected=p:site,p:notes",
        ])
        #expect(folders.folders == [notes])
    }

    @Test func aChangeKeepsAFolderAddedElsewhereMeanwhile() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        backend.chatSettingsById["topic-1"]?.workingFolders = [site, blog]
        backend.settingsError = APIError.server(status: 409, message: "changed")
        folders.change(.add(notes))
        await waitForSaves(2, backend)
        #expect(backend.chatSettingsById["topic-1"]?.workingFolders == [site, blog, notes])
        #expect(folders.folders == [site, blog, notes])
        #expect(folders.failure == nil)
    }

    /// The open list says why; closed, the chat does.
    @Test func aRefusedChangeIsTakenBackAndSaysWhy() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        var said: [String] = []
        folders.say = { said.append($0) }
        folders.opened()
        backend.settingsError = APIError.server(status: 400, message: "The computer is offline")
        folders.change(.add(notes))
        await waitForSaves(1, backend)
        #expect(folders.folders == [site])
        #expect(folders.failure == "The computer is offline")
        #expect(said.isEmpty)
        folders.closed()
        backend.settingsError = APIError.network
        folders.change(.remove(site))
        await waitForSaves(2, backend)
        #expect(folders.folders == [site])
        #expect(said == ["Couldn't save. Try again"])
    }

    /// Two projects can share a name: the path tells them apart.
    @Test func aProjectInsideAnotherSaysItsPath() {
        #expect(WorkingFolderCopy.place(site) == "Rome Cloud")
        #expect(WorkingFolderCopy.place(.project("clients/site")) == "Rome Cloud · clients/site")
        #expect(WorkingFolderCopy.remove(.project("clients/site")) == "Remove clients/site")
    }

    @Test func aFailedFirstReadIsMadeAgain() async {
        let backend = FakeBackend()
        let folders = ChatFolders(chatId: "topic-1", backend: backend)
        await folders.readAgain()
        #expect(backend.calls.isEmpty)
        await folders.read()
        #expect(folders.readFailed)
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: [site])
        await folders.readAgain()
        #expect(folders.folders == [site])
    }

    private func openChat(_ backend: FakeBackend) async -> TranscriptStore {
        backend.sendSucceeds = true
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: [site])
        let store = TranscriptStore(sessionId: "topic-1", kind: .concierge, backend: backend)
        await store.folders.read()
        return store
    }

    private func wait(_ done: () -> Bool) async {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// The turn reads the list, so the message goes after the change.
    @Test func aMessageWaitsForAChangeOnItsWay() async {
        let backend = FakeBackend()
        let store = await openChat(backend)
        backend.settingsHeld = true
        store.folders.change(.remove(site))
        store.send("hello")
        await wait { !saves(backend).isEmpty }
        try? await Task.sleep(for: .milliseconds(50))
        #expect(backend.sentInputIds.isEmpty)
        #expect(store.pending.first?.state == .sending)
        backend.settingsHeld = false
        await wait { !backend.sentInputIds.isEmpty }
        #expect(backend.sentInputIds.count == 1)
        #expect(backend.chatSettingsById["topic-1"]?.workingFolders == [])
    }

    @Test func aFailedChangeHoldsTheMessageBackAndItCanGoAgain() async throws {
        let backend = FakeBackend()
        let store = await openChat(backend)
        backend.settingsHeld = true
        backend.settingsError = .network
        store.folders.change(.remove(site))
        store.send("hello")
        backend.settingsHeld = false
        await wait { store.pending.first?.state == .failed(.unknown) }
        let message = try #require(store.pending.first)
        #expect(message.state == .failed(.unknown))
        #expect(backend.sentInputIds.isEmpty)
        #expect(store.notice == "Couldn't save. Try again")
        store.retry(message.id)
        await wait { !backend.sentInputIds.isEmpty }
        #expect(backend.sentInputIds.count == 1)
    }

    /// Rome can change them in a turn.
    @Test func aTurnsEndReadsThemAgain() async {
        let backend = FakeBackend()
        let store = await openChat(backend)
        store.start()
        defer { store.stop() }
        // The read a chat makes as it opens is over.
        try? await Task.sleep(for: .milliseconds(200))
        backend.chatSettingsById["topic-1"]?.workingFolders = [site, notes]
        backend.bus.emit(LiveTopic.chat("topic-1"), .sessionRunning(sessionId: "topic-1", running: false))
        await wait { store.folders.folders == [site, notes] }
        #expect(store.folders.folders == [site, notes])
    }

    /// A change made after Send is none of that message's.
    @Test func aLaterChangeDoesNotOvertakeTheMessage() async {
        let backend = FakeBackend()
        let store = await openChat(backend)
        backend.settingsHeld = true
        store.folders.change(.add(notes))
        store.send("hello")
        store.folders.change(.remove(notes))
        #expect(!store.mayBeDropped)
        backend.settingsHeld = false
        await waitForSaves(2, backend)
        let order = backend.calls.compactMap { call in ["save", "send"].first { call.hasPrefix($0) } }
        #expect(order == ["save", "send", "save"])
        #expect(store.folders.folders == [site])
        #expect(!store.folders.saving)
    }

    /// The first of two changes fails: the message needed both.
    @Test func aFailedChangeHoldsBackAMessageBehindAnotherChange() async {
        let backend = FakeBackend()
        let store = await openChat(backend)
        backend.settingsHeld = true
        backend.settingsError = .network
        store.folders.change(.add(notes))
        store.folders.change(.add(blog))
        store.send("hello")
        backend.settingsHeld = false
        await waitForSaves(2, backend)
        #expect(store.pending.first?.state == .failed(.unknown))
        #expect(backend.sentInputIds.isEmpty)
        #expect(store.folders.folders == [site, blog])
    }

    @Test func aTurnEndingDuringTheFirstReadIsNotMissed() async {
        let backend = FakeBackend()
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: [site])
        backend.settingsReadsHeld = true
        let folders = ChatFolders(chatId: "topic-1", backend: backend)
        let first = Task { await folders.read() }
        await wait { !backend.calls.isEmpty }
        backend.chatSettingsById["topic-1"]?.workingFolders = [site, notes]
        let again = Task { await folders.readAgain() }
        try? await Task.sleep(for: .milliseconds(30))
        backend.settingsReadsHeld = false
        await first.value
        await again.value
        #expect(folders.folders == [site, notes])
    }

    /// After a reconnect the messages keep coming while the folders load.
    @Test func aSlowReadDoesNotHoldUpTheMessages() async {
        let backend = FakeBackend()
        let store = await openChat(backend)
        store.start()
        defer { store.stop() }
        try? await Task.sleep(for: .milliseconds(200))
        backend.settingsReadsHeld = true
        defer { backend.settingsReadsHeld = false }
        let reads = backend.calls.count { $0.hasPrefix("settings") }
        backend.bus.emit(LiveTopic.chat("topic-1"), .reconnected)
        await wait { backend.calls.count { $0.hasPrefix("settings") } > reads }
        #expect(backend.calls.count { $0.hasPrefix("settings") } > reads)
        let content = #"[{"type":"text","content":"hi"}]"#
        backend.stored = [ChatMessage(id: "new", sessionId: "topic-1", turnId: "t1", role: "assistant", content: content, createdAt: RomeDate.string(.now))]
        backend.bus.emit(LiveTopic.chat("topic-1"), .sessionRunning(sessionId: "topic-1", running: false))
        await wait { !store.messages.isEmpty }
        #expect(store.messages.map(\.id) == ["new"])
    }
}
