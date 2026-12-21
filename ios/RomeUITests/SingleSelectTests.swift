import XCTest

/// A single-select list keeps every row's text in one column: the picked
/// row's check sits in a column all rows keep, never in front of its text
/// alone. The test reads where each name starts off a screenshot of the
/// list, which it keeps.
final class SingleSelectTests: XCTestCase {
    private let voices = ["Iris", "Grace", "Nina", "Adrian", "Daniel", "Reid"]

    override func setUp() {
        continueAfterFailure = false
    }

    /// The demo picks Grace, so a row that is not picked sits above and below
    /// it. Then Daniel is picked from the list on the Voice page.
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
        let voiceRow = app.buttons["settings-voice"]
        XCTAssertTrue(voiceRow.waitForExistence(timeout: 10), "Settings has no Voice row")
        let summary = expectation(for: NSPredicate(format: "value BEGINSWITH %@", "Grace"), evaluatedWith: voiceRow)
        wait(for: [summary], timeout: 10)
        if !voiceRow.isHittable { app.swipeUp() }
        voiceRow.tap()

        let options = app.buttons.matching(identifier: "conversation-voice-option")
        let grace = options.matching(NSPredicate(format: "label BEGINSWITH %@", "Grace")).firstMatch
        XCTAssertTrue(grace.waitForExistence(timeout: 10))
        XCTAssertTrue(grace.wait(for: \.isSelected, toEqual: true, timeout: 10))
        // The push has finished.
        Thread.sleep(forTimeInterval: 1)

        // Read every frame and selection from the same accessibility tree.
        let snapshot = try app.snapshot()
        let buttons = voiceRows(in: snapshot)
        let rows = try voices.map { voice in
            try XCTUnwrap(buttons.first { $0.label.hasPrefix(voice) }, "the Voice page has no \(voice)")
        }
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "conversation voice list"
        attachment.lifetime = .keepAlways
        add(attachment)

        // Where each name starts: the row's button spans the card, so the
        // sample button at its start stays out; the check sits at its far end.
        let ink = try XCTUnwrap(Ink(screenshot.image), "the screenshot has no pixels")
        let starts = zip(voices, rows).map { voice, row in
            (voice, ink.leftmost(in: row.frame.divided(atDistance: 56, from: .minXEdge).remainder))
        }
        let report = starts.map { "\($0.0) \($0.1.map { String(format: "%.1f", $0) } ?? "-")" }.joined(separator: ", ")
        let column = try XCTUnwrap(starts.compactMap(\.1).min(), "no name found: \(report)")
        for (voice, start) in starts {
            let start = try XCTUnwrap(start, "no name found in the \(voice) row")
            // Letters differ by a point or two where their ink starts; a check
            // in front of one name moves it by more than 20.
            XCTAssertLessThanOrEqual(abs(start - column), 4, "the names start at different x: \(report)")
        }
        XCTAssertEqual(rows.filter(\.isSelected).count, 1, "more than one voice is picked")

        // A row picks its voice.
        let daniel = options.matching(NSPredicate(format: "label BEGINSWITH %@", "Daniel")).firstMatch
        XCTAssertTrue(daniel.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(daniel.isHittable)
        daniel.tap()
        XCTAssertTrue(daniel.wait(for: \.isSelected, toEqual: true, timeout: 10))
    }

    @MainActor
    private func voiceRows(in node: XCUIElementSnapshot) -> [XCUIElementSnapshot] {
        if node.elementType == .button && node.identifier == "conversation-voice-option" { return [node] }
        return node.children.flatMap { voiceRows(in: $0) }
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
