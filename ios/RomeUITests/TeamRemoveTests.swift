import XCTest

/// Settings › Team removes a member only after a confirmation that says
/// what removing does. Screenshots of the page and the confirmation are kept.
final class TeamRemoveTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testRemovingAMemberAsksFirst() throws {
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
        let team = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "Team")).firstMatch
        XCTAssertTrue(team.waitForExistence(timeout: 10), "Settings has no Team row")
        team.tap()

        let email = "sam@studio.dev"
        let actions = app.buttons["Actions for \(email)"]
        XCTAssertTrue(actions.waitForExistence(timeout: 10), "Team does not list \(email)")
        keep(app, "team")
        actions.tap()
        let remove = app.buttons["Remove"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "the member's menu has no Remove")
        remove.tap()

        // Nothing is removed before the confirmation.
        let alert = app.alerts["Remove \(email)?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "Remove asks no confirmation")
        XCTAssertTrue(actions.exists, "the member left before the confirmation")
        keep(app, "remove confirmation")
        alert.buttons["Remove"].tap()

        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: actions)
        wait(for: [gone], timeout: 10)
        XCTAssertTrue(app.buttons["Actions for maya@example.com"].exists, "another member left too")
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
