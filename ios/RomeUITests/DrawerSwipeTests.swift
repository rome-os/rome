import XCTest

/// The drawer's topic chat rows: no swipe actions, press and hold for Settings,
/// Pin, Rename, Archive and Delete, on the demo data. A sideways drag never opens a
/// chat, and the drawer still closes with a drag to the left, on a row or on
/// the page beside it. Each check keeps a screenshot.
final class DrawerSwipeTests: XCTestCase {
    /// A demo topic chat with no unread replies, so its pin shows.
    private let topic = "Reading notes"

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        return app
    }

    /// Opens the drawer from the header on a phone; a wide window has it
    /// beside the page already. The hidden pages keep their own header
    /// buttons in the tree, so only a visible one is pressed.
    @MainActor
    private func openDrawer(_ app: XCUIApplication, showing name: String? = nil) {
        let row = self.row(app, name ?? topic)
        if row.waitForExistence(timeout: 3), onScreen(app, row), row.isHittable { return }
        let button = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 }
            ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        // A closed drawer lies under the page, its rows inside the window. An
        // open one has pushed the page and its button aside.
        button.tap()
        let opened = expectation(for: NSPredicate { _, _ in button.frame.minX > 100 }, evaluatedWith: nil)
        wait(for: [opened], timeout: 15)
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        waitOnScreen(app, row)
        // A cold simulator on a busy runner takes a while to settle the drawer.
        waitFor("isHittable == true", row, timeout: 15)
    }

    /// Presses and holds `row` until its menu shows `item`.
    @MainActor
    private func openMenu(_ app: XCUIApplication, _ row: XCUIElement, showing item: String) -> XCUIElement {
        let button = app.buttons[item].firstMatch
        // A busy CI runner stops the app for seconds at a time (7 s seen). A
        // press that falls in such a stop reaches the app as a touch down and
        // up together, a tap, which opens the chat and closes the drawer. So
        // each try first opens the drawer again. A swipe survives the stop.
        for _ in 0..<3 {
            openDrawer(app)
            row.press(forDuration: 1.2)
            if button.waitForExistence(timeout: 10) { return button }
        }
        XCTFail("the menu never showed \(item)")
        return button
    }

    @MainActor
    private func row(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(identifier: "topic-chat").matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    @MainActor
    private func firstRow(_ app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(identifier: "topic-chat").element(boundBy: 0)
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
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
    private func waitOnScreen(_ app: XCUIApplication, _ element: XCUIElement, timeout: TimeInterval = 15) {
        let deadline = Date().addingTimeInterval(timeout)
        while !onScreen(app, element), Date() < deadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(onScreen(app, element), "\(element) never came on screen")
    }

    @MainActor
    private func waitFor(_ format: String, _ element: XCUIElement, _ args: CVarArg..., timeout: TimeInterval = 15) {
        expectation(for: NSPredicate(format: format, argumentArray: args), evaluatedWith: element)
        waitForExpectations(timeout: timeout)
    }

    /// A swipe to the right on a row does nothing: no Pin, no tap. The chat
    /// stays closed and the drawer stays open.
    @MainActor
    func testSwipeRightOffersNothing() {
        let app = launch()
        openDrawer(app)
        let row = row(app, topic)
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.5)))
        XCTAssertFalse(app.buttons["Pin"].waitForExistence(timeout: 2))
        keep("swipe-right-nothing")
        XCTAssertFalse(row.isSelected, "the swipe opened the chat")
        XCTAssertTrue(onScreen(app, row) && row.isHittable, "the swipe closed the drawer")
    }

    /// A swipe to the left on a row closes the drawer, as anywhere else on
    /// it, and opens nothing: no Archive or Delete, and no tap.
    @MainActor
    func testSwipeLeftClosesTheDrawerAndOpensNothing() throws {
        let app = launch()
        let row = row(app, topic)
        if row.waitForExistence(timeout: 3), row.isHittable {
            throw XCTSkip("A wide window keeps the drawer beside the page.")
        }
        openDrawer(app)
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)))
        waitFor("isHittable == false", row)
        keep("swipe-left-closes")
        XCTAssertFalse(app.buttons["Archive"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        XCTAssertFalse(row.isSelected, "the swipe opened the chat")
    }

    @MainActor
    func testPressAndHoldOffersPinRenameArchiveAndDelete() {
        let app = launch()
        openDrawer(app)
        let row = row(app, topic)
        let pin = openMenu(app, row, showing: "Pin")
        XCTAssertFalse(app.buttons["Settings"].exists, "Settings are in the chat's header only")
        XCTAssertTrue(app.buttons["Rename"].exists)
        XCTAssertTrue(app.buttons["Archive"].exists)
        XCTAssertTrue(app.buttons["Delete"].exists)
        keep("press-and-hold-menu")
        pin.tap()
        waitFor("label == %@ AND value CONTAINS %@", firstRow(app), topic, "Pinned")
    }

    /// Rename asks for the name, the old one filled in, and the row shows the
    /// new one.
    @MainActor
    func testRenameFromTheMenuRenamesTheRow() {
        let app = launch()
        openDrawer(app)
        openMenu(app, row(app, topic), showing: "Rename").tap()
        let alert = app.alerts["Rename chat"]
        let field = alert.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        waitFor("value == %@", field, topic)
        keep("rename-asks")
        field.typeText(" 2")
        alert.buttons["Rename"].tap()
        XCTAssertTrue(row(app, "\(topic) 2").waitForExistence(timeout: 15))
        keep("renamed-row")
    }

    /// A press that goes on as a drag moves a pinned chat among the pinned
    /// ones, and opens neither its menu nor the chat. Dropped past them it goes
    /// last among them, and a chat that is not pinned stays where it is.
    @MainActor
    func testPressAndDragMovesAPinnedChatAmongThePinnedOnes() {
        let app = launch()
        openDrawer(app)
        for name in ["What I ate today", "Coffee nearby", topic] {
            openMenu(app, row(app, name), showing: "Pin").tap()
            waitFor("label == %@ AND value CONTAINS %@", firstRow(app), name, "Pinned")
            // The list is read again once the row has settled.
            Thread.sleep(forTimeInterval: 1.5)
        }
        func names(_ count: Int) -> [String] {
            (0..<count).map { app.buttons.matching(identifier: "topic-chat").element(boundBy: $0).label }
        }
        func press(_ name: String, for hold: TimeInterval, to other: XCUIElement, dx: CGFloat = 0.5, dy: CGFloat) {
            // The finger rests before it lifts: CI's simulator can freeze for
            // 6 s as a menu opens, and the app would see no drag at all.
            row(app, name).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                .press(forDuration: hold, thenDragTo: other.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: dy)), withVelocity: .slow, thenHoldForDuration: 7)
            Thread.sleep(forTimeInterval: 2)
        }
        func drag(_ name: String, for hold: TimeInterval, to other: XCUIElement, dx: CGFloat = 0.5, dy: CGFloat) {
            press(name, for: hold, to: other, dx: dx, dy: dy)
            XCTAssertFalse(app.buttons["Unpin"].exists, "the drag left the menu open")
            XCTAssertTrue(onScreen(app, row(app, name)), "the drag closed the drawer")
            XCTAssertFalse(row(app, name).isSelected, "the drag opened the chat")
        }
        XCTAssertEqual(names(3), [topic, "Coffee nearby", "What I ate today"])
        let unpinned = app.buttons.matching(identifier: "topic-chat").element(boundBy: 3).label

        // Down, where the open menu is, a moment after it opened.
        drag(topic, for: 1.8, to: row(app, "Coffee nearby"), dy: 0.7)
        XCTAssertEqual(names(4), ["Coffee nearby", topic, "What I ate today", unpinned])
        keep("press-and-drag-moved")
        // As soon as the press counts as a hold, and past the pinned chats.
        drag("Coffee nearby", for: 0.8, to: app.buttons.matching(identifier: "topic-chat").element(boundBy: 5), dy: 0.5)
        XCTAssertEqual(names(4), [topic, "What I ate today", "Coffee nearby", unpinned])
        // Up and to the left, the way that closes the drawer.
        drag("Coffee nearby", for: 0.8, to: row(app, topic), dx: 0.05, dy: 0.2)
        XCTAssertEqual(names(4), ["Coffee nearby", topic, "What I ate today", unpinned])
        press(unpinned, for: 1.8, to: row(app, topic), dy: 0.5)
        XCTAssertEqual(names(4), ["Coffee nearby", topic, "What I ate today", unpinned])
    }

    /// Opens the chat, then its header's "…", until `item` shows.
    @MainActor
    private func openHeaderMenu(_ app: XCUIApplication, showing item: String) -> XCUIElement {
        openDrawer(app)
        row(app, topic).tap()
        // On an iPad the sidebar stays beside the page.
        if app.windows.firstMatch.frame.width < 700 { waitFor("isHittable == false", row(app, topic)) }
        // The hidden main Chat keeps its own header buttons in the tree.
        let more = app.buttons.matching(identifier: "More").allElementsBoundByIndex.first { $0.isHittable } ?? app.buttons["More"].firstMatch
        let button = app.buttons[item].firstMatch
        for _ in 0..<3 {
            more.tap()
            if button.waitForExistence(timeout: 10) { break }
        }
        return button
    }

    /// The chat's header "…" has the row's Rename, which asks the same way.
    @MainActor
    func testRenameFromTheHeaderRenamesTheChat() {
        let app = launch()
        let rename = openHeaderMenu(app, showing: "Rename")
        keep("header-menu")
        rename.tap()
        let alert = app.alerts["Rename chat"]
        let field = alert.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        waitFor("value == %@", field, topic)
        field.typeText(" 2")
        alert.buttons["Rename"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 15))
        openDrawer(app, showing: "\(topic) 2")
        XCTAssertTrue(row(app, "\(topic) 2").waitForExistence(timeout: 15))
    }

    /// The chat's header "…" opens its settings, its name filled in, and the
    /// row shows a new name once it is saved.
    @MainActor
    func testSettingsFromTheHeaderRenamesTheChat() {
        let app = launch()
        openHeaderMenu(app, showing: "Settings").tap()
        let field = app.textFields["Name"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        waitFor("value == %@", field, topic)
        keep("settings-sheet")
        field.tap()
        field.typeText(" 2")
        app.buttons["Save"].tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 15))
        openDrawer(app, showing: "\(topic) 2")
        XCTAssertTrue(self.row(app, "\(topic) 2").waitForExistence(timeout: 15))
    }

    /// Delete from the menu always asks; Archive goes ahead at once for a
    /// chat with nothing to move.
    @MainActor
    func testDeleteFromTheMenuAsksAndArchiveDoesNot() {
        let app = launch()
        openDrawer(app)
        let row = row(app, topic)
        let delete = openMenu(app, row, showing: "Delete")
        delete.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 15))
        XCTAssertTrue(alert.label.contains(topic))
        keep("delete-asks")
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(row.waitForExistence(timeout: 15))

        let archive = openMenu(app, row, showing: "Archive")
        archive.tap()
        waitFor("exists == false", row)
    }

    /// A phone's drawer closes with a swipe to the left on the page beside it, as before.
    @MainActor
    func testTheDrawerStillClosesFromThePage() throws {
        let app = launch()
        let row = row(app, topic)
        if row.waitForExistence(timeout: 3), row.isHittable {
            throw XCTSkip("A wide window keeps the drawer beside the page.")
        }
        openDrawer(app)
        let window = app.windows.firstMatch
        let page = window.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5))
        page.press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)))
        waitFor("isHittable == false", row)
    }
}
