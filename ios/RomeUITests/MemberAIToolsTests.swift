import XCTest

final class MemberAIToolsTests: XCTestCase {
    @MainActor
    func testMemberSeesUsageChangesDefaultAndLogsBackIn() {
        continueAfterFailure = false
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "visitor"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let settings = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "settings")).firstMatch
        if !(settings.waitForExistence(timeout: 3) && settings.isHittable) {
            let open = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
                .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
            XCTAssertTrue(open.waitForExistence(timeout: 15), "the header has no navigation button")
            open.tap()
            XCTAssertTrue(settings.waitForExistence(timeout: 10))
            let ready = expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: settings)
            wait(for: [ready], timeout: 15)
        }
        settings.tap()
        let row = app.buttons["ai-model-row"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertFalse(app.descendants(matching: .any)["settings-notifications"].exists)
        // The row shows the usage too, so the page is told by its own button.
        let setDefault = app.buttons["ai-set-default-claude"]
        row.tap()
        XCTAssertTrue(setDefault.waitForExistence(timeout: 10), "AI Tools never opened")

        let usage = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND value CONTAINS %@", "5-hour window", "12%")).firstMatch
        XCTAssertTrue(usage.waitForExistence(timeout: 10))
        setDefault.tap()
        app.alerts.buttons["Only new chats"].tap()
        XCTAssertTrue(app.buttons["ai-set-default-chatgpt"].waitForExistence(timeout: 10))

        let chatGPT = app.descendants(matching: .any)["ai-account-chatgpt"].firstMatch
        chatGPT.buttons["Log out"].tap()
        app.alerts.buttons["Log out"].tap()
        let login = app.buttons["Log in"].firstMatch
        XCTAssertTrue(login.waitForExistence(timeout: 10))
        login.tap()
        XCTAssertTrue(app.buttons["Copy code"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["ai-set-default-chatgpt"].waitForExistence(timeout: 20))
    }
}
