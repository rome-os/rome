import XCTest

/// Links to Settings → Connections in a chat, on the demo data: each opens
/// the app's own page over the chat, and closing it shows the chat again.
/// Each check keeps a screenshot.
final class ConnectionLinkTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// Launches the demo and opens the topic chat `name` from the drawer.
    @MainActor
    private func open(_ name: String) -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let menu = app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(app.waitToTap(menu, timeout: 30))
        menu.tap()
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        // The drawer makes a row only as it scrolls near the screen.
        for _ in 0..<6 where !app.waitToTap(row, timeout: 2) { app.swipeUp() }
        XCTAssertTrue(app.canTap(row), "no \(name) in the drawer")
        row.tap()
        return app
    }

    /// Taps the link, which opens a page that shows `text`.
    @MainActor
    private func follow(_ link: String, in app: XCUIApplication, to text: String) {
        let link = app.links[link].firstMatch
        XCTAssertTrue(app.waitToTap(link, timeout: 15), "no link to tap:\n\(app.debugDescription)")
        link.tap()
        XCTAssertTrue(app.staticTexts[text].firstMatch.waitForExistence(timeout: 10), "\(text) does not show:\n\(app.debugDescription)")
        XCTAssertFalse(app.webViews.firstMatch.exists, "a web page opened")
    }

    /// Closes the sheet with one tap, back to the chat with `link` in it.
    @MainActor
    private func close(_ app: XCUIApplication, backTo link: XCUIElement) {
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.waitToTap(link), "the chat is not back")
    }

    @MainActor
    func testAConnectionLinkOpensItsPageOverTheChat() {
        let app = open("Where did my files go?")
        let gmail = app.links["Gmail needs reconnecting"].firstMatch

        // A service: its state and the fix, and no sign-in until asked.
        follow("Gmail needs reconnecting", in: app, to: "Needs reconnecting")
        XCTAssertTrue(app.staticTexts["lin@example.com"].exists)
        XCTAssertTrue(app.buttons["Reconnect"].isHittable)
        keep("link-service")
        close(app, backTo: gmail)

        // One account of two: that account's page, not the list of both. The
        // demo has no dashboard, where a real Telegram link opens.
        follow("Telegram", in: app, to: "@family_helper_bot")
        XCTAssertFalse(app.staticTexts["@rome_helper_bot"].exists, "the other account shows")
        keep("link-account")
        close(app, backTo: gmail)

        // The list, where a service pushes and Back returns.
        follow("Connections", in: app, to: "Accounts and services")
        keep("link-list")
        close(app, backTo: gmail)
    }

    /// The connect card of a service this Rome cannot connect.
    @MainActor
    func testTheConnectCardsSettingsButtonOpensTheList() {
        let app = open("Daily email digest")
        let settings = app.buttons["Settings"].firstMatch
        for _ in 0..<6 where !app.waitToTap(settings, timeout: 2) { app.swipeDown() }
        settings.tap()
        XCTAssertTrue(app.staticTexts["Accounts and services"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.webViews.firstMatch.exists, "a web page opened")
        keep("card-settings")
        close(app, backTo: settings)
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
