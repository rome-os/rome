import XCTest

/// A Concierge chat's model in the open composer, and in the header's "…"
/// for a chat on a connection, on the demo data.
final class ChatModelMenuTests: XCTestCase {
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
        XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 30))
        return app
    }

    /// The hidden pages keep their own controls in the tree.
    @MainActor
    private func onScreen(_ id: String, in app: XCUIApplication) -> XCUIElement {
        let all = app.buttons.matching(identifier: id)
        return all.allElementsBoundByIndex.first { $0.isHittable } ?? all.firstMatch
    }

    /// Taps the row that starts with `row`, and waits for the list to close.
    @MainActor
    private func pick(_ row: String, in app: XCUIApplication) {
        let option = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", row)).firstMatch
        XCTAssertTrue(app.waitToTap(option), "no \(row) to pick:\n\(app.debugDescription)")
        keep("models")
        option.tap()
        XCTAssertTrue(option.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testTheOpenFieldNamesTheModelAndChangesIt() {
        let app = launch()
        XCTAssertFalse(app.buttons["composer-model"].exists, "a resting field stays plain")
        let field = app.textViews.allElementsBoundByIndex.first { $0.isHittable } ?? app.textViews.firstMatch
        field.tap()
        let model = app.buttons["composer-model"].firstMatch
        XCTAssertTrue(app.waitToTap(model))
        XCTAssertEqual(model.value as? String, "GPT-6.3 Astra")
        model.tap()
        pick("Opus 5.6", in: app)
        expectation(for: NSPredicate(format: "value == 'Opus 5.6'"), evaluatedWith: model)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard stays")
        keep("picked")
        model.tap()
        pick("Auto", in: app)
        expectation(for: NSPredicate(format: "value == 'GPT-6.3 Astra'"), evaluatedWith: model)
        waitForExpectations(timeout: 5)
        // A tap outside closes the list and does nothing else.
        model.tap()
        XCTAssertTrue(app.buttons["More models"].firstMatch.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.3)).tap()
        XCTAssertTrue(app.buttons["More models"].firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
    }

    /// Opens the header's "…" and answers its Model row.
    @MainActor
    private func openHeaderMenu(_ app: XCUIApplication) -> XCUIElement {
        let model = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model,'")).firstMatch
        for _ in 0..<3 {
            onScreen("More", in: app).tap()
            if model.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(model.exists, "the menu never showed Model:\n\(app.debugDescription)")
        return model
    }

    @MainActor
    func testAChatOnAConnectionPicksItsModelInItsHeader() {
        let app = launch()
        // Channels are under the topic chats, folded. An iPad shows them already.
        let list = app.buttons["topic-chats-header"].firstMatch
        if app.windows.firstMatch.frame.width < 700 { onScreen("Open navigation", in: app).tap() }
        XCTAssertTrue(app.waitToTap(list))
        let channels = app.buttons["channel-chats-header"].firstMatch
        for _ in 0..<6 where !(channels.exists && channels.isHittable) {
            let low = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.75))
            low.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.35)))
        }
        XCTAssertTrue(app.waitToTap(channels), "no Channels:\n\(app.debugDescription)")
        channels.tap()
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'plans' AND NOT label CONTAINS 'Weekend'")).firstMatch
        XCTAssertTrue(app.waitToTap(row), "no chat on a connection:\n\(app.debugDescription)")
        row.tap()
        openHeaderMenu(app).tap()
        pick("Opus 5.6", in: app)
        let model = openHeaderMenu(app)
        XCTAssertTrue(model.label.contains("Opus 5.6"), model.label)
        keep("picked")
        model.tap()
        pick("Auto", in: app)
        XCTAssertTrue(openHeaderMenu(app).label.contains("GPT-6.3 Astra"))
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
