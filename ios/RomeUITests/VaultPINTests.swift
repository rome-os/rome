import XCTest

final class VaultPINTests: XCTestCase {
    @MainActor
    private func openCard() -> XCUIApplication {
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
        XCTAssertTrue(app.secureTextFields["vault-pin"].firstMatch.waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    func testGrantFromChat() {
        let app = openCard()
        let field = app.secureTextFields["vault-pin"].firstMatch
        let allow = app.buttons["Allow for 15 min"].firstMatch
        XCTAssertTrue(app.staticTexts["PUBLISHER_LOGIN"].firstMatch.exists)
        XCTAssertTrue(app.buttons["vault-reject"].firstMatch.isEnabled)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        XCTAssertFalse(allow.isEnabled)
        field.tap()
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        field.typeText("01234")
        XCTAssertFalse(allow.isEnabled)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("0")
        XCTAssertFalse(allow.isEnabled)
        field.typeText("12345")
        XCTAssertTrue(allow.isEnabled)
        allow.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 6))
        XCTAssertFalse(allow.exists)
    }

    @MainActor
    func testRejectWithoutEnteringAPIN() {
        let app = openCard()
        app.buttons["vault-reject"].firstMatch.tap()
        XCTAssertTrue(app.secureTextFields["vault-pin"].firstMatch.waitForNonExistence(timeout: 6))
        XCTAssertFalse(app.keyboards.firstMatch.exists)
    }
}
