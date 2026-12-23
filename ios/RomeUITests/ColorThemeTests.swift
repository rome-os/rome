import XCTest

/// A theme picked in Settings recolors the chat already open under it, and
/// is kept for the next launch. The test counts the accent's pixels on
/// screenshots of the demo chat in dark, where Sky's accent is pale.
final class ColorThemeTests: XCTestCase {
    private static let ember: [Int] = [0xD8, 0x6F, 0x4C]
    private static let sky: [Int] = [0xB0, 0xDC, 0xFE]

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testAPickedThemeRecolorsTheOpenChat() throws {
        let app = launch()
        pick("Ember", in: app)
        let before = try accents(app, "ember chat")
        XCTAssertGreaterThan(before.ember, 1000, "the chat shows no Ember accent")

        pick("Sky", in: app)
        let after = try accents(app, "sky chat")
        XCTAssertGreaterThan(after.sky, before.ember / 2, "the open chat did not take Sky's accent")
        XCTAssertLessThan(after.ember, before.ember / 20, "part of the open chat kept Ember's accent")

        app.terminate()
        let again = launch()
        // The first screenshots can catch the chat still fading in, its accent dimmed.
        var kept = 0
        for _ in 0 ..< 10 where kept <= 1000 { kept = try accents(again, "sky chat, launched again").sky }
        XCTAssertGreaterThan(kept, 1000, "the next launch lost the theme")
        // Later tests on this simulator start in Ember.
        pick("Ember", in: again)
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-appearance", "dark"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        XCTAssertTrue(app.buttons["Open navigation"].firstMatch.waitForExistence(timeout: 15))
        return app
    }

    /// Picks the theme in Settings, then closes Settings and the drawer it opened from.
    @MainActor
    private func pick(_ name: String, in app: XCUIApplication) {
        let settings = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "settings")).firstMatch
        if !(settings.waitForExistence(timeout: 3) && settings.isHittable) {
            let open = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex
                .first { $0.isHittable && $0.frame.width <= 60 } ?? app.buttons["Open navigation"].firstMatch
            open.tap()
            XCTAssertTrue(settings.waitForExistence(timeout: 10), "the navigation has no settings")
            XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 10))
        }
        settings.tap()
        let theme = app.buttons["Theme"].firstMatch
        XCTAssertTrue(theme.waitForExistence(timeout: 10), "Settings has no Theme row")
        theme.tap()
        let option = app.buttons[name].firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 10), "the menu has no \(name)")
        option.tap()
        wait(for: [expectation(for: NSPredicate(format: "value == %@", name), evaluatedWith: theme)], timeout: 10)
        keep(app.screenshot(), "settings in \(name)")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(theme.waitForNonExistence(timeout: 10), "Settings did not close")
        // The drawer stays open beside the page; a tap on the page closes it.
        let menu = app.buttons["Open navigation"].firstMatch
        let deadline = Date().addingTimeInterval(20)
        while menu.frame.minX > 100, Date() < deadline {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
            Thread.sleep(forTimeInterval: 1.5)
        }
        XCTAssertLessThan(menu.frame.minX, 100, "the drawer did not close")
    }

    /// How many pixels on screen have each theme's accent.
    @MainActor
    private func accents(_ app: XCUIApplication, _ name: String) throws -> (ember: Int, sky: Int) {
        // The sheet has gone and the chat has settled.
        Thread.sleep(forTimeInterval: 1)
        let screenshot = app.screenshot()
        keep(screenshot, name)
        let image = try XCTUnwrap(screenshot.image.cgImage, "the screenshot has no pixels")
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try pixels.withUnsafeMutableBytes { buffer in
            let context = try XCTUnwrap(CGContext(
                data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ))
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        func count(_ color: [Int]) -> Int {
            stride(from: 0, to: pixels.count, by: 4).count { at in
                (0 ..< 3).allSatisfy { abs(Int(pixels[at + $0]) - color[$0]) <= 8 }
            }
        }
        return (count(Self.ember), count(Self.sky))
    }

    @MainActor
    private func keep(_ screenshot: XCUIScreenshot, _ name: String) {
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
