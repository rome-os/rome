import XCTest

/// Reply in the Chat, on the demo's long chat: Reply in the long-press menu
/// opens the reply bar, and the replied message stays in view above the
/// keyboard instead of the list going to the bottom. A swipe on a message
/// replies to nothing. Report on an Agent's reply sends it as feedback.
final class ReplyMenuTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "long-chat"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        return app
    }

    /// A bubble of the demo's long chat whose text starts with `marker`,
    /// well inside the screen, up the chat, so the newest rows are out of
    /// view: going to the bottom would be seen.
    @MainActor
    private func bubble(_ app: XCUIApplication, _ marker: String) -> XCUIElement {
        let texts = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", marker))
        let window = app.windows.firstMatch
        XCTAssertTrue(window.staticTexts.firstMatch.waitForExistence(timeout: 20))
        let height = window.frame.height
        for _ in 0..<8 {
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.38))
                .press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.87)))
            sleep(1)
            for index in 0..<texts.count {
                let text = texts.element(boundBy: index)
                let frame = text.frame
                // The notification offer can cover the top third of the chat.
                if frame.minY > height * 0.36, frame.maxY < height * 0.61, text.isHittable { return text }
            }
        }
        XCTFail("no \(marker) bubble mid-screen:\n\(app.debugDescription)")
        return texts.firstMatch
    }

    @MainActor
    private func swipe(_ element: XCUIElement, by dx: CGFloat) {
        let start = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        // At a finger's pace, holding a moment before letting go.
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: dx, dy: 0)), withVelocity: 250, thenHoldForDuration: 0.3)
    }

    /// Presses and holds `element` until its menu shows `item`. A busy CI
    /// runner stops the app for seconds at a time (7 s seen). A press that
    /// falls in such a stop reaches the app as a touch down and up together,
    /// a tap, and no menu opens; so it presses again, as `DrawerSwipeTests` does.
    @MainActor @discardableResult
    private func openMenu(_ app: XCUIApplication, on element: XCUIElement, showing item: String) -> XCUIElement {
        let button = app.buttons[item]
        for _ in 0..<3 {
            element.press(forDuration: 1.2)
            if button.waitForExistence(timeout: 10) { return button }
        }
        XCTFail("no \(item) in the menu")
        return button
    }

    /// The replied message is on screen between the header and the keyboard.
    @MainActor
    private func assertInView(_ app: XCUIApplication, _ element: XCUIElement, label: String) {
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard did not come up")
        sleep(1)
        let keyboard = app.keyboards.firstMatch.frame
        let frame = app.staticTexts[label].firstMatch.frame
        XCTAssertGreaterThan(frame.minY, 80, "the replied message went under the header")
        XCTAssertLessThan(frame.maxY, keyboard.minY, "the replied message went under the keyboard")
    }

    /// A swipe either way, on the Agent's message or the guardian's own,
    /// does not reply: Reply is in the menu only.
    @MainActor
    func testASwipeDoesNotReply() {
        let app = launch()
        let answer = bubble(app, "Answer ")
        swipe(answer, by: 140)
        swipe(answer, by: -140)
        let question = bubble(app, "Question ")
        swipe(question, by: 140)
        XCTAssertFalse(app.buttons["Cancel reply"].waitForExistence(timeout: 2))
    }

    /// Reply in the long-press menu, on the guardian's own message too, keeps
    /// the message in view the same way.
    @MainActor
    func testReplyInTheMenuKeepsTheMessageInView() {
        let app = launch()
        let message = bubble(app, "Question ")
        let label = message.label
        openMenu(app, on: message, showing: "Reply").tap()
        XCTAssertTrue(app.buttons["Cancel reply"].waitForExistence(timeout: 5), "no reply bar")
        assertInView(app, message, label: label)
    }

    /// Report in an Agent reply's menu opens the Report sheet, which sends
    /// it; the guardian's own message has no Report.
    @MainActor
    func testReportInTheMenuSendsTheReply() {
        let app = launch()
        let question = bubble(app, "Question ")
        openMenu(app, on: question, showing: "Copy")
        XCTAssertFalse(app.buttons["Report"].exists, "Report on the guardian's own message")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        let answer = bubble(app, "Answer ")
        openMenu(app, on: answer, showing: "Report").tap()
        let note = app.textFields["report-note"]
        XCTAssertTrue(note.waitForExistence(timeout: 5), "no Report sheet")
        note.tap()
        note.typeText("Made up facts")
        let confirmation = app.staticTexts["Reported. Thank you."].firstMatch
        app.buttons["report-send"].tap()
        // The sheet dismisses after 1.2s. Check immediately, before
        // waitForExistence would make its first query on a busy simulator.
        let deadline = Date().addingTimeInterval(5)
        repeat {
            if confirmation.exists { return }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < deadline
        XCTFail("the report did not send")
    }
}
