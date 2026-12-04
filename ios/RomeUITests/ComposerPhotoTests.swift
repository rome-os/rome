import XCTest

/// Photos from the library through the message field's +. While the field
/// is tall (the keyboard up, or text on two lines) the + menu opens over the
/// field itself. The field's glass once took the tap on "Choose from
/// library" there, so the picker never opened, and a new topic chat, which
/// opens with the keyboard up, could not add a photo at all.
final class ComposerPhotoTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        return app
    }

    /// A fresh simulator's first keyboard covers itself with a tip about
    /// sliding to type.
    @MainActor
    private func waitForKeyboard(_ app: XCUIApplication) {
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard is not up:\n\(app.debugDescription)")
        let tip = app.buttons["Continue"].firstMatch
        if tip.waitForExistence(timeout: 2) { tip.tap() }
    }

    /// The + on screen: the hidden main Chat under a topic chat has one too.
    @MainActor
    private func plus(_ app: XCUIApplication) -> XCUIElement {
        let buttons = app.buttons.matching(identifier: "Add photos")
        XCTAssertTrue(buttons.firstMatch.waitForExistence(timeout: 10))
        let shown = buttons.allElementsBoundByIndex.first { $0.isHittable && $0.frame.width <= 60 }
        XCTAssertNotNil(shown, "no + on screen:\n\(app.debugDescription)")
        return shown ?? buttons.firstMatch
    }

    /// + → Choose from library, and the system picker is up. Returns whether
    /// it shows the library: on a busy simulator the picker sometimes comes
    /// up as unavailable, which is the system's doing, not the app's.
    @MainActor
    @discardableResult
    private func openLibrary(_ app: XCUIApplication) -> Bool {
        plus(app).tap()
        let choose = app.buttons["Choose from library"].firstMatch
        XCTAssertTrue(choose.waitForExistence(timeout: 5), "the + menu did not open:\n\(app.debugDescription)")
        choose.tap()
        let cancel = app.navigationBars.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15), "Choose from library did not open the picker:\n\(app.debugDescription)")
        return app.navigationBars["Photos"].firstMatch.waitForExistence(timeout: 10)
    }

    @MainActor
    private func closePicker(_ app: XCUIApplication) {
        let cancel = app.navigationBars.buttons["Cancel"].firstMatch
        tapInPlace(cancel)
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 10), "the picker did not close:\n\(app.debugDescription)")
    }

    @MainActor
    private func tapInPlace(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    @MainActor
    func testANewTopicChatAddsAPhotoFromTheLibrary() {
        let app = launch()
        let navigation = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex.first { $0.isHittable }
            ?? app.buttons["Open navigation"].firstMatch
        XCTAssertTrue(navigation.waitForExistence(timeout: 20))
        navigation.tap()
        let newTopic = app.buttons["New topic chat"].firstMatch
        XCTAssertTrue(newTopic.waitForExistence(timeout: 10))
        newTopic.tap()
        // A new topic chat opens with the keyboard up, so its field is tall.
        waitForKeyboard(app)
        if !openLibrary(app) {
            closePicker(app)
            XCTAssertTrue(openLibrary(app), "the picker shows no library twice:\n\(app.debugDescription)")
        }

        let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH %@", "Photo,")).firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 10), "the library shows no photo:\n\(app.debugDescription)")
        // The picker runs in another process: on iOS 26 its photos report
        // not hittable though they are on screen, so the tap goes by place.
        tapInPlace(photo)
        let done = app.navigationBars["Photos"].buttons.matching(NSPredicate(format: "label IN %@", ["Done", "Add"])).firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        XCTAssertTrue(done.wait(for: \.isEnabled, toEqual: true, timeout: 5), "picking the photo did not select it:\n\(app.debugDescription)")
        tapInPlace(done)
        XCTAssertTrue(app.buttons["Remove photo"].firstMatch.waitForExistence(timeout: 15), "the picked photo is not in the field:\n\(app.debugDescription)")
    }

    @MainActor
    func testChatOpensTheLibraryWithTheKeyboardUp() {
        let app = launch()
        let field = app.textViews.matching(identifier: "message-field").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        let shown = app.textViews.matching(identifier: "message-field").allElementsBoundByIndex.first { $0.isHittable } ?? field
        shown.tap()
        waitForKeyboard(app)
        openLibrary(app)
        closePicker(app)
    }
}
