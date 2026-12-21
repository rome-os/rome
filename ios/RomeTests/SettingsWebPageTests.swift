import Foundation
import Testing
@testable import Rome

@MainActor
@Suite struct SettingsWebPageTests {
    @Test func twoPresentationsOwnIndependentPages() {
        let pages = SettingsWebPages()
        let firstID = UUID()
        let secondID = UUID()

        let first = pages.page(for: firstID)
        let second = pages.page(for: secondID)
        #expect(first === pages.preload)
        #expect(second !== first)

        pages.close(secondID)
        #expect(pages.page(for: firstID) === first)
        #expect(pages.page(for: UUID()) !== first)
    }

    @Test func aPreparedNavigationMayCompleteAtItsCanonicalRoute() {
        let target = "/settings/connections/github?installed=1"
        let canonical = "/settings/connections/github_app?installed=1"
        #expect(SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: "request", readyID: "request"))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: "/settings/general", navigationID: "request", readyID: ""))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: "request", readyID: "old-request"))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: nil, readyID: ""))
    }
}
