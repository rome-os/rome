import Foundation
import Observation
import OSLog
import SwiftUI

private let taskLinkLog = Logger(subsystem: "cc.romeos.mobile", category: "TaskLinks")

/// What the task links of one Concierge chat show: each task chat's live name
/// and status (docs/domains/chats.md#task-link). The chat's messages watch the
/// task chats they name while they are drawn; a new one is read alone, and a
/// read answers for many. A task may come from any of the owner's Concierge
/// chats. While the chat is on screen, its `tasks_changed` events, which fire
/// on any of its owner's tasks, read again the drawn task chats they name, so
/// a chip moves as its task chat runs, an ended one its chat takes up again
/// included.
@MainActor
@Observable
final class TaskLinkStore {
    /// The chat's server id.
    let chatId: String
    /// The task chats read so far, by id.
    private(set) var info: [String: TaskLinkInfo] = [:]
    /// Every id a read answered for: one not in `info` after that is none
    /// of this chat's, and its link reads as plain text.
    private(set) var asked: Set<String> = []

    /// The most ids one read asks for, so its address stays short.
    nonisolated static let page = 100

    @ObservationIgnored private let backend: RomeBackend
    /// The ids drawn now, with how many texts draw each.
    @ObservationIgnored private var watched: [String: Int] = [:]
    /// Ids read before that may have changed since, while not drawn or not
    /// listened to: read again once drawn.
    @ObservationIgnored private var stale: Set<String> = []
    /// Ids to read once the read on its way ends.
    @ObservationIgnored private var due: Set<String> = []
    /// The ids of the read on its way, and those of them a change named meanwhile.
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var changedInFlight: Set<String> = []
    @ObservationIgnored private var tokens: [UUID] = []
    @ObservationIgnored private var reading = false
    /// How many views show the chat; it is listened to while one does.
    @ObservationIgnored private var holds = 0

    init(chatId: String, backend: RomeBackend) {
        self.chatId = chatId
        self.backend = backend
    }

    /// A text draws these task chats: each is read now unless it was read
    /// and has not changed since.
    func watch(_ ids: Set<String>) {
        for id in ids { watched[id, default: 0] += 1 }
        ask(ids.filter { !asked.contains($0) || stale.contains($0) })
    }

    /// A text no longer draws them.
    func unwatch(_ ids: Set<String>) {
        for id in ids {
            let left = (watched[id] ?? 1) - 1
            watched[id] = left > 0 ? left : nil
        }
    }

    /// The chat came on screen: its changes are listened to, and what may
    /// have changed while it was away is read.
    func hold() {
        holds += 1
        guard tokens.isEmpty else { return }
        tokens.append(backend.events.subscribe(LiveTopic.chatTasks(chatId)) { [weak self] event in
            self?.handle(event)
        })
        // Whatever was read while not listening, a text drawn off screen
        // included, may have changed since.
        markStale(nil)
        ask(Set(watched.keys).filter { stale.contains($0) })
    }

    /// A view stops showing the chat; the last one stops the listening.
    func release() {
        holds = max(holds - 1, 0)
        if holds == 0 { stop() }
    }

    func stop() {
        for token in tokens { backend.events.unsubscribe(token) }
        tokens = []
    }

    private func handle(_ event: LiveEvent) {
        switch event {
        case .taskListChanged(let id, _, let taskIds, _) where id == chatId:
            changed(taskIds)
        case .reconnected:
            // Changes may have been missed: any may have changed.
            changed(nil)
        default:
            break
        }
    }

    /// Tasks `taskIds` changed, or any when nil: the drawn ones are read
    /// again, the rest once drawn.
    private func changed(_ taskIds: [String]?) {
        let named = taskIds.map(Set.init)
        markStale(named)
        ask(Set(watched.keys).filter { named?.contains($0) ?? true })
    }

    /// Marks ids read before as maybe changed: those of `ids`, or all of
    /// them when nil.
    private func markStale(_ ids: Set<String>?) {
        for id in ids ?? asked.union(inFlight) where asked.contains(id) || inFlight.contains(id) {
            stale.insert(id)
            // What the read on its way answers may be older than this change.
            if inFlight.contains(id) { changedInFlight.insert(id) }
        }
    }

    private func ask(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        due.formUnion(ids)
        read()
    }

    /// Reads what is due, one read at a time; what comes due meanwhile
    /// follows. The texts of one pass ask together, so their ids share a read.
    private func read() {
        guard !reading else { return }
        reading = true
        Task {
            while !due.isEmpty {
                let ids = due.sorted()
                due = []
                for start in stride(from: 0, to: ids.count, by: Self.page) {
                    let page = Array(ids[start..<min(start + Self.page, ids.count)])
                    inFlight.formUnion(page)
                    do {
                        let response = try await backend.taskLinks(chatId: chatId, ids: page)
                        for id in page { info[id] = nil }
                        for found in response.tasks { info[found.id] = found }
                        asked.formUnion(page)
                        stale.subtract(Set(page).subtracting(changedInFlight))
                    } catch {
                        taskLinkLog.error("task links of \(self.chatId, privacy: .public) failed: \(String(describing: error), privacy: .public)")
                        // Each is read again once drawn again.
                        stale.formUnion(page)
                    }
                    inFlight.subtract(page)
                    changedInFlight.subtract(page)
                }
            }
            reading = false
        }
    }
}

extension View {
    /// Listens for `store`'s changes while this view shows the chat
    /// (`TaskLinkStore.hold`), and moves to another store when it changes.
    func holdsTaskLinks(_ store: TaskLinkStore?) -> some View {
        modifier(HoldsTaskLinks(store: store))
    }
}

private struct HoldsTaskLinks: ViewModifier {
    let store: TaskLinkStore?
    @State private var held: TaskLinkStore?

    func body(content: Content) -> some View {
        content
            .onAppear { take(store) }
            .onDisappear { take(nil) }
            .onChange(of: store.map(ObjectIdentifier.init)) { take(store) }
    }

    private func take(_ next: TaskLinkStore?) {
        guard next !== held else { return }
        held?.release()
        held = next
        next?.hold()
    }
}

extension EnvironmentValues {
    /// The task links of the Concierge chat on screen. Nil elsewhere, where a
    /// task link reads as its text.
    @Entry var taskLinks: TaskLinkStore? = nil
}
