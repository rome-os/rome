import Foundation
import Testing
@testable import Rome

private func row(_ index: Double, chat: String = "concierge", id: String? = nil) -> ChatMessage {
    let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": "message \(index)"]]), encoding: .utf8)!
    return ChatMessage(id: id ?? "m\(Int(index))", sessionId: chat, role: "assistant", content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + index)))
}

@MainActor
@Suite(.serialized) struct TranscriptCacheTests {
    private let base = FileManager.default.temporaryDirectory.appending(path: "rome transcripts \(UUID().uuidString)", directoryHint: .isDirectory)
    private var root: URL { base.appending(path: "Transcripts", directoryHint: .isDirectory) }

    private func cache(_ instance: String = "me.romeos.cc") -> TranscriptCache {
        TranscriptCache(root: root, instance: instance)
    }

    private func written(_ cache: TranscriptCache) {
        cache.flush()
        TranscriptCache.settle()
    }

    private func cleanUp() { try? FileManager.default.removeItem(at: base) }

    /// The newest 50 come back in order, on the next launch, for this instance only.
    @Test func keepsTheNewestPagePerInstance() async {
        defer { cleanUp() }
        let first = cache()
        first.save(chat: "concierge", messages: (0..<60).map { row(Double($0)) })
        written(first)
        let again = await cache().messages(chat: "concierge")
        #expect(again?.map(\.id) == (10..<60).map { "m\($0)" })
        #expect(await cache("other.romeos.cc").messages(chat: "concierge") == nil)
        #expect(await cache().messages(chat: "topic-1") == nil)
        // Not backed up.
        let folder = root.appending(path: DraftStore.safe("me.romeos.cc"), directoryHint: .isDirectory)
        #expect((try? folder.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup == true)
    }

    /// Old, from another format, for another chat, or unreadable: thrown away.
    @Test func discardsWhatIsStaleOrOfAnotherShape() async throws {
        defer { cleanUp() }
        let keeper = cache()
        keeper.save(chat: "concierge", messages: [row(1)])
        written(keeper)
        let file = root.appending(path: DraftStore.safe("me.romeos.cc")).appending(path: "concierge.json")
        func write(_ snapshot: TranscriptCache.Snapshot) throws {
            try JSONEncoder().encode(snapshot).write(to: file)
        }
        // Too old to show: the launch does not count it as kept either.
        #expect(cache().keeps(chat: "concierge"))
        #expect(!cache().keeps(chat: "concierge", now: .now.addingTimeInterval(TranscriptCache.maxAge + 60)))
        #expect(await cache().messages(chat: "concierge", now: .now.addingTimeInterval(TranscriptCache.maxAge + 60)) == nil)
        #expect(!FileManager.default.fileExists(atPath: file.path(percentEncoded: false)))

        try write(.init(format: TranscriptCache.format + 1, savedAt: .now, chatId: "concierge", messages: [row(1)]))
        #expect(await cache().messages(chat: "concierge") == nil)
        try write(.init(format: TranscriptCache.format, savedAt: .now, chatId: "topic-9", messages: [row(1)]))
        #expect(await cache().messages(chat: "concierge") == nil)
        try Data(#"{"rows":[]}"#.utf8).write(to: file)
        #expect(await cache().messages(chat: "concierge") == nil)
        try write(.init(format: TranscriptCache.format, savedAt: .now, chatId: "concierge", messages: [row(1)]))
        #expect(await cache().messages(chat: "concierge")?.map(\.id) == ["m1"])
    }

    /// The kept rows are the first frame; the fetch merges by id, the server
    /// wins inside its page, and the older-page cursor is the fetch's.
    @Test func showsTheCacheThenMergesTheFetch() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        backend.stored = (0..<45).map { row(Double($0)) }
        let kept = cache()
        // m2 is older than the newest page; "gone" was deleted on the server.
        kept.save(chat: "concierge", messages: [row(2)] + (30..<36).map { row(Double($0)) } + [row(35.5, id: "gone")] + (36..<40).map { row(Double($0)) })
        written(kept)

        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.cache = cache()
        store.showCached()
        await store.cachedShown()
        #expect(store.loaded)
        #expect(!store.hasOlder)
        #expect(store.messages.map(\.id).contains("gone"))
        #expect(backend.newestFetches == 0)

        await store.reload()
        // The page is m5...m44: m2 stays until the older page brings it again.
        #expect(store.messages.map(\.id) == ["m2"] + (5..<45).map { "m\($0)" })
        #expect(store.hasOlder)
        await store.loadOlder()
        #expect(store.messages.map(\.id) == (0..<45).map { "m\($0)" })
        #expect(!store.hasOlder)

        // What the fetch brought is kept for next time.
        written(store.cache!)
        #expect(await cache().messages(chat: "concierge")?.last?.id == "m44")
    }

