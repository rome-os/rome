import XCTest

/// The Agent page's Outputs tab on the demo data: a picture's row shows its
/// thumbnail, and the list scrolls through every row and back. Each check
/// keeps a screenshot.
final class OutputsTabTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// Launches the demo and opens the main chat's Outputs tab.
    @MainActor
    private func openOutputs() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        // The hidden pages keep their own header buttons in the tree, so only
        // a visible one is pressed.
        let more = app.buttons.matching(identifier: "More").allElementsBoundByIndex.first { $0.isHittable }
            ?? app.buttons["More"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 30))
        let outputs = app.buttons["Outputs"].firstMatch
        for _ in 0..<3 {
            more.tap()
            if outputs.waitForExistence(timeout: 10) { break }
        }
        XCTAssertTrue(outputs.exists, "the menu never showed Outputs")
        outputs.tap()
        XCTAssertTrue(app.staticTexts["Hotel.jpg"].waitForExistence(timeout: 15))
        return app
    }

    @MainActor
    func testTheOutputsTabListsEveryRowAndScrolls() {
        let app = openOutputs()
        // Thumbnails load as their rows show.
        sleep(2)
        keep("outputs-top")
        let last = app.staticTexts["Reading notes.md"]
        for _ in 0..<6 where !(last.exists && last.isHittable) {
            app.swipeUp()
        }
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        keep("outputs-bottom")
        for _ in 0..<6 where !app.staticTexts["Hotel.jpg"].isHittable {
            app.swipeDown()
        }
        XCTAssertTrue(app.staticTexts["Hotel.jpg"].isHittable)
        keep("outputs-back-at-top")
    }

    /// A picture opens among the list's pictures (Hotel, Route map, Kitchen),
    /// and a swipe sideways shows the next without closing the viewer. The
    /// top names the file shown, as Quick Look does, and follows the swipe.
    @MainActor
    func testAPictureSwipesToTheNextOne() {
        let app = openOutputs()
        app.staticTexts["Hotel.jpg"].tap()
        let pages = app.pageIndicators.firstMatch
        XCTAssertTrue(pages.waitForExistence(timeout: 10), "the viewer did not open:\n\(app.debugDescription)")
        XCTAssertEqual(pages.value as? String, "page 1 of 3")
        let name = app.staticTexts["viewer-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5), "the viewer does not name the file:\n\(app.debugDescription)")
        XCTAssertEqual(name.label, "hotel.jpg")
        app.swipeLeft()
        let next = expectation(for: NSPredicate(format: "value == %@", "page 2 of 3"), evaluatedWith: pages)
        wait(for: [next], timeout: 10)
        let renamed = expectation(for: NSPredicate(format: "label == %@", "route-map.jpg"), evaluatedWith: name)
        wait(for: [renamed], timeout: 5)
        keep("outputs-viewer-second-picture")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
