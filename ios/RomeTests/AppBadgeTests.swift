import Foundation
import Testing
@testable import Rome

@MainActor
@Suite struct AppBadgeTests {
    private func chat(_ id: String, unread: Int?) -> ConciergeChat {
        ConciergeChat(id: id, name: id, main: id == "main", unread: unread)
    }

    @Test func aReadHereTakesItsChatOffTheInstancesCount() {
        var shown: [Int] = []
        let badge = AppBadge { shown.append($0) }
        badge.listed([chat("main", unread: 2), chat("topic", unread: 5)], total: 7)
        #expect(shown == [7])
        badge.read("topic")
        #expect(shown == [7, 2])
        #expect(badge.count == 2)
        // Read again, or a chat with nothing unread: nothing changes.
        badge.read("topic")
        badge.read("task-chat")
        #expect(shown == [7, 2])
    }

    @Test func thePushedCountIsTheNextBase() {
        var shown: [Int] = []
        let badge = AppBadge { shown.append($0) }
        badge.listed([chat("main", unread: 4)], total: 4)
        badge.pushed(9)
        badge.read("main")
        #expect(shown == [4, 5])
    }

    @Test func neverGoesBelowZero() {
        var shown: [Int] = []
        let badge = AppBadge { shown.append($0) }
        badge.listed([chat("main", unread: 7)], total: 3)
        badge.read("main")
        #expect(shown == [3, 0])
    }

    @Test func leavesTheIconAloneWithoutTheInstancesCount() {
        var shown: [Int] = []
        let badge = AppBadge { shown.append($0) }
        // An older instance sends no total.
        badge.listed([chat("main", unread: 2)], total: nil)
        badge.read("main")
        #expect(shown.isEmpty)
        #expect(badge.count == nil)
    }

    @Test func clearsOnSignOut() {
        var shown: [Int] = []
        let badge = AppBadge { shown.append($0) }
        badge.listed([chat("main", unread: 2)], total: 2)
        badge.clear()
        #expect(shown == [2, 0])
        #expect(badge.count == nil)
        badge.read("main")
        #expect(shown == [2, 0])
    }
}
