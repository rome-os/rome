import XCTest

/// Settings › Shared links stops sharing a link only after a confirmation
/// that says what stopping does. Screenshots of the confirmation are kept.
final class SharedLinksStopTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testStoppingALinkAsksFirst() throws {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let open = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
            .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 15), "the header has no navigation button")
        open.tap()
        let settings = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "settings")).firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 10), "the navigation has no settings")
        settings.tap()
        let links = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "Shared links")).firstMatch
        XCTAssertTrue(links.waitForExistence(timeout: 10), "Settings has no Shared links row")
        links.tap()

        let row = app.staticTexts["Kyoto weather in April"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "Shared links does not list the link")
        row.swipeLeft()
        let stop = app.buttons["Stop sharing"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 5), "the row's swipe has no Stop sharing")
        stop.tap()

        // Nothing stops before the confirmation, and Cancel keeps the link.
        let alert = app.alerts["Stop sharing this link?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "Stop sharing asks no confirmation")
        XCTAssertTrue(row.exists, "the link left before the confirmation")
        keep(app, "stop sharing confirmation")
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5), "Cancel stopped the link")

        row.swipeLeft()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        stop.tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        alert.buttons["Stop sharing"].tap()
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: row)
        wait(for: [gone], timeout: 10)
        XCTAssertTrue(app.staticTexts["Kyoto trip"].firstMatch.exists, "another link left too")
    }

    @MainActor
    private func keep(_ app: XCUIApplication, _ name: String) {
        Thread.sleep(forTimeInterval: 0.6)
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
