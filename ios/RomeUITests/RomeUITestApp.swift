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
}

/// Does `action` until `worked` holds, three times at most, and answers
/// whether it did. On a busy runner about one touch in 500 does nothing: iOS
/// cancels the tap, or an edge swipe ends before iOS has the page under it
/// ready. `worked` reads something only the result has, since elements
/// of the page below or of a closed drawer also exist and pass as on screen.
/// `action` runs again when its result was only slow, so it checks what it
/// taps is still there.
@MainActor
func act(until worked: () -> Bool, timeout: TimeInterval = 10, _ action: () -> Void) -> Bool {
    for attempt in 1...3 {
        if attempt > 1 { XCTContext.runActivity(named: "Nothing happened, attempt \(attempt)") { _ in } }
        action()
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if worked() { return true }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
    }
    return false
}

extension XCUIElement {
    /// Taps it if it is on screen to tap.
    @MainActor
    func tapIfShown() {
        if exists && isHittable { tap() }
    }
}
