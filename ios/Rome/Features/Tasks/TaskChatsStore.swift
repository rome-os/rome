import Foundation
import Observation

/// The task chats' statuses, from the chat list (`ChatListStore`), which the
/// drawer shares. It feeds the task cards in a Concierge chat and a task
/// chat's title. The Concierge's task list is never read here: a card's
/// question or approval says itself whether it waits, and every other task
/// state is the Tasks tab's (`TaskListStore`).
@MainActor
@Observable
final class TaskChatsStore {
    let list: ChatListStore
    /// Every listed chat by id, task chats among them.
    var chats: [String: ChatSession] { list.chats }
    /// Task chats archived or deleted from this app. A refetch of a list that
    /// still holds them must not bring their cards back.
    private var goneChats: Set<String> = []

    /// Without a `list`, the store reads one of its own.
    init(backend: RomeBackend, list: ChatListStore? = nil) {
        self.list = list ?? ChatListStore(backend: backend)
    }

    func start() { list.start() }

    func stop() { list.stop() }

    func refresh() async { await list.reload() }

    /// Refreshes after events may have been missed. A burst of requests (one
    /// per topic and a resume) shares one refresh, plus one more for requests
    /// that came while it ran.
    func resync() { list.reloadSoon() }

    /// A task chat archived or deleted here: its cards leave.
    func forget(chat chatId: String) {
        goneChats.insert(chatId)
    }

    /// Whether task chat `chatId` was archived or deleted here.
    func isGone(chat chatId: String) -> Bool { goneChats.contains(chatId) }

    // MARK: Task chat status

    /// Whether a task chat runs a turn now.
    func isRunning(chat chatId: String) -> Bool { chats[chatId]?.running == true }

    func title(forChat chatId: String, fallback: String) -> String {
        chats[chatId]?.name ?? fallback
    }

    /// What a task card says after "Task chat": Working while its chat runs,
    /// Needs you while it waits on the guardian, and nothing in any other
    /// state, as the web card does (`TaskChatCard.tsx`). Every other state is
    /// the Tasks tab's to show.
    func cardState(forChat chatId: String) -> TaskCardState {
        let chat = chats[chatId]
        if chat?.running == true { return TaskCardState(word: String(localized: "Working")) }
        if chat?.awaitingGuardian == true { return TaskCardState(word: String(localized: "Needs you")) }
        return TaskCardState(word: nil)
    }
}

/// How a task card reads: "Task chat · <word>", or "Task chat" alone.
struct TaskCardState: Equatable {
    var word: String?
}
