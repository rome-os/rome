import XCTest

extension XCUIApplication {
    /// The Debug app as every UI test launches it. It leaves out the chat
    /// header's blur, whose paused animators keep XCUITest from finding the app
    /// idle, so each tap would first wait 60 s for an idle that never comes.
    @MainActor
    static func forUITests() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-RomeUITestsNoHeaderBlur", "YES"]
        return app
    }

    /// Whether `element` can be tapped now. `isHittable` alone fails the test
    /// instead of answering false for an element outside the window, as the
    /// page's buttons are while the page slides.
    @MainActor
    func canTap(_ element: XCUIElement) -> Bool {
        guard element.exists else { return false }
        let frame = element.frame
        return !frame.isEmpty && windows.firstMatch.frame.contains(CGPoint(x: frame.midX, y: frame.midY)) && element.isHittable
    }

    /// Waits until `element` can be tapped, and answers whether it can.
    @MainActor
    func waitToTap(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if canTap(element) { return true }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
        return false
    }
}
