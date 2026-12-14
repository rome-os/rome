import XCTest

/// An app's chat button pushes its app main chat over the app inside the
/// app's sheet, and Back, or a swipe from the left edge, returns to the app
/// as it was (DESIGN.md 12), on the demo data. Each step keeps a screenshot.
final class AppChatTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testTheChatButtonPushesTheChatOverTheApp() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))

        // The hidden pages keep their header buttons in the tree: only the
        // one on screen is pressed.
        let menu = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 30))
        menu.tap()
        let apps = app.buttons["Apps"].firstMatch
        XCTAssertTrue(apps.waitForExistence(timeout: 10))
        apps.tap()
        let tile = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Habit tracker'")).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 15))
        tile.tap()

        let chatButton = app.buttons["app-chat"].firstMatch
        XCTAssertTrue(chatButton.waitForExistence(timeout: 15))
        keep("app")
        chatButton.tap()
        guard let back = backButton(app, timeout: 15) else { return XCTFail("the chat never pushed in") }
        XCTAssertTrue(app.staticTexts["What should we do with Habit tracker?"].waitForExistence(timeout: 10))
        XCTAssertFalse(chatButton.exists && chatButton.isHittable, "the app stays under the chat")
        keep("app-chat")

        // Back: the app, with its chat button, as it was.
        back.tap()
        XCTAssertTrue(waitHittable(chatButton), "Back never returned to the app")
        keep("back-to-app")

        // Listed now, it opens again at once; a swipe from the edge goes back.
        chatButton.tap()
        XCTAssertNotNil(backButton(app, timeout: 5), "the listed chat did not open again")
        let window = app.windows.firstMatch
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        XCTAssertTrue(waitHittable(chatButton), "the edge swipe never returned to the app")
    }

    /// The pushed chat's Back, once one is on screen.
    @MainActor
    private func backButton(_ app: XCUIApplication, timeout: TimeInterval) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let back = app.buttons.matching(identifier: "Back").allElementsBoundByIndex.first(where: { $0.isHittable }) { return back }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return nil
    }

    @MainActor
    private func waitHittable(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists && element.isHittable { return true }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
