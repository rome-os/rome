import XCTest

/// Photos from the library through the message field's +. While the field
/// is tall (the keyboard up, or text on two lines) the + menu opens over the
/// field itself. The field's glass once took the tap on "Choose from
/// library" there, so the picker never opened, and a new topic chat, which
/// opens with the keyboard up, could not add a photo at all.
///
/// The system picker runs in another process and fails now and then on a
/// busy CI simulator, so these tests launch with ROME_LIBRARY_PHOTO=1: Choose
/// from library adds a fixed photo through the same path a picked one takes.
/// ComposerLibraryPickerTests goes through the real picker, nightly.
final class ComposerPhotoTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testANewTopicChatAddsAPhotoFromTheLibrary() {
        let app = launchForPhotos(standIn: true)
        openNewTopicChat(app)
        // A new topic chat opens with the keyboard up, so its field is tall.
        waitForKeyboard(app)
        chooseFromLibrary(app)
        XCTAssertTrue(app.buttons["Remove photo"].firstMatch.waitForExistence(timeout: 15), "the photo is not in the field:\n\(app.debugDescription)")
        removePhotos(app)
    }

    @MainActor
    func testChatAddsAPhotoFromTheLibraryWithTheKeyboardUp() {
        let app = launchForPhotos(standIn: true)
        let field = app.textViews.matching(identifier: "message-field").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        // Chat keeps its draft across launches, photos included. One left by
        // an earlier run would take a slot, and one left by this run would
        // sit in the field of every UI test after it.
        removePhotos(app)
        let shown = app.textViews.matching(identifier: "message-field").allElementsBoundByIndex.first { $0.isHittable } ?? field
        shown.tap()
        waitForKeyboard(app)
        chooseFromLibrary(app)
        XCTAssertTrue(app.buttons["Remove photo"].firstMatch.waitForExistence(timeout: 15), "the photo is not in the field:\n\(app.debugDescription)")
        removePhotos(app)
    }
}

/// The same + through the system photo picker. It runs only in the nightly
/// UI run, since the picker's own process makes it fail now and then on CI.
final class ComposerLibraryPickerTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testANewTopicChatAddsAPhotoFromTheSystemPicker() {
        let app = launchForPhotos(standIn: false)
        openNewTopicChat(app)
        waitForKeyboard(app)
        if !openPicker(app) {
            closePicker(app)
            XCTAssertTrue(openPicker(app), "the picker shows no library twice:\n\(app.debugDescription)")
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
        // iOS prepares a picked photo in its own process, which took over 15 s on CI.
        XCTAssertTrue(app.buttons["Remove photo"].firstMatch.waitForExistence(timeout: 60), "the picked photo is not in the field:\n\(app.debugDescription)")
        removePhotos(app)
    }

    /// + → Choose from library, and the system picker is up. Returns whether
    /// it shows the library: on a busy simulator the picker sometimes comes
    /// up as unavailable, which is the system's doing, not the app's.
    @MainActor
    private func openPicker(_ app: XCUIApplication) -> Bool {
        chooseFromLibrary(app)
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
}

/// Demo data in English; with `standIn`, Choose from library adds a fixed
/// photo instead of opening the system picker.
@MainActor
private func launchForPhotos(standIn: Bool) -> XCUIApplication {
    let app = XCUIApplication.forUITests()
    app.launchEnvironment["ROME_DEMO"] = "1"
    if standIn { app.launchEnvironment["ROME_LIBRARY_PHOTO"] = "1" }
    app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    app.launch()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
    return app
}

@MainActor
private func openNewTopicChat(_ app: XCUIApplication) {
    let navigation = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex.first { $0.isHittable }
        ?? app.buttons["Open navigation"].firstMatch
    XCTAssertTrue(navigation.waitForExistence(timeout: 20))
    navigation.tap()
    let newTopic = app.buttons["New topic chat"].firstMatch
    XCTAssertTrue(newTopic.waitForExistence(timeout: 10))
    newTopic.tap()
}

/// A fresh simulator's first keyboard covers itself with a tip about
/// sliding to type.
@MainActor
private func waitForKeyboard(_ app: XCUIApplication) {
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard is not up:\n\(app.debugDescription)")
    let tip = app.buttons["Continue"].firstMatch
    if tip.waitForExistence(timeout: 2) { tip.tap() }
}

/// + → Choose from library. The hidden main Chat under a topic chat has a +
/// too, so the tap goes to the one on screen.
@MainActor
private func chooseFromLibrary(_ app: XCUIApplication) {
    let buttons = app.buttons.matching(identifier: "Add photos or videos")
    XCTAssertTrue(buttons.firstMatch.waitForExistence(timeout: 10))
    let plus = buttons.allElementsBoundByIndex.first { $0.isHittable && $0.frame.width <= 60 }
    XCTAssertNotNil(plus, "no + on screen:\n\(app.debugDescription)")
    let choose = app.buttons["Choose from library"].firstMatch
    // The menu can enter the accessibility tree behind the keyboard.
    let opened = act(until: { choose.exists && choose.isHittable }) {
        if !choose.exists { plus?.tapIfShown() }
    }
    XCTAssertTrue(opened, "the + menu never became tappable:\n\(app.debugDescription)")
    choose.tap()
}

/// Takes every photo out of the field on screen, and waits until none is
/// left. The hidden main Chat under a topic chat keeps its own field.
@MainActor
private func removePhotos(_ app: XCUIApplication) {
    let remove = app.buttons.matching(NSPredicate(format: "label == %@", "Remove photo"))
    func shown() -> [XCUIElement] { remove.allElementsBoundByIndex.filter(\.isHittable) }
    let deadline = Date().addingTimeInterval(15)
    var left = shown()
    while let photo = left.first, Date() < deadline {
        photo.tap()
        let before = left.count
        repeat {
            usleep(100_000)
            left = shown()
        } while left.count >= before && Date() < deadline
    }
    XCTAssertTrue(left.isEmpty, "photos are left in the field:\n\(app.debugDescription)")
}

@MainActor
private func tapInPlace(_ element: XCUIElement) {
    element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
}
