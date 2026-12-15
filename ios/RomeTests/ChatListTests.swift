import Foundation
import Testing
@testable import Rome

/// The chat list the task cards and the drawer share: read whole when it
/// starts, after a reconnect and once for a chat it does not hold; a turn's
/// end reads only that chat's row, and only for a task chat.
@MainActor
@Suite struct ChatListTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    private static let task = ChatSession(id: "task-1", name: "Book", agentName: ChatSession.conciergeAgent, triggerKind: ChatSession.taskChatTrigger, awaitingGuardian: true)
    private static let topic = ChatSession(id: "topic-1", name: "Trips", agentName: ChatSession.conciergeAgent, activityAt: "2026-11-15T08:00:00.000Z")
    private static let main = ChatSession(id: conciergeChatID, name: "Main", agentName: ChatSession.conciergeAgent)
    private static let other = ChatSession(id: "chat-1", name: "Notes")

    private func started(_ backend: FakeBackend) async -> (TaskChatsStore, TopicChatsStore) {
        backend.answersRows = true
        backend.sessionRows = [Self.task, Self.topic, Self.main, Self.other]
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Trips", main: false, unread: 0)]
        let tasks = TaskChatsStore(backend: backend)
        let topics = TopicChatsStore(backend: backend, list: tasks.list)
        tasks.start()
        topics.start()
        await settle()
        return (tasks, topics)
    }

    private func emit(_ backend: FakeBackend, _ id: String, running: Bool) {
        backend.bus.emit(LiveTopic.chatStatus, .sessionRunning(sessionId: id, running: running))
    }

    @Test func aTaskChatsEndReadsItsRowAlone() async {
        let backend = FakeBackend()
        let (tasks, _) = await started(backend)
        #expect(tasks.cardState(forChat: "task-1").word == "Needs you")
        let (lists, concierge) = (backend.sessionFetches, backend.conciergeChatsFetches)
        backend.sessionRows[0].awaitingGuardian = false
        emit(backend, "task-1", running: false)
        await settle()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
        #expect(backend.rowReads == 1)
        #expect(backend.sessionFetches == lists)
        #expect(backend.conciergeChatsFetches == concierge)
    }

    /// The drawer reads a topic chat from the Concierge's list: no row of its own.
    @Test func aTopicChatsEndReadsOnlyTheConciergeList() async {
        let backend = FakeBackend()
        let (_, topics) = await started(backend)
        let (lists, concierge) = (backend.sessionFetches, backend.conciergeChatsFetches)
        backend.topicChats[0].unread = 2
        emit(backend, "topic-1", running: false)
        await settle()
        #expect(topics.unreadCount == 2)
        #expect(backend.rowReads == 0)
        #expect(backend.conciergeChatsFetches == concierge + 1)
        #expect(backend.sessionFetches == lists)
    }

    /// The main chat's end reads only the Concierge's list, for a topic chat
    /// it started or renamed; another chat's reads nothing.
    @Test func theMainChatReadsTheConciergeListAndOtherChatsNothing() async {
        let backend = FakeBackend()
        let stores = await started(backend)
        let (lists, concierge) = (backend.sessionFetches, backend.conciergeChatsFetches)
        emit(backend, "chat-1", running: true)
        emit(backend, "chat-1", running: false)
        emit(backend, conciergeChatID, running: true)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge)
        emit(backend, conciergeChatID, running: false)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 1)
        #expect(backend.rowReads == 0)
        #expect(backend.sessionFetches == lists)
        withExtendedLifetime(stores) {}
    }

    /// A whole-list read asked before a task chat's turn ended lands after
    /// its row: the row's newer state stays.
    @Test func aListAskedBeforeARowDoesNotUndoIt() async {
        let backend = FakeBackend()
        let (tasks, _) = await started(backend)
        final class Gate { var open: CheckedContinuation<Void, Never>? }
        let gate = Gate()
        backend.duringSessionsFetch = { await withCheckedContinuation { gate.open = $0 } }
        tasks.resync()
        for _ in 0..<100 where gate.open == nil { try? await Task.sleep(for: .milliseconds(10)) }
        backend.duringSessionsFetch = nil
        backend.sessionRows[0].awaitingGuardian = false
        emit(backend, "task-1", running: false)
        await settle()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
        gate.open?.resume()
        await settle()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
    }

    @Test func aStartChangesOnlyTheRunningState() async {
        let backend = FakeBackend()
        let (tasks, _) = await started(backend)
        let (lists, concierge) = (backend.sessionFetches, backend.conciergeChatsFetches)
        emit(backend, "task-1", running: true)
        emit(backend, "topic-1", running: true)
        await settle()
        #expect(tasks.isRunning(chat: "task-1"))
        #expect(tasks.cardState(forChat: "task-1").word == "Working")
        #expect(backend.rowReads == 0)
        #expect(backend.sessionFetches == lists)
        #expect(backend.conciergeChatsFetches == concierge)
    }

    /// As on the web: a chat the list does not hold reads it once, and one
    /// still not there after that is never read for again.
    @Test func anUnknownChatIsReadForOnce() async {
        let backend = FakeBackend()
        let (tasks, _) = await started(backend)
        let lists = backend.sessionFetches
        backend.sessionRows.append(ChatSession(id: "task-2", name: "New", agentName: ChatSession.conciergeAgent, triggerKind: ChatSession.taskChatTrigger, running: true))
        emit(backend, "task-2", running: true)
        emit(backend, "task-2", running: true)
        await settle()
        #expect(tasks.isRunning(chat: "task-2"))
        #expect(backend.sessionFetches == lists + 1)
        emit(backend, "elsewhere", running: true)
        await settle()
        #expect(backend.sessionFetches == lists + 2)
        emit(backend, "elsewhere", running: false)
        emit(backend, "elsewhere", running: true)
        await settle()
        #expect(backend.sessionFetches == lists + 2)
    }

    /// A row asked before a reconnect's whole list lands after it: the
    /// list's newer state stays.
    @Test func aRowAskedBeforeAListDoesNotUndoIt() async {
        let backend = FakeBackend()
        let (tasks, _) = await started(backend)
        final class Gate { var open: CheckedContinuation<Void, Never>? }
        let gate = Gate()
        backend.duringRowRead = { await withCheckedContinuation { gate.open = $0 } }
        emit(backend, "task-1", running: false)
        for _ in 0..<100 where gate.open == nil { try? await Task.sleep(for: .milliseconds(10)) }
        backend.duringRowRead = nil
        backend.sessionRows[0].awaitingGuardian = false
        await tasks.refresh()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
        gate.open?.resume()
        await settle()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
    }

    /// The Concierge list carries the times: the drawer reads
    /// no chat list of its own.
    @Test func theDrawerReadsOnlyTheConciergeList() async {
        let backend = FakeBackend()
        backend.topicChats = ["a", "b"].map { ConciergeChat(id: $0, name: $0, main: false, unread: 0) }
        backend.sessionRows = [
            ChatSession(id: "a", name: "a", activityAt: "2026-11-15T08:00:00.000Z"),
            ChatSession(id: "b", name: "b", activityAt: "2026-11-15T10:00:00.000Z"),
        ]
        let store = TopicChatsStore(backend: backend)
        store.start()
        await settle()
        #expect(store.chats.map(\.id) == ["b", "a"])
        #expect(backend.sessionFetches == 0)
    }

    /// A list off screen reads itself again only for the drawer button's
    /// dot: when a turn ends in another chat it lists, the main chat
    /// included, and after a reconnect. The chat on screen, a turn's start,
    /// a task chat and a chat it does not hold read nothing; showing the
    /// list reads it once.
    @Test func aHiddenDrawerFollowsOnlyTheOtherListedChatsEnds() async {
        let backend = FakeBackend()
        let (_, topics) = await started(backend)
        topics.setShown(false)
        topics.noteOnScreen("topic-1")
        let concierge = backend.conciergeChatsFetches
        emit(backend, "topic-1", running: false)
        emit(backend, "topic-1", running: true)
        emit(backend, "task-1", running: false)
        emit(backend, "topic-9", running: false)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge)
        emit(backend, conciergeChatID, running: false)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 1)
        // The main chat on screen: its own turns read nothing, a topic chat's do.
        topics.noteOnScreen(conciergeChatID)
        emit(backend, conciergeChatID, running: false)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 1)
        emit(backend, "topic-1", running: false)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 2)
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 3)
        topics.setShown(true)
        await settle()
        #expect(backend.conciergeChatsFetches == concierge + 4)
    }

    /// The chat list still learns a task chat's end while the drawer is closed.
    @Test func aHiddenDrawerLeavesTheTaskCardsCurrent() async {
        let backend = FakeBackend()
        let (tasks, topics) = await started(backend)
        topics.setShown(false)
        backend.sessionRows[0].awaitingGuardian = false
        emit(backend, "task-1", running: false)
        await settle()
        #expect(tasks.cardState(forChat: "task-1").word == nil)
    }

    @Test func theConciergeListsTimesAreRead() throws {
        let json = #"{"id":"t","name":"Trips","main":false,"unread":0,"activityAt":"2026-11-15T08:00:00.000Z","pinnedAt":null}"#
        let chat = try JSONDecoder().decode(ConciergeChat.self, from: Data(json.utf8))
        #expect(chat.activityAt == "2026-11-15T08:00:00.000Z")
        #expect(chat.pinnedAt == nil)
        let older = try JSONDecoder().decode(ConciergeChat.self, from: Data(#"{"id":"t","name":"Trips","main":false}"#.utf8))
        #expect(older.activityAt == nil)
    }
}
