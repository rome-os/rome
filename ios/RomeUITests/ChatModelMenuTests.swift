import XCTest

/// A Concierge chat's model in the open composer, none in a chat on a
/// connection, and a task chat's in its "…" menu, on the demo data.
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
    func testTheOpenFieldShowsTheModelAndChangesIt() {
        let app = launch()
        XCTAssertFalse(app.buttons["composer-model"].exists, "a resting field stays plain")
        let field = app.textViews.allElementsBoundByIndex.first { $0.isHittable } ?? app.textViews.firstMatch
        field.tap()
        let model = app.buttons["composer-model"].firstMatch
        XCTAssertTrue(app.waitToTap(model))
        XCTAssertEqual(model.value as? String, "Auto (GPT-6.3 Astra)")
        keep("auto")
        model.tap()
        pick("Opus 5.6", in: app)
        expectation(for: NSPredicate(format: "value == 'Opus 5.6'"), evaluatedWith: model)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard stays")
        keep("picked")
        model.tap()
        pick("Auto", in: app)
        expectation(for: NSPredicate(format: "value == 'Auto (GPT-6.3 Astra)'"), evaluatedWith: model)
        waitForExpectations(timeout: 5)
        // A tap outside closes the list and does nothing else.
        model.tap()
        XCTAssertTrue(app.buttons["More models"].firstMatch.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.3)).tap()
        XCTAssertTrue(app.buttons["More models"].firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
    }

    @MainActor
    func testAChatOnAConnectionShowsNoModelAndNoShare() {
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
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'plans' AND NOT label CONTAINS 'Weekend'")).firstMatch
        // The device remembers whether the group is open.
        if !row.waitForExistence(timeout: 2) { channels.tap() }
        XCTAssertTrue(app.waitToTap(row), "no chat on a connection:\n\(app.debugDescription)")
        row.tap()
        // It is shared on its platform, not from here. A press that falls in
        // a stop of a busy runner is only a tap, so press again.
        let reply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'checking Jan 12 fares'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10), app.debugDescription)
        let copy = app.buttons["Copy"].firstMatch
        for _ in 0..<3 where !copy.exists {
            reply.press(forDuration: 1.2)
            _ = copy.waitForExistence(timeout: 5)
        }
        XCTAssertTrue(copy.exists, "no message menu:\n\(app.debugDescription)")
        keep("channel-message-menu")
        XCTAssertFalse(app.buttons["Share"].exists)
        copy.tap()
        let pin = app.buttons.matching(NSPredicate(format: "label IN %@", ["Pin", "Unpin"])).firstMatch
        for _ in 0..<3 {
            onScreen("More", in: app).tap()
            if pin.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(pin.exists, "the menu never opened:\n\(app.debugDescription)")
        keep("channel-menu")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label == 'Model' OR label BEGINSWITH 'Model,'")).firstMatch.exists)
        XCTAssertFalse(app.buttons["Back to default"].exists)
    }

    @MainActor
    func testATaskChatSaysItsModelInItsMenuOnly() {
        let app = launch()
        let tasks = app.buttons["Tasks"].firstMatch
        for _ in 0..<3 {
            onScreen("More", in: app).tap()
            if tasks.waitForExistence(timeout: 5) { break }
        }
        XCTAssertTrue(app.waitToTap(tasks), "no Tasks in the menu:\n\(app.debugDescription)")
        tasks.tap()
        let task = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Price tracker'")).firstMatch
        XCTAssertTrue(app.waitToTap(task), "no task to open:\n\(app.debugDescription)")
        task.tap()
        XCTAssertTrue(app.buttons["Back"].firstMatch.waitForExistence(timeout: 10))
        let archive = app.buttons["Archive"].firstMatch
        for _ in 0..<3 {
            onScreen("More", in: app).tap()
            if archive.waitForExistence(timeout: 5) { break }
        }
        XCTAssertTrue(app.staticTexts["GPT-6.3 Astra · medium"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        keep("task-menu")
        XCTAssertFalse(app.buttons["Back to default"].exists)
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
