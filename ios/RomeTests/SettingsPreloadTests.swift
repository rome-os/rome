import Foundation
import Testing
@testable import Rome

struct SettingsPreloadTests {
    @Test func thePageSaysWhenItsDownloadsSettle() {
        #expect(SettingsPreload.outcome(title: "rome-settings-preload-done") == .done)
        #expect(SettingsPreload.outcome(title: "rome-settings-preload-failed") == .failed)
        #expect(SettingsPreload.outcome(title: "Rome") == nil)
        #expect(SettingsPreload.outcome(title: nil) == nil)
    }

    @Test func eachReadOfTheListHasItsOwnAddress() {
        let origin = URL(string: "https://ada.example.com")!
        let page = SettingsPreload.page(origin: origin, now: Date(timeIntervalSince1970: 7))
        #expect(page.absoluteString == "https://ada.example.com/static/settings-preload.html?t=7")
    }
}
