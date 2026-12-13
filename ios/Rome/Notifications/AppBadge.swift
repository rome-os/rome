import Foundation
import UserNotifications

/// The app icon's count: the guardian's unread Chat messages as the instance
/// counted them (docs/domains/chats.md#app-icon-badge). The instance pushes
/// each new count, and the system shows it while the app does not run; the
/// app also shows the total of each chat list it reads. The app adds nothing
/// up: it only takes a read here off the last count it heard, until the next
/// push brings the real one.
@MainActor
final class AppBadge {
    static let shared = AppBadge()

    /// The last count the instance gave, from its chat list or a push seen in
    /// the foreground; nil until one is known.
    private(set) var count: Int?
    /// Each chat's unread count, from the last chat list.
    private var unread: [String: Int] = [:]
    private let show: (Int) -> Void

    init(show: @escaping (Int) -> Void = { count in
        UNUserNotificationCenter.current().setBadgeCount(count) { _ in }
    }) {
        self.show = show
    }

    /// The instance's chat list: each chat's count, and their total when the
    /// instance sends one, which the icon shows at once. An older instance
    /// sends none, and the icon is left to its pushes.
    func listed(_ chats: [ConciergeChat], total: Int?) {
        unread = Dictionary(chats.map { ($0.id, max($0.unread ?? 0, 0)) }, uniquingKeysWith: { first, _ in first })
        guard let total else { return }
        count = max(total, 0)
        show(max(total, 0))
    }

    /// A push carried this count; the system already shows it.
    func pushed(_ badge: Int) {
        count = max(badge, 0)
    }

    /// This phone read `chatId`: its unread messages come off the icon now.
    func read(_ chatId: String) {
        guard let held = unread[chatId], held > 0 else { return }
        unread[chatId] = 0
        guard let count else { return }
        let next = max(count - held, 0)
        self.count = next
        show(next)
    }

    /// Signed out, or notifications turned off here: no count is shown, and none
    /// arrives until the phone is registered again.
    func clear() {
        count = nil
        unread = [:]
        show(0)
    }
}
