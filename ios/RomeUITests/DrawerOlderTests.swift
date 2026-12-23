import XCTest

final class DrawerOlderTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor
    private func openDrawer(_ app: XCUIApplication) {
        let header = app.buttons["older-topic-chats-header"].firstMatch
        if header.exists && onScreen(app, header) && header.isHittable { return }
        let button = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 }
            ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        // A closed drawer lies under the page, its rows inside the window. An
        // open one has pushed the page and its button aside.
        button.tap()
        let opened = expectation(for: NSPredicate { _, _ in button.frame.minX > 100 }, evaluatedWith: nil)
        wait(for: [opened], timeout: 15)
        XCTAssertTrue(header.waitForExistence(timeout: 10))
        waitOnScreen(app, header)
        // Allow the same time as DrawerSwipeTests for a cold simulator to settle.
        expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: header)
        waitForExpectations(timeout: 15)
    }

    /// The element is drawn inside the window, not slid away with the drawer.
    @MainActor
    private func onScreen(_ app: XCUIApplication, _ element: XCUIElement) -> Bool {
        element.exists && app.windows.firstMatch.frame.contains(CGPoint(x: element.frame.midX, y: element.frame.midY))
    }

    /// Waits up to `timeout` for the element to come on screen. Asked while
    /// the element is still off screen, as a row is while the drawer slides
    /// in or moves to its new place, `isHittable` fails the test instead of
    /// answering false, so it is asked only once this returns.
    @MainActor
    private func waitOnScreen(_ app: XCUIApplication, _ element: XCUIElement, timeout: TimeInterval = 5) {
        let deadline = Date().addingTimeInterval(timeout)
        while !onScreen(app, element), Date() < deadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(onScreen(app, element), "\(element) never came on screen")
    }

    @MainActor
    private func row(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        app.buttons.matching(identifier: "topic-chat").matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "older-topics"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        return app
    }

    /// Older opens in place and remembers it; an older chat opened keeps its
    /// place in Older, selected, and Older keeps its count.
    @MainActor
    func testOlderOpensInPlaceAndKeepsTheOpenChat() {
        let app = launch()
        openDrawer(app)
        let header = app.buttons["older-topic-chats-header"].firstMatch
        // Make the start independent of a preceding run's saved preference.
        if header.value as? String == "Expanded" { header.tap() }
        XCTAssertEqual(header.label, "Older, 3")
        XCTAssertFalse(row(app, "What I ate today").isHittable)
        XCTAssertTrue(row(app, "Kyoto trip").isHittable)
        XCTAssertTrue(row(app, "Reading notes").isHittable)
        header.tap()
        XCTAssertTrue(row(app, "What I ate today").waitForExistence(timeout: 5))
        app.terminate()
        app.launch()
        openDrawer(app)
        XCTAssertEqual(header.value as? String, "Expanded")
        row(app, "What I ate today").tap()
        openDrawer(app)
        XCTAssertEqual(header.label, "Older, 3")
        XCTAssertTrue(row(app, "What I ate today").isSelected)
        header.tap()
        XCTAssertEqual(header.value as? String, "Collapsed")
        XCTAssertFalse(row(app, "What I ate today").isHittable)
        app.terminate()
        app.launch()
        openDrawer(app)
        XCTAssertEqual(header.value as? String, "Collapsed")
    }

    /// Archived is a row under the list, like Older: it folds away with the
    /// list, opens in place, and its chats' menu unarchives or deletes.
    @MainActor
    func testArchivedOpensInPlace() {
        let app = launch()
        openDrawer(app)
        let archived = app.buttons["archived-topic-chats-header"].firstMatch
        XCTAssertTrue(archived.waitForExistence(timeout: 10))
        waitOnScreen(app, archived)
        XCTAssertEqual(archived.label, "Archived, 7")
        XCTAssertFalse(app.buttons["archived-topic-chats"].exists)
        if archived.value as? String == "Expanded" { archived.tap() }
        let fold = app.buttons["topic-chats-header"].firstMatch
        fold.tap()
        XCTAssertFalse(archived.waitForExistence(timeout: 1))
        // The fold persists: unfold again for the next test.
        fold.tap()
        XCTAssertTrue(archived.waitForExistence(timeout: 5))
        let car = row(app, "Used car comparison")
        XCTAssertFalse(car.exists && car.isHittable)
        archived.tap()
        XCTAssertTrue(car.waitForExistence(timeout: 5))
        // A press that falls in a stop of the app on a busy CI runner lands
        // as a tap, which opens the chat and closes the drawer, as in
        // `DrawerSwipeTests.openMenu`. So each try first opens the drawer
        // again. The open chat keeps Archived open. The archived chat's page
        // has an Unarchive button of its own, so the menu is told by Delete.
        let delete = app.buttons["Delete"].firstMatch
        for _ in 0..<3 {
            openDrawer(app)
            waitOnScreen(app, car)
            car.press(forDuration: 1)
            if delete.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(delete.exists, "the menu never showed Delete")
        XCTAssertTrue(app.buttons["Unarchive"].exists)
        XCTAssertFalse(app.buttons["Pin"].exists)
        XCTAssertFalse(app.buttons["Settings"].exists)
    }
}
