import Foundation
import Testing
@testable import Rome

@MainActor
@Suite struct ArchivedTopicsTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    private func workspace(_ backend: FakeBackend) -> Workspace {
        Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "test"))
    }

    /// One clock for every row, so rows archived the same day ago tie.
    private let now = Date.now

    private func archived(_ id: String, _ name: String, daysAgo: Double? = nil, archivedDaysAgo: Double? = 0, agent: String? = ChatSession.conciergeAgent, trigger: String? = nil) -> ChatSession {
        ChatSession(
            id: id, name: name, agentName: agent, triggerKind: trigger,
            archivedAt: archivedDaysAgo.map { RomeDate.string(now.addingTimeInterval(-$0 * 86400)) },
            activityAt: daysAgo.map { RomeDate.string(now.addingTimeInterval(-$0 * 86400)) }
        )
    }

    /// As the web's chat list tells them: only the Concierge's topic chats,
    /// never a task chat or an ordinary chat, the latest archived first,
    /// whatever their last activity. Ties keep the server's order.
    @Test func listsOnlyArchivedTopicChatsLatestArchivedFirst() async {
        let backend = FakeBackend()
        backend.archivedRows = [
            archived("old", "Tax", daysAgo: 1, archivedDaysAgo: 30),
            archived("task", "Book hotel", daysAgo: 1, trigger: ChatSession.taskChatTrigger),
            archived("plain", "Notes", daysAgo: 1, agent: nil),
            archived("new", "Car", daysAgo: 90, archivedDaysAgo: 2),
            archived("tie", "Holiday", archivedDaysAgo: 2),
        ]
        let store = ArchivedTopicsStore(backend: backend)
        store.refresh()
        await settle()
        #expect(store.chats.map(\.id) == ["new", "tie", "old"])
        #expect(store.chat("new")?.name == "Car")
    }

    @Test func parsesTheArchivedList() throws {
        let json = #"[{"id":"t1","name":"Car","agentName":"core:concierge","triggerKind":null,"archivedAt":"2026-11-01T10:00:00.000Z","activityAt":"2026-11-01T09:00:00.000Z"},{"id":"t2","name":"Hotel","agentName":"core:concierge","triggerKind":"concierge","archivedAt":"2026-11-01T10:00:00.000Z"}]"#
        let sessions = try JSONDecoder().decode([ChatSession].self, from: Data(json.utf8))
        #expect(sessions.map(\.isArchivedTopicChat) == [true, false])
    }

    /// The drawer's Archived group pages as Older does: the first page, then a page more each time.
    @Test func archivedShowsAPageAtATime() async {
        let backend = FakeBackend()
        backend.archivedRows = (1...45).map { archived("t\($0)", "Chat \($0)", archivedDaysAgo: Double($0)) }
        let store = ArchivedTopicsStore(backend: backend)
        store.refresh()
        await settle()
        #expect(store.count == 45)
        let first = TopicChatsStore.shownCount(store.count, limit: TopicChatsStore.pageSize, openIndex: nil)
        #expect(first == 30)
        #expect(Array(store.chats.prefix(first)).last?.id == "t30")
        #expect(TopicChatsStore.shownCount(store.count, limit: first + TopicChatsStore.pageSize, openIndex: nil) == 45)
    }

    @Test func archivingAChatListsItThere() async {
        let backend = FakeBackend()
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Trip", main: false, unread: 0)]
        let workspace = workspace(backend)
        workspace.topics.start()
        await settle()
        #expect(workspace.archivedTopics.count == 0)
        #expect(await workspace.archiveTopic("topic-1"))
        #expect(workspace.archivedTopics.chats.map(\.id) == ["topic-1"])
        #expect(workspace.isArchivedTopic("topic-1"))
        // Named as it was in the drawer, for the open chat's header.
        #expect(workspace.topicChat("topic-1")?.name == "Trip")
        await settle()
        #expect(workspace.archivedTopics.chats.map(\.id) == ["topic-1"])
    }

    /// A restore leaves Archived, lists the chat in the drawer at once, and
    /// ends the chat's read-only state.
    @Test func restoreMovesTheChatBackToTheDrawer() async {
        let backend = FakeBackend()
        backend.archivedRows = [archived("topic-1", "Car", daysAgo: 1), archived("topic-2", "Tax", daysAgo: 2)]
        let workspace = workspace(backend)
        workspace.archivedTopics.refresh()
        await settle()
        #expect(workspace.isArchivedTopic("topic-1"))
        #expect(await workspace.restoreTopic("topic-1"))
        #expect(await workspace.restoreTopic("topic-2", movingFollowsBack: true))
        #expect(backend.calls == ["restore topic-1", "restore topic-2 moving follows back"])
        #expect(workspace.archivedTopics.count == 0)
        #expect(!workspace.isArchivedTopic("topic-1"))
        #expect(Set(workspace.topics.chats.map(\.id)) == ["topic-1", "topic-2"])
        #expect(workspace.topicChat("topic-1")?.name == "Car")
    }

    @Test func aRestoreTheServerRefusesChangesNothing() async {
        let backend = FakeBackend()
        backend.archivedRows = [archived("topic-1", "Car", daysAgo: 1)]
        backend.unarchiveFails = true
        let workspace = workspace(backend)
        workspace.archivedTopics.refresh()
        await settle()
        #expect(await !workspace.restoreTopic("topic-1"))
        #expect(workspace.isArchivedTopic("topic-1"))
        #expect(workspace.topics.chats.isEmpty)
    }

    /// A list asked for before the chat was unarchived here, and answered
    /// after, does not bring it back.
    @Test func aStaleListKeepsARestoredChatOut() async {
        let backend = FakeBackend()
        backend.archivedRows = [archived("topic-1", "Car", daysAgo: 1)]
        let store = ArchivedTopicsStore(backend: backend)
        // The read is under way, still holding the chat, when it is unarchived.
        backend.duringArchivedFetch = { [weak store] in
            store?.remove("topic-1")
            backend.duringArchivedFetch = nil
        }
        store.refresh()
        await settle()
        #expect(store.count == 0)
    }

    /// Unarchived here, then archived again on the web: the next read shows
    /// it, and its search hit opens it read only again.
    @Test func aChatArchivedAgainElsewhereShowsAgain() async {
        let backend = FakeBackend()
        let row = archived("topic-1", "Car", daysAgo: 1)
        backend.archivedRows = [row]
        let workspace = workspace(backend)
        workspace.archivedTopics.refresh()
        await settle()
        #expect(await workspace.restoreTopic("topic-1"))
        #expect(!workspace.isArchivedTopic("topic-1"))
        // Archived again on the web.
        try? await Task.sleep(for: .milliseconds(5))
        backend.archivedRows = [row]
        workspace.archivedTopics.refresh()
        await settle()
        #expect(workspace.archivedTopics.chats.map(\.id) == ["topic-1"])
        #expect(workspace.isArchivedTopic("topic-1"))
        #expect(workspace.archivedTopics.note(row))
    }

    @Test func deleteTakesTheChatOutOfArchived() async {
        let backend = FakeBackend()
        backend.archivedRows = [archived("topic-1", "Car", daysAgo: 1), archived("topic-2", "Tax", daysAgo: 2)]
        let workspace = workspace(backend)
        workspace.archivedTopics.refresh()
        await settle()
        #expect(await workspace.deleteTopic("topic-1"))
        #expect(backend.calls == ["delete topic-1"])
        #expect(workspace.archivedTopics.chats.map(\.id) == ["topic-2"])
        workspace.archivedTopics.refresh()
        await settle()
        #expect(workspace.archivedTopics.chats.map(\.id) == ["topic-2"])
    }

    /// A hit the archived list does not hold yet keeps what it says of the
    /// app, so its menu offers no Delete for an app's main chat.
    @Test func anArchivedHitOfAnAppsMainChatOffersNoDelete() throws {
        let json = #"{"id":"concierge-app-1","name":"Weather","kind":"topic","archivedAt":"2026-12-29T00:00:00.000Z","appId":"weather","appMain":true}"#
        let hit = try JSONDecoder().decode(ChatSession.self, from: Data(json.utf8))
        let workspace = workspace(FakeBackend())
        #expect(workspace.openSearchHit(hit) == .topic("concierge-app-1"))
        let chat = try #require(workspace.topicChat("concierge-app-1"))
        #expect(chat.appId == "weather")
        #expect(TopicHeaderMenu(blank: false, archived: true, appMain: chat.appMain == true).items == [.unarchive])
    }

    /// A hit that says the chat is archived wins over the drawer's older
    /// list: it opens read only and leaves the drawer.
    @Test func anArchivedHitOfAChatTheDrawerStillListsOpensReadOnly() async {
        let backend = FakeBackend()
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Car", main: false, unread: 0)]
        let workspace = workspace(backend)
        workspace.topics.start()
        await settle()
        #expect(workspace.topics.chat("topic-1") != nil)
        // Archived on the web since the drawer last read its list.
        #expect(workspace.openSearchHit(archived("topic-1", "Car", daysAgo: 1)) == .topic("topic-1"))
        #expect(workspace.isArchivedTopic("topic-1"))
        #expect(workspace.topics.chat("topic-1") == nil)
        // An active topic chat and a task chat open as before.
        backend.topicChats.append(ConciergeChat(id: "topic-2", name: "Trip", main: false, unread: 0))
        workspace.topics.refresh()
        await settle()
        #expect(workspace.openSearchHit(ChatSession(id: "topic-2", name: "Trip", agentName: ChatSession.conciergeAgent)) == .topic("topic-2"))
        #expect(!workspace.isArchivedTopic("topic-2"))
        #expect(workspace.openSearchHit(ChatSession(id: "chat-9", name: "Hotel", triggerKind: ChatSession.taskChatTrigger)) == .taskChat("chat-9", title: "Hotel"))
        // A topic chat the drawer has not read yet, started while it was closed, opens as one.
        #expect(workspace.openSearchHit(ChatSession(id: "topic-5", name: "New", agentName: ChatSession.conciergeAgent)) == .topic("topic-5"))
    }

    /// A link to a chat no list holds, such as another person's main chat or
    /// topic chat, opens by the chat's own read, as the kind it says.
    @Test func aLinkNoListHoldsOpensByTheChatsOwnRead() async {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        backend.chatSessionRead = ChatSession(id: "concierge-v-1", name: "Main chat", agentName: ChatSession.conciergeAgent, kind: "main")
        #expect(await workspace.chatLinkTarget("concierge-v-1") == .topic("concierge-v-1"))
        backend.chatSessionRead = ChatSession(id: "their-topic", name: "Heyu", agentName: ChatSession.conciergeAgent, kind: "topic")
        #expect(await workspace.chatLinkTarget("their-topic") == .topic("their-topic"))
        #expect(backend.sessionReads == 2)
        // A chat that is not there opens nothing.
        backend.chatSessionRead = nil
        #expect(await workspace.chatLinkTarget("gone") == nil)
    }

    /// The open chat archived or deleted from the drawer, Archived included, leaves the screen for the main Chat; another stays.
    @Test func retiringTheOpenChatShowsTheMainChat() {
        #expect(MainShell.section(after: .topic("topic-1"), retired: "topic-1") == .chat)
        #expect(MainShell.section(after: .topic("topic-2"), retired: "topic-1") == nil)
        #expect(MainShell.section(after: .chat, retired: "topic-1") == nil)
    }

    /// An archived chat found by search opens read only, with an Archived label.
    @Test func aSearchHitOfAnArchivedChatOpensReadOnly() async {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        let hit = archived("topic-9", "Car", daysAgo: 3)
        #expect(!workspace.isArchivedTopic("topic-9"))
        workspace.archivedTopics.note(hit)
        #expect(workspace.isArchivedTopic("topic-9"))
        #expect(workspace.topicChat("topic-9")?.name == "Car")
        // A task chat or an active chat is never read only.
        workspace.archivedTopics.note(archived("task", "Hotel", trigger: ChatSession.taskChatTrigger))
        workspace.archivedTopics.note(ChatSession(id: "topic-3", name: "Trip", agentName: ChatSession.conciergeAgent))
        #expect(!workspace.isArchivedTopic("task"))
        #expect(!workspace.isArchivedTopic("topic-3"))
    }

    @Test func parsesTheFollowsAnArchiveMoved() throws {
        let json = #"{"follows":[],"openTasks":[],"movedFollows":[{"source":"gmail","label":"Gmail","target":"dealer@example.com"}]}"#
        let work = try JSONDecoder().decode(ConciergeChatWork.self, from: Data(json.utf8))
        #expect(work.movedFollows == [.init(source: "gmail", label: "Gmail", target: "dealer@example.com")])
        #expect(work.isEmpty)
        // An older instance sends none: nothing to ask, the restore goes ahead.
        let older = try JSONDecoder().decode(ConciergeChatWork.self, from: Data(#"{"follows":[],"openTasks":[]}"#.utf8))
        #expect(older.movedFollows.isEmpty)
    }

    /// As on the web: an archived topic chat's "…" offers only Unarchive and
    /// Delete for the chat, no Rename or Pin; Tasks, Outputs and the
    /// Agent's status stay as in any topic chat.
    @Test func anArchivedChatsMenuOffersUnarchiveAndDelete() {
        #expect(TopicHeaderMenu(blank: false, archived: true).items == [.unarchive, .delete])
        #expect(TopicHeaderMenu(blank: false, archived: false).items == [.settings, .pin, .rename, .archive, .delete])
        #expect(TopicHeaderMenu(blank: true, archived: false).items.isEmpty)
        // An app's main chat is archived as any topic chat, and never deleted.
        #expect(TopicHeaderMenu(blank: false, archived: false, appMain: true).items == [.settings, .pin, .archive])
        #expect(TopicHeaderMenu(blank: false, archived: true, appMain: true).items == [.unarchive])
    }

    /// As on the web, a row's menu has no Settings, and offers Rename only
    /// where the chat's name is its owner's to change.
    @Test func aRowsMenuOffersRenameWhereTheNameCanChange() {
        #expect(TopicHeaderMenu(blank: false, archived: false, row: true).items == [.pin, .rename, .archive, .delete])
        #expect(!TopicHeaderMenu(blank: false, archived: true, row: true).has(.rename))
        #expect(TopicHeaderMenu(blank: false, archived: false, appMain: true, row: true).items == [.pin, .archive])
        #expect(TopicHeaderMenu(blank: false, archived: true, appMain: true, row: true).items == [.unarchive])
        #expect(TopicHeaderMenu(blank: false, archived: false, onConnection: true, row: true).items == [.pin])
    }

    /// The server marks an app's main chat, whose menus then offer no
    /// Delete; an older instance marks nothing.
    @Test func anAppMainChatIsReadFromItsFlag() throws {
        let json = #"{"id":"concierge-app-1","name":"Weather","main":false,"appId":"weather","appMain":true}"#
        let chat = try JSONDecoder().decode(ConciergeChat.self, from: Data(json.utf8))
        #expect(chat.appMain == true)
        let topic = try JSONDecoder().decode(ConciergeChat.self, from: Data(#"{"id":"t","name":"T","main":false}"#.utf8))
        #expect(topic.appMain == nil)
    }

    @Test func theRestoreAlertListsTheMovedFollows() {
        let prompt = TopicRestorePrompt(id: "topic-1", name: "Car", moved: [.init(source: "gmail", label: "Gmail", target: "dealer@example.com")])
        #expect(prompt.title == "Unarchive “Car”?")
        #expect(prompt.message == """
        When this chat was archived, these follows moved to Chat:
        • Following Gmail · dealer@example.com

        What happens to them?
        """)
    }
}
