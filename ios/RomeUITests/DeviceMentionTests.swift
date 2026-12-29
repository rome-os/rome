import XCTest

/// `@` in Chat's message field opens a page of the guardian's devices, and the
/// picked one is a block in the field and sent as its link, which the bubble shows as a chip.
final class DeviceMentionTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testAPickedDeviceIsNamedInTheMessage() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launch()
        let field = app.textViews.matching(identifier: "message-field").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 30))
        // The notification card would cover the sent message.
        let later = app.buttons["Not now"].firstMatch
        if later.waitForExistence(timeout: 5) { later.tap() }
        field.tap()
        field.typeText("Turn the report on @")
        let page = app.navigationBars["Choose a device"]
        let mac = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'MacBook Pro'")).firstMatch
        XCTAssertTrue(mac.waitForExistence(timeout: 5), "@ offers no devices")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Windows PC'")).firstMatch.exists)
        attach("page")
        page.buttons["Cancel"].tap()
        XCTAssertTrue(page.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard does not come back")
        XCTAssertEqual(field.value as? String, "Turn the report on @")
        field.typeText(XCUIKeyboardKey.delete.rawValue)
        field.typeText("@")
        XCTAssertTrue(mac.waitForExistence(timeout: 5))
        mac.tap()
        XCTAssertTrue(page.waitForNonExistence(timeout: 5), "the page stays open after a pick")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard does not come back")
        XCTAssertEqual(field.value as? String, "Turn the report on @MacBook Pro ")
        field.typeText("into a PDF and put it on @")
        let mini = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Mac mini'")).firstMatch
        XCTAssertTrue(mini.waitForExistence(timeout: 5))
        mini.tap()
        XCTAssertTrue(page.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Turn the report on @MacBook Pro into a PDF and put it on @Mac mini ")
        attach("field")
        // The space, then the device, whole.
        field.typeText(XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue)
        XCTAssertEqual(field.value as? String, "Turn the report on @MacBook Pro into a PDF and put it on ")
        app.buttons["Send"].firstMatch.tap()
        let sent = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'MacBook Pro' AND label CONTAINS 'into a PDF'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 5), "the message does not name the device")
        XCTAssertFalse(sent.label.contains("rome-device"))
        attach("sent")
    }

    @MainActor
    private func attach(_ name: String) {
        // The page's and the bubble's animations end first.
        Thread.sleep(forTimeInterval: 1)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
