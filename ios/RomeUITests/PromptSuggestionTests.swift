import XCTest

/// The suggestion an empty field offers after a reply, on the demo data.
final class PromptSuggestionTests: XCTestCase {
    private let suggestion = "Start a task, and send me the result with screenshots"

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testItsButtonFillsTheFieldAndSendsNothing() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        openNewTopicChat(app)
        let field = app.textViews.matching(identifier: "message-field").allElementsBoundByIndex.first { $0.isHittable } ?? app.textViews.firstMatch
        XCTAssertTrue(app.waitToTap(field))
        field.tap()
        field.typeText("Plan the release")
        app.buttons["send"].firstMatch.tap()
        let use = app.buttons["composer-suggestion"].firstMatch
        let offered = use.waitForExistence(timeout: 15)
        keep("offered")
        XCTAssertTrue(offered, app.debugDescription)
        // A double tap fills the field too, and does not reach Send.
        use.doubleTap()
        XCTAssertEqual(field.value as? String, suggestion)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "filling opens no keyboard")
        XCTAssertTrue(app.buttons["send"].firstMatch.waitForExistence(timeout: 5))
        keep("filled")
        // At the end of the text, so every delete takes a letter.
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: suggestion.count))
        XCTAssertTrue(use.waitForExistence(timeout: 5), "an emptied field offers it again")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
