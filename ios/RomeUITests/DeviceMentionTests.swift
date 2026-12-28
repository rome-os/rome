import XCTest

/// `@` in Chat's message field offers the guardian's devices, and the picked
/// one is sent as its link, which the bubble shows as a chip.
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
        let mac = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'MacBook Pro'")).firstMatch
        XCTAssertTrue(mac.waitForExistence(timeout: 5), "@ offers no devices")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Windows PC'")).firstMatch.exists)
        attach("menu")
        mac.tap()
        XCTAssertEqual(field.value as? String, "Turn the report on @MacBook Pro ")
        XCTAssertFalse(mac.exists, "the menu stays open after a pick")
        field.typeText("into a PDF and put it on @mini")
        let mini = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Mac mini'")).firstMatch
        XCTAssertTrue(mini.waitForExistence(timeout: 5))
        XCTAssertFalse(mac.exists, "typing does not narrow the menu")
        mini.tap()
        XCTAssertEqual(field.value as? String, "Turn the report on @MacBook Pro into a PDF and put it on @Mac mini ")
        attach("field")
        app.buttons["Send"].firstMatch.tap()
        let sent = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '@MacBook Pro' AND label CONTAINS '@Mac mini'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 5), "the message does not name the devices")
        XCTAssertFalse(sent.label.contains("rome-device"))
        attach("sent")
    }

    @MainActor
    private func attach(_ name: String) {
        // The menu's and the bubble's animations end first.
        Thread.sleep(forTimeInterval: 1)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
