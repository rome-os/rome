import XCTest

/// The main Chat's header "…" offers Settings, which open with the name
/// "Chat" fixed, its working folders and its instructions, on the demo
/// data. Each check keeps a screenshot.
final class MainChatSettingsTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func openMenu(language: String, locale: String, moreLabel: String, settingsLabel: String) -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(\(language))", "-AppleLocale", locale]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        // The hidden pages keep their own header buttons in the tree, so only
        // a visible one is pressed.
        let more = app.buttons.matching(identifier: moreLabel).allElementsBoundByIndex.first { $0.isHittable }
            ?? app.buttons[moreLabel].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 30))
        let settings = app.buttons[settingsLabel].firstMatch
        for _ in 0..<3 {
            more.tap()
            if settings.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(settings.exists, "the menu never showed Settings")
        return app
    }

    @MainActor
    func testTheMainChatsMenuOpensItsSettings() {
        let app = openMenu(language: "en", locale: "en_US", moreLabel: "More", settingsLabel: "Settings")
        XCTAssertFalse(app.buttons["Archive"].exists)
        XCTAssertFalse(app.buttons["Delete"].exists)
        keep("main-chat-menu")
        app.buttons["Settings"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Chat"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.textFields["Name"].exists, "the main chat's name is not a field")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Working folders")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Instructions")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Your instructions")).firstMatch.exists)
        // No decisions yet: no section for them.
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Saved from this chat")).firstMatch.exists)
        keep("main-chat-settings")
    }

    @MainActor
    func testMainChatKeepsItsNameInSimplifiedChinese() {
        let app = openMenu(language: "zh-Hans", locale: "zh_CN", moreLabel: "更多", settingsLabel: "设置")
        app.buttons["设置"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["工作目录"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Chat"].exists)
        XCTAssertFalse(app.textFields["名称"].exists)
        keep("main-chat-settings-zh")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
