import Foundation
import Observation

/// The guardian's archived topic chats, for the drawer's Archived group, in
/// the order the instance lists them: the latest archived first. It reads the list when the workspace starts,
/// when the drawer opens, and after a chat is archived here; a restore or a
/// delete here takes the chat out at once.
@MainActor
@Observable
final class ArchivedTopicsStore {
    private let backend: RomeBackend
    private(set) var chats: [ConciergeChat] = []
    /// The instance answered the list at least once since the launch.
    @ObservationIgnored private(set) var read = false
    /// Where the list is kept for the next launch; nil keeps nothing.
    @ObservationIgnored private let cache: TranscriptCache?
    private var refreshWork: Task<Void, Never>?
    private var refreshAgain = false
    /// Chats restored or deleted here, and when: a list asked for before
    /// that would bring them back. A list asked for after it drops the
    /// entry, so a chat archived again elsewhere shows again.
    @ObservationIgnored private var gone: [String: Date] = [:]

    init(backend: RomeBackend, cache: TranscriptCache? = nil) {
        self.backend = backend
        self.cache = cache
    }

    /// Shows the list kept last time, unless one was read already. A chat
    /// noted meanwhile stays, as the last one. The two lists are read apart:
    /// a chat the active list holds too (`active`) is not shown as archived.
    func showKept(besides active: Set<String>) async {
        guard let kept = await cache?.kept(.archivedTopics, as: [ConciergeChat].self), !read else { return }
        let listed = kept.filter { gone[$0.id] == nil && !active.contains($0.id) }
        let ids = Set(listed.map(\.id))
        let next = listed + chats.filter { !ids.contains($0.id) }
        if next != chats { chats = next }
    }

    /// How many archived topic chats there are.
    var count: Int { chats.count }

    /// Refetches the list. Requests that come while one runs share one more.
    func refresh() {
        guard refreshWork == nil else {
            refreshAgain = true
            return
        }
        refreshWork = Task {
            await Task.yield()
            repeat {
                refreshAgain = false
                let asked = Date.now
                // Unreachable, or an instance without the Concierge: keep what is held.
                if let archived = try? await backend.archivedTopicChats() {
                    read = true
                    gone = Self.pending(gone, askedAt: asked)
                    let listed = archived.filter { gone[$0.id] == nil }
                    if listed != chats { chats = listed }
                    cache?.keep(listed.map(\.kept), as: .archivedTopics)
                }
            } while refreshAgain
            refreshWork = nil
        }
    }

    /// Waits for the read on its way, if any.
    func settled() async { await refreshWork?.value }

    func chat(_ id: String) -> ConciergeChat? {
        chats.first { $0.id == id }
    }

    func contains(_ id: String) -> Bool {
        chats.contains { $0.id == id }
    }

    /// A chat archived here: listed first now, ahead of the refetch.
    func add(_ chat: ConciergeChat) {
        gone[chat.id] = nil
        guard !contains(chat.id) else { return }
        chats.insert(chat, at: 0)
        refresh()
    }

    /// An archived chat found elsewhere, such as a search hit: known from
    /// now on, so it opens read only, until the list is read again.
    /// Returns whether the chat is held as archived now. A hit read before
    /// the chat was unarchived or deleted here is not taken.
    @discardableResult
    func note(_ session: ChatSession) -> Bool {
        guard session.isArchivedTopicChat, gone[session.id] == nil else { return false }
        // Last: its place comes with the next read of the list.
        if !contains(session.id) { chats.append(ConciergeChat(id: session.id, name: session.name, main: false, appId: session.appId, appMain: session.appMain)) }
        return true
    }

    /// A rename this app made: shown now.
    func rename(_ id: String, to name: String) {
        if let index = chats.firstIndex(where: { $0.id == id }) { chats[index].name = name }
    }

    /// A chat restored or deleted here leaves the list.
    func remove(_ id: String) {
        gone[id] = .now
        chats.removeAll { $0.id == id }
    }

    /// The changes made here that a list asked for at `askedAt` may not
    /// know yet: those made at or after it. Older ones the list already reflects.
    nonisolated static func pending(_ gone: [String: Date], askedAt: Date) -> [String: Date] {
        gone.filter { $0.value >= askedAt }
    }

}
