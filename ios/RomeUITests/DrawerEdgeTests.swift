import XCTest

/// The left edge of a phone's page, on the demo data: a swipe from it opens
/// the drawer, and everything drawn there still takes its own touches.
final class DrawerEdgeTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// The app with Chat in front and the drawer closed.
    @MainActor
    private func launch(demo: String = "1") throws -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = demo
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        XCTAssertTrue(menuButton(app).waitForExistence(timeout: 30))
        if drawerIsOpen(app) { throw XCTSkip("A wide window keeps the drawer beside the page.") }
        return app
    }

    @MainActor
    private func menuButton(_ app: XCUIApplication) -> XCUIElement {
        app.buttons["Open navigation"].firstMatch
    }

    /// The open drawer pushes the page, its menu button included, aside.
    @MainActor
    private func drawerIsOpen(_ app: XCUIApplication) -> Bool {
        menuButton(app).frame.minX > 100
    }

    /// Waits until the page rests with the drawer open or closed: a touch
    /// while it still slides lands on the page's cover, not on what is there.
    @MainActor
    private func waitForDrawer(_ app: XCUIApplication, open: Bool, timeout: TimeInterval = 8) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        var last: CGFloat?
        while Date() < deadline {
            let x = menuButton(app).frame.minX
            if x == last, drawerIsOpen(app) == open { return true }
            last = x
            Thread.sleep(forTimeInterval: 0.4)
        }
        return false
    }

    /// A tap on the page beside the drawer. After a swipe closes it, the
    /// simulator loses taps on the menu button for about two seconds.
    @MainActor
    private func closeDrawer(_ app: XCUIApplication) {
        point(app, CGPoint(x: app.frame.width - 20, y: app.frame.midY)).tap()
        XCTAssertTrue(waitForDrawer(app, open: false), "the drawer never closed")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor
    private func point(_ app: XCUIApplication, _ point: CGPoint) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: point.x, dy: point.y))
    }

    @MainActor
    private func swipe(_ app: XCUIApplication, from: CGPoint, to: CGPoint) {
        point(app, from).press(forDuration: 0.05, thenDragTo: point(app, to))
    }

    /// The menu button opens the drawer across its whole width. Its left 10
    /// points lie in the strip a swipe from the edge starts in.
    @MainActor
    func testTheWholeMenuButtonTakesTaps() throws {
        let app = try launch()
        let button = menuButton(app).frame
        XCTAssertLessThan(button.minX, 22, "the button no longer reaches the edge's strip")
        for x in [2, 5, 9, 22, 42] as [CGFloat] {
            point(app, CGPoint(x: button.minX + x, y: button.midY)).tap()
            XCTAssertTrue(waitForDrawer(app, open: true), "a tap \(x) points into the menu button did nothing")
            if x == 2 { keep("tap-at-the-left-edge") }
            closeDrawer(app)
        }
    }

    /// A swipe from the edge opens the drawer at every height: over the
    /// messages, beside the menu button, and on the button itself.
    @MainActor
    func testASwipeFromTheEdgeOpensTheDrawer() throws {
        let app = try launch()
        let button = menuButton(app).frame
        let starts = [
            CGPoint(x: 3, y: app.frame.midY),
            CGPoint(x: 3, y: button.midY),
            CGPoint(x: button.minX + 5, y: button.midY),
        ]
        for start in starts {
            swipe(app, from: start, to: CGPoint(x: 300, y: start.y))
            XCTAssertTrue(waitForDrawer(app, open: true), "a swipe from \(start) did not open the drawer")
            closeDrawer(app)
        }
    }

    /// Only a swipe from the edge opens it, not one that starts on the page.
    @MainActor
    func testASwipeFromThePageLeavesTheDrawerClosed() throws {
        let app = try launch()
        swipe(app, from: CGPoint(x: 60, y: app.frame.midY), to: CGPoint(x: 340, y: app.frame.midY))
        XCTAssertFalse(waitForDrawer(app, open: true, timeout: 2))
    }

    /// The top of each message by its id, once the list has stopped moving.
    /// Read in one snapshot: asked one by one, a message can leave the list
    /// between two questions, which fails the test.
    @MainActor
    private func settledMessages(_ app: XCUIApplication) throws -> [String: CGFloat] {
        let list = app.collectionViews["transcript"].firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 30))
        var last: [String: CGFloat] = [:]
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            let cells = try list.snapshot().children.filter { $0.elementType == .cell && !$0.identifier.isEmpty }
            let now = Dictionary(cells.map { ($0.identifier, $0.frame.minY.rounded()) }, uniquingKeysWith: { first, _ in first })
            if !now.isEmpty, now == last { return now }
            last = now
            Thread.sleep(forTimeInterval: 0.7)
        }
        XCTFail("the messages never came to rest")
        return last
    }

    /// An up and down drag at the edge scrolls the messages, as anywhere on them.
    @MainActor
    func testADragUpOrDownAtTheEdgeScrollsTheMessages() throws {
        let app = try launch(demo: "long-chat")
        let before = try settledMessages(app)
        swipe(app, from: CGPoint(x: 8, y: app.frame.height * 0.35), to: CGPoint(x: 8, y: app.frame.height * 0.6))
        let after = try settledMessages(app)
        let moves = before.compactMap { id, y in after[id].map { $0 - y } }
        // None left: the drag took them all off the screen.
        XCTAssertTrue(moves.allSatisfy { $0 > 60 }, "the drag did not scroll the messages: \(moves)")
        XCTAssertFalse(drawerIsOpen(app))
    }

    /// What reaches into the edge's strip on other pages takes taps there too:
    /// the first app in Apps, from its left edge.
    @MainActor
    func testAnAppTakesTapsAtItsLeftEdge() throws {
        let app = try launch()
        // From the button's right half, clear of the edge.
        let button = menuButton(app).frame
        point(app, CGPoint(x: button.maxX - 12, y: button.midY)).tap()
        XCTAssertTrue(waitForDrawer(app, open: true))
        app.buttons["Apps"].firstMatch.tap()
        XCTAssertTrue(waitForDrawer(app, open: false))
        let tile = app.buttons["Habit tracker"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        XCTAssertLessThan(tile.frame.minX, 21, "the tile no longer reaches the edge's strip")
        point(app, CGPoint(x: 21, y: tile.frame.minY + 30)).tap()
        XCTAssertTrue(app.buttons["app-chat"].waitForExistence(timeout: 10), "a tap at the tile's left edge did nothing")
    }
}
