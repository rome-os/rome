import XCTest

final class VaultPINTests: XCTestCase {
    @MainActor
    func testGrantFromChat() {
        continueAfterFailure = false
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let menu = app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 20))
        menu.tap()
        let topic = app.buttons.matching(identifier: "topic-chat")
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Weekly reading reminder")).firstMatch
        if !topic.waitForExistence(timeout: 2) {
            let older = app.buttons["older-topic-chats-header"].firstMatch
            if older.exists { older.tap() }
        }
        for _ in 0..<4 where !topic.exists || !topic.isHittable { app.swipeUp() }
        XCTAssertTrue(topic.exists)
        topic.tap()
        let enter = app.buttons["Enter PIN"].firstMatch
        XCTAssertTrue(enter.waitForExistence(timeout: 10))
        enter.tap()
        let field = app.secureTextFields["vault-pin"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        let allow = app.buttons["Allow for 15 min"].firstMatch
        XCTAssertFalse(allow.isEnabled)
        XCTAssertTrue(app.staticTexts["PUBLISHER_LOGIN"].firstMatch.exists)
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        field.typeText("01234")
        XCTAssertFalse(allow.isEnabled)
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        enter.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("0")
        XCTAssertFalse(allow.isEnabled)
        field.typeText("12345")
        XCTAssertTrue(allow.isEnabled)
        allow.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 6))
        XCTAssertFalse(enter.exists)
    }
}