    /// A newest page that shares nothing with the kept rows starts over from it.
    @Test func aFarNewerPageReplacesTheCache() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        backend.stored = (0..<100).map { row(Double($0)) }
        let kept = cache()
        kept.save(chat: "concierge", messages: (0..<10).map { row(Double($0)) })
        written(kept)
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.cache = cache()
        store.showCached()
        await store.cachedShown()
        await store.reload()
        #expect(store.messages.map(\.id) == (60..<100).map { "m\($0)" })
        #expect(store.hasOlder)
    }

    /// Offline at launch: the main chat opens under last time's id (a
    /// visitor's own) with its kept rows, and stays open when the instance
    /// cannot be reached. Topic chats are kept too; task chats never.
    @Test func theWorkspaceOpensOnTheKeptChats() async {
        defer { cleanUp() }
        let kept = cache("t")
        kept.setMainChat("visitor-chat")
        kept.save(chat: "visitor-chat", messages: [row(1, chat: "visitor-chat")])
        kept.save(chat: "topic-1", messages: [row(2, chat: "topic-1")])
        written(kept)

        let backend = FakeBackend()
        let drafts = DraftStore(root: base.appending(path: "Drafts", directoryHint: .isDirectory), instance: "t")
        let workspace = Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: drafts)
        #expect(workspace.concierge.sessionId == "visitor-chat")
        #expect(workspace.conciergeState == .ready)
        // The kept rows are read off the main actor.
        await workspace.concierge.cachedShown()
        #expect(workspace.concierge.messages.map(\.id) == ["m1"])

        await workspace.openConcierge()
        #expect(workspace.conciergeState == .ready)
        #expect(workspace.concierge.messages.map(\.id) == ["m1"])

        let topic = workspace.topicStore("topic-1")
        await topic.cachedShown()
        #expect(topic.messages.map(\.id) == ["m2"])
        #expect(workspace.taskStore("task-1").cache == nil)
        workspace.stop()
    }

    private func workspace(_ backend: FakeBackend) -> Workspace {
        let drafts = DraftStore(root: base.appending(path: "Drafts", directoryHint: .isDirectory), instance: "t")
        return Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: drafts)
    }

    private func until(_ condition: () -> Bool) async {
        for _ in 0..<500 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// Offline at the next launch, the drawer's lists, the apps and the
    /// Agent's name show as last read, and a read that fails leaves them.
    @Test func theNextLaunchShowsTheKeptListsOffline() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        backend.topicChats = [
            ConciergeChat(id: "topic-1", name: "Taxes", main: false, unread: 2, activity: .working),
            ConciergeChat(id: "topic-2", name: "Kyoto", main: false, unread: 0),
        ]
        backend.sessionRows = [
            ChatSession(id: "topic-1", name: "Taxes", agentName: ChatSession.conciergeAgent, pinnedAt: RomeDate.string(.now)),
            ChatSession(id: "topic-2", name: "Kyoto", agentName: ChatSession.conciergeAgent, activityAt: RomeDate.string(.now.addingTimeInterval(-30 * 86400))),
        ]
        backend.archivedRows = [ChatSession(id: "topic-3", name: "Old", agentName: ChatSession.conciergeAgent, archivedAt: RomeDate.string(.now), activityAt: RomeDate.string(.now))]
        let first = workspace(backend)
        await first.keptShown()
        first.topics.start()
        first.archivedTopics.refresh()
        await first.shelve([InstalledApp(id: "habits", displayName: "Habits", fullHref: "/full/apps/habits")])
        first.debugSetAgentName("YoYo")
        await until { first.topics.loaded && !first.archivedTopics.chats.isEmpty }
        // Opened offline, the chat may show only older messages: its unread
        // count is kept as the instance gave it.
        first.topics.markRead("topic-1")
        first.stop()
        TranscriptCache.settle()

        let offline = FakeBackend()
        offline.chatsFail = true
        let next = workspace(offline)
        await next.keptShown()
        next.topics.start()
        await until { next.topics.loadError != nil }
        #expect(next.topics.loaded && next.topics.loadError == .network)
        #expect(next.topics.chats.map(\.name) == ["Taxes", "Kyoto"])
        #expect(next.topics.isPinned("topic-1") && next.topics.chat("topic-1")?.unread == 2)
        #expect(next.topics.chat("topic-1")?.activity == nil)
        #expect(next.topics.chat("topic-2")?.older == true)
        #expect(next.isArchivedTopic("topic-3"))
        #expect(next.apps.map(\.name) == ["Habits"])
        #expect(next.agentName == "YoYo")
        next.stop()
    }

    /// With nothing kept, a failed read leaves the reason for the drawer; the
    /// next one that works replaces it, and a kept list, with the new list.
    @Test func aReadReplacesTheKeptList() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        backend.chatsFail = true
        let first = workspace(backend)
        await first.keptShown()
        first.topics.start()
        await until { first.topics.loadError != nil }
        #expect(!first.topics.loaded && first.topics.loadError == .network)
        backend.chatsFail = false
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Taxes", main: false)]
        first.topics.refresh()
        await until { first.topics.loaded }
        #expect(first.topics.loadError == nil)
        try? await Task.sleep(for: .milliseconds(50))
        first.stop()
        TranscriptCache.settle()

        backend.topicChats = [ConciergeChat(id: "topic-2", name: "Kyoto", main: false)]
        let next = workspace(backend)
        await next.keptShown()
        #expect(next.topics.chats.map(\.id) == ["topic-1"])
        next.topics.start()
        await until { next.topics.chats.map(\.id) == ["topic-2"] }
        #expect(next.topics.chats.map(\.id) == ["topic-2"])
        next.stop()
    }

    /// A chat deleted here while the list is being read neither shows nor is
    /// kept again, even when the next read fails. One in both kept lists shows as active only.
    @Test func aDeletedChatIsNotKept() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        let topic = ConciergeChat(id: "topic-1", name: "Taxes", main: false)
        backend.topicChats = [topic, ConciergeChat(id: "topic-2", name: "Kyoto", main: false)]
        let first = workspace(backend)
        await first.keptShown()
        backend.duringChatsFetch = {
            backend.duringChatsFetch = nil
            await first.deleteTopic("topic-1")
            backend.topicChats.removeAll { $0.id == "topic-1" }
            backend.chatsFail = true
        }
        first.topics.refresh()
        await until { first.topics.loadError != nil }
        #expect(first.topics.chat("topic-1") == nil)
        backend.chatsFail = false
        first.topics.refresh()
        await until { first.topics.chats.map(\.id) == ["topic-2"] }
        first.stop()
        TranscriptCache.settle()
        #expect(await cache("t").kept(.topics, as: TopicChatsStore.Kept.self)?.chats.map(\.id) == ["topic-2"])

        cache("t").keep([ConciergeChat(id: "topic-2", name: "Kyoto", main: false), topic], as: .archivedTopics)
        let next = workspace(backend)
        await next.keptShown()
        #expect(next.topics.chat("topic-2") != nil && !next.isArchivedTopic("topic-2") && next.isArchivedTopic("topic-1"))
        // Restored elsewhere: the active list alone makes it writable again.
        backend.topicChats.append(topic)
        next.topics.refresh()
        await until { next.topics.chat("topic-1") != nil }
        #expect(!next.isArchivedTopic("topic-1"))
        next.stop()
    }

    /// A workspace closed while it waits for the kept lists asks nothing.
    @Test func aClosedWorkspaceDoesNotStart() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        let closed = workspace(backend)
        closed.stop()
        await closed.start()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(backend.conciergeChatsFetches == 0)
    }

    /// An answer that lands after its instance was removed writes nothing,
    /// whether or not the folder was there; the instance listed again keeps anew.
    @Test func aRemovedInstanceIsNotWrittenAgain() async {
        defer { cleanUp() }
        let written = cache("gone.romeos.cc"), unwritten = cache("new.romeos.cc")
        written.keep("Ada", as: .agentName)
        TranscriptCache.settle()
        TranscriptCache.removeInstances(keeping: ["me.romeos.cc"], root: root)
        for late in [written, unwritten] {
            late.keep("Ada", as: .agentName)
            late.setMainChat("concierge")
            late.save(chat: "concierge", messages: [row(1)])
            late.flush()
        }
        TranscriptCache.settle()
        #expect((try? FileManager.default.contentsOfDirectory(atPath: root.path(percentEncoded: false))) ?? [] == [])
        cache("gone.romeos.cc").keep("Ada", as: .agentName)
        #expect(await cache("gone.romeos.cc").kept(.agentName, as: String.self) == "Ada")
    }

    /// Past the cap the chat saved longest ago goes. A deleted chat goes at
    /// once and a late save does not bring it back; one deleted elsewhere
    /// goes with the next prune. The lists and the main chat's id stay.
    @Test func goneChatsLeaveNoCopy() async {
        defer { cleanUp() }
        let kept = cache()
        kept.setMainChat("concierge")
        kept.keep("YoYo", as: .agentName)
        for index in 0...TranscriptCache.maxChats {
            kept.save(chat: "topic-\(index)", messages: [row(Double(index))])
            written(kept)
        }
        #expect(!cache().keeps(chat: "topic-0"))
        #expect(cache().keeps(chat: "topic-1"))

        kept.remove(chat: "topic-1")
        kept.save(chat: "topic-1", messages: [row(1)])
        written(kept)
        #expect(!cache().keeps(chat: "topic-1"))

        kept.prune(keeping: ["topic-2"])
        TranscriptCache.settle()
        #expect(cache().keeps(chat: "topic-2") && !cache().keeps(chat: "topic-3"))
        #expect(cache().mainChat() == "concierge")
        #expect(await cache().kept(.agentName, as: String.self) == "YoYo")
    }

    /// At launch the copy of a chat in neither list goes, once both were read.
    @Test func aLaunchDropsChatsDeletedElsewhere() async {
        defer { cleanUp() }
        let kept = cache("t")
        for chat in ["concierge", "topic-1", "topic-2"] { kept.save(chat: chat, messages: [row(1, chat: chat)]) }
        written(kept)
        let backend = FakeBackend()
        backend.chatsFail = true
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Taxes", main: false)]
        let workspace = workspace(backend)
        await workspace.start()
        TranscriptCache.settle()
        #expect(cache("t").keeps(chat: "topic-2"))
        backend.chatsFail = false
        workspace.topics.refresh()
        await workspace.pruneTranscripts()
        TranscriptCache.settle()
        #expect(cache("t").keeps(chat: "topic-1") && cache("t").keeps(chat: "concierge"))
        #expect(!cache("t").keeps(chat: "topic-2"))
        workspace.stop()
    }

    /// A folder kept under looser limits is trimmed at launch, offline and
    /// with nothing written; a cache of an ended account removes nothing.
    @Test func aLaunchTrimsAnOlderFolder() async throws {
        defer { cleanUp() }
        let kept = cache("t")
        kept.save(chat: "old", messages: [row(1)])
        kept.save(chat: "new", messages: [row(2)])
        written(kept)
        let old = root.appending(path: DraftStore.safe("t")).appending(path: "old.json")
        try FileManager.default.setAttributes([.modificationDate: Date.now.addingTimeInterval(-TranscriptCache.maxAge - 60)], ofItemAtPath: old.path(percentEncoded: false))

        let accounts = AccountGeneration()
        let ended = TranscriptCache(root: root, instance: "t", account: accounts.stamp())
        accounts.end()
        ended.trim()
        ended.prune(keeping: [])
        ended.remove(chat: "new")
        TranscriptCache.settle()
        #expect(FileManager.default.fileExists(atPath: old.path(percentEncoded: false)) && cache("t").keeps(chat: "new"))

        let offline = FakeBackend()
        offline.chatsFail = true
        let workspace = workspace(offline)
        await workspace.start()
        TranscriptCache.settle()
        #expect(!FileManager.default.fileExists(atPath: old.path(percentEncoded: false)) && cache("t").keeps(chat: "new"))
        workspace.stop()
    }

    /// A list dropped because a pin was held says nothing about deleted chats.
    @Test func aDroppedListPrunesNothing() async {
        defer { cleanUp() }
        let kept = cache("t")
        kept.keep(TopicChatsStore.Kept(chats: [ConciergeChat(id: "topic-1", name: "Taxes", main: false)], pinnedAt: ["topic-1": .now], mainUnread: 0), as: .topics)
        kept.save(chat: "topic-2", messages: [row(1, chat: "topic-2")])
        written(kept)
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Taxes", main: false), ConciergeChat(id: "topic-2", name: "Kyoto", main: false)]
        let workspace = workspace(backend)
        await workspace.keptShown()
        workspace.topics.holdPin("topic-1")
        await workspace.start()
        #expect(!workspace.topics.read && workspace.archivedTopics.read)
        TranscriptCache.settle()
        #expect(cache("t").keeps(chat: "topic-2"))
        workspace.stop()
    }

    /// Tool calls that could not be read are read again when asked.
    @Test func failedToolCallsAreReadAgain() async {
        let backend = FakeBackend()
        backend.toolCallsFail = true
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.loadToolCalls("trace")
        await until { store.failedToolCalls.contains("trace") }
        #expect(store.toolCalls["trace"] == nil && store.failedToolCalls.contains("trace"))
        backend.toolCallsFail = false
        store.loadToolCalls("trace")
        await until { store.toolCalls["trace"] != nil }
        #expect(store.toolCalls["trace"] == [] && store.failedToolCalls.isEmpty)
    }

    /// The server names the main chat: remembered for the next launch.
    @Test func remembersTheMainChat() async {
        defer { cleanUp() }
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "visitor-chat", unread: 0)
        let drafts = DraftStore(root: base.appending(path: "Drafts", directoryHint: .isDirectory), instance: "t")
        let workspace = Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: drafts)
        #expect(workspace.conciergeState == .loading)
        await workspace.openConcierge()
        workspace.stop()
        TranscriptCache.settle()
        #expect(cache("t").mainChat() == "visitor-chat")
    }

    /// Sign-out wipes every instance, writes still waiting included; a gone
    /// instance's chats go, demo and local ones stay.
    @Test func signOutAndRemovedInstancesClear() async {
        defer { cleanUp() }
        for instance in ["me.romeos.cc", "gone.romeos.cc", DraftStore.demoInstance, DraftStore.localInstance("rome.localhost")] {
            let each = cache(instance)
            each.save(chat: "concierge", messages: [row(1)])
            written(each)
        }
        TranscriptCache.removeInstances(keeping: ["me.romeos.cc"], root: root)
        #expect(await cache().messages(chat: "concierge") != nil)
        #expect(await cache("gone.romeos.cc").messages(chat: "concierge") == nil)
        #expect(await cache(DraftStore.demoInstance).messages(chat: "concierge") != nil)
        #expect(await cache(DraftStore.localInstance("rome.localhost")).messages(chat: "concierge") != nil)

        let late = cache()
        late.save(chat: "topic-1", messages: [row(2)])
        late.flush()
        TranscriptCache.removeAll(root: root)
        #expect(!FileManager.default.fileExists(atPath: root.path(percentEncoded: false)))
    }
}
