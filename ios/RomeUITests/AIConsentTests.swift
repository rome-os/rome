import XCTest

/// The consent page after sign-in (App Review 5.1.2(i)): it names who
/// receives what, and Chat opens only once the guardian agrees.
final class AIConsentTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testChatOpensOnlyAfterAgreeing() {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchEnvironment["ROME_AI_CONSENT"] = "ask"
        app.launch()
        let agree = app.buttons["ai-consent-agree"]
        XCTAssertTrue(agree.waitForExistence(timeout: 30), "no consent page")
        XCTAssertTrue(app.staticTexts["AI and your data"].exists)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Anthropic (Claude)'")).firstMatch.exists, "the AI company is not named")
        XCTAssertFalse(app.textViews.matching(identifier: "message-field").firstMatch.exists, "Chat's message field shows before agreeing")
        let field = app.textViews.matching(identifier: "message-field").firstMatch
        XCTAssertTrue(act(until: { field.exists }) { agree.tapIfShown() }, "Chat did not open after agreeing")
    }
}
