import XCTest

/// Rome apps on the phone, on the demo data: a link in a chat, or a tap on an
/// app chat's avatar, opens the app in its sheet, and nothing in the app
/// lists, makes or manages apps. Each check keeps a screenshot.
final class AppLinkTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(demo: String = "1") -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = demo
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
        checkTheAppAlone(app)
        keep("app-menu")
        app.buttons["Reload"].firstMatch.tap()

        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.waitToTap(link), "the chat is not back")
    }

    @MainActor
    func testAnAppChatsAvatarOpensItsApp() {
        let app = launch(demo: "app-chat")
        let row = app.buttons.matching(identifier: "topic-chat").matching(NSPredicate(format: "label BEGINSWITH %@", "Habit tracker")).firstMatch
        for _ in 0..<6 where !app.waitToTap(row, timeout: 2) { app.swipeUp() }
        row.tap()

        let avatar = app.descendants(matching: .any).matching(identifier: "chat-identity").matching(NSPredicate(format: "label CONTAINS %@", "Habit tracker")).firstMatch
        XCTAssertTrue(app.waitToTap(avatar, timeout: 15), "no avatar to tap:\n\(app.debugDescription)")
        keep("app-chat")
        avatar.tap()
        checkTheAppAlone(app)
        app.buttons["Reload"].firstMatch.tap()

        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.waitToTap(avatar), "the app chat is not back")
    }

    /// The app shows in Rome, not in Safari: its page in a web view, with
    /// Close. Its menu, left open, holds what a page needs and nothing that
    /// manages the app.
    @MainActor
    private func checkTheAppAlone(_ app: XCUIApplication) {
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.staticTexts["Read 20 pages"].firstMatch.waitForExistence(timeout: 15), "the app does not show:\n\(app.debugDescription)")
        XCTAssertEqual(app.state, .runningForeground)
        keep("app-sheet")
        app.buttons["More"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Reload"].firstMatch.waitForExistence(timeout: 5))
        for item in ["Uninstall", "Disable", "Pin to sidebar", "Remix…", "View details"] {
            XCTAssertFalse(app.buttons[item].exists, "the menu offers \(item)")
        }
    }
}
