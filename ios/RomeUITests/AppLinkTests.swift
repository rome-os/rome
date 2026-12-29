import XCTest

/// Rome apps on the phone, on the demo data: a link in a chat opens the app
/// in its sheet, and nothing in the app lists, makes or manages apps. Each
/// check keeps a screenshot.
final class AppLinkTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let menu = app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(app.waitToTap(menu, timeout: 30))
        menu.tap()
        return app
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor
    func testAnAppLinkInAChatOpensTheAppInItsSheet() {
        let app = launch()
        XCTAssertTrue(app.waitToTap(app.buttons["Search"].firstMatch, timeout: 10))
        XCTAssertFalse(app.buttons["Apps"].exists, "the drawer lists Apps")
        keep("drawer")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Where did my files go?")).firstMatch
        // The drawer makes a row only as it scrolls near the screen.
        for _ in 0..<6 where !app.waitToTap(row, timeout: 2) { app.swipeUp() }
        row.tap()

        let link = app.links["Habit tracker"].firstMatch
        XCTAssertTrue(app.waitToTap(link, timeout: 15), "no link to tap:\n\(app.debugDescription)")
        link.tap()
        // In Rome, not in Safari: the app's page in a web view, with Close.
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.staticTexts["Read 20 pages"].firstMatch.waitForExistence(timeout: 15), "the app does not show:\n\(app.debugDescription)")
        XCTAssertEqual(app.state, .runningForeground)
        keep("app-sheet")

        // The menu holds what a page needs and nothing that manages the app.
        app.buttons["More"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Reload"].firstMatch.waitForExistence(timeout: 5))
        for item in ["Uninstall", "Disable", "Pin to sidebar", "Remix…", "View details"] {
            XCTAssertFalse(app.buttons[item].exists, "the menu offers \(item)")
        }
        keep("app-menu")
        app.buttons["Reload"].firstMatch.tap()

        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.waitToTap(link), "the chat is not back")
    }
}
