import Foundation
import Observation

/// The chat list (`GET /chat/sessions`), held once for every store that
/// reads it: the task cards (`TaskChatsStore`) and, from an instance whose
/// Concierge list carries no activity times, the drawer (`TopicChatsStore`).
/// It is read whole when it starts, after a reconnect, and once for a chat
/// it does not hold. A turn that ends in a task chat reads that chat's row
/// alone (`GET /chat/sessions/:id`), as the web does. Every other chat reads
/// nothing: no list here shows the main chat or other chats, and the drawer
/// reads a topic chat from the Concierge's list.
///
/// Reads land in any order, so every read and every live change is stamped
/// from one count as it is asked or heard, and one rule decides: a chat's row
/// is from the newest read asked for it, whole list or row alike, and a live
/// change heard after that read was asked stays over what it says.
@MainActor
@Observable
final class ChatListStore {
    /// What a listed chat is, for what its turns change here.
    enum Kind: Equatable { case main, topic, task, other }

    private let backend: RomeBackend
    private(set) var chats: [String: ChatSession] = [:]
    /// Whether chat `id` is this person's main chat. The workspace sets it;
    /// a visitor's is not `concierge`.
    @ObservationIgnored var isMain: (String) -> Bool = { $0 == conciergeChatID }
    @ObservationIgnored private var token: UUID?
    @ObservationIgnored private var reloadWork: Task<Void, Never>?
    @ObservationIgnored private var reloadAgain = false
    @ObservationIgnored private var rowWork: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var rowAgain: Set<String> = []
    /// Chats read for once while the list did not hold them.
    @ObservationIgnored private var askedFor: Set<String> = []
    /// Chats the list still did not hold after that read, such as another
    /// person's: never read for again, as on the web.
    @ObservationIgnored private var absent: Set<String> = []
    /// The count reads and live changes are stamped from.
    @ObservationIgnored private var clock = 0
    /// For each chat, the read its row came from, kept when that read found
    /// it gone, so an older read does not bring it back.
    @ObservationIgnored private var rowRead: [String: Int] = [:]
    /// The newest `session_running` per chat, and when it was heard.
    @ObservationIgnored private var heard: [String: (running: Bool, at: Int)] = [:]

    init(backend: RomeBackend) {
        self.backend = backend
    }

    func start() {
        guard token == nil else { return }
        token = backend.events.subscribe(LiveTopic.chatStatus) { [weak self] event in
            self?.handle(event)
        }
        reloadSoon()
    }

    func stop() {
        if let token { backend.events.unsubscribe(token) }
        token = nil
    }

    private func tick() -> Int {
        clock += 1
        return clock
    }

    /// What chat `id` is, or nil while the list does not hold it.
    func kind(_ id: String) -> Kind? {
        guard let chat = chats[id] else { return nil }
        if isMain(id) { return .main }
        if chat.triggerKind == ChatSession.taskChatTrigger { return .task }
        if chat.agentName == ChatSession.conciergeAgent { return .topic }
        return .other
    }

    /// Reads the whole list, and returns once a read asked after this call
    /// has landed. Calls that come while one runs share one more.
    func reload() async {
        reloadSoon()
        await reloadWork?.value
    }

    /// Reads the whole list, sharing a read that runs.
    func reloadSoon() {
        guard reloadWork == nil else {
            reloadAgain = true
            return
        }
        reloadWork = Task {
            await Task.yield()
            repeat {
                reloadAgain = false
                let asked = tick()
                // Off or unreachable: keep what is held.
                if let list = try? await backend.sessions() { setChats(list, asked: asked) }
            } while reloadAgain
            reloadWork = nil
        }
    }

    /// Reads chat `id`'s row alone into the list. An instance older than the
    /// row's list state, a chat that is gone and a failed read read the
    /// whole list instead. Calls that come while one runs share one more.
    func readRow(_ id: String) {
        guard rowWork[id] == nil else {
            rowAgain.insert(id)
            return
        }
        rowWork[id] = Task {
            await Task.yield()
            repeat {
                rowAgain.remove(id)
                let asked = tick()
                if let row = try? await backend.chatSession(id), row.id == id, row.awaitingGuardian != nil {
                    setRow(row, asked: asked)
                } else {
                    await reload()
                }
            } while rowAgain.contains(id)
            rowWork[id] = nil
        }
    }

    /// Written only when it changes: every task card in a chat reads the
    /// list, and a write that changes nothing would still draw them all.
    private func setChats(_ list: [ChatSession], asked: Int) {
        var byID: [String: ChatSession] = [:]
        for chat in list where byID[chat.id] == nil {
            if let read = rowRead[chat.id], read > asked {
                if let held = chats[chat.id] { byID[chat.id] = held }
            } else {
                rowRead[chat.id] = asked
                byID[chat.id] = kept(chat, asked: asked)
            }
        }
        // A chat this list does not hold stays when a newer read does.
        for (id, held) in chats where byID[id] == nil {
            if let read = rowRead[id], read > asked { byID[id] = held } else { rowRead[id] = asked }
        }
        if byID != chats { chats = byID }
    }

    private func setRow(_ row: ChatSession, asked: Int) {
        if let read = rowRead[row.id], read > asked { return }
        rowRead[row.id] = asked
        // The list holds chats that are not archived.
        if row.archivedAt != nil {
            if chats[row.id] != nil { chats[row.id] = nil }
            return
        }
        let row = kept(row, asked: asked)
        if chats[row.id] != row { chats[row.id] = row }
    }

    /// `chat` as read, with the running state of an event heard after the read was asked.
    private func kept(_ chat: ChatSession, asked: Int) -> ChatSession {
        guard let heard = heard[chat.id], heard.at > asked else { return chat }
        var chat = chat
        chat.running = heard.running
        return chat
    }

    /// Reads the list once for a chat it does not hold, such as one started
    /// since; a chat still not there after that is never read for again.
    private func readForUnknown(_ id: String) {
        guard !absent.contains(id), !askedFor.contains(id) else { return }
        askedFor.insert(id)
        Task {
            await reload()
            askedFor.remove(id)
            if chats[id] == nil { absent.insert(id) }
        }
    }

    private func handle(_ event: LiveEvent) {
        switch event {
        case .sessionRunning(let id, let running):
            heard[id] = (running, tick())
            guard var chat = chats[id] else {
                if !isMain(id) { readForUnknown(id) }
                return
            }
            if chat.running != running {
                chat.running = running
                chats[id] = chat
            }
            // A turn starting changes nothing else. One that ends in a task
            // chat, or a task that ends with no turn, changes the chat's row:
            // whether it waits on the guardian, its name.
            guard !running else { return }
            if kind(id) == .task { readRow(id) }
        case .reconnected:
            // Events missed while away are gone: the list, and the snapshot
            // the server sends, start over.
            reloadSoon()
        default:
            break
        }
    }
}
