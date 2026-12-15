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

    /// An app chat's header opens its app beside Tasks: from the chat pushed
    /// over the app, the app under it; from the drawer, the app's sheet over
    /// the chat, whose chat button closes onto the same chat again.
    @MainActor
    func testTheAppButtonOpensTheChatsApp() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))

        let menu = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 30))
        // The main Chat is no app chat: no app button.
        XCTAssertNil(hittable(app, "open-app", timeout: 2), "the main Chat has an app button")
        menu.tap()
        let apps = app.buttons["Apps"].firstMatch
        XCTAssertTrue(apps.waitForExistence(timeout: 10))
        apps.tap()
        let tile = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Habit tracker'")).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 15))
        tile.tap()
        let chatButton = app.buttons["app-chat"].firstMatch
        XCTAssertTrue(chatButton.waitForExistence(timeout: 15))
        chatButton.tap()

        // Over its app: the button returns to the app, as Back does.
        guard let fromPushed = hittable(app, "open-app", timeout: 15) else { return XCTFail("the pushed app chat has no app button") }
        keep("app-chat-pushed")
        fromPushed.tap()
        XCTAssertTrue(waitHittable(chatButton), "the app button never returned to the app")

        // From the drawer: the chat in front, then its app over it.
        guard let close = hittable(app, "Close", timeout: 5) else { return XCTFail("the app sheet has no Close") }
        close.tap()
        let drawerMenu = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(waitHittable(drawerMenu))
        drawerMenu.tap()
        let row = app.buttons.matching(identifier: "topic-chat").matching(NSPredicate(format: "label BEGINSWITH 'Habit tracker'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "the app main chat is not in the drawer")
        row.tap()
        guard let fromDrawer = hittable(app, "open-app", timeout: 15) else { return XCTFail("the app chat from the drawer has no app button") }
        keep("app-chat-from-drawer")
        fromDrawer.tap()
        XCTAssertTrue(waitHittable(chatButton), "the app button never opened the app")
        keep("app-over-chat")

        // The app's chat button closes the sheet onto the same chat, nothing pushed.
        chatButton.tap()
        XCTAssertNotNil(hittable(app, "open-app", timeout: 10), "the sheet never closed onto the chat")
        XCTAssertNil(backButton(app, timeout: 1), "the chat was pushed over the app instead")
    }

    /// The first element with uid=999(rome) gid=996(rome) groups=996(rome),995(fuse),1001(user) (identifier or label) that can be tapped.
    @MainActor
    private func hittable(_ app: XCUIApplication, _ id: String, timeout: TimeInterval) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if let found = app.buttons.matching(identifier: id).allElementsBoundByIndex.first(where: { $0.isHittable }) { return found }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
        return nil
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
