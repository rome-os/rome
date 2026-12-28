import XCTest

/// Share on a message, then Create image: the picked turns open as an image
/// that closes back to the pick and goes to the share sheet.
final class ShareImageTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testSharedMessageOpensAsAnImage() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "long-chat"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let window = app.windows.firstMatch
        XCTAssertTrue(app.textViews.matching(identifier: "message-field").firstMatch.waitForExistence(timeout: 30))

        // A press that falls in a stop of a busy runner is only a tap, so press again.
        let share = app.buttons["Share"]
        for _ in 0..<3 where !share.exists {
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.6)).press(forDuration: 1.2)
            _ = share.waitForExistence(timeout: 5)
        }
        share.tap()

        let create = app.buttons["share-image"]
        XCTAssertTrue(create.waitForExistence(timeout: 10), "share mode has no Create image")
        XCTAssertTrue(create.isEnabled)
        create.tap()
        XCTAssertTrue(app.images["Image"].waitForExistence(timeout: 20), "no preview")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(create.waitForExistence(timeout: 10) && create.isEnabled, "the pick is gone")

        create.tap()
        XCTAssertTrue(app.images["Image"].waitForExistence(timeout: 20), "no preview the second time")
        app.buttons["Share"].tap()
        XCTAssertTrue(app.otherElements["ActivityListView"].waitForExistence(timeout: 20), "no share sheet")
    }
}
