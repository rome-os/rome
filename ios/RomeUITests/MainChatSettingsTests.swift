import XCTest

/// The main Chat's header "…" offers Settings, which open with the name
/// "Main chat" fixed, its working folders and its instructions, on the demo
/// data. Each check keeps a screenshot.
final class MainChatSettingsTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testTheMainChatsMenuOpensItsSettings() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        // The hidden pages keep their own header buttons in the tree, so only
        // a visible one is pressed.
        let more = app.buttons.matching(identifier: "More").allElementsBoundByIndex.first { $0.isHittable }
            ?? app.buttons["More"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 30))
        let settings = app.buttons["Settings"].firstMatch
        for _ in 0..<3 {
            more.tap()
            if settings.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(settings.exists, "the menu never showed Settings")
        XCTAssertFalse(app.buttons["Archive"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        keep("main-chat-menu")
        settings.tap()
        XCTAssertTrue(app.staticTexts["Main chat"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.textFields["Name"].exists, "the main chat's name is not a field")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Working folders")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Instructions")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Your instructions")).firstMatch.exists)
        // No decisions yet: the section is its title and a footer, no card.
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Saved from this chat")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["Decisions you hand over in this chat show up here."].exists)
        keep("main-chat-settings")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
