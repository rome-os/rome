import XCTest

/// A single-select list keeps every row's text in one column: the picked
/// row's check sits in a column all rows keep, never in front of its text
/// alone. A menu row hands XCUITest only its frame, so the test reads where
/// each name starts off a screenshot of the open menu, which it keeps.
final class SingleSelectTests: XCTestCase {
    private let voices = ["Iris", "Grace", "Nina", "Adrian", "Daniel", "Reid"]

    override func setUp() {
        continueAfterFailure = false
    }

    /// The demo picks Grace, so a row that is not picked sits above and below
    /// it. Then Daniel is picked from the menu.
    @MainActor
    func testConversationVoiceRowsLineUp() throws {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "voice"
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
        let menu = app.buttons["conversation-voice"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10), "Settings has no conversation voice")
        let picked = expectation(for: NSPredicate(format: "value == %@", "Grace"), evaluatedWith: menu)
        wait(for: [picked], timeout: 10)
        if !menu.isHittable { app.swipeUp() }
        menu.tap()

        let rows = voices.map { voice in
            app.collectionViews.cells.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", voice)).firstMatch
        }
        for (voice, row) in zip(voices, rows) {
            XCTAssertTrue(row.waitForExistence(timeout: 10), "the menu has no \(voice)")
        }
        // The menu has finished opening.
        Thread.sleep(forTimeInterval: 1)

        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "conversation voice menu"
        attachment.lifetime = .keepAlways
        add(attachment)

        // The app draws no mark of its own: a row with an image the others
        // lack puts it in front of its name alone. Older systems keep a
        // column for any image and hide that, so it is checked here too.
        let images = Set(rows.map(\.identifier))
        XCTAssertEqual(images.count, 1, "the rows differ in their images: \(zip(voices, rows).map { "\($0) \"\($1.identifier)\"" })")

        // Where each name starts. The system's check sits left of the names,
        // so on the picked row only ink from the others' start on counts.
        let ink = try XCTUnwrap(Ink(screenshot.image), "the screenshot has no pixels")
        // Inset, so the page under the menu's rounded corners stays out.
        let frames = rows.map { $0.frame.insetBy(dx: 12, dy: 0) }
        let others = zip(rows, frames).filter { !$0.0.isSelected }.compactMap { ink.leftmost(in: $0.1) }
        XCTAssertEqual(others.count, voices.count - 1, "one row is picked, and every other row has a name")
        let column = try XCTUnwrap(others.min())
        let starts = zip(voices, zip(rows, frames)).map { voice, pair in
            (voice, ink.leftmost(in: pair.0.isSelected ? pair.1.divided(atDistance: column - 2 - pair.1.minX, from: .minXEdge).remainder : pair.1))
        }
        let report = starts.map { "\($0.0) \($0.1.map { String(format: "%.1f", $0) } ?? "-")" }.joined(separator: ", ")
        for (voice, start) in starts {
            let start = try XCTUnwrap(start, "no name found in the \(voice) row")
            // Letters differ by a point or two where their ink starts; a check
            // in front of one name moves it by more than 20.
            XCTAssertLessThanOrEqual(abs(start - column), 4, "the names start at different x: \(report)")
        }

        // A row picks its voice.
        rows[4].tap()
        let moved = expectation(for: NSPredicate(format: "value == %@", voices[4]), evaluatedWith: menu)
        wait(for: [moved], timeout: 10)
    }
}

/// Where a screenshot's dark text starts. The names are near black; the
/// descriptions are gray, so they stay out.
private struct Ink {
    let pixels: [UInt8]
    let width: Int
    let height: Int
    /// Pixels per point.
    let scale: CGFloat

    init?(_ image: UIImage) {
        guard let cgImage = image.cgImage else { return nil }
        let width = cgImage.width, height = cgImage.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        self.pixels = pixels
        self.width = width
        self.height = height
        scale = CGFloat(width) / image.size.width
    }

    /// The leftmost dark pixel in `frame`, in points; nil when there is none.
    func leftmost(in frame: CGRect) -> CGFloat? {
        let minX = max(0, Int(frame.minX * scale)), maxX = min(width, Int(frame.maxX * scale))
        let minY = max(0, Int(frame.minY * scale)), maxY = min(height, Int(frame.maxY * scale))
        guard minX < maxX, minY < maxY else { return nil }
        for x in minX ..< maxX {
            for y in minY ..< maxY {
                let i = (y * width + x) * 4
                let luminance = 0.299 * Double(pixels[i]) + 0.587 * Double(pixels[i + 1]) + 0.114 * Double(pixels[i + 2])
                if luminance < 100 { return CGFloat(x) / scale }
            }
        }
        return nil
    }
}
