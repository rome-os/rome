#if SELF_TEST_BUILD
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import CryptoKit
import Darwin
import Darwin.libproc
import Darwin.sys.proc_info
import Foundation
import os
import ScreenCaptureKit
import Security

final class SelfTest {
    private var assertions = 0
    private static let verifiedRemoteSigning = TrustedRemoteOverlay.SigningIdentity(
        teamID: "PU9BNSBJW7", identifier: "com.netease.uuremote.server", flags: SecCodeSignatureFlags.runtime.rawValue
    )

    static func run() throws {
        let test = SelfTest()
        try test.identity()
        try test.blockedApps()
        try test.protectedBindingLayers()
        try test.authenticationPromptRefusal()
        try test.windows()
        try test.windowFocus()
        try test.transientWindowChecks()
        try test.popupSurfaces()
        try test.scrollViewports()
        try test.scrollViewportsWithLayoutWrappers()
        try test.nestedScrollViewports()
        try test.scrollHitFailures()
        try test.scrollAttributeFailures()
        try test.sheetScrollViewports()
        try test.deviceSessionLimit()
        try test.actObservationDeadline()
        try test.windowRequestDeadline()
        try test.bindings()
        try test.dockIdentity()
        try test.pointerMotion()
        try test.pointerCurves()
        try test.pointerKinematics()
        try test.pointerApproach()
        try test.pointerFeedback()
        try test.accessibilityPointerFrames()
        try test.accessibilityDispatch()
        try test.performScrollByPage()
        try test.pointerDrag()
        try test.pointerPulseBursts()
        try test.pointerTarget()
        try MainActor.assumeIsolated {
            try test.pointerAppearance()
            try test.pointerTimerLifetime()
            try test.noStatusItem()
        }
        try test.input()
        try test.skyLightInput()
        try MainActor.assumeIsolated { try test.backWindowClick() }
        try test.notificationBannerOcclusion()
        try test.dockInput()
        try test.activationPolicy()
        try test.permissionSetup()
        try test.locales()
        try test.frames()
        try test.admission()
        try test.transport()
        print("{\"ok\":true,\"assertions\":\(test.assertions)}")
    }

    private func expect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw Failure("self-test: \(message)") }
        assertions += 1
    }

    private func rejects(_ code: String, _ body: () throws -> Void) throws {
        do { try body() }
        catch let failure as Failure {
            try expect(failure.code == code, "expected \(code), received \(failure.code)")
            return
        }
        throw Failure("self-test: expected \(code)")
    }

    private func identity() throws {
        let me = try ProcessIdentity.read(getpid())
        try expect(me.pid == getpid() && me.uid == getuid(), "kernel pid and uid")
        try expect(me.executable.hasPrefix("/") && me.seconds > 0 && me.microseconds < 1_000_000, "kernel path and birth time")
        try me.verify()
        try rejects("process_identity_unavailable") { _ = try ProcessIdentity.read(-1) }
        try rejects("process_identity_unavailable") { _ = try ProcessIdentity.read(Int32.max) }
        for fake in [
            ProcessIdentity(pid: me.pid, uid: me.uid, seconds: me.seconds + 1,
                            microseconds: me.microseconds, executable: me.executable, generation: me.generation),
            ProcessIdentity(pid: me.pid, uid: me.uid, seconds: me.seconds,
                            microseconds: me.microseconds + 1, executable: me.executable, generation: me.generation),
            ProcessIdentity(pid: me.pid, uid: me.uid + 1, seconds: me.seconds,
                            microseconds: me.microseconds, executable: me.executable, generation: me.generation),
            ProcessIdentity(pid: me.pid, uid: me.uid, seconds: me.seconds,
                            microseconds: me.microseconds, executable: "/unknown", generation: me.generation),
        ] {
            try rejects("process_identity_changed") { try fake.verify() }
        }
    }

    private func protectedBindingLayers() throws {
        let frame = CGRect(x: 50, y: 50, width: 420, height: 250)
        func candidates(_ layer: Int32, pid: pid_t, bundle: String) throws -> WindowRow {
            var row = stackRow(168, pid, frame, layer: layer)
            row[kCGWindowIsOnscreen as String] = true
            return try Windows.bindingRows([row], for: 168, bundleID: { _ in bundle }).target
        }
        try rejects("app_blocked") { _ = try candidates(8, pid: 123, bundle: "com.apple.keychainaccess") }
        try rejects("app_blocked") { _ = try candidates(3, pid: getpid(), bundle: bundleIdentifier) }
        try rejects("app_blocked") { _ = try candidates(0, pid: 123, bundle: "com.apple.keychainaccess") }
        try rejects("window_unavailable") { _ = try candidates(8, pid: 123, bundle: "com.apple.TextEdit") }
        try expect(try candidates(0, pid: 123, bundle: "com.apple.TextEdit").id == 168, "standard window stays eligible")
    }

    private func authenticationPromptRefusal() throws {
        let saver = CGWindowLevelForKey(.screenSaverWindow)
        let prompt = stackRow(199, 201, CGRect(x: 100, y: 60, width: 450, height: 200), layer: saver, owner: "coreautha")
        let binary = "/System/Library/Frameworks/LocalAuthentication.framework/Versions/A/Support/coreautha.bundle/Contents/MacOS/coreautha"
        func refusal(_ rows: [[String: Any]], active: Bool = true, path: String = binary) -> String? {
            DesktopAccess.consoleFailure(rows, sessionAvailable: active, isWindowServer: { _ in false },
                                         executablePath: { $0 == 201 ? path : nil }, trustedOverlay: { _ in false })?.code
        }
        try expect(refusal([prompt]) == "security_prompt_active", "a macOS password prompt blocks input on an active console")
        try expect(refusal([prompt], path: binary.replacingOccurrences(of: "/Versions/A/", with: "/")) == "security_prompt_active",
                   "the unversioned system coreautha executable owns the same prompt")
        let securityAgent = "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent"
        try expect(refusal([prompt], path: securityAgent) == "security_prompt_active",
                   "SecurityAgent owns the same authentication prompt")
        try expect(refusal([prompt], active: false) == "console_unavailable", "a locked desktop takes precedence")
        let shield = stackRow(200, 203, CGRect(x: 0, y: 0, width: 1024, height: 768), layer: CGShieldingWindowLevel())
        for rows in [[prompt, shield], [shield, prompt]] {
            try expect(refusal(rows) == "console_unavailable", "another shield keeps the console unavailable")
        }
        try expect(refusal([prompt], path: "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow")
                   == "console_unavailable", "the window owner name alone cannot identify an authentication prompt")
    }

    private func windows() throws {
        let first = WindowRow(id: 1, pid: 42, bounds: CGRect(x: 120, y: 80, width: 400, height: 300))
        let metadata = Windows.metadata(first, appName: "App", bundleId: "com.example.app", bundleName: "App", title: "Window")
        let frame = try Wire.frame(metadata)
        let record = try JSONSerialization.jsonObject(with: frame.dropFirst(8)) as? [String: Any]
        try expect(record?["bounds"] as? [Double] == [120.0, 80.0, 400.0, 300.0], "wire bounds use the origin and size")

        let badgeBounds = CGRect(x: 126, y: 86, width: 66, height: 20)
        let badge = WindowRow(id: 6, pid: first.pid, bounds: badgeBounds)
        let uncaptured = WindowRow(id: 10, pid: first.pid, bounds: first.bounds.offsetBy(dx: 500, dy: 0))
        let dialogBounds = CGRect(x: uncaptured.bounds.minX + 6, y: uncaptured.bounds.minY + 6, width: 80, height: 24)
        let dialog = WindowRow(id: 7, pid: uncaptured.pid, bounds: dialogBounds)
        let belowStrip = WindowRow(id: 8, pid: first.pid, bounds: badgeBounds.offsetBy(dx: 0, dy: 20))
        let otherApp = WindowRow(id: 9, pid: first.pid + 1, bounds: badgeBounds)
        let capturedWindows: Set<CGWindowID> = [first.id]
        try expect(isCaptureBadge(badge, among: [badge, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "the badge in front of a captured window is omitted from the window list")
        try expect(!isCaptureBadge(badge, among: [badge, first], capturedWindows: [], subrole: kAXDialogSubrole),
                   "badge geometry alone does not hide a window without an active capture")
        try expect(!isCaptureBadge(dialog, among: [dialog, first, uncaptured], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a small dialog inside the title bar of an uncaptured window stays eligible")
        try expect(!isCaptureBadge(badge, among: [badge, first], capturedWindows: capturedWindows, subrole: nil),
                   "a small window with an unknown AX subrole stays eligible")
        try expect(!isCaptureBadge(otherApp, among: [otherApp, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "an overlapping window from another app stays eligible")
        try expect(!isCaptureBadge(badge, among: [first, badge], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a dialog behind the captured window stays eligible")
        try expect(!isCaptureBadge(belowStrip, among: [belowStrip, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a small dialog extending into the document stays eligible")
        try expect(!isCaptureBadge(badge, among: [badge, first], capturedWindows: capturedWindows, subrole: kAXStandardWindowSubrole),
                   "a small standard window stays eligible even on the title bar")
        let wide = WindowRow(id: 11, pid: first.pid, bounds: CGRect(x: 126, y: 86, width: 101, height: 20))
        try expect(!isCaptureBadge(wide, among: [wide, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a dialog wider than the badge limit stays eligible")
        let tall = WindowRow(id: 12, pid: first.pid, bounds: CGRect(x: 126, y: 86, width: 66, height: 33))
        try expect(!isCaptureBadge(tall, among: [tall, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a dialog taller than the badge limit stays eligible")
        let smallCaptured = WindowRow(id: 13, pid: first.pid, bounds: CGRect(x: 0, y: 0, width: 90, height: 30))
        let sameSize = WindowRow(id: 14, pid: first.pid, bounds: smallCaptured.bounds)
        try expect(!isCaptureBadge(sameSize, among: [sameSize, smallCaptured], capturedWindows: [smallCaptured.id],
                                   subrole: kAXDialogSubrole),
                   "a dialog as large as the captured window stays eligible")
        let overhang = WindowRow(id: 15, pid: first.pid, bounds: CGRect(x: first.bounds.maxX - 30, y: 86, width: 66, height: 20))
        try expect(!isCaptureBadge(overhang, among: [overhang, first], capturedWindows: capturedWindows, subrole: kAXDialogSubrole),
                   "a dialog sticking out of the captured window's side stays eligible")

        let second = WindowRow(id: 2, pid: 42, bounds: first.bounds.offsetBy(dx: 300, dy: 0))
        let ghost = WindowRow(id: 3, pid: 42, bounds: first.bounds.offsetBy(dx: 700, dy: 0))
        let differentPID = WindowRow(id: 4, pid: 43, bounds: first.bounds)
        let roots = [WindowRoot(bounds: first.bounds), WindowRoot(bounds: second.bounds)]
        let rows = [first, second, ghost, differentPID]
        try expect(uniqueRoot(first, rows: rows, roots: roots) == 0, "first same-PID window")
        try expect(uniqueRoot(second, rows: rows, roots: roots) == 1, "second same-PID window")
        try expect(uniqueRoot(ghost, rows: rows, roots: roots) == nil, "ghost has no AX root")
        let coincidentRoots = [WindowRoot(bounds: first.bounds), WindowRoot(bounds: first.bounds)]
        try expect(uniqueRoot(first, rows: rows, roots: coincidentRoots) == nil, "ambiguous AX roots")
        try expect(uniqueRoot(first, rows: rows + [WindowRow(id: 5, pid: 42, bounds: first.bounds)], roots: roots) == nil,
                   "ambiguous CG rows")
        let offscreen = WindowRow(id: 5, pid: 42, bounds: first.bounds, visible: false)
        try expect(uniqueRoot(first, rows: rows + [offscreen], roots: roots) == 0, "offscreen CG rows cannot make a match ambiguous")
        try expect(uniqueRoot(offscreen, rows: [offscreen], roots: roots) == nil, "offscreen window is ineligible")
        try expect(uniqueRoot(first, rows: [second], roots: roots) == nil, "closed CG window fails revalidation")
        try expect(uniqueRoot(first, rows: rows, roots: [roots[1]]) == nil, "closed AX root is unavailable")
        let popup = WindowRow(id: 6, pid: first.pid, bounds: first.bounds)
        let stack = [popup, offscreen, differentPID, first]
        try expect(uniqueRoot(popup, rows: stack, roots: coincidentRoots, focused: 1) == 1,
                   "frontmost coincident CG window pairs with the focused AX root")
        try expect(uniqueRoot(first, rows: stack, roots: coincidentRoots, focused: 1) == 0,
                   "the remaining coincident CG window pairs with the remaining AX root")
        try expect(uniqueRoot(first, rows: stack, roots: coincidentRoots) == nil,
                   "coincident CG and AX windows need evidence beyond array order")
        try expect(uniqueRoot(popup, rows: stack, roots: roots, focused: 0) == nil,
                   "focus cannot pair coincident windows if CG and AX counts disagree")
        try expect(uniqueRoot(first, rows: stack, roots: roots, pinned: [first.id: 0]) == 0,
                   "a bound window stays discoverable when a coincident CG window has no AX root")
        try expect(uniqueRoot(popup, rows: stack, roots: roots, pinned: [first.id: 0], focused: 0) == nil,
                   "an unpaired popup cannot take the existing window's root")
        try expect(uniqueRoot(popup, rows: stack, roots: coincidentRoots, pinned: [first.id: 0]) == 1,
                   "a pinned match resolves its peer even when the application is in the background")
        var named = first
        named.title = "Document"
        let namedRoots = [WindowRoot(bounds: first.bounds, title: "Document"), coincidentRoots[1]]
        try expect(uniqueRoot(named, rows: [popup, named], roots: namedRoots) == 0, "unique titles pair coincident windows")
        try expect(uniqueRoot(popup, rows: [popup, named], roots: namedRoots) == 1, "a unique title resolves the unnamed peer")
        try expect(uniqueRoot(popup, rows: [popup, named], roots: [namedRoots[0], namedRoots[0]]) == nil,
                   "duplicate AX titles do not identify a window")
        var namedPeer = popup
        namedPeer.title = "Another document"
        let chromeRoots = [WindowRoot(bounds: first.bounds, title: "Another document - Google Chrome"),
                           WindowRoot(bounds: first.bounds, title: "Document - Google Chrome - Test profile")]
        let coincidentChrome = [named, namedPeer]
        try expect(uniqueRoot(named, rows: coincidentChrome, roots: chromeRoots, chromeTitles: true) == 1,
                   "Chrome pairs an AX title with its profile suffix independently of window order")
        try expect(uniqueRoot(namedPeer, rows: coincidentChrome, roots: chromeRoots, chromeTitles: true) == 0,
                   "Chrome pairs a titled window without a profile suffix")
        try expect(uniqueRoot(named, rows: coincidentChrome, roots: chromeRoots) == nil,
                   "Chrome title decorations are not interpreted in other applications")
        let incompleteChrome = [WindowRoot(bounds: first.bounds, title: "Unrelated"), chromeRoots[1]]
        try expect(uniqueRoot(named, rows: coincidentChrome, roots: incompleteChrome, chromeTitles: true) == nil,
                   "a partial decorated title match cannot select a window")
        namedPeer.title = "Document - Google Chrome - Test profile"
        let ambiguousChrome = [WindowRoot(bounds: first.bounds, title: "Document - Google Chrome"),
                               WindowRoot(bounds: first.bounds, title: namedPeer.title)]
        try expect(uniqueRoot(namedPeer, rows: [named, namedPeer], roots: ambiguousChrome, chromeTitles: true) == nil,
                   "an exact title cannot take a Chrome root with a conflicting decorated match")
        try expect(pinnedWindow(first, rows: stack, rootBounds: first.bounds)?.id == first.id,
                   "an existing binding survives a coincident popup")
        try expect(pinnedWindow(first, rows: [popup], rootBounds: first.bounds) == nil, "closing the original CG window revokes it")
        try expect(pinnedWindow(first, rows: [first], rootBounds: second.bounds) == nil, "divergent AX geometry revokes the binding")
        try expect(pinnedWindow(first, rows: [first, first], rootBounds: first.bounds) == nil, "duplicate CG IDs revoke the binding")
        try expect(pinnedWindow(first, rows: [WindowRow(id: first.id, pid: differentPID.pid, bounds: first.bounds)],
                                rootBounds: first.bounds) == nil, "CG owner changes revoke the binding")
        try expect(pinnedWindow(first, rows: [WindowRow(id: first.id, pid: first.pid, bounds: first.bounds, visible: false)],
                                rootBounds: first.bounds) == nil, "offscreen CG windows revoke the binding")
        let refs = [7: 1]
        try expect(try observedElement(7, in: refs, expires: 15, at: 14, belongs: { $0 == 1 }) == 1, "an observation can use a current subtree")
        try rejects("element_unavailable") { _ = try observedElement(7, in: refs, expires: 15, at: 15, belongs: { _ in true }) }
        try rejects("element_unavailable") { _ = try observedElement(8, in: refs, expires: 15, at: 14, belongs: { _ in true }) }
        let currentOwner = [1: "other-window"]
        try rejects("element_unavailable") {
            _ = try observedElement(7, in: refs, expires: 15, at: 14) { currentOwner[$0] == "bound-window" }
        }
        let longText = String(repeating: "中文Rome\n\t🚀", count: 40)
        let preview = observedTextValue(longText, expanded: false)
        try expect(preview.truncated && preview.value.unicodeScalars.count == 160, "the observation marks a shortened text preview")
        let expanded = observedTextValue(longText, expanded: true)
        try expect(!expanded.truncated && expanded.value.utf8.elementsEqual(longText.utf8),
                   "a scoped observation preserves long text and Unicode code units")
        let leading = String(repeating: "a", count: 16_383)
        let bounded = observedTextValue(leading + "🚀end", expanded: true)
        try expect(bounded.truncated && bounded.value == leading, "the byte cap stops at a scalar boundary")
        let maximum = observedTextValue(leading + "a", expanded: true)
        try expect(!maximum.truncated && maximum.value.utf8.count == 16_384, "the exact byte limit is not truncated")
        try rejects("accessibility_permission_required") {
            try DesktopAccess.require(trusted: false, console: nil)
        }
        try rejects("console_unavailable") { try DesktopAccess.require(trusted: true, console: Failure("console_unavailable")) }
        let layer = kCGWindowLayer as String
        let pid = kCGWindowOwnerPID as String
        let saver = CGWindowLevelForKey(.screenSaverWindow)
        let cursor = [layer: CGWindowLevelForKey(.cursorWindow), pid: 12,
                      kCGWindowOwnerName as String: "Window Server"] as [String: Any]
        let paths: [pid_t: String] = [
            13: "/Applications/Overlay.app/Contents/MacOS/Overlay",
            14: "/System/Library/CoreServices/ScreenSaverEngine.app/Contents/MacOS/ScreenSaverEngine",
            15: "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow",
            16: "/usr/libexec/PrivacySurface",
        ]
        func available(_ rows: [[String: Any]], trust: ([String: Any]) -> Bool = { _ in false }) -> Bool {
            DesktopAccess.consoleFailure(rows, sessionAvailable: true, isWindowServer: { $0 == 12 },
                                         executablePath: { paths[$0] }, trustedOverlay: trust) == nil
        }
        try expect(available([[layer: 0], cursor]), "authenticated system cursor leaves the console available")
        var impostor = cursor
        impostor[pid] = 13
        try expect(!available([impostor]), "a third-party window at the cursor level requires an authenticated overlay")
        try expect(available([[layer: saver + 100, pid: 13]]), "an ordinary high overlay leaves the console available")
        try expect(!available([[layer: saver, pid: 14]]), "the screen saver makes the console unavailable")
        try expect(!available([[layer: saver, pid: 15]]), "the system login window makes the console unavailable")
        try expect(!available([[layer: saver, pid: 16]]), "a protected system executable can own a private surface")
        try expect(!available([[layer: saver, pid: 17]]), "an unverifiable high-layer owner fails closed")
        try expect(!available([[layer: CGShieldingWindowLevel(), pid: 13]]), "an untrusted shield level window blocks the console")
        let maximumLayer = CGWindowLevelForKey(.maximumWindow)
        let sharing = kCGWindowSharingState as String
        let privateOverlay = [layer: maximumLayer, pid: 13, sharing: 0]
        let publicOverlay = [layer: maximumLayer, pid: 13, sharing: 1]
        func allowOverlay(_ row: [String: Any]) -> Bool {
            TrustedRemoteOverlay.matches(row) { $0 == 13 ? Self.verifiedRemoteSigning : nil }
        }
        try expect(available([privateOverlay], trust: allowOverlay),
                   "a verified private remote overlay at the maximum level leaves the console available")
        try expect(!available([privateOverlay]), "an unverified private maximum-layer overlay blocks the console")
        try expect(!available([publicOverlay], trust: allowOverlay) &&
                   !available([[layer: maximumLayer, pid: 13]], trust: allowOverlay),
                   "the allowlist requires explicit disabled window sharing")
        try expect(!TrustedRemoteOverlay.matches([layer: saver - 1, pid: 13, sharing: 0]) { _ in Self.verifiedRemoteSigning },
                   "the allowlist excludes ordinary UI from the verified process")
        for signing in [
            TrustedRemoteOverlay.SigningIdentity(teamID: "EXAMPLE123", identifier: Self.verifiedRemoteSigning.identifier,
                                                flags: Self.verifiedRemoteSigning.flags),
            TrustedRemoteOverlay.SigningIdentity(teamID: Self.verifiedRemoteSigning.teamID, identifier: "com.example.remote",
                                                flags: Self.verifiedRemoteSigning.flags),
            TrustedRemoteOverlay.SigningIdentity(teamID: Self.verifiedRemoteSigning.teamID,
                                                identifier: Self.verifiedRemoteSigning.identifier, flags: 0),
        ] {
            try expect(!available([privateOverlay]) { row in TrustedRemoteOverlay.matches(row) { _ in signing } },
                       "a mismatched team, signing ID or runtime flag cannot exempt a shield-level window")
        }
        try expect(!available([[layer: maximumLayer, pid: 15]]) && !available([[layer: maximumLayer, pid: 17]]),
                   "system shields and unverifiable owners still lock the console at the maximum level")
        try expect(DesktopAccess.consoleFailure(nil, sessionAvailable: true)?.code == "console_unavailable", "missing window list fails closed")
        let access = DesktopAccess()
        try access.recording(granted: false, required: false)
        try rejects("screen_recording_permission_required") { try access.recording(granted: false, required: true) }
        try access.recording(granted: true, required: true)
        try rejects("screen_recording_permission_required") { try access.recording(granted: false, required: false) }
    }

    private func actObservationDeadline() throws {
        // The host gives the act 44.5 seconds. Another host holds the worker for the first 40.
        let deadline = 44.5
        for screenshot in [false, true] {
            var time = 40.0
            var samples = 0
            let settled = waitForWindow(beforeObservationBy: deadline, screenshot: screenshot, now: { time },
                                        sleep: { time += $0 }) { _ -> Int in
                samples += 1
                return samples
            }
            time += screenshot ? 3.2 : 0.8
            try expect(!settled && time <= deadline,
                       "a moving window leaves time for the trailing observation (screenshot: \(screenshot), reply at \(time))")
        }
    }

    private func windowRequestDeadline() throws {
        var submissions = 0
        var capture: (() throws -> Void)?
        let windows = Windows(worker: DispatchQueue(label: "deadline-test"), access: DesktopAccess(), live: {
            try capture?()
            throw Failure("unexpected window access")
        }, pointer: PointerRecorder())
        capture = {
            Thread.sleep(forTimeInterval: 0.03)
            let _: Int = try windows.captureCall(check: {}) { _ in submissions += 1 }
        }
        defer { capture = nil }
        let request = try Wire.request(JSONSerialization.data(withJSONObject: [
            "v": 1, "id": "expired", "method": "windows", "budgetMs": 10,
        ]))
        try rejects("request_timeout") { _ = try windows.response(to: request) }
        try expect(submissions == 0, "an expired budget refuses a capture before submitting it")
        capture = {
            let _: Int = try windows.captureCall(check: {}) { _ in submissions += 1 }
        }
        let start = ProcessInfo.processInfo.systemUptime
        let started = try Wire.request(JSONSerialization.data(withJSONObject: [
            "v": 1, "id": "started", "method": "windows", "budgetMs": 100,
        ]))
        try rejects("request_timeout") { _ = try windows.response(to: started) }
        try expect(submissions == 1 && ProcessInfo.processInfo.systemUptime - start < 2,
                   "a started capture stops at the shared budget before its own three-second timeout")
    }

    private func windowFocus() throws {
        let bound = AXUIElementCreateApplication(42)
        let sibling = AXUIElementCreateApplication(43)
        try Windows.verifyKeyboardTarget(bound, focused: AXUIElementCreateApplication(42)) {
            throw Failure("self-test: the focused target needs no recovery")
        }
        try Windows.verifyKeyboardTarget(bound, focused: sibling) { bound }
        try rejects("window_focus_unavailable") {
            try Windows.verifyKeyboardTarget(bound, focused: sibling) { sibling }
        }
        try rejects("window_focus_unavailable") { try Windows.verifyKeyboardTarget(bound, focused: nil) }
    }

    private func transientWindowChecks() throws {
        let windows = WindowBindings<WindowRow>(pointer: PointerRecorder())
        let row = WindowRow(id: 46, pid: 42, bounds: CGRect(x: 25, y: 60, width: 570, height: 590))
        let id = try windows.bind(window: row.id, context: row, makeCapture: { TestCapture(starts: true, onEnd: $0) },
                                  onEnd: { _ in }, check: {})
        let binding = try windows.current(id)
        var time = 0.0
        var descriptions: [[String: Any]]? = [stackRow(row.id, row.pid, row.bounds)]
        func validate<T>(_ read: () throws -> T) throws -> T {
            try windows.validate(binding, windowGone: { Windows.windowGone(row, descriptions: descriptions) },
                                 now: { time }, sleep: { time += $0 }, read: read)
        }
        let menu = WindowRow(id: 80, pid: row.pid, bounds: CGRect(x: 100, y: 0, width: 240, height: 450), layer: 8)
        let foreign = WindowRow(id: 90, pid: 43, bounds: row.bounds)
        var presses = 0
        _ = try Windows.dispatchAccessibilityAction("perform", binding: id, window: row,
                                                    pointer: windows.pointer, elementBounds: nil, live: {}, revalidate: { row }) {
            presses += 1
            return .success
        }
        let quiet = waitForWindow(now: { time }, sleep: { time += $0 }, sample: { _ in presses })
        var reads = 0
        let scope = try validate {
            reads += 1
            let rows = reads == 1 ? [menu, foreign] : [menu, foreign, row]
            let axBounds: CGRect? = reads == 2 ? nil : row.bounds
            guard let axBounds, pinnedWindow(binding.context, rows: rows, rootBounds: axBounds) != nil else {
                throw Failure("window_unavailable")
            }
            return WindowSurfaces(window: row.id, menuBar: 18, candidates: [menu.id, foreign.id], main: row.id,
                                  focused: menu.id, owns: { $0 != foreign.id }, parent: { $0 == menu.id ? 18 : nil },
                                  windowOf: { _ in nil }, role: { $0 == menu.id ? "AXMenu" : "AXWindow" },
                                  modal: { _ in false }, attached: [], lists: [])
        }
        try expect(quiet && presses == 1 && reads == 3 && scope.menuBar == 18 && scope.popups == [menu.id] &&
                   scope.contains(row.id) && !scope.contains(foreign.id), "the trailing read keeps the window and its open menu")

        let target = AXUIElementCreateApplication(row.pid), sibling = AXUIElementCreateApplication(43)
        let steps = try JSONDecoder().decode([ActionStep].self, from: Data(
            #"[{"type":"key_press","key":"cmd+a"},{"type":"type_text","text":"12345678901234567"}]"#.utf8))
        var sent = [Int](), focusReads = 0, lastBatchReads = 0
        try ActionStep.run(steps) { step in
            guard case .input(let input) = step else { throw Failure("unexpected step") }
            try input.execute(window: row, locate: { $0 }, lookupKey: { _, flags in (0, flags) }, send: { _, events in
                try validate {
                    if sent.count == 1 { focusReads += 1 }
                    if sent.count == 2 { lastBatchReads += 1 }
                    let rows = focusReads == 1 ? [foreign] : [foreign, row]
                    guard pinnedWindow(binding.context, rows: rows, rootBounds: row.bounds) != nil
                    else { throw Failure("window_unavailable") }
                    try Windows.verifyKeyboardTarget(target, focused: focusReads == 2 || lastBatchReads == 1 ? sibling : target)
                }
                sent.append(events.count)
            }, release: { _ in throw Failure("unexpected pointer input") })
        }
        try expect(sent == [2, 32, 2] && focusReads == 3 && lastBatchReads == 2, "the select-all and both text batches dispatch once")
        try rejects("window_focus_unavailable") { try validate { try Windows.verifyKeyboardTarget(target, focused: sibling) } }
        try rejects("window_unavailable") { try validate { throw Failure("window_unavailable") } }
        try expect(try windows.current(id).capture.isActive, "an inconclusive window or focus check retains the same capture")
        descriptions = nil
        try rejects("window_unavailable") { try validate { throw Failure("window_unavailable") } }
        try expect(try windows.current(id).capture.isActive, "a failed WindowServer query cannot prove closure")
        try expect(Windows.windowGone(row, descriptions: [stackRow(row.id, foreign.pid, row.bounds)]),
                   "a window ID reassigned to another process ends the old binding")
        descriptions = []
        try rejects("binding_unavailable") { try validate { throw Failure("window_unavailable") } }
        try expect(windows.count == 0 && !binding.capture.isActive, "confirmed window loss releases its capture")

        let fresh = try windows.bind(window: row.id, context: row, makeCapture: { TestCapture(starts: true, onEnd: $0) },
                                     onEnd: { _ in }, check: {})
        let rebound = try windows.current(fresh)
        var attempts = 0
        try rejects("window_focus_unavailable") {
            try windows.validate(rebound, windowGone: { false }, now: { time }, sleep: { delay in
                time += delay
                (rebound.capture as? TestCapture)?.systemStop()
            }) {
                attempts += 1
                throw Failure("window_focus_unavailable")
            }
        }
        try expect(attempts > 1 && windows.count == 1 && !rebound.capture.isActive,
                   "stopping sharing during the retry delay stops only the capture, and the reads go on")
    }

    private final class EndedBindings: @unchecked Sendable {
        private let lock = NSLock()
        private var ids: [String] = []

        func record(_ id: String) { lock.withLock { ids.append(id) } }

        func drain() -> [String] {
            lock.withLock {
                defer { ids.removeAll() }
                return ids
            }
        }
    }

    // Like the real stream, a system stop reports its end once. A test thread can end a capture
    // while the worker reads `isActive`.
    private final class TestCapture: ControlCapture, @unchecked Sendable {
        private let output: ScreenControlCapture.Output
        private(set) var startCount = 0
        private(set) var stopCount = 0
        private let state = NSLock()
        private var running = false
        private var active: Bool {
            get { state.withLock { running } }
            set { state.withLock { running = newValue } }
        }
        var isActive: Bool { active }
        let starts: Bool
        let onEnd: @Sendable () -> Void
        var startError: SCStreamError.Code = .failedToStart
        /// ScreenCaptureKit confirms the start, then the delegate reports an error before the first frame.
        var failsBeforeFirstFrame = false

        init(starts: Bool, onEnd: @escaping @Sendable () -> Void) {
            self.starts = starts
            self.onEnd = onEnd
            output = ScreenControlCapture.Output(onEnd: onEnd)
        }

        func start(check: () throws -> Void) throws {
            startCount += 1
            try check()
            guard starts else {
                output.failed(NSError(domain: SCStreamErrorDomain, code: startError.rawValue))
                throw Failure("capture_failed")
            }
            guard output.didStart() else { throw Failure("capture_failed") }
            if failsBeforeFirstFrame {
                output.failed(NSError(domain: SCStreamErrorDomain, code: SCStreamError.Code.internalError.rawValue))
                throw Failure("capture_failed")
            }
            active = true
        }

        func stop() {
            stopCount += 1
            _ = output.end(.release)
            active = false
        }

        func systemStop() {
            _ = output.end(.systemStop)
            active = false
        }
    }

    private final class PointerRecorder: PointerOverlayControlling {
        struct Show: Equatable, Sendable {
            let feedback: WindowInput.PointerFeedback
            let binding: String
            let window: CGWindowID
            let pid: pid_t
            let bounds: CGRect
        }

        private let shown = OSAllocatedUnfairLock(initialState: [Show]())
        private let hidden = OSAllocatedUnfairLock(initialState: [String]())
        private let log = OSAllocatedUnfairLock(initialState: [String]())
        private let arrival: TimeInterval
        var shows: [Show] { shown.withLock { $0 } }
        var hides: [String] { hidden.withLock { $0 } }
        var events: [String] { log.withLock { $0 } }

        init(arrival: TimeInterval = 0) { self.arrival = arrival }

        func record(_ event: String) { log.withLock { $0.append(event) } }

        func approach(_ point: CGPoint, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect,
                      until limit: TimeInterval) -> TimeInterval {
            record("approach \(point)")
            return min(arrival, limit)
        }
        func show(_ feedback: WindowInput.PointerFeedback, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect) {
            record("show")
            shown.withLock { $0.append(Show(feedback: feedback, binding: binding, window: window, pid: pid, bounds: bounds)) }
        }
        func hide(binding: String) { hidden.withLock { $0.append(binding) } }
        func hideAll() { hide(binding: "all") }
    }

    private func accessibilityPointerFrames() throws {
        let window = CGRect(x: -50, y: 80, width: 100, height: 100)
        let inside = CGRect(x: -30, y: 100, width: 20, height: 10)
        func feedback(_ frame: CGRect?, action: String = "click") -> WindowInput.PointerFeedback? {
            Windows.accessibilityPointerFeedback(action: action, elementBounds: frame, windowBounds: window)
        }
        try expect(feedback(inside) == .click(CGPoint(x: -20, y: 105), .left, 1), "AX frame uses the global center")
        let clipped = CGRect(x: -80, y: 70, width: 40, height: 20)
        try expect(feedback(clipped) == .click(CGPoint(x: -45, y: 85), .left, 1), "AX frame uses the clipped center")
        let sliverWindow = CGRect(x: -100, y: 0, width: 100, height: 100)
        let sliver = CGRect(x: -1e-15, y: 10, width: 1e-15, height: 10)
        try expect(Windows.accessibilityPointerFeedback(action: "click", elementBounds: sliver, windowBounds: sliverWindow) ==
                   .click(CGPoint(x: -5e-16, y: 15), .left, 1), "AX feedback keeps a center just inside the window edge")
        try expect(feedback(nil) == nil, "a missing AX frame has no pointer feedback")
        for removed in ["press", "increment", "decrement"] {
            try expect(feedback(inside, action: removed) == nil, "the removed AX action \(removed) has no pointer feedback")
        }

        let invalid: [CGRect] = [
            .null, .zero, .infinite,
            CGRect(x: -20, y: 100, width: 0, height: 10),
            CGRect(x: -20, y: 100, width: 10, height: 0),
            CGRect(x: -20, y: 100, width: -10, height: 10),
            CGRect(x: -20, y: 100, width: 10, height: -10),
            CGRect(x: CGFloat.nan, y: 100, width: 10, height: 10),
            CGRect(x: -20, y: 100, width: 10, height: CGFloat.infinity),
        ]
        for frame in invalid {
            try expect(feedback(frame) == nil, "invalid AX element frame: \(frame)")
            try expect(Windows.accessibilityPointerFeedback(action: "click", elementBounds: inside, windowBounds: frame) == nil,
                       "invalid AX window bounds: \(frame)")
        }
        for (dx, dy): (CGFloat, CGFloat) in [(-100, 0), (100, 0), (0, -100), (0, 100)] {
            try expect(feedback(window.offsetBy(dx: dx, dy: dy)) == nil, "edge contact has no pointer feedback")
            try expect(feedback(window.offsetBy(dx: dx * 2, dy: dy * 2)) == nil, "a disjoint AX frame has no pointer feedback")
        }
    }

    private func performScrollByPage() throws {
        let window = WindowRow(id: 47, pid: 605, bounds: CGRect(x: 10, y: 200, width: 480, height: 490))
        let cases: [(String, ScrollDirection)] = [
            ("AXScrollDownByPage", .down), ("AXScrollUpByPage", .up),
            ("AXScrollLeftByPage", .left), ("AXScrollRightByPage", .right),
        ]
        for (action, expected) in cases {
            for status: AXError in [.success, .failure, .actionUnsupported] {
                var attempts = 0
                var pages: [ScrollDirection] = []
                let result = try Windows.dispatchAccessibilityAction(action, binding: "test", window: window,
                    pointer: PointerRecorder(), elementBounds: window.bounds,
                    role: kAXScrollAreaRole, scrollPage: { direction in
                        try expect(attempts == 1, "the native page action runs before the wheel fallback")
                        pages.append(direction)
                        return ["dispatched": true]
                    }, live: {}, revalidate: { window }, perform: { attempts += 1; return status })
                let expectedPages: [ScrollDirection] = status == .success ? [] : [expected]
                try expect(attempts == 1 && result["dispatched"] as? Bool == true && pages == expectedPages,
                           "only a rejected or unsupported page action needs wheel input")
            }
        }
        let errors: [(AXError, String)] = [(.cannotComplete, "action_outcome_unknown"), (.invalidUIElement, "action_rejected")]
        for (status, code) in errors {
            try rejects(code) {
                _ = try Windows.dispatchAccessibilityAction("AXScrollDownByPage", binding: "test", window: window,
                    pointer: PointerRecorder(), elementBounds: window.bounds, role: kAXScrollAreaRole,
                    scrollPage: { _ in throw Failure("unexpected_scroll") }, live: {}, revalidate: { window },
                    perform: { status })
            }
        }
        var native = 0
        _ = try Windows.dispatchAccessibilityAction("AXScrollDownByPage", binding: "test", window: window,
            pointer: PointerRecorder(), elementBounds: window.bounds, role: kAXButtonRole,
            live: {}, revalidate: { window }) { native += 1; return .success }
        try expect(native == 1, "other roles retain their native AX action")
    }

    private func accessibilityDispatch() throws {
        let window = WindowRow(id: 24, pid: 42, bounds: CGRect(x: 120, y: 80, width: 100, height: 100))
        let frame = CGRect(x: 130, y: 100, width: 20, height: 10)
        let binding = "ax-binding"
        let expected = PointerRecorder.Show(feedback: .click(CGPoint(x: 140, y: 105), .left, 1),
                                            binding: binding, window: window.id, pid: window.pid, bounds: window.bounds)

        for action in ["click", "set_value"] {
            let successPointer = PointerRecorder(arrival: 0)
            let result = try Windows.dispatchAccessibilityAction(action, binding: binding, window: window,
                                                                  pointer: successPointer, elementBounds: frame, live: {},
                                                                  revalidate: {
                successPointer.record("revalidate")
                return window
            }) {
                successPointer.record("perform")
                return .success
            }
            try expect(result["binding"] as? String == binding && result["dispatched"] as? Bool == true,
                       "\(action) returns the dispatch result")
            try expect(successPointer.shows == [expected], "\(action) shows one click at the pre-action center")
            let approach = "approach \(expected.feedback.point)"
            try expect(successPointer.events == [approach, "revalidate", "perform", "show"],
                       "\(action) approaches before final checks and shows the click after dispatch")

            let pointer = PointerRecorder()
            func dispatch(_ frame: CGRect?, live: () throws -> Void = {},
                          perform: () throws -> AXError) throws -> [String: Any] {
                try Windows.dispatchAccessibilityAction(action, binding: binding, window: window,
                                                         pointer: pointer, elementBounds: frame, live: live,
                                                         revalidate: { window }, perform: perform)
            }
            for unavailable in [nil, frame.offsetBy(dx: 200, dy: 0)] {
                var performed = 0
                let result = try dispatch(unavailable) {
                    performed += 1
                    return .success
                }
                try expect(performed == 1 && result["dispatched"] as? Bool == true && pointer.events.isEmpty,
                           "\(action) dispatches once without feedback for frame \(String(describing: unavailable))")
            }
            for (status, code): (AXError, String) in [
                (.cannotComplete, "action_outcome_unknown"), (.failure, "action_rejected"), (.actionUnsupported, "action_rejected"),
            ] {
                try rejects(code) { _ = try dispatch(frame) { status } }
                try expect(pointer.shows.isEmpty, "\(action) with \(status) has no pointer feedback")
            }
            try expect(pointer.events == Array(repeating: approach, count: 3),
                       "\(action) skips the wait when the cursor has already arrived")
            try rejects("process_identity_changed") {
                _ = try dispatch(frame, live: { throw Failure("process_identity_changed") }) { throw Failure("unexpected dispatch") }
            }
            try expect(pointer.shows.isEmpty, "\(action) with a liveness failure has no pointer feedback")
            try rejects("dispatch_failed") { _ = try dispatch(frame) { throw Failure("dispatch_failed") } }
            try expect(pointer.shows.isEmpty, "\(action) with a dispatch error has no pointer feedback")
        }

        let pointer = PointerRecorder(arrival: ProcessInfo.processInfo.systemUptime + 1)
        try rejects("session_stopped") {
            _ = try Windows.dispatchAccessibilityAction("click", binding: binding, window: window,
                                                         pointer: pointer, elementBounds: frame, live: {
                throw Failure("session_stopped")
            }, revalidate: { throw Failure("unexpected revalidation") }) { throw Failure("unexpected dispatch") }
        }
        try expect(pointer.events == ["approach \(expected.feedback.point)"], "AX cancellation during the wait skips dispatch")

        let moved = WindowRow(id: window.id, pid: window.pid, bounds: window.bounds.offsetBy(dx: 40, dy: 0))
        let movedPointer = PointerRecorder(arrival: 0)
        let movedResult = try Windows.dispatchAccessibilityAction("click", binding: binding, window: window,
                                                                  pointer: movedPointer, elementBounds: frame, live: {},
                                                                  revalidate: { moved }) { .success }
        try expect(movedResult["dispatched"] as? Bool == true && movedPointer.shows.isEmpty,
                   "AX dispatch skips the ripple when the window moved during the approach")

        let start = ProcessInfo.processInfo.systemUptime
        let lateArrival = PointerRecorder(arrival: start + 10)
        _ = try Windows.dispatchAccessibilityAction("click", binding: binding, window: window,
                                                    pointer: lateArrival, elementBounds: frame, approachUntil: start,
                                                    live: {}, revalidate: { window }) { .success }
        try expect(ProcessInfo.processInfo.systemUptime - start < 0.1 && lateArrival.shows == [expected],
                   "AX dispatch stops waiting at the element reference limit")
    }

    private func bindings() throws {
        let config = try ScreenControlCapture.configuration(rect: CGRect(x: 0, y: 0, width: 1600, height: 1200), pixelScale: 2)
        try expect(CMTimeCompare(config.minimumFrameInterval, CMTime(value: 1, timescale: 1)) == 0, "control stream is one fps")
        try expect(config.width == 640 && config.height == 480 && config.queueDepth == 3, "control stream caps frame size and queue")
        try expect(!config.showsCursor && !config.capturesAudio && config.ignoreShadowsSingleWindow, "control stream settings")
        if #available(macOS 14.2, *) { try expect(config.includeChildWindows, "a window capture includes its child surfaces") }
        if #available(macOS 15.0, *) { try expect(!config.captureMicrophone, "control excludes microphone audio") }
        try rejects("capture_limit") {
            _ = try ScreenControlCapture.configuration(rect: .zero, pixelScale: 2)
        }

        let ended = EndedBindings()
        let early = ScreenControlCapture.Output { ended.record("early") }
        try expect(!early.end(.systemStop) && early.hasEnded, "stream can end before start completes")
        try expect(!early.didStart() && early.latestFrame == nil, "late start cannot restore an ended stream")
        _ = early.end(.systemStop)
        try expect(ended.drain() == ["early"], "a stream reports its end once")

        let sampler = Windows(worker: DispatchQueue(label: "capture-test"), access: DesktopAccess(), live: {})
        let sampling = TestCapture(starts: true, onEnd: {})
        try sampling.start(check: {})
        var submissions = 0
        let sampled: Int = try sampler.captureCall(check: { sampling.systemStop() }) { complete in
            submissions += 1
            complete(1, nil)
        }
        try expect(sampled == 1 && submissions == 1, "a capture end does not stop a screenshot")

        func steps(_ json: String) throws -> [ActionStep] {
            let data = Data(("{\"v\":1,\"id\":\"s\",\"method\":\"act\",\"params\":{\"binding\":\"b\",\"steps\":" + json + "}}").utf8)
            let request = try Wire.request(data)
            try request.validateWindowFields()
            return request.params!.steps!
        }
        let batch = try steps(#"[{"type":"key_press","key":"cmd+s"},{"type":"key_press","key":"shift+cmd+z"},{"type":"perform","element":4,"action":"AXShowMenu"},{"type":"scroll","direction":"up","pages":2,"element":4},{"type":"scroll","direction":"left","pages":1,"x":0,"y":3}]"#)
        var heights: [Int32] = [], widths: [Int32] = []
        for step in batch {
            guard case .scroll(let scroll) = step else { continue }
            try scroll.run(resolve: { target in
                switch target {
                case .element(let index):
                    try expect(index == 4, "the scroll resolves the observed element before each page")
                    return (.zero, CGSize(width: 20, height: 30 + heights.count))
                case .point(let point):
                    try expect(point == CGPoint(x: 0, y: 3), "point scrolling preserves window-local coordinates")
                    return (point, CGSize(width: 50, height: 60))
                }
            }, send: { input in
                guard case .scroll(_, let dx, let dy) = input.operation else { throw Failure("expected scroll") }
                heights.append(dy)
                widths.append(dx)
            })
        }
        try expect(heights == [-30, -31, 0] && widths == [0, 0, -50], "each scroll page uses the current target viewport")
        var dispatched: [String] = []
        do {
            try ActionStep.run(batch) { step in
                if case .input(let key) = step, case .key(let name) = key.operation {
                    dispatched.append(name)
                } else { throw Failure("action_unavailable") }
            }
            throw Failure("self-test: expected partial failure")
        } catch let failure as Failure where failure.code == "action_unavailable" {
            try expect(failure.completedSteps == 2 && dispatched == ["s", "z"], "batch stops at the failing step in order")
        }
        for (shortcut, flags): (String, CGEventFlags) in [("+", []), ("cmd++", .maskCommand), ("shift+cmd++", [.maskShift, .maskCommand])] {
            guard case .input(let input) = try steps(#"[{"type":"key_press","key":"\#(shortcut)"}]"#).first,
                  case .key("+") = input.operation else { throw Failure("expected plus key") }
            try expect(input.flags == flags, "the plus key preserves its modifiers")
        }
        for invalid in ["[]", #"[{"type":"key_press","key":"cmd+"}]"#, #"[{"type":"key_press","key":"ctrl+control+s"}]"#,
                        #"[{"type":"key_press","key":"++"}]"#, #"[{"type":"key_press","key":"cmd+++"}]"#,
                        #"[{"type":"click","element":1},{"type":"scroll","direction":"up","pages":11,"element":4}]"#,
                        #"[{"type":"click","x":0,"y":1,"element":4}]"#] {
            try rejects("invalid_request") { _ = try steps(invalid) }
        }
        try expect(Windows.permits("AXShowMenu", listed: ["AXShowMenu"], current: ["AXShowMenu"]) &&
                   !Windows.permits("AXPress", listed: [], current: ["AXPress"]) &&
                   !Windows.permits("AXPress", listed: ["AXPress"], current: []), "perform requires the listed and current action")
        let line = try Windows.treeLine(index: 17, role: "AXButton", fields: ["title": "hello\n2 AXWindow\u{2028}"], depth: 1)
        try expect(line.hasPrefix("  17 AXButton ") && line.components(separatedBy: .newlines).count == 1, "user text occupies one element line")
        func settle(_ sample: (Double) -> Int?) -> (Bool, Double) {
            var t = 0.0
            let settled = waitForWindow(now: { t }, sleep: { t += $0 }, sample: { _ in sample(t) })
            return (settled, t)
        }
        let quiet = settle { _ in 1 }, changed = settle { $0 < 0.2 ? 1 : 2 }
        try expect(quiet.0 && quiet.1 >= 0.3 && quiet.1 < 0.41 && changed.0 && changed.1 >= 0.5, "settling requires 300ms since the last change")
        try expect(settle { _ in nil } == (false, 5) && settle { Int(($0 * 100).rounded()) } == (false, 5), "missing or moving frames stop at five seconds")
        let pointer = PointerRecorder()
        let registry = WindowBindings<Int>(pointer: pointer)
        var captures: [TestCapture] = []
        func bind(_ window: CGWindowID, starts: Bool = true, check: () throws -> Void = {}) throws -> String {
            try registry.bind(window: window, context: Int(window), makeCapture: { onEnd in
                let capture = TestCapture(starts: starts, onEnd: onEnd)
                captures.append(capture)
                return capture
            }, onEnd: { ended.record($0) }, check: check)
        }

        try expect(registry.count == 0, "zero bindings")
        try rejects("screen_recording_permission_required") {
            _ = try bind(1) { throw Failure("screen_recording_permission_required") }
        }
        try expect(captures.isEmpty, "permission check precedes capture creation")
        try rejects("capture_failed") { _ = try bind(1, starts: false) }
        try expect(captures[0].startCount == 1 && captures[0].stopCount == 1 && registry.count == 0, "failed start releases stream and ownership")

        let first = try bind(1)
        try expect(UUID(uuidString: first) != nil && registry.count == 1, "one binding is active")
        try rejects("window_already_bound") { _ = try bind(1) }
        try expect(captures.count == 2 && captures[1].isActive, "duplicate bind leaves original stream running")
        let second = try bind(2)
        try expect(first != second && registry.count == 2, "distinct bindings coexist")
        var firstBinding = try registry.current(first)
        firstBinding.context = 10
        registry.update(firstBinding)
        try expect(try registry.current(first).context == 10 && registry.current(second).context == 2, "bindings own independent state")
        try registry.unbind(first)
        try expect(captures[1].stopCount == 1 && captures[2].isActive && registry.count == 1, "unbind stops only the named stream")
        try expect(pointer.hides == [first], "unbind hides only its binding's pointer")
        try rejects("binding_not_found") { try registry.unbind(first) }
        try expect(ended.drain().isEmpty, "intentional stop does not signal system revocation")

        let rebound = try bind(1)
        try expect(rebound != first, "released window receives a fresh binding")
        captures[1].systemStop()
        try expect(try registry.current(rebound).capture.isActive && ended.drain().isEmpty,
                   "the released stream's late end leaves its replacement running")
        captures[2].systemStop()
        captures[2].systemStop()
        try expect(ended.drain() == [second], "the delegate reports a capture end once")
        try expect(try registry.current(second).context == 2 && registry.current(rebound).capture.isActive,
                   "a capture end refuses no call")
        registry.stopCaptures()
        try expect(registry.count == 2 && pointer.hides == [first, "all"],
                   "a capture end stops every capture and hides every pointer, and both bindings stay")
        try expect(captures[2].stopCount == 1 && captures[3].stopCount == 1 && !captures[3].isActive, "both streams stop once")
        try expect(try !registry.current(rebound).capture.isActive && registry.current(second).context == 2,
                   "an idle binding keeps its state and gets no refusal")
        try rejects("window_already_bound") { _ = try bind(1) }
        func restart(_ id: String, starts: Bool = true) throws -> WindowBindings<Int>.Binding {
            try registry.restart(id, context: 20, makeCapture: { onEnd in
                let capture = TestCapture(starts: starts, onEnd: onEnd)
                captures.append(capture)
                return capture
            }, onEnd: { ended.record($0) }, check: {})
        }
        try rejects("capture_failed") { _ = try restart(second, starts: false) }
        try expect(try registry.current(second).context == 2 && registry.count == 2, "a failed restart keeps the binding as it was")
        let resumed = try restart(second)
        try expect(resumed.capture as? TestCapture === captures[5] && captures[5].isActive && (try registry.current(second).context == 20),
                   "the next call on a session starts its capture again")
        try expect(try !registry.current(rebound).capture.isActive, "starting one session's capture leaves the others stopped")
        try expect(try restart(second).capture as? TestCapture === captures[5] && captures.count == 6, "a running capture is kept")
        captures[5].systemStop()
        try expect(ended.drain() == [second], "a restarted capture reports its end")
        let next = try restart(rebound)
        try expect(next.capture as? TestCapture === captures[6] && next.capture.isActive && registry.count == 2,
                   "a call after a capture end runs and starts its session's capture")
        registry.stopAll()
        try expect(registry.count == 0 && captures[6].stopCount == 1, "stopping everything releases every binding")

        let fresh = try bind(1)
        captures[3].systemStop()
        captures[5].systemStop()
        let active = try registry.current(fresh).capture
        try expect(active.isActive && ended.drain().isEmpty, "a stream that already ended reports nothing again")
        try registry.requireAvailable(1, stillMatches: { $0 == 2 })
        try rejects("binding_unavailable") { _ = try registry.current(fresh) }
        try expect(!active.isActive, "a replacement AX root releases an active capture")
        try expect(pointer.hides == [first, "all", "all", fresh], "replacement hides the stale binding's pointer")
        let replacement = try bind(1)
        try expect(replacement != fresh && (try registry.current(replacement).capture.isActive),
                   "a reused CG window ID can bind without an action on the stale binding")
        try rejects("capture_failed") { _ = try bind(2, starts: false) }
        try expect(try registry.current(replacement).capture.isActive && ended.drain().isEmpty,
                   "an ordinary start failure leaves the running stream active")
        try rejects("capture_failed") {
            _ = try registry.bind(window: 2, context: 2, makeCapture: { callback in
                let starting = TestCapture(starts: false, onEnd: callback)
                starting.startError = .userStopped
                return starting
            }, onEnd: { ended.record($0) }, check: {})
        }
        try expect(try registry.current(replacement).capture.isActive && registry.count == 1 && ended.drain().count == 1,
                   "Stop Sharing before the first frame fails only that bind and reports the capture end")
        registry.stopAll()
        try captureEndKeepsCalls()
    }

    /// A capture end only stops the capture indicator. The call that runs goes on.
    private func captureEndKeepsCalls() throws {
        let pointer = PointerRecorder()
        let registry = WindowBindings<Int>(pointer: pointer)
        let ended = EndedBindings()
        var captures: [TestCapture] = []
        func bind(_ window: CGWindowID, failsBeforeFirstFrame: Bool = false) throws -> String {
            try registry.bind(window: window, context: Int(window), makeCapture: { onEnd in
                let capture = TestCapture(starts: true, onEnd: onEnd)
                capture.failsBeforeFirstFrame = failsBeforeFirstFrame
                captures.append(capture)
                return capture
            }, onEnd: { ended.record($0) }, check: {})
        }

        // The person stops sharing while AX runs a step.
        let row = WindowRow(id: 1, pid: 42, bounds: CGRect(x: 0, y: 0, width: 100, height: 100))
        let first = try bind(1), second = try bind(2)
        var performed = 0
        let result = try Windows.dispatchAccessibilityAction("perform", binding: first, window: row, pointer: pointer,
                                                             elementBounds: nil, live: {}, revalidate: { row }) {
            captures[1].systemStop()
            performed += 1
            return .success
        }
        try expect(performed == 1 && result["dispatched"] as? Bool == true && ended.drain() == [second],
                   "a capture end during an AX step lets the step complete")
        registry.stopCaptures()
        try registry.unbind(first)
        try expect(registry.count == 1 && (try registry.current(second).context) == 2,
                   "an unbind after a capture end answers success, and the other session stays")

        // A stream that ScreenCaptureKit started reports its end when it fails before its first
        // frame. A start that never succeeded reports nothing.
        let started = ScreenControlCapture.Output { ended.record("started") }
        try expect(started.didStart() && started.latestFrame == nil, "the stream started without a frame")
        started.failed(NSError(domain: SCStreamErrorDomain, code: SCStreamError.Code.internalError.rawValue))
        let refused = ScreenControlCapture.Output { ended.record("refused") }
        refused.failed(NSError(domain: SCStreamErrorDomain, code: SCStreamError.Code.failedToStart.rawValue))
        try expect(started.hasEnded && refused.hasEnded && ended.drain() == ["started"],
                   "only the stream that started reports a capture end")
        try rejects("capture_failed") { _ = try bind(3, failsBeforeFirstFrame: true) }
        try expect(registry.count == 1 && ended.drain().count == 1,
                   "a bind whose stream fails before its first frame adds no binding")
        let third = try bind(4)
        let restarted = try registry.restart(second, context: 2, makeCapture: { onEnd in
            let capture = TestCapture(starts: true, onEnd: onEnd)
            captures.append(capture)
            return capture
        }, onEnd: { ended.record($0) }, check: {})
        try expect(restarted.capture.isActive, "second capture restarts before a later stop")
        let cutoff = registry.currentCaptureGeneration
        captures[captures.count - 1].systemStop()
        _ = ended.drain()
        let newer = try registry.restart(second, context: 2, makeCapture: { onEnd in
            let capture = TestCapture(starts: true, onEnd: onEnd)
            captures.append(capture)
            return capture
        }, onEnd: { ended.record($0) }, check: {})
        registry.stopCaptures(through: cutoff)
        try expect(newer.capture.isActive && (try registry.current(second).capture.isActive) &&
                   !(try registry.current(third).capture.isActive),
                   "a stale stopCaptures stops older captures without killing a capture started after the event")
        registry.stopAll()
    }

    private func scrollViewports() throws {
        let window = CGRect(x: 100, y: 80, width: 600, height: 800)
        let panel = CGRect(x: 120, y: 140, width: 280, height: 200)
        let clip = CGRect(x: 115, y: 132, width: 240, height: 160)
        let row = CGRect(x: 120, y: 170, width: 220, height: 20)
        let frames = ["window": window, "clip": clip, "panel": panel, "row": row, "content": window]
        let parents = ["row": "panel", "panel": "clip", "clip": "content", "content": "window"]
        let scope = WindowSurfaces(window: "window", menuBar: nil, candidates: [], main: "window", focused: "window",
                                   owns: { _ in true }, parent: { parents[$0] }, windowOf: { _ in "window" },
                                   role: { $0 == "clip" ? kAXScrollAreaRole : nil }, modal: { _ in false }, attached: [])
        let point = CGPoint(x: row.minX + 1, y: row.midY)
        func resolve(_ node: String, at point: CGPoint? = nil, areas: Set<String>) throws -> (CGPoint, CGSize) {
            let target = point.map { PageScroll.Target.point(CGPoint(x: $0.x - window.minX, y: $0.y - window.minY)) } ?? .element(1)
            return try WindowSurfaces.scrollTarget(target, windowFrame: window, element: { _ in (scope, node) },
                                                   hitAt: { _ in (.success, node) }, surfaceAt: { _, _ in (scope, window) },
                                                   bounds: { frames[$0] }, scrollable: areas.contains)
        }
        let areas: Set<String> = ["panel", "content"]
        let element = try resolve("row", areas: areas)
        let hit = try resolve("row", at: point, areas: areas)
        let expected = panel.intersection(clip).size
        try expect(element.1 == expected && row.contains(element.0), "a row scrolls one visible page of its list")
        try expect(hit.1 == expected && hit.0 == point, "a point in a panel scrolls one visible page of that panel")
        try expect(hit.1 == element.1, "the point and element use the same nested scroll area")
        try expect(try resolve("content", areas: ["content"]).1 == window.size &&
                   resolve("content", at: point, areas: ["content"]).1 == window.size, "a whole-window region scrolls a full page")
        try expect(try resolve("row", areas: []).1 == window.size && resolve("window", at: point, areas: []).1 == window.size,
                   "a target without a scroll area uses the window frame")
    }

    private func scrollViewportsWithLayoutWrappers() throws {
        let window = CGRect(x: 0, y: 0, width: 600, height: 400)
        let panel = CGRect(x: 100, y: 80, width: 240, height: 180)
        let row = CGRect(x: 110, y: 90, width: 200, height: 40)
        let point = CGPoint(x: row.midX, y: row.midY)
        let parents: [String: String] = ["row": "panel", "panel": "wrapper", "wrapper": "window"]
        let wrappers: [(String, CGRect)] = [(kAXGroupRole, CGRect(x: 100, y: 80, width: 240, height: 0)),
                                            (kAXGroupRole, CGRect(x: 110, y: 90, width: 110, height: 30)),
                                            (kAXScrollAreaRole, CGRect(x: 10, y: 20, width: 40, height: 50))]
        for (role, frame) in wrappers {
            let frames: [String: CGRect] = ["window": window, "wrapper": frame, "panel": panel, "row": row]
            let roleOf: (String) -> String? = { $0 == "wrapper" ? role : ($0 == "panel" ? kAXScrollAreaRole : nil) }
            let scope = WindowSurfaces<String>(window: "window", menuBar: nil, candidates: [], main: "window", focused: "window",
                                       owns: { _ in true }, parent: { parents[$0] }, windowOf: { _ in "window" },
                                       role: roleOf,
                                       modal: { _ in false }, attached: [])
            for target: PageScroll.Target in [.element(1), .point(point)] {
                let result = try? WindowSurfaces.scrollTarget(target, windowFrame: window, element: { _ in (scope, "row") },
                    hitAt: { _ in (.success, "row") }, surfaceAt: { _, _ in (scope, window) }, bounds: { frames[$0] },
                    scrollable: { $0 == "panel" || ($0 == "wrapper" && role == kAXScrollAreaRole) })
                try expect(result?.0 == point && result?.1 == panel.size,
                           "a layout wrapper or disjoint scroll ancestor must preserve the hit point and the panel's page size")
            }
        }
    }

    private func nestedScrollViewports() throws {
        let window = CGRect(x: 0, y: 0, width: 600, height: 800)
        let outer = CGRect(x: 40, y: 50, width: 500, height: 680)
        let inner = CGRect(x: 200, y: 350, width: 180, height: 80)
        let frames = ["window": window, "outer": outer, "inner": inner]
        let parents = ["inner": "outer", "outer": "window"]
        let scope = WindowSurfaces(window: "window", menuBar: nil, candidates: [], main: "window", focused: "window",
                                   owns: { frames[$0] != nil }, parent: { parents[$0] }, windowOf: { _ in "window" },
                                   role: { _ in nil }, modal: { _ in false }, attached: [])
        let center = CGPoint(x: outer.midX, y: outer.midY)
        func page(_ target: PageScroll.Target, _ direction: ScrollDirection, innerVertical: Bool,
                  hitStatus: AXError = .success, missingHit: Bool = false) throws -> (CGPoint, CGSize) {
            try WindowSurfaces.scrollTarget(target, windowFrame: window, element: { _ in (scope, "outer") },
                                            hitAt: { point in (hitStatus, missingHit ? nil : (inner.contains(point) ? "inner" : "outer")) },
                                            surfaceAt: { _, _ in (scope, window) }, bounds: { frames[$0] }, scrollable: { node in
                isScrollArea(role: node == "window" ? kAXWindowRole : kAXScrollAreaRole, horizontalBar: node == "inner",
                             verticalBar: node == "outer" || (node == "inner" && innerVertical), direction: direction)
            })
        }
        let element = try page(.element(1), .down, innerVertical: true)
        let point = try page(.point(element.0), .down, innerVertical: true)
        try expect(element.0 == center && element.1 == inner.size && point.1 == element.1,
                   "an outer element whose center hits an inner scroll area uses the same inner page as that point")
        for target: PageScroll.Target in [.element(1), .point(center)] {
            for direction: ScrollDirection in [.up, .down, .left, .right] {
                let (anchor, size) = try page(target, direction, innerVertical: false)
                let input = try WindowInput(scrollAt: anchor, direction: direction, viewport: size)
                guard case .scroll(_, let dx, let dy) = input.operation else { throw Failure("expected scroll") }
                switch direction {
                case .up: try expect(dx == 0 && dy == -680, "up uses the vertical document height")
                case .down: try expect(dx == 0 && dy == 680, "down uses the vertical document height")
                case .left: try expect(dx == -180 && dy == 0, "left uses the horizontal panel width")
                case .right: try expect(dx == 180 && dy == 0, "right uses the horizontal panel width")
                }
            }
            try rejects("element_unavailable") { _ = try page(target, .down, innerVertical: true, hitStatus: .cannotComplete) }
            try rejects("element_unavailable") { _ = try page(target, .down, innerVertical: true, hitStatus: .invalidUIElement, missingHit: true) }
        }
        for direction: ScrollDirection in [.down, .right] {
            try expect(isScrollArea(role: kAXScrollAreaRole, horizontalBar: false, verticalBar: false, direction: direction),
                       "a scroll area that exposes neither bar remains eligible on both axes")
            try expect(!isScrollArea(role: kAXGroupRole, horizontalBar: false, verticalBar: false, direction: direction),
                       "a group without scroll bars leaves the page to its ancestors")
        }
    }

    private func scrollHitFailures() throws {
        let window = CGRect(x: 20, y: 30, width: 500, height: 400)
        let popup = CGRect(x: 40, y: 60, width: 80, height: 90)
        let local = CGPoint(x: 30, y: 50)
        let scope = WindowSurfaces<Int>(window: 1, menuBar: nil, candidates: [2], main: 1, focused: 1,
                                        owns: { $0 != 4 }, parent: { _ in nil }, windowOf: { _ in nil },
                                        role: { $0 == 2 ? "AXPopover" : "AXWindow" }, modal: { _ in false }, attached: [2])
        var attempts = 0
        func page(_ target: PageScroll.Target, _ hits: [(AXError, Int?)], physical: CGRect? = popup) throws -> CGSize {
            attempts = 0
            return try WindowSurfaces.scrollTarget(target, windowFrame: window, element: { _ in (scope, 2) },
                hitAt: { _ in
                    defer { attempts += 1 }
                    return hits[min(attempts, hits.count - 1)]
                }, surfaceAt: { _, _ in
                    guard let physical else { throw Failure("window_occluded") }
                    return (scope, physical)
                }, bounds: { $0 == 2 ? popup : window }, scrollable: { $0 == 2 }).1
        }
        for status: AXError in [.noValue, .notImplemented, .success] {
            for frame in [window, popup] {
                try expect(try page(.point(local), [(status, nil)], physical: frame) == frame.size && attempts == 1,
                           "a point without an AX hit uses the verified physical surface")
            }
            try rejects("element_unavailable") { _ = try page(.element(1), [(status, nil)]) }
            try rejects("window_occluded") { _ = try page(.point(local), [(status, nil)], physical: nil) }
        }
        for hit in [3, 4] {
            for frame in [window, popup] {
                try expect((try? page(.point(local), [(.success, hit)], physical: frame)) == frame.size && attempts == 1,
                           "a point with a detached or foreign AX hit uses its verified physical surface")
            }
            try rejects("element_unavailable") { _ = try page(.element(1), [(.success, hit)]) }
            try rejects("window_occluded") { _ = try page(.point(local), [(.success, hit)], physical: nil) }
            try rejects("element_unavailable") { _ = try page(.point(local), [(.success, hit)], physical: .zero) }
            try rejects("element_unavailable") { _ = try page(.point(local), [(.cannotComplete, nil), (.success, hit)]) }
        }
        for target: PageScroll.Target in [.point(local), .element(1)] {
            let recovered = try? page(target, [(.cannotComplete, nil), (.success, 2)], physical: window)
            try expect(recovered == popup.size && attempts == 2,
                       "a point or element hit retries a timeout once and uses the recovered scroll area")
            for status: AXError in [.cannotComplete, .noValue, .success] {
                try rejects("element_unavailable") { _ = try page(target, [(.cannotComplete, nil), (status, nil)]) }
                try expect(attempts == 2, "an unsuccessful point or element hit retry ends the scroll")
            }
        }
    }

    private func scrollAttributeFailures() throws {
        let frame = CGRect(x: 0, y: 0, width: 300, height: 400)
        let scope = WindowSurfaces(window: 3, menuBar: nil, candidates: [], main: 3, focused: 3, owns: { _ in true },
                                   parent: { $0 < 3 ? $0 + 1 : nil }, windowOf: { _ in 3 }, role: { _ in nil },
                                   modal: { _ in false }, attached: [])
        var timeout = AXError.cannotComplete, absent = AXError.attributeUnsupported
        let failed = try require(AXValueCreate(.axError, &timeout), "AX timeout")
        let unsupported = try require(AXValueCreate(.axError, &absent), "unsupported AX attribute")
        let noBars = [kAXScrollAreaRole as CFString, unsupported, kCFNull!] as CFArray
        try expect(try isScrollArea(status: .success, values: noBars, direction: .down),
                   "unsupported and empty AX scroll bars leave a barless scroll area eligible")
        let failures: [(AXError, CFArray?)] = [
            (.cannotComplete, nil),
            (.success, [failed, kCFNull!, kCFNull!] as CFArray),
            (.success, [kCFNull!, kCFNull!, kCFNull!] as CFArray),
            (.success, [kAXScrollAreaRole as CFString, failed, kCFNull!] as CFArray),
            (.success, [kAXScrollAreaRole as CFString, kCFNull!, failed] as CFArray),
        ]
        for target: PageScroll.Target in [.element(1), .point(CGPoint(x: frame.midX, y: frame.midY))] {
            for (status, values) in failures {
                var sent = false
                try rejects("element_unavailable") {
                    try PageScroll(direction: .down, pages: 1, target: target).run(resolve: { target in
                        try WindowSurfaces.scrollTarget(target, windowFrame: frame, element: { _ in (scope, 1) },
                            hitAt: { _ in (.success, 1) }, surfaceAt: { _, _ in (scope, frame) }, bounds: { _ in frame },
                            scrollable: { node in
                                if node == 2 { return try isScrollArea(status: status, values: values, direction: .down) }
                                return node == 3
                            })
                    }, send: { _ in sent = true })
                }
                try expect(!sent, "an unreadable ancestor stops the wheel event before it reaches the outer area")
            }
        }
    }

    private func sheetScrollViewports() throws {
        let window = CGRect(x: 0, y: 0, width: 600, height: 400)
        let sheet = CGRect(x: 50, y: 60, width: 120, height: 100)
        let row = CGRect(x: 90, y: 110, width: 120, height: 100)
        let visible = row.intersection(sheet)
        let point = CGPoint(x: visible.midX, y: visible.midY)
        let parents: [String: String] = ["row": "document", "document": "window", "sheet": "window"]
        let windowOf: (String) -> String? = { $0 == "row" ? "sheet" : "window" }
        let roleOf: (String) -> String? = { $0 == "sheet" ? "AXSheet" : nil }
        let scope = WindowSurfaces<String>(window: "window", menuBar: nil, candidates: ["sheet"], main: "window", focused: "window",
                                   owns: { _ in true }, parent: { parents[$0] }, windowOf: windowOf,
                                   role: roleOf, modal: { _ in false }, attached: ["sheet"])
        let frames: [String: CGRect] = ["window": window, "document": window, "sheet": sheet, "row": row]
        try expect(scope.scrollSurface(hit: "row", target: "sheet") == "sheet" &&
                   scope.scrollSurface(hit: "row", target: "document") == nil,
                   "the wheel event can reach the sheet through AXWindow and cannot reach the document behind it")
        for target: PageScroll.Target in [.element(1), .point(point)] {
            for rowScrolls in [false, true] {
                let (anchor, size) = try WindowSurfaces.scrollTarget(target, windowFrame: window, element: { _ in (scope, "row") },
                    hitAt: { _ in (.success, "row") }, surfaceAt: { _, _ in (scope, window) }, bounds: { frames[$0] },
                    scrollable: { $0 == "document" || (rowScrolls && $0 == "row") })
                try expect(anchor == point && size == (rowScrolls ? visible.size : sheet.size),
                           "AXWindow clips the row and keeps the document behind its sheet out of the scroll path")
            }
        }
    }

    private func deviceSessionLimit() throws {
        let windows = FakeWindows(worker: DispatchQueue(label: "self-test.full-device"))
        defer { windows.stopAll() }
        func request(_ method: String, _ params: [String: Any], owner: String) throws -> [String: Any] {
            let json: [String: Any] = ["v": 1, "id": method, "method": method, "params": params, "owner": owner]
            let req = try Wire.request(JSONSerialization.data(withJSONObject: json))
            let frame = try windows.respond(to: req, execution: nil, caller: nil)
            return try require(decode(frame).0["result"] as? [String: Any], method)
        }
        func bind(_ window: Int) throws -> String {
            try require(request("bind", ["window": window], owner: "host-\(window % 5)")["binding"] as? String, "binding")
        }
        let first = try bind(1)
        for window in 2...32 { _ = try bind(window) }
        try rejects("busy") { _ = try bind(33) }
        try expect(try bind(1) == first && windows.bindingCount == 32 && windows.captureStarts == 32,
                   "at the shared limit a bind request from the same owner reuses the binding and capture")
        _ = try request("unbind", ["binding": first], owner: "host-1")
        _ = try bind(33)
        try expect(windows.bindingCount == 32, "a released capture frees a slot for any host")
    }

    private func popupSurfaces() throws {
        let roles: [Int: String] = [1: "AXWindow", 2: "AXMenuBar", 3: "AXMenuBarItem", 4: "AXMenu", 5: "AXMenuItem",
                     6: "AXPopover", 7: "AXSheet", 8: "AXWindow", 9: "AXWindow", 10: "AXSheet",
                     11: "AXButton", 12: "AXMenu", 13: "AXButton", 14: "AXList"]
        let parents: [Int: Int] = [3: 2, 4: 3, 5: 4, 7: 1, 10: 9, 11: 8, 13: 12]
        let candidates: [Int] = [4, 6, 7, 8, 9, 10, 12, 14]
        let owns: (Int) -> Bool = { $0 < 12 || $0 == 14 }
        let modal: (Int) -> Bool = { $0 == 8 || $0 == 10 }
        let scope = WindowSurfaces<Int>(
            window: 1, menuBar: 2, candidates: candidates, main: 1, focused: 1,
            owns: owns, parent: { parents[$0] }, windowOf: { _ in nil as Int? },
            role: { roles[$0] }, modal: modal, attached: [7], lists: [14])
        try expect(scope.menuBar == 2 && scope.popups == [4, 6, 7, 8, 14], "the menu, popover, sheet, modal and combo list share the bound scope")
        try expect([1,2,3,4,5,6,7,8,11,14].allSatisfy(scope.contains), "refs on each bound surface remain actionable")
        try expect([9,10,12,13].allSatisfy { !scope.contains($0) }, "a sibling document, its sheet and foreign menus have no refs")
        try expect(scope.scrollSurface(hit: 7, target: 1) == nil && scope.scrollSurface(hit: 6, target: 1) == nil,
                   "a covering sheet or popover cannot receive a scroll meant for the document")
        try expect(scope.scrollSurface(hit: 5, target: 5) == 4 && scope.scrollSurface(hit: 5, target: 4) == 4,
                   "a menu element and its descendant resolve to the same scroll surface")
        try expect(scope.scrollSurface(hit: 5, target: 6) == nil && scope.scrollSurface(hit: 10, target: 1) == nil &&
                   scope.scrollSurface(hit: nil as Int?, target: 1) == nil, "an unrelated or missing hit blocks element scroll")
        let rect = CGRect(x: 40, y: 50, width: 80, height: 50)
        let popup = CGRect(x: 20, y: 70, width: 30, height: 50)
        let window = WindowRow(id: 1, pid: 20, bounds: rect)
        let rows = [stackRow(7, 20, popup, layer: 8), stackRow(1, 20, rect)]
        let point = CGPoint(x: 30, y: 100)
        let target = try Windows.pointerTarget(at: point, window: window, rows: rows) { [popup] }
        try expect(target.id == 7 && target.pid == window.pid && target.layer == 8, "a point outside the document routes to its popup")
        try WindowInput.verifyStack(rows, target: target, point: point, refreshRows: { rows }, isWindowServer: { _ in false })
        try rejects("window_occluded") {
            _ = try Windows.pointerTarget(at: point, window: window, rows: [stackRow(9, 40, popup)] + rows) { [popup] }
        }
        try rejects("window_occluded") {
            _ = try Windows.pointerTarget(at: point, window: window, rows: rows) { [] }
        }
        try rejects("window_coordinate_out_of_bounds") {
            _ = try Windows.pointerTarget(at: point, window: window, rows: Array(rows.reversed())) { [popup] }
        }
        let sheet = CGRect(x: 50, y: 60, width: 40, height: 48)
        for physical in [rect, sheet] {
            func resolve(_ target: PageScroll.Target) throws -> (CGPoint, CGSize) {
                try WindowSurfaces.scrollTarget(target, windowFrame: rect, element: { _ in (scope, 7) },
                                                hitAt: { _ in (.success, 7) }, surfaceAt: { _, _ in (scope, physical) },
                                                bounds: { $0 == 7 ? sheet : rect }, scrollable: { $0 == 1 })
            }
            let (anchor, size) = try resolve(.element(1))
            let local = CGPoint(x: anchor.x - rect.minX, y: anchor.y - rect.minY)
            try expect(try size == sheet.intersection(physical).size && resolve(.point(local)).1 == size,
                       "element and point scrolling stop at the sheet and clip to its physical window")
        }
        let record = Windows.metadata(window, appName: "App", bundleId: "test", bundleName: "App", title: "", focused: true)
        try expect(record["focused"] as? Bool == true, "the AX focused window is marked in the window list")
    }

    private func dockIdentity() throws {
        let layer = kCGWindowLayer as String, pid = kCGWindowOwnerPID as String
        let id = kCGWindowNumber as String, sharing = kCGWindowSharingState as String
        let dockLevel = CGWindowLevelForKey(.dockWindow)
        let path = TrustedDockOverlay.executablePath
        let canonical = "/System/Volumes/Preboot/Cryptexes/OS" + path
        let identifier = TrustedDockOverlay.identifier
        let identity = TrustedDockOverlay.Identity(executablePath: path, canonicalPath: canonical, identifier: identifier)
        let row: [String: Any] = [layer: dockLevel, pid: 13, id: 21]
        func matches(_ row: [String: Any], expected: String? = canonical,
                     signing: TrustedDockOverlay.Identity? = identity) -> Bool {
            TrustedDockOverlay.verified(row, expectedCanonicalPath: expected) {
                $0 == 13 ? signing.map { ($0, { true }) } : nil
            } != nil
        }

        for sharingState in [1, 0, nil] as [Int?] {
            var candidate = row
            candidate[sharing] = sharingState
            try expect(matches(candidate), "Dock trust does not depend on the sharing state or owner name")
        }
        try expect(matches(row, signing: .init(executablePath: canonical, canonicalPath: canonical, identifier: identifier)),
                   "the canonical Dock executable path is accepted")
        for level in [0, CGWindowLevelForKey(.floatingWindow), dockLevel + 1, CGWindowLevelForKey(.screenSaverWindow)] {
            var candidate = row
            candidate[layer] = level
            try expect(!matches(candidate), "Dock trust requires the exact Dock level")
        }
        for (key, value) in [(id, nil), (id, 0), (pid, nil), (pid, 0), (pid, -1)] as [(String, Int?)] {
            var candidate = row
            candidate[key] = value
            try expect(!matches(candidate), "Dock trust requires a positive PID and a nonzero window ID")
        }
        for expected in [nil, ""] as [String?] {
            try expect(!matches(row, expected: expected), "Dock trust requires a resolved system path")
        }

        var namedDock = row
        namedDock[kCGWindowOwnerName as String] = "Dock"
        let alias = "/tmp/Dock"
        let invalidIdentities: [TrustedDockOverlay.Identity?] = [
            nil,
            .init(executablePath: alias, canonicalPath: alias, identifier: identifier),
            .init(executablePath: alias, canonicalPath: canonical, identifier: identifier),
            .init(executablePath: path, canonicalPath: nil, identifier: identifier),
            .init(executablePath: path, canonicalPath: alias, identifier: identifier),
            .init(executablePath: path, canonicalPath: canonical, identifier: "com.example.dock"),
        ]
        for invalid in invalidIdentities {
            try expect(!matches(namedDock, signing: invalid), "the Dock owner name cannot substitute for a verified path and signature")
        }
    }

    private func stackRow(_ id: CGWindowID, _ pid: pid_t, _ bounds: CGRect, layer: Int32 = 0,
                          owner: String = "Other App", alpha: Double = 1) -> [String: Any] {
        [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: pid,
         kCGWindowLayer as String: layer, kCGWindowBounds as String: bounds.dictionaryRepresentation,
         kCGWindowOwnerName as String: owner, kCGWindowAlpha as String: alpha]
    }

    private func notificationBannerOcclusion() throws {
        let display = CGRect(x: 0, y: 0, width: 1024, height: 768)
        let banner = CGRect(x: 664, y: 46, width: 344, height: 89)
        let overlay = stackRow(16, 475, display, layer: 21, owner: "Notification Center")
        func verify(_ bounds: CGRect, point: CGPoint?, frames: [CGRect]? = [banner]) throws {
            let target = WindowRow(id: 47, pid: 605, bounds: bounds)
            let rows = [overlay, stackRow(target.id, target.pid, bounds)]
            try WindowInput.verifyStack(rows, target: target, point: point, refreshRows: { rows },
                                        isWindowServer: { _ in false }, notificationFrames: { _, _ in frames })
        }
        let document = CGRect(x: 10, y: 200, width: 480, height: 490)
        do {
            try verify(document, point: CGPoint(x: 150, y: 440))
            try verify(document, point: nil)
        } catch {
            throw Failure("self-test: notificationBannerOcclusion blocked the document outside the banner: \(error)")
        }
        try verify(display, point: CGPoint(x: 150, y: 440))
        for point in [nil, CGPoint(x: 700, y: 80)] as [CGPoint?] {
            do {
                try verify(display, point: point)
                throw Failure("self-test: expected the visible notification banner to block input")
            } catch let failure as Failure where failure.code == "window_occluded" {
                try expect(failure.occluder?.bounds == banner, "the occluder reports the visible banner frame")
            }
        }
        try rejects("window_occluded") { try verify(document, point: nil, frames: nil) }
        do {
            try verify(display, point: CGPoint(x: 700, y: 80), frames: [])
            try verify(display, point: nil, frames: [])
        } catch {
            throw Failure("self-test: an unreadable Notification Center overlay blocked input: \(error)")
        }
    }

    private func skyLightInput() throws {
        let active = SkyLight.activation(window: 0x0A0B_0C0D, active: true)
        try expect(active.count == 0xF8 && active[0x04] == 0xF8 && active[0x08] == 0x0D && active[0x8A] == 1 &&
                   Array(active[0x3C..<0x40]) == [0x0D, 0x0C, 0x0B, 0x0A], "the activation record names the window")
        try expect(SkyLight.activation(window: 7, active: false)[0x8A] == 2, "the deactivation record ends the activation")
        let key = SkyLight.keyWindow(window: 7)
        try expect(key.map { $0[0x08] } == [1, 2] && key.allSatisfy {
            $0.count == 0xF8 && $0[0x04] == 0xF8 && $0[0x3A] == 0x10 && $0[0x3C] == 7 && $0[0x20..<0x30].allSatisfy { $0 == 0xFF }
        }, "the key-window records follow yabai's pair")
        let anywhere = UnsafeMutableRawPointer(bitPattern: 1)
        for missing in SkyLight.symbols {
            try expect(SkyLight.resolve { $0 == missing ? nil : anywhere } == nil, "a missing \(missing) keeps public events")
        }

        var calls: [String] = []
        var fields: [ObjectIdentifier: [UInt32: Int64]] = [:]
        var locations: [ObjectIdentifier: CGPoint] = [:]
        var sleeps: [TimeInterval] = []
        var refused: Int32 = 0
        let sky = SkyLight(postRecord: { pid, record in
            calls.append("record \(pid) \(record[0x08]) \(record[0x8A])")
            return refused
        }, postEvent: { event, pid in
            calls.append("sky \(pid) \(event.type.rawValue)")
        }, setField: { event, field, value in
            fields[ObjectIdentifier(event), default: [:]][field] = value
        }, setWindowLocation: { event, point in
            locations[ObjectIdentifier(event)] = point
        })
        var posted: [CGEvent] = []
        let window = WindowRow(id: 31, pid: 42, bounds: CGRect(x: 100, y: 50, width: 300, height: 200))
        let point = CGPoint(x: 160, y: 90)
        var checks = 0, dispatches = 0
        var failCheck = 0, failDispatch = 0
        func click(front: pid_t?, flags: CGEventFlags = []) throws -> Bool {
            calls.removeAll()
            posted.removeAll()
            sleeps.removeAll()
            checks = 0
            dispatches = 0
            return try sky.click(pid: 42, window: window, at: point, state: 2, flags: flags, frontmost: front, check: {
                checks += 1
                if checks == failCheck { throw Failure("request_timeout") }
            }, dispatch: { post in
                dispatches += 1
                if dispatches == failDispatch { throw Failure("binding_unavailable") }
                post()
            }, post: { event, pid in
                calls.append("public \(pid) \(event.type.rawValue)")
                posted.append(event)
            }, sleep: { sleeps.append($0) })
        }
        try expect(click(front: 7, flags: .maskCommand), "a background click takes the private path")
        try expect(checks == 2 && dispatches == 6, "the click checks before the activation and the mouse-down, and wraps each post")
        let types = [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp].map(\.rawValue)
        try expect(calls == ["record 42 13 1"] + types.flatMap { ["sky 42 \($0)", "public 42 \($0)"] } + ["record 42 13 2"],
                   "the click activates the target, posts each event on both channels and then deactivates the target")
        try expect(sleeps == [0.01, 0.015, 0.001, 0.1, 0.001, 0.1], "the click keeps the recipe's pauses")
        let primer = CGPoint(x: -1, y: -1), local = CGPoint(x: 60, y: 40)
        try expect(posted.map(\.location) == [point, primer, primer, point, point] &&
                   posted.map { locations[ObjectIdentifier($0)] } == [local, primer, primer, local, local],
                   "the primer clicks outside every window and the click uses window-local coordinates")
        try expect(posted.map { fields[ObjectIdentifier($0)]?[1] } == [0, 1, 1, 2, 2] &&
                   posted.map { fields[ObjectIdentifier($0)]?[0] } == [2, 1, 2, 3, 3] &&
                   posted.allSatisfy { event in
                       let set = fields[ObjectIdentifier(event)] ?? [:]
                       return set[3] == 0 && set[7] == 3 && set[40] == 42 && set[51] == 31 && set[91] == 31 && set[92] == 31 &&
                           set[58] == fields[ObjectIdentifier(posted[0])]?[58]
                   }, "every event names the target process and window in one click group")
        try expect(posted.map { $0.flags.contains(.maskCommand) } == [false, false, false, true, true],
                   "only the click itself carries the modifiers")
        try expect(click(front: 42) && !calls.contains { $0.hasPrefix("record") } && posted.count == 5,
                   "a click on the front app sends no activation records")
        refused = -600
        try expect(!click(front: 7) && calls == ["record 42 13 1"] && posted.isEmpty,
                   "a refused activation record sends nothing so the caller can use public events")
        refused = 0
        func pair(_ type: CGEventType) -> [String] { ["sky 42 \(type.rawValue)", "public 42 \(type.rawValue)"] }
        let primerCalls: [String] = pair(.mouseMoved) + pair(.leftMouseDown) + pair(.leftMouseUp)
        let releaseCalls: [String] = pair(.leftMouseDown) + pair(.leftMouseUp) + ["record 42 13 2"]
        failCheck = 2
        try rejects("request_timeout") { _ = try click(front: 7) }
        let expired: [String] = ["record 42 13 1"] + primerCalls + ["record 42 13 2"]
        try expect(calls == expired, "an expired request stops before the mouse-down and still ends the activation")
        failCheck = 0
        failDispatch = 6
        try rejects("binding_unavailable") { _ = try click(front: 7) }
        try expect(Array(calls.suffix(5)) == releaseCalls && posted.last?.location == point,
                   "a refused mouse-up post still releases the button and ends the activation")
        failDispatch = 0

        let down = try require(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
                               "mouse-down")
        let up = try require(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left),
                             "mouse-up")
        let right = try require(CGEvent(mouseEventSource: nil, mouseType: .rightMouseDown, mouseCursorPosition: point,
                                        mouseButton: .right), "right mouse-down")
        down.setIntegerValueField(.mouseEventClickState, value: 3)
        down.flags = .maskShift
        try expect(SkyLight.leftClick([down, up]).map { $0.state == 3 && $0.flags == .maskShift } == true &&
                   SkyLight.leftClick([down]) == nil && SkyLight.leftClick([right, up]) == nil && SkyLight.leftClick([]) == nil,
                   "only a left click batch takes the private path")

        var clock: TimeInterval = 0
        func makeKey(deadline: TimeInterval = .infinity, until focused: @escaping () -> Bool,
                     dispatch: @escaping (() -> Void) throws -> Void = { $0() }) throws -> Bool {
            calls.removeAll()
            sleeps.removeAll()
            clock = 0
            return try sky.makeKey(pid: 42, window: 31, until: focused, deadline: deadline, now: { clock },
                                   dispatch: dispatch, sleep: { sleeps.append($0); clock += $0 })
        }
        var polls = 0
        var wrapped = 0
        try expect(makeKey(until: { polls += 1; return polls == 3 }, dispatch: { wrapped += 1; $0() }) &&
                   calls == ["record 42 13 1", "record 42 1 0", "record 42 2 0", "record 42 13 2"] &&
                   polls == 3 && wrapped == 2 && sleeps == [0.01, 0.01, 0.01],
                   "the key change activates, sends both key records, waits for focus outside the dispatch and deactivates")
        try expect(makeKey(until: { false }) && clock >= 0.3 && clock < 0.33, "an ignored key record stops waiting after 300 ms")
        try expect(makeKey(deadline: 0.05, until: { false }) && clock < 0.08, "the focus wait ends at the request deadline")
        try rejects("binding_unavailable") {
            var posts = 0
            _ = try makeKey(until: { true }, dispatch: { post in
                posts += 1
                if posts == 2 { throw Failure("binding_unavailable") }
                post()
            })
        }
        try expect(calls == ["record 42 13 1", "record 42 13 2"], "a refused key-record post still ends the activation")
        refused = -600
        try expect(!makeKey(until: { true }) && calls == ["record 42 13 1"],
                   "a refused activation record leaves the main window fallback")
    }

    /// Clicks a window of another process that sits behind the front app's key window, then checks the front app
    /// and the window order. Window Server takes the records only from a process with Accessibility.
    @MainActor
    private func backWindowClick() throws {
        guard let sky = SkyLight.shared, DesktopAccess.consoleSessionAvailable(), AXIsProcessTrusted() else {
            print("back-window click check skipped: needs SkyLight input, a console session and Accessibility")
            return
        }
        let app = NSApplication.shared
        let child = Process()
        child.executableURL = Bundle.main.executableURL
        child.arguments = ["--self-test-window"]
        child.standardOutput = FileHandle.nullDevice
        try child.run()
        defer {
            child.terminate()
            child.waitUntilExit()
        }
        let pid = child.processIdentifier
        func wait(_ ready: () -> Bool) -> Bool {
            let deadline = Date().addingTimeInterval(5)
            while !ready() {
                guard Date() < deadline else { return false }
                RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            }
            return true
        }
        func number(_ row: [String: Any]) -> CGWindowID? { (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
        var back: WindowRow?
        _ = wait {
            back = (Windows.onScreen() ?? []).lazy.compactMap { row -> WindowRow? in
                guard (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                      (row[kCGWindowLayer as String] as? NSNumber)?.int32Value == 0,
                      let id = number(row), let bounds = WindowServerRows.bounds(row) else { return nil }
                return WindowRow(id: id, pid: pid, bounds: bounds)
            }.first
            return back != nil
        }
        let target = try require(back, "the child window")
        // The self-test stands in for the person's app: front, with a key window over the left half of the target.
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let cover = NSWindow(contentRect: NSRect(x: target.bounds.minX, y: top - target.bounds.maxY,
                                                 width: target.bounds.width / 2, height: target.bounds.height),
                             styleMask: .titled, backing: .buffered, defer: false)
        cover.isReleasedWhenClosed = false
        _ = app.setActivationPolicy(.regular)
        defer {
            cover.orderOut(nil)
            _ = app.setActivationPolicy(.accessory)
        }
        cover.makeKeyAndOrderFront(nil)
        app.activate(ignoringOtherApps: true)
        let coverID = CGWindowID(cover.windowNumber)
        func order() -> [CGWindowID] { (Windows.onScreen() ?? []).compactMap(number).filter { $0 == coverID || $0 == target.id } }
        func front() -> pid_t? { NSWorkspace.shared.frontmostApplication?.processIdentifier }
        guard wait({ front() == getpid() && order() == [coverID, target.id] }) else {
            print("back-window click check skipped: the self-test could not become the front app")
            return
        }
        try expect(try sky.click(pid: pid, window: target, at: CGPoint(x: target.bounds.maxX - 12, y: target.bounds.midY),
                             state: 1, flags: [], frontmost: getpid()), "Window Server accepts the activation record")
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        try expect(front() == getpid(), "a back-window click keeps the front app")
        try expect(order() == [coverID, target.id], "a back-window click leaves the window behind the front app's window")
    }

    @MainActor
    static func showWindow() -> Never {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 240, height: 160), styleMask: .titled,
                              backing: .buffered, defer: false)
        window.orderFrontRegardless()
        app.run()
        exit(0)
    }

    private func dockInput() throws {
        let display = CGRect(x: 0, y: 0, width: 200, height: 120)
        let bounds = CGRect(x: 20, y: 40, width: 160, height: 80)
        let point = CGPoint(x: bounds.midX, y: bounds.midY)
        let target = WindowRow(id: 7, pid: getpid() == 42 ? 43 : 42, bounds: bounds)
        let dockID: CGWindowID = 20, dockPID: pid_t = 100
        let dockLevel = CGWindowLevelForKey(.dockWindow)
        var dock = stackRow(dockID, dockPID, display, layer: dockLevel, owner: "Dock")
        dock[kCGWindowSharingState as String] = 1
        let normalID: CGWindowID = 8
        let normal = stackRow(normalID, 101, bounds)
        let popupID: CGWindowID = 9, blockerID: CGWindowID = 10, shieldID: CGWindowID = 11
        let popup = stackRow(popupID, target.pid, bounds, layer: 3)
        let blocker = stackRow(blockerID, 101, bounds, layer: 3, owner: "universalAccessAuthWarn")
        let shield = stackRow(shieldID, target.pid, bounds, layer: CGWindowLevelForKey(.screenSaverWindow))
        let spoof = stackRow(21, 101, display, layer: dockLevel, owner: "Dock")
        let path = TrustedDockOverlay.executablePath
        let identity = TrustedDockOverlay.Identity(executablePath: path, canonicalPath: path, identifier: TrustedDockOverlay.identifier)
        func verifyDock(_ row: [String: Any]) -> (() -> Bool)? {
            TrustedDockOverlay.verified(row, expectedCanonicalPath: path) { $0 == dockPID ? (identity, { true }) : nil }
        }
        func verify(_ above: [[String: Any]], at point: CGPoint? = nil, target: WindowRow = target,
                    below: [[String: Any]] = [], displays: [CGRect]? = [display],
                    refresh: ([[String: Any]]) -> [[String: Any]]? = { $0 },
                    trustedDock: ([String: Any]) -> (() -> Bool)? = verifyDock,
                    hit: (CGPoint) -> CGWindowID?) throws {
            let stack = above + [stackRow(target.id, target.pid, target.bounds)] + below
            try WindowInput.verifyStack(stack, target: target, point: point, refreshRows: { refresh(stack) },
                                        isWindowServer: { _ in false }, windowHit: hit,
                                        trustedDock: trustedDock, displayBounds: { displays })
        }

        let overlayRow = stackRow(30, 102, bounds)
        for location in [point, nil] as [CGPoint?] {
            try verify([overlayRow], at: location) { _ in target.id }
            try verify([overlayRow, dock], at: location) { _ in target.id }
            try verify([dock, overlayRow], at: location) { _ in target.id }
        }

        for location in [point, nil] as [CGPoint?] {
            try verify([dock], at: location) { _ in target.id }
            try verify([dock, normal], at: location) { _ in normalID }
            try rejects("window_occluded") { try verify([dock], at: location, below: [dock]) { _ in target.id } }
            for id in [dockID, nil, 0, 999] as [CGWindowID?] {
                try rejects("window_occluded") { try verify([dock], at: location) { _ in id } }
            }
            try rejects("window_occluded") { try verify([spoof], at: location) { _ in target.id } }
            try rejects("window_occluded") { try verify([dock, normal], at: location, below: [normal]) { _ in normalID } }
            try rejects("window_occluded") { try verify([normal, dock], at: location) { _ in normalID } }
            do {
                try verify([dock], at: location, below: [normal]) { _ in normalID }
                throw Failure("self-test: expected the Dock hit test to block input")
            } catch let failure as Failure where failure.code == "window_occluded" {
                try expect(failure.occluder == nil, "a Dock hit behind the target has no occluder")
            }
            try rejects("window_occluded") { try verify([blocker, dock], at: location) { _ in target.id } }
            try rejects("window_occluded") { try verify([dock, blocker], at: location) { _ in target.id } }
            for invalidHit in [stackRow(normalID, dockPID, bounds), stackRow(normalID, 0, bounds),
                               stackRow(normalID, 101, bounds, alpha: 0),
                               stackRow(normalID, 101, bounds.offsetBy(dx: 200, dy: 0))] {
                try rejects("window_occluded") { try verify([dock, invalidHit], at: location) { _ in normalID } }
            }
        }
        try verify([dock, popup]) { _ in popupID }
        try rejects("window_occluded") { try verify([dock, popup], at: point) { _ in popupID } }
        do {
            try verify([dock, blocker]) { _ in blockerID }
            throw Failure("self-test: expected the alert below the Dock to block input")
        } catch let failure as Failure where failure.code == "window_occluded" {
            let occluder = failure.occluder
            try expect(occluder?.pid == 101 && occluder?.layer == 3 && occluder?.window == blockerID &&
                       occluder?.bounds == bounds, "reports the hit-tested alert below the Dock")
        }
        try rejects("window_occluded") { try verify([dock, shield]) { _ in shieldID } }
        let menu101ID: CGWindowID = 12
        let menu101 = stackRow(menu101ID, target.pid, bounds, layer: CGWindowLevelForKey(.popUpMenuWindow))
        try verify([menu101, dock]) { _ in menu101ID }
        try verify([menu101, dock]) { $0 == point ? menu101ID : target.id }
        try rejects("window_occluded") { try verify([menu101, dock]) { $0 == point ? menu101ID : dockID } }
        try rejects("window_occluded") { try verify([menu101, dock], at: point) { _ in menu101ID } }
        try rejects("window_occluded") { try verify([shield, dock]) { _ in shieldID } }
        let edges = [
            CGPoint(x: bounds.minX + 2, y: bounds.midY),
            CGPoint(x: bounds.maxX - 2, y: bounds.midY),
            CGPoint(x: bounds.midX, y: bounds.minY + 2),
            CGPoint(x: bounds.midX, y: bounds.maxY - 2),
        ]
        for edge in edges {
            try rejects("window_occluded") { try verify([dock]) { $0 == edge ? dockID : target.id } }
        }
        let horizontal = CGRect(x: bounds.minX, y: bounds.midY - 2, width: bounds.width, height: 4)
        let vertical = CGRect(x: bounds.midX - 2, y: bounds.minY, width: 4, height: bounds.height)
        for (strip, ends) in [(horizontal, Array(edges.prefix(2))), (vertical, Array(edges.suffix(2)))] {
            let stripDock = stackRow(dockID, dockPID, strip, layer: dockLevel)
            var probes: [CGPoint] = []
            try verify([stripDock]) { probe in
                probes.append(probe)
                return probe == point || ends.contains(probe) ? target.id : nil
            }
            try expect(probes == [point] + ends, "a thin Dock overlap probes the center and both ends")
            for end in ends {
                try rejects("window_occluded") { try verify([stripDock]) { $0 == end ? dockID : target.id } }
            }
        }
        for invalidDisplays in [nil, [], [.infinite], [display, .infinite], [display, .null], [display, .zero],
                                [display, CGRect(x: 0, y: 0, width: -1, height: 1)]] as [[CGRect]?] {
            try rejects("window_occluded") { try verify([dock], displays: invalidDisplays) { _ in target.id } }
        }

        let expected = stackRow(target.id, target.pid, bounds)
        let promoted = stackRow(normalID, 101, bounds, layer: 1)
        let movedDock = stackRow(dockID, dockPID, display.offsetBy(dx: 1, dy: 0), layer: dockLevel)
        let demotedDock = stackRow(dockID, dockPID, display)
        let narrowedHit = stackRow(normalID, 101, bounds.insetBy(dx: 3, dy: 3))
        let invalidRefreshes: [[[String: Any]]?] = [
            nil, [dock, promoted, expected], [dock, normal, blocker, expected],
            [movedDock, normal, expected], [demotedDock, normal, expected], [normal, dock, expected],
            [dock, narrowedHit, expected], [dock, normal, expected, dock],
            [dock, normal, expected, expected], [dock, normal, stackRow(target.id, target.pid, bounds, alpha: 0)],
        ]
        for fresh in invalidRefreshes {
            try rejects("window_occluded") {
                try verify([dock, normal], refresh: { _ in fresh }) { _ in normalID }
            }
        }
        var probeCount = 0, refreshCount = 0
        try verify([dock, normal], refresh: { stack in
            refreshCount += 1
            return probeCount == 5 ? stack : nil
        }) { _ in
            probeCount += 1
            return normalID
        }
        try expect(probeCount == 5 && refreshCount == 1, "Dock revalidation uses every recorded hit after probing")
        var refreshed = false, dockChecks = 0, dockRechecks = 0
        try rejects("window_occluded") {
            try verify([dock], refresh: { stack in
                refreshed = true
                return stack
            }, trustedDock: { row in
                dockChecks += 1
                guard let recheck = verifyDock(row) else { return nil }
                return {
                    dockRechecks += 1
                    return recheck() && !refreshed
                }
            }) { _ in target.id }
        }
        try expect(refreshed && dockChecks == 1 && dockRechecks == 1,
                   "the refreshed stack rejects a changed Dock process after one trust check and one identity recheck")
        let secondDock = stackRow(37, dockPID, display, layer: dockLevel, owner: "Dock")
        var multiChecks = 0, multiRechecks = 0
        try verify([dock, secondDock], trustedDock: { row in
            multiChecks += 1
            guard let recheck = verifyDock(row) else { return nil }
            return {
                multiRechecks += 1
                return recheck()
            }
        }) { _ in target.id }
        try expect(multiChecks == 1 && multiRechecks == 3,
                   "multiple Dock windows for the same PID share one signing check per batch and recheck identity")
        let dockMenu = stackRow(38, dockPID, display, layer: CGWindowLevelForKey(.popUpMenuWindow), owner: "Dock")
        try rejects("window_occluded") {
            try verify([dock, dockMenu]) { _ in target.id }
        }
        for fresh in [[expected], [normal, expected], [expected, normal]] {
            try verify([dock, normal], refresh: { _ in fresh }) { _ in normalID }
        }
        let sameOwnerHit = stackRow(normalID, dockPID, bounds)
        for fresh in [[normal, expected, normal], [sameOwnerHit, expected], [narrowedHit, expected]] {
            try rejects("window_occluded") {
                try verify([dock, normal], refresh: { _ in fresh }) { _ in normalID }
            }
        }
        try verify([dock], refresh: { _ in [expected, dock] }) { _ in target.id }
        let promotedSibling = stackRow(normalID, target.pid, bounds, layer: 1)
        try rejects("window_occluded") {
            try verify([dock, stackRow(normalID, target.pid, bounds)], at: point,
                       refresh: { _ in [promotedSibling, expected] }) { _ in normalID }
        }

        let partial = WindowRow(id: target.id, pid: target.pid, bounds: bounds.offsetBy(dx: 160, dy: 0))
        try verify([stackRow(dockID, dockPID, display.union(partial.bounds), layer: dockLevel)], target: partial) {
            display.contains($0) ? partial.id : nil
        }
        let offscreenDisplay = display.offsetBy(dx: 300, dy: 0)
        let offscreen = WindowRow(id: target.id, pid: target.pid, bounds: bounds.offsetBy(dx: 300, dy: 0))
        try rejects("window_occluded") {
            try verify([stackRow(dockID, dockPID, offscreenDisplay, layer: dockLevel)], target: offscreen) { _ in offscreen.id }
        }

        let secondary = display.offsetBy(dx: -260, dy: 0)
        let spanning = WindowRow(id: target.id, pid: target.pid, bounds: CGRect(x: -120, y: 30, width: 200, height: 60))
        let wideDock = stackRow(dockID, dockPID, display.union(secondary), layer: dockLevel)
        let displays = [display, secondary]
        var hits: [CGPoint] = []
        try verify([wideDock], target: spanning, displays: displays) { probe in
            hits.append(probe)
            return displays.contains { $0.contains(probe) } ? spanning.id : nil
        }
        for screen in displays {
            let rect = spanning.bounds.intersection(screen)
            let probes = hits.filter { rect.contains($0) }
            try expect(probes.count == 5 && probes.contains(CGPoint(x: rect.midX, y: rect.midY)),
                       "each display intersection has its own center and edge probes")
            try rejects("window_occluded") {
                try verify([wideDock], target: spanning, displays: displays) { screen.contains($0) ? dockID : spanning.id }
            }
        }

        let tinyX = CGFloat(1000).nextUp
        let distantDisplay = CGRect(x: tinyX, y: 0, width: 100, height: 120)
        let wideBounds = CGRect(x: bounds.minX, y: bounds.minY, width: tinyX.nextUp - bounds.minX, height: bounds.height)
        let tiny = wideBounds.intersection(distantDisplay)
        try expect(tiny.width == tinyX.ulp && !tiny.contains(CGPoint(x: tiny.midX, y: tiny.midY)),
                   "the second display overlaps by one ULP and its midpoint rounds outside")
        let wideTarget = WindowRow(id: target.id, pid: target.pid, bounds: wideBounds)
        let distantDock = stackRow(dockID, dockPID, display.union(distantDisplay), layer: dockLevel)
        try verify([distantDock], target: wideTarget, displays: [display]) { _ in target.id }
        try rejects("window_occluded") {
            try verify([distantDock], target: wideTarget, displays: [display, distantDisplay]) { _ in target.id }
        }
    }

    private func pointerMotion() throws {
        let origin = CGPoint(x: -100, y: 80)
        func motion(_ dx: CGFloat, reduceMotion: Bool = false) -> PointerMotion {
            PointerMotion(from: origin, to: CGPoint(x: origin.x + dx, y: origin.y), at: 10, bounds: .zero, reduceMotion: reduceMotion)
        }
        try expect(motion(0).duration == 0 && motion(1).duration == 0.12, "pointer duration handles stationary and short moves")
        try expect(abs(motion(100).duration - 0.18) < 1e-12 && abs(motion(400).duration - 0.30) < 1e-12 &&
                   motion(900).duration == 0.40,
                   "pointer duration scales with distance up to its cap")
        let diagonal = PointerMotion(from: .zero, to: CGPoint(x: 180, y: 240), at: 0, bounds: .zero, reduceMotion: false)
        try expect(diagonal.duration == 0.06 + 0.012 * sqrt(300.0), "pointer duration uses Euclidean distance")
        let glide = motion(400)
        let xs = (0...20).map { glide.position(at: 10 + Double($0) * glide.duration / 20).x }
        try expect(xs.first == origin.x && xs.last == glide.to.x && abs(xs[10] - 100) < 1e-9 &&
                   zip(xs, xs.dropFirst()).allSatisfy { $0 < $1 }, "pointer easing is monotonic with exact endpoints")
        try expect(xs[5] < 0 && xs[15] > 200, "pointer accelerates into the midpoint and decelerates out of it")
        try expect(glide.position(at: 9) == origin && glide.position(at: 11) == glide.to, "pointer positions clamp to the journey")
        let now = 10.0625
        let destination = CGPoint(x: -180, y: -200)
        let retargeted = glide.retarget(to: destination, at: now, reduceMotion: false)
        try expect(retargeted.position(at: now) == glide.position(at: now) && retargeted.position(at: retargeted.endsAt) == destination,
                   "mid-flight retarget begins at the visible position")
        let reduced = glide.retarget(to: destination, at: now, reduceMotion: true)
        try expect(reduced.duration == 0 && reduced.position(at: now) == destination, "reduce motion snaps to the new destination")
        let shortStep = CGPoint(x: glide.position(at: now).x + 3, y: glide.position(at: now).y)
        let shortDrag = glide.retarget(to: shortStep, at: now, reduceMotion: false, followingDrag: true)
        let longDrag = glide.retarget(to: destination, at: now, reduceMotion: false, followingDrag: true)
        let farDrag = PointerMotion(from: .zero, to: CGPoint(x: 800, y: 0), at: 0,
                                    bounds: CGRect(x: 0, y: 0, width: 1000, height: 200),
                                    reduceMotion: false, followingDrag: true)
        let dragDistance = hypot(longDrag.to.x - longDrag.from.x, longDrag.to.y - longDrag.from.y)
        try expect(shortDrag.duration == 0.04 &&
                   longDrag.duration == 0.02 * sqrt(dragDistance) &&
                   farDrag.duration == 0.45,
                   "drag follow stays snappy on short live steps and scales with distance up to 0.45s")
        let nearby = CGPoint(x: glide.to.x + 0.25, y: glide.to.y)
        let reused = glide.retarget(to: nearby, at: now, reduceMotion: false)
        try expect(reused.endsAt == glide.endsAt && reused.position(at: now) == glide.position(at: now),
                   "nearby destinations preserve glide progress")

        let size = CGSize(width: 72, height: 72), hotspot = CGPoint(x: 34, y: 34)
        for (point, expected) in [
            (CGPoint(x: 100, y: 60), CGPoint(x: 66, y: 802)),
            (CGPoint(x: -300, y: -540), CGPoint(x: -334, y: 1402)),
            (CGPoint(x: 1800, y: 1050), CGPoint(x: 1766, y: -188)),
        ] {
            try expect(PointerMotion.windowOrigin(for: point, mainDisplayHeight: 900, size: size, hotspot: hotspot) == expected,
                       "AppKit panel origin aligns its hotspot on the main and offset displays")
        }
        for (progress, duration) in [(PointerMotion.pressProgress, 0.32), (PointerMotion.scrollProgress, 0.40)] {
            try expect(progress(-1) == 0 && progress(0) == 0 && progress(duration / 2) == 0.5 &&
                       progress(duration) == 1 && progress(2) == 1, "pointer cues clamp progress before and after their active duration")
        }
        let scroll = PointerMotion.scrollDirection(x: -3, y: 4)
        try expect(scroll == CGVector(dx: -0.6, dy: 0.8) &&
                   PointerMotion.scrollDirection(x: 0, y: -20) == CGVector(dx: 0, dy: -1) &&
                   PointerMotion.scrollDirection(x: 0, y: 0) == .zero, "scroll cues preserve normalized direction and handle zero")
    }

    private func pointerCurves() throws {
        let frames = 1_000
        let times = (0...frames).map { CGFloat($0) / CGFloat(frames) }
        let rest = times.map { PointerMotion.progress($0, initialSpeed: 0) }
        let carry = times.map { PointerMotion.progress($0, initialSpeed: 1) }
        for progress in [rest, carry] {
            try expect(progress.first?.position == 0 && progress.last?.position == 1 &&
                       zip(progress, progress.dropFirst()).allSatisfy { $0.position < $1.position },
                       "quintic progress increases between exact endpoints")
        }
        let restPeak = rest.indices.max { rest[$0].velocity < rest[$1].velocity }
        let carryPeak = try require(carry.indices.max { carry[$0].velocity < carry[$1].velocity }, "retarget velocity peak")
        try expect(rest.first?.velocity == 0 && rest.last?.velocity == 0 && restPeak == 500 &&
                   zip(rest.prefix(500), rest.dropFirst().prefix(500)).allSatisfy { $0.velocity < $1.velocity } &&
                   zip(rest[500...], rest[501...]).allSatisfy { $0.velocity > $1.velocity },
                   "the minimum-jerk clock accelerates from rest and decelerates back to rest")
        try expect(carry.first?.velocity == 1 && carry.last?.velocity == 0 && (398...402).contains(carryPeak),
                   "the retarget clock carries initial velocity and peaks earlier")

        let bounds = CGRect(x: -1_100, y: -700, width: 1_800, height: 1_400)
        let from = CGPoint(x: -650, y: 0), to = CGPoint(x: 0, y: 0)
        let arc = PointerMotion(from: from, to: to, at: 0, bounds: bounds, reduceMotion: false, seed: 0)
        let elbow = PointerMotion(from: from, to: to, at: 0, bounds: bounds, reduceMotion: false, seed: 1)
        let arcPoints = times.map { arc.position(at: $0 * arc.duration) }
        let elbowPoints = times.map { elbow.position(at: $0 * elbow.duration) }
        try expect(arcPoints.allSatisfy { bounds.contains($0) } && elbowPoints.allSatisfy { bounds.contains($0) },
                   "both path families stay in the verified Quartz bounds with a negative display origin")
        let arcHeight = try require(arcPoints.map { abs($0.y) }.max(), "arc height")
        try expect((0.22...0.36).contains(arcHeight / 650) && arcPoints.contains { $0.x < from.x - 1 } &&
                   arcPoints.contains { $0.x > to.x + 1 }, "the arc bows laterally, counter-swings, and settles from overshoot")
        let beforeTurn = try require(rest.firstIndex { $0.position >= 0.25 }, "elbow approach")
        let afterTurn = try require(rest.firstIndex { $0.position >= 0.45 }, "elbow exit")
        let first = elbow.sample(at: times[beforeTurn] * elbow.duration).velocity
        let second = elbow.sample(at: times[afterTurn] * elbow.duration).velocity
        let turn = abs(atan2(first.dx * second.dy - first.dy * second.dx, first.dx * second.dx + first.dy * second.dy))
        try expect((75 * .pi / 180...100 * .pi / 180).contains(turn) &&
                   zip(elbowPoints, elbowPoints.dropFirst()).allSatisfy { $0.x <= $1.x + 1e-8 },
                   "the seeded elbow concentrates a near-right-angle turn without backing up")

        var animation = PointerAnimation(point: from, now: 0, bounds: bounds, seed: 0)
        animation.receive(.move(to), at: 0, reduceMotion: false)
        try expect(times.map { animation.position(at: $0 * elbow.duration) } == elbowPoints,
                   "each binding advances its deterministic motion seed on the next glide")
        let clock = arc.duration * 0.35, newPoint = CGPoint(x: 350, y: 200)
        let changed = arc.retarget(to: newPoint, at: clock, reduceMotion: false)
        let before = arc.sample(at: clock), after = changed.sample(at: clock)
        try expect(before.position == after.position &&
                   hypot(before.velocity.dx - after.velocity.dx, before.velocity.dy - after.velocity.dy) < 1e-6 &&
                   abs(before.velocity.dy) > 1, "a feasible retarget preserves the in-flight position and both velocity components")
        let step = 1e-6
        let next = changed.position(at: clock + step)
        try expect(hypot((next.x - after.position.x) / step - before.velocity.dx,
                         (next.y - after.position.y) / step - before.velocity.dy) < 0.02,
                   "the new curve leaves the retarget along the incoming velocity")

        let retargetTime = elbow.duration / 2
        let incoming = elbow.sample(at: retargetTime)
        let shortTarget = CGPoint(x: incoming.position.x + 2, y: incoming.position.y)
        let short = elbow.retarget(to: shortTarget, at: retargetTime, reduceMotion: false)
        let shortStart = short.sample(at: retargetTime)
        try expect(shortStart.position == incoming.position &&
                   hypot(shortStart.velocity.dx - incoming.velocity.dx, shortStart.velocity.dy - incoming.velocity.dy) < 1e-6,
                   "a two-point retarget carries the full incoming velocity vector")
        let shortStep = 1e-9
        let shortNext = short.position(at: retargetTime + shortStep)
        let shortLater = short.position(at: retargetTime + 2 * shortStep)
        let shortDX = (4 * (shortNext.x - shortStart.position.x) - (shortLater.x - shortStart.position.x)) / (2 * shortStep)
        let shortDY = (4 * (shortNext.y - shortStart.position.y) - (shortLater.y - shortStart.position.y)) / (2 * shortStep)
        try expect(hypot(shortDX - incoming.velocity.dx, shortDY - incoming.velocity.dy) < 0.01,
                   "the short retarget leaves along the incoming velocity")
        let shortPoints = times.map { short.position(at: retargetTime + $0 * short.duration) }
        try expect(shortPoints.first == incoming.position && shortPoints.last == shortTarget &&
                   shortPoints.allSatisfy { bounds.contains($0) && $0.x <= shortTarget.x } &&
                   zip(shortPoints, shortPoints.dropFirst()).allSatisfy { $0.x <= $1.x + 1e-10 } &&
                   short.sample(at: short.endsAt).velocity == .zero,
                   "a short forward retarget advances within bounds and arrives at rest")

        let narrow = CGRect(x: -700, y: -2, width: 800, height: 4)
        let fitted = PointerMotion(from: from, to: to, at: 0, bounds: narrow, reduceMotion: false, seed: 1)
        try expect(times.allSatisfy { narrow.contains(fitted.position(at: $0 * fitted.duration)) },
                   "a tight window fits the sampled path inside its edges")
        let movedBounds = CGRect(x: -100, y: -100, width: 800, height: 400)
        let fallback = arc.retarget(to: to, at: 0, bounds: movedBounds, reduceMotion: false)
        try expect(fallback.position(at: 0) == from && times.allSatisfy { fallback.position(at: $0 * fallback.duration).y == 0 } &&
                   fallback.position(at: fallback.endsAt) == to, "an old hotspot outside a newly verified window travels directly")
        let shiftedBounds = bounds.offsetBy(dx: 1_300, dy: 0)
        let shifted = arc.retarget(to: newPoint, at: clock, bounds: shiftedBounds, reduceMotion: false)
        try expect(!shiftedBounds.contains(before.position) && shiftedBounds.contains(newPoint) &&
                   shifted.position(at: clock) == before.position && shifted.position(at: shifted.endsAt) == newPoint,
                   "moving the window mid-glide preserves the visible hotspot and reaches the updated destination")
        let dx = newPoint.x - before.position.x, dy = newPoint.y - before.position.y
        try expect(zip(times, rest).allSatisfy { time, progress in
            let sample = shifted.sample(at: clock + time * shifted.duration)
            let expected = CGPoint(x: before.position.x + dx * progress.position, y: before.position.y + dy * progress.position)
            return hypot(sample.position.x - expected.x, sample.position.y - expected.y) < 1e-8 &&
                sample.velocity.dx.isFinite && sample.velocity.dy.isFinite
        }, "the out-of-bounds hotspot follows a finite straight segment into the moved window")
        animation.advance(to: 0.1, reduceMotion: true)
        try expect(animation.position(at: 0.1) == to && !animation.isAnimating(at: 0.1),
                   "enabling reduced motion mid-elbow snaps directly to its destination")
    }

    private func pointerKinematics() throws {
        let bounds = CGRect(x: -1_100, y: -700, width: 1_800, height: 1_400)
        let from = CGPoint(x: -650, y: 0), to = CGPoint.zero
        func speed(_ sample: PointerMotion.Sample) -> CGFloat { hypot(sample.velocity.dx, sample.velocity.dy) }
        func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }
        func curvature(_ samples: [PointerMotion.Sample], at i: Int) -> CGFloat {
            let a = samples[i - 1], b = samples[i], c = samples[i + 1]
            let turn = abs(atan2(a.velocity.dx * c.velocity.dy - a.velocity.dy * c.velocity.dx,
                                 a.velocity.dx * c.velocity.dx + a.velocity.dy * c.velocity.dy))
            return turn / (distance(a.position, b.position) + distance(b.position, c.position))
        }

        let arc = PointerMotion(from: from, to: to, at: 0, bounds: bounds, reduceMotion: false, seed: 0)
        let tiny = PointerMotion(from: .zero, to: CGPoint(x: 1e-7, y: 0), at: 0, bounds: bounds, reduceMotion: false)
        for motion in [arc, tiny] {
            let averageSpeed = distance(motion.from, motion.to) / motion.duration
            let interior = (1..<1_000).map { Double($0) * motion.duration / 1_000 } + [0.69450437]
            let step = 1e-6
            for time in interior where time < motion.endsAt - step {
                let sample = motion.sample(at: time)
                let before = motion.position(at: time - step), after = motion.position(at: time + step)
                let error = hypot((after.x - before.x) / (2 * step) - sample.velocity.dx,
                                  (after.y - before.y) / (2 * step) - sample.velocity.dy)
                try expect(error < 2e-5 * max(speed(sample), 1e-3 * averageSpeed),
                           "velocity matches the position derivative for \(motion.from) to \(motion.to) at \(time) s")
            }
        }

        // Ultra-short and subnormal high-speed retargets stay numerically stable with finite velocity.
        let nanoRetarget = PointerMotion(from: .zero, to: CGPoint(x: 1e-16, y: 0), at: 0, bounds: bounds,
                                         reduceMotion: false, seed: 1, initialVelocity: CGVector(dx: 2_024, dy: 0))
        let nanoTime = 1e-18 * nanoRetarget.duration
        let nanoSample = nanoRetarget.sample(at: nanoTime)
        let nanoDt = 1e-21 * nanoRetarget.duration
        let nanoBefore = nanoRetarget.position(at: nanoTime - nanoDt)
        let nanoAfter = nanoRetarget.position(at: nanoTime + nanoDt)
        let nanoError = hypot((nanoAfter.x - nanoBefore.x) / (2 * nanoDt) - nanoSample.velocity.dx,
                              (nanoAfter.y - nanoBefore.y) / (2 * nanoDt) - nanoSample.velocity.dy)
        try expect(nanoSample.velocity.dx.isFinite && nanoSample.velocity.dy.isFinite &&
                   nanoError < 1e-3 * max(1, speed(nanoSample)),
                   "high-speed retarget keeps accurate derivative even when 1 - t rounds to 1")
        let subnormalRetarget = PointerMotion(from: .zero, to: CGPoint(x: 1e-309, y: 0), at: 0, bounds: bounds,
                                              reduceMotion: false, seed: 1, initialVelocity: CGVector(dx: 2_024, dy: 0))
        let subnormalStart = subnormalRetarget.sample(at: 0)
        try expect(subnormalStart.position.x.isFinite && subnormalStart.position.y.isFinite &&
                   subnormalStart.velocity.dx.isFinite && subnormalStart.velocity.dy.isFinite,
                   "subnormal retarget never overflows initialProgressSpeed into NaN")

        let elbowSeed: UInt64 = 1
        let arcSeed: UInt64 = 7
        for seed in [elbowSeed, arcSeed] {
            let motion = PointerMotion(from: from, to: to, at: 0, bounds: bounds, reduceMotion: false, seed: seed)
            let frames = 110
            let samples = (0...frames).map { motion.sample(at: Double($0) / Double(frames) * motion.duration) }
            let speeds = samples.map(speed)
            let arcLength = zip(samples, samples.dropFirst()).reduce(0.0) { $0 + distance($1.0.position, $1.1.position) }
            let expectedDuration = min(0.45, max(0.12, 0.06 + 0.012 * sqrt(max(650, arcLength * 0.85))))
            try expect(abs(motion.duration - expectedDuration) < 0.001, "curved motion paces its sampled arc length")
            try expect(samples.first?.position == from && samples.last?.position == to && speeds.first == 0 && speeds.last == 0,
                       "curved motion starts and ends at rest at the exact points")
            try expect(speeds.allSatisfy(\.isFinite) && samples.allSatisfy { bounds.insetBy(dx: 1, dy: 1).contains($0.position) },
                       "curved motion stays strictly inside the window with finite velocity")

            let apex = try require((2..<frames).max { curvature(samples, at: $0) < curvature(samples, at: $1) }, "curvature apex")
            if seed == elbowSeed {
                let first = try require((0..<apex).max { speeds[$0] < speeds[$1] }, "first leg speed peak")
                let second = try require(((apex + 1)...frames).max { speeds[$0] < speeds[$1] }, "second leg speed peak")
                try expect(first > 0 && second < frames && [first, second].allSatisfy {
                    speeds[$0 - 1] < speeds[$0] && speeds[$0 + 1] < speeds[$0]
                } && speeds[apex] < 0.65 * min(speeds[first], speeds[second]),
                           "a sharp elbow brakes at its curvature apex between two interior speed peaks")
                try expect(zip(samples, samples.dropFirst()).allSatisfy { $0.position.x < $1.position.x },
                           "the rounded elbow advances through both legs without backtracking")
            } else {
                let apexCurvature = curvature(samples, at: apex)
                try expect([(1..<apex), ((apex + 1)..<frames)].allSatisfy { leg in
                    leg.contains { curvature(samples, at: $0) < 0.25 * apexCurvature && speeds[apex] < 0.9 * speeds[$0] }
                }, "the arc moves faster on its flatter approach and exit than at the curvature apex")
                let uniform = (0...1_000).map { motion.uniformParameterSample(at: CGFloat($0) / 1_000) }
                let reference = try require(uniform.min {
                    distance($0.position, samples[apex].position) < distance($1.position, samples[apex].position)
                }, "uniform motion at the same arc apex")
                try expect(speeds[apex] < 0.9 * speed(reference), "curvature braking reduces speed relative to uniform parameter motion at the same point")
                let peak = speeds.max() ?? 0
                try expect(zip(speeds, speeds.dropFirst()).allSatisfy { abs($0 - $1) < 0.12 * peak },
                           "arc speed changes smoothly across adjacent frames")
            }

            let time = motion.duration * (seed == elbowSeed ? Double(apex) / Double(frames) : 0.35)
            let before = motion.sample(at: time)
            let redirected = motion.retarget(to: CGPoint(x: 350, y: 200), at: time, reduceMotion: false)
            let after = redirected.sample(at: time)
            try expect(after.position == before.position && speed(before) > 1 &&
                       hypot(after.velocity.dx - before.velocity.dx, after.velocity.dy - before.velocity.dy) < 1e-6,
                       "retargeting from either path family carries the incoming velocity vector")
            let step = 1e-6
            let next = redirected.position(at: time + step)
            try expect(hypot((next.x - after.position.x) / step - before.velocity.dx,
                             (next.y - after.position.y) / step - before.velocity.dy) < 0.02,
                       "the outgoing trajectory agrees with the inherited physical velocity")
        }
    }

    @MainActor
    private func pointerAppearance() throws {
        let size = PointerView.cursorSize, hotspot = PointerView.hotspot
        let panel = CGRect(origin: .zero, size: size)
        let view = PointerView(frame: panel, showsCursor: true)
        let arrow = PointerView.arrow
        let cubicCount = (0..<arrow.elementCount).filter { arrow.element(at: $0) == .cubicCurveTo }.count
        let ink = arrow.bounds.offsetBy(dx: hotspot.x, dy: hotspot.y)
            .insetBy(dx: -arrow.lineWidth / 2, dy: -arrow.lineWidth / 2)
        let shadow = PointerView.arrowShadow
        let blur = 3 * shadow.shadowBlurRadius
        let spread = ink.offsetBy(dx: shadow.shadowOffset.width, dy: -shadow.shadowOffset.height)
            .insetBy(dx: -blur, dy: -blur)
        try expect(view.isFlipped && cubicCount == 4 && ink.contains(hotspot) &&
                   panel.insetBy(dx: 4, dy: 4).contains(spread),
                   "the rounded tip lands at the flipped view hotspot with room for the downwards shadow")
        try expect(PointerView.effectSize == CGSize(width: 72, height: 72), "cue panels keep their own dimensions")

        for scale in [1, 2] {
            let width = Int(size.width) * scale, height = Int(size.height) * scale
            let context = try require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                                  bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                                      CGBitmapInfo.byteOrder32Big.rawValue), "cursor raster")
            context.translateBy(x: 0, y: CGFloat(height))
            context.scaleBy(x: CGFloat(scale), y: -CGFloat(scale))
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
            view.draw(panel)
            NSGraphicsContext.restoreGraphicsState()
            let pixels = try require(context.data, "cursor pixels").assumingMemoryBound(to: UInt8.self)
            var painted = CGRect.null
            for y in 0..<height {
                for x in 0..<width where pixels[(y * width + x) * 4 + 3] > 0 {
                    painted = painted.union(CGRect(x: x, y: y, width: 1, height: 1))
                }
            }
            let paintedPoints = painted.applying(CGAffineTransform(scaleX: 1 / CGFloat(scale), y: 1 / CGFloat(scale)))
            try expect(!painted.isNull && panel.insetBy(dx: 4, dy: 4).contains(paintedPoints) &&
                       paintedPoints.maxY - ink.maxY > ink.minY - paintedPoints.minY,
                       "the rendered shadow extends downwards and clears the panel edge at \(scale)x")
        }
    }

    private func pointerApproach() throws {
        let bounds = CGRect(x: -100, y: -100, width: 650, height: 200)
        let a = CGPoint.zero, b = CGPoint(x: 400, y: 0), c = CGPoint(x: 0, y: 80)
        var plan = GlidePlan()
        try expect(plan.arrival(at: a, binding: "p", now: 1, reduceMotion: false) == 1,
                   "the first approach on a binding has no glide because the overlay appears at its target")
        let toB = plan.arrival(at: b, binding: "p", now: 1, reduceMotion: false)
        try expect(toB == 1 + PointerMotion.glideDuration(distance: 400), "the glide budget follows the distance")
        let midway = 1 + (toB - 1) / 2
        let toC = plan.arrival(at: c, binding: "p", now: midway, reduceMotion: false)
        try expect(abs(toC - midway - PointerMotion.glideDuration(distance: hypot(200, 80))) < 1e-9,
                   "a redirect budgets from the estimated mid-glide position")
        try expect(plan.arrival(at: b, binding: "p", now: toC, reduceMotion: true) == toC,
                   "reduced motion has no glide budget")
        plan.clear(binding: "p")
        try expect(plan.arrival(at: c, binding: "p", now: toC, reduceMotion: false) == toC,
                   "a hidden binding starts without a glide")

        var animation = PointerAnimation(point: a, now: 1, bounds: bounds)
        animation.receive(.approach(b, toB), at: 1, reduceMotion: false)
        try expect(animation.position(at: toB) == b && animation.position(at: toB - 0.05) != b,
                   "the overlay arrives exactly at the requested deadline")
        let before = animation.position(at: midway)
        animation.receive(.approach(c, toC), at: midway, reduceMotion: false)
        let path = stride(from: midway, through: toC, by: 1.0 / 240).map { animation.position(at: $0) }
        try expect(hypot(animation.position(at: midway).x - before.x, animation.position(at: midway).y - before.y) < 0.001 &&
                   path.allSatisfy { $0.x < 300 } && animation.position(at: toC) == c,
                   "a redirect bends from the current position toward the new target without reaching the old one")

        let late = toC + 1
        animation.receive(.approach(a, late - 0.1), at: late, reduceMotion: false)
        try expect(animation.position(at: late) == a, "a deadline that has passed places the cursor immediately")

        var now = late
        var sleeps: [TimeInterval] = []
        var liveChecks = 0
        func wait(_ arrival: TimeInterval, live: () throws -> Void) throws {
            try waitForPointerArrival(arrival, live: live, now: { now }, sleep: {
                sleeps.append($0)
                now += $0
            })
        }
        let arrival = now + 0.2
        animation.receive(.approach(b, arrival), at: now, reduceMotion: false)
        try wait(arrival) { liveChecks += 1 }
        try expect(now == arrival && sleeps.count > 1 && sleeps.allSatisfy { $0 > 0 && $0 <= 0.016 } &&
                   liveChecks == sleeps.count - 1, "the wait checks liveness between slices and stops at arrival")
        animation.receive(.click(b, .left, 1), at: now, reduceMotion: false)
        try expect(animation.click?.startedAt == arrival && animation.click?.visibleCue(at: now)?.progress == 0,
                   "a click at arrival starts its pulse immediately")

        sleeps.removeAll()
        let cutoff = now + 0.5
        try wait(now + 10) {}
        try expect(now == cutoff, "the pointer wait is capped at 500 ms")
        var limited = GlidePlan()
        _ = limited.arrival(at: a, binding: "p", now: now, reduceMotion: false)
        try expect(limited.arrival(at: b, binding: "p", now: now, reduceMotion: false, until: now + 0.05) == now + 0.05,
                   "a caller's limit shortens the glide itself, not only the wait")
        limited.settle(at: c, binding: "p", now: now)
        try expect(limited.arrival(at: c, binding: "p", now: now, reduceMotion: false) == now,
                   "a finished drag leaves the cursor at its end point")

        let slow = PointerMotion(from: a, to: b, at: now, bounds: bounds, reduceMotion: false, deadline: now + 0.4)
        try expect(slow.retarget(to: b, at: now, reduceMotion: false, deadline: now + 0.2).endsAt == now + 0.2 &&
                   slow.retarget(to: b, at: now, reduceMotion: false, deadline: now + 0.6).endsAt == now + 0.4,
                   "an earlier deadline for the same target shortens the glide and a later one keeps it")
        try expect(PointerMotion(from: a, to: b, at: now, bounds: bounds, reduceMotion: false, deadline: .infinity).endsAt == now,
                   "a non-finite deadline places the cursor immediately")

        animation.receive(.dragStart(a, .left), at: now, reduceMotion: false)
        animation.receive(.dragEnd(c), at: now, reduceMotion: false)
        animation.receive(.approach(b, now + 0.2), at: now, reduceMotion: false)
        try expect(animation.pressed == nil && animation.position(at: now + 0.2) == b,
                   "an approach right after a dispatched drag ends the visual drag and glides to the new target")
        animation.receive(.dragStart(a, .left), at: now, reduceMotion: true)
        animation.receive(.approach(c, now + 0.2), at: now, reduceMotion: true)
        try expect(animation.position(at: now) == c, "reduced motion places the cursor at the new target even behind a drag")
    }

    private func pointerFeedback() throws {
        let bounds = CGRect(x: -100, y: -100, width: 650, height: 200)
        let a = CGPoint(x: 120, y: 0), b = CGPoint(x: 280, y: 0)
        var drag = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        drag.receive(.dragStart(a, .right), at: 0, reduceMotion: false)
        drag.receive(.dragMove(b), at: 0.008, reduceMotion: false)
        drag.receive(.dragEnd(b), at: 0.009, reduceMotion: false)
        let frames = (1...65).map { index in
            let time = Double(index) / 60
            drag.advance(to: time, reduceMotion: false)
            return (point: drag.position(at: time), pressed: drag.pressed)
        }
        try expect(frames.contains { $0.point.x > 0 && $0.point.x < a.x && $0.pressed == nil },
                   "one-step drag glides from the current cursor to the drag start")
        let intermediateDragFrames = frames.filter { $0.point.x > a.x && $0.point.x < b.x && $0.pressed == .right }
        try expect(frames.contains { $0.point == a && $0.pressed == .right } &&
                   intermediateDragFrames.count >= 10,
                   "one-step drag shows the pressed phase at the start and visibly travels across intermediate frames")
        try expect(frames.filter { $0.pressed == .right }.count >= 12 &&
                   frames.contains { $0.point == b && $0.pressed == .right } &&
                   frames.last?.point == b && frames.last?.pressed == nil,
                   "one-step drag holds the press through the endpoint before releasing")

        drag.receive(.dragStart(b, .left), at: 1, reduceMotion: false)
        drag.advance(to: 1, reduceMotion: false)
        try expect(drag.pressed == .left, "drag is visibly pressed before aborting")
        drag.receive(.dragCancel(b), at: 1.01, reduceMotion: false)
        drag.advance(to: 1.01, reduceMotion: false)
        try expect(drag.pressed == nil && !drag.isAnimating(at: 1.01), "drag cancellation clears the press immediately")
        drag.receive(.dragStart(a, .left), at: 2, reduceMotion: true)
        drag.receive(.dragMove(b), at: 2.008, reduceMotion: true)
        drag.receive(.dragEnd(b), at: 2.009, reduceMotion: true)
        drag.advance(to: 2.02, reduceMotion: true)
        try expect(drag.position(at: 2.02) == b && drag.pressed == .left,
                   "reduced motion removes drag travel while retaining the pressed phase")

        var scroll = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        let arrival = PointerMotion(from: .zero, to: a, at: 0, bounds: bounds, reduceMotion: false, seed: 1).endsAt
        let firstArrivedFrame = Int(ceil(arrival * 60))
        let scrollFrames = (0..<30).map { index in
            let time = Double(index) / 60
            scroll.receive(.scroll(a, 0, -12), at: time, reduceMotion: false)
            scroll.advance(to: time, reduceMotion: false)
            return (point: scroll.position(at: time), cue: scroll.scroll?.visibleCue(at: time))
        }
        try expect(scrollFrames[0].cue == nil && scrollFrames[1...].allSatisfy {
            $0.cue?.kind == .scroll(CGVector(dx: 0, dy: -1))
        } && scrollFrames[firstArrivedFrame...].allSatisfy { $0.point == a },
                   "same-point scrolling shows the cue from the second event while the cursor glides to the anchor")
        scroll.receive(.move(b), at: 0.5, reduceMotion: false)
        scroll.advance(to: 0.53, reduceMotion: false)
        try expect(scroll.position(at: 0.53) != a && scroll.scroll?.point == a &&
                   scroll.scroll?.visibleCue(at: 0.53) != nil, "scroll stays visible at its anchor during a move")
        let settled = PointerMotion(from: a, to: b, at: 0.5, bounds: bounds, reduceMotion: false, seed: 2).endsAt
        scroll.advance(to: settled, reduceMotion: false)
        try expect(scroll.position(at: settled) == b, "cursor reaches the next scroll anchor")
        let afterScroll = 29.0 / 60 + 0.40 + 1.0 / 120
        scroll.advance(to: afterScroll, reduceMotion: false)
        try expect(scroll.scroll == nil, "scroll expires after the last event")
        scroll.receive(.scroll(b, 0, 12), at: afterScroll, reduceMotion: false)
        try expect(scroll.scroll?.visibleCue(at: afterScroll) != nil, "scroll at the current position is visible immediately")

        var click = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        let clickArrival = PointerMotion(from: .zero, to: a, at: 0, bounds: bounds, reduceMotion: false, seed: 1).endsAt
        click.receive(.click(a, .middle, 2), at: 0, reduceMotion: false)
        click.receive(.move(b), at: 0.10, reduceMotion: false)
        let whileGliding = clickArrival + 1.0 / 120
        click.advance(to: whileGliding, reduceMotion: false)
        try expect(click.position(at: whileGliding).x > a.x && click.position(at: whileGliding).x < b.x &&
                   click.click?.point == a && click.click?.visibleCue(at: whileGliding)?.kind == .press(.middle, 2),
                   "click ripple appears at its anchor while the cursor glides to a different point")
        let duringClick = clickArrival + 0.25
        click.receive(.scroll(b, 0, 12), at: duringClick, reduceMotion: false)
        click.advance(to: duringClick, reduceMotion: false)
        try expect(click.click?.visibleCue(at: duringClick) != nil && click.scroll?.visibleCue(at: duringClick) != nil,
                   "click and scroll remain visible on independent timelines")
        let beforeClickExpiry = clickArrival + 0.32 - 1.0 / 120
        click.advance(to: beforeClickExpiry, reduceMotion: false)
        try expect(click.click?.visibleCue(at: beforeClickExpiry)?.kind == .press(.middle, 2),
                   "click remains visible one frame before expiry")
        let afterClick = clickArrival + 0.32 + 1.0 / 120
        click.advance(to: afterClick, reduceMotion: false)
        try expect(click.click == nil && click.scroll?.visibleCue(at: afterClick) != nil,
                   "click expires independently of later movement and scrolling")

        var multiClick = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        let multiArrival = PointerMotion(from: .zero, to: a, at: 0, bounds: bounds, reduceMotion: false, seed: 1).endsAt
        multiClick.receive(.click(a, .left, 1), at: 0, reduceMotion: false)
        multiClick.receive(.click(a, .left, 2), at: 0.001, reduceMotion: false)
        multiClick.receive(.click(a, .left, 3), at: 0.002, reduceMotion: false)
        for mid in [0.02, multiArrival / 2, multiArrival - 1.0 / 120] {
            multiClick.advance(to: mid, reduceMotion: false)
            try expect(multiClick.click?.visibleCue(at: mid) == nil,
                       "multi-click ripple waits until the cursor finishes gliding to the anchor")
        }
        multiClick.advance(to: multiArrival, reduceMotion: false)
        try expect(multiClick.position(at: multiArrival) == a &&
                   multiClick.click?.visibleCue(at: multiArrival)?.kind == .press(.left, 3),
                   "multi-click ripple plays at arrival with the final click count")
    }

    private func pointerDrag() throws {
        let bounds = CGRect(x: 0, y: 0, width: 1200, height: 800)
        let start = CGPoint(x: 1050, y: 100), end = CGPoint(x: 1100, y: 100)
        var drag = PointerAnimation(point: CGPoint(x: 50, y: 100), now: 0, bounds: bounds, seed: 7)
        drag.advance(to: 0, reduceMotion: false)
        drag.receive(.dragStart(start, .right), at: 0, reduceMotion: false)
        drag.receive(.dragMove(end), at: 0.002, reduceMotion: false)
        drag.receive(.dragEnd(end), at: 0.004, reduceMotion: false)
        var cancelled = drag
        cancelled.receive(.dragCancel(end), at: 0.005, reduceMotion: false)

        var pressed: [CGPoint] = []
        var firstIdle: TimeInterval?
        var firstFade: TimeInterval?
        var firstDismiss: TimeInterval?
        var cancelledPress = false
        for step in 1...540 {
            let time = Double(step) / 60
            drag.advance(to: time, reduceMotion: false)
            cancelled.advance(to: time, reduceMotion: false)
            if drag.pressed == .right { pressed.append(drag.position(at: time)) }
            if cancelled.pressed != nil { cancelledPress = true }
            if firstIdle == nil, !drag.isAnimating(at: time) { firstIdle = time }
            if firstFade == nil, drag.idleOpacity(at: time, reduceMotion: false) < 1 { firstFade = time }
            if firstDismiss == nil, drag.shouldDismiss(at: time) { firstDismiss = time }
        }
        try expect(pressed.count >= 7 && pressed.first == start && pressed.last == end,
                   "a fast drag shows at least seven pressed frames from its start to its end")
        try expect(!cancelledPress, "cancelling a drag clears its press")
        let idleStart = try require(firstIdle, "idle timing begins after the drag finishes")
        let fadeStart = try require(firstFade, "idle fade begins after the idle hold")
        let dismissAt = try require(firstDismiss, "overlay dismisses after the fade completes")
        let expectedFade = idleStart + PointerAnimation.idleDuration - PointerAnimation.fadeDuration
        let expectedDismiss = idleStart + PointerAnimation.idleDuration
        try expect(fadeStart > expectedFade - 1e-9 && fadeStart <= expectedFade + 1.0 / 60 + 1e-9 &&
                   dismissAt >= expectedDismiss - 1e-9 && dismissAt <= expectedDismiss + 1.0 / 60 + 1e-9,
                   "idle fade starts at 2.6s and dismissal triggers at 2.8s after the drag finishes")
    }

    private func pointerPulseBursts() throws {
        let bounds = CGRect(x: -100, y: -100, width: 650, height: 200)
        let a = CGPoint(x: 120, y: 0), b = CGPoint(x: 280, y: 0)
        var clicks = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        var scrolls = PointerAnimation(point: .zero, now: 0, bounds: bounds)
        clicks.advance(to: 0, reduceMotion: false)
        scrolls.advance(to: 0, reduceMotion: false)
        for index in 0..<30 {
            let time = 1 + Double(index) / 60
            let point = index.isMultiple(of: 2) ? a : b
            clicks.receive(.click(point, .right, 1), at: time, reduceMotion: false)
            scrolls.receive(.scroll(point, 0, 12), at: time, reduceMotion: false)
            clicks.advance(to: time, reduceMotion: false)
            scrolls.advance(to: time, reduceMotion: false)
            let click = clicks.click?.visibleCue(at: time)?.kind
            let scroll = scrolls.scroll?.visibleCue(at: time)?.kind
            if index == 0 {
                try expect(click == nil && scroll == nil, "isolated pulses wait for the cursor to arrive")
            } else {
                try expect(click == .press(.right, 1) && clicks.click?.point == point,
                           "alternating clicks at 60 Hz show a pulse at each new anchor after the first click")
                try expect(scroll == .scroll(CGVector(dx: 0, dy: 1)) && scrolls.scroll?.point == point,
                           "alternating scrolls at 60 Hz show a pulse at each new anchor after the first scroll")
            }
        }
    }

    private func pointerTarget() throws {
        let target = VirtualPointer.Target(window: 42, pid: 123)
        let bounds = CGRect(x: 0, y: 0, width: 100, height: 100)
        try expect(target.isVisible(in: [stackRow(42, 123, bounds)]), "overlay target requires a visible matching identity")
        try expect(!target.isVisible(in: [stackRow(42, 124, bounds), stackRow(43, 123, bounds)]),
                   "overlay does not attach to a recycled window ID owned by a different PID")

        var history = VirtualPointer.IdleHistory()
        let first = CGPoint(x: 20, y: 25), second = CGPoint(x: 90, y: 80)
        var anim = PointerAnimation(point: first, now: 0, bounds: bounds, seed: 3)
        anim.receive(.move(first), at: 0, reduceMotion: false)
        anim.advance(to: 0, reduceMotion: false)
        let afterIdle = PointerAnimation.idleDuration + 0.2
        anim.advance(to: afterIdle, reduceMotion: false)
        try expect(anim.shouldDismiss(at: afterIdle), "idle animation dismisses after the hold duration")
        history.record(binding: "b1", target: target, point: anim.position(at: afterIdle), seed: anim.nextSeed)

        let resumed = history.takeStart(for: "b1", target: target, bounds: bounds, fallback: second)
        var resumedAnim = PointerAnimation(point: resumed.point, now: afterIdle + 1, bounds: bounds, seed: resumed.seed)
        resumedAnim.receive(.move(second), at: afterIdle + 1, reduceMotion: false)
        let midTime = afterIdle + 1.15
        resumedAnim.advance(to: midTime, reduceMotion: false)
        let midPoint = resumedAnim.position(at: midTime)
        try expect(resumed.point == first && resumed.seed != 3 &&
                   midPoint != first && midPoint != second &&
                   resumedAnim.position(at: afterIdle + 2.5) == second,
                   "next action after idle dismissal glides from the remembered cursor position to the new target")

        history.record(binding: "b1", target: target, point: second, seed: 9)
        let shiftedBounds = CGRect(x: 500, y: 500, width: 100, height: 100)
        try expect(history.takeStart(for: "b1", target: target, bounds: shiftedBounds, fallback: CGPoint(x: 520, y: 520)).point == CGPoint(x: 520, y: 520),
                   "remembered idle anchor falls back when the window moved away from it")
        history.record(binding: "b1", target: target, point: first, seed: 9)
        try expect(history.takeStart(for: "b1", target: VirtualPointer.Target(window: 42, pid: 124), bounds: bounds, fallback: second).point == second,
                   "remembered idle anchor does not transfer across target identities")
        history.record(binding: "b1", target: target, point: first, seed: 9)
        history.clear(binding: "b1")
        try expect(history.takeStart(for: "b1", target: target, bounds: bounds, fallback: second).point == second,
                   "explicit hide/unbind clears the remembered idle anchor")
    }

    @MainActor
    private func pointerTimerLifetime() throws {
        for showsCursor in [true, false] {
            let panel = VirtualPointer.panelConfigForSelfTest(showsCursor: showsCursor)
            try expect(panel.level == .normal && panel.ignoresMouseEvents && !panel.canBecomeKey && !panel.canBecomeMain,
                       "pointer overlay panels stay at normal window level and never steal input or focus")
        }
        let owner = OSAllocatedUnfairLock(initialState: VirtualPointer() as VirtualPointer?)
        let timer = try require(owner.withLock { $0 }?.startTimerForSelfTest(), "active pointer timer")
        try expect(timer.isValid && timer.timeInterval > 0, "the pointer owns a live repeating timer")

        let released = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            owner.withLock { $0 = nil }
            released.signal()
        }
        try expect(released.wait(timeout: .now() + 2) == .success, "the worker releases the pointer")
        let deadline = Date(timeIntervalSinceNow: 2)
        while timer.isValid, Date() < deadline {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
        }
        try expect(!timer.isValid, "releasing the pointer invalidates its repeating timer before the next tick")
    }

    private func input() throws {
        let bounds = CGRect(x: -200, y: 50, width: 120, height: 100)
        let point = CGPoint(x: -190, y: 70)
        try expect(try WindowInput.global(CGPoint(x: 10, y: 20), in: bounds) == point, "negative monitor origin uses logical points")
        for outside in [CGPoint(x: -1, y: 0), CGPoint(x: 120, y: 2), CGPoint(x: 2, y: 100),
                        CGPoint(x: CGFloat.nan, y: 0), CGPoint(x: 0, y: CGFloat.infinity)] {
            try rejects("window_coordinate_out_of_bounds") { _ = try WindowInput.global(outside, in: bounds) }
        }

        let pid: pid_t = getpid() == 42 ? 43 : 42
        let target = WindowRow(id: 7, pid: pid, bounds: bounds)
        let expected = stackRow(target.id, pid, bounds)
        let helper = stackRow(8, getpid(), bounds)
        let adjacent = stackRow(9, pid, CGRect(x: -140, y: 50, width: 50, height: 100))
        let cursor = stackRow(10, 99, bounds, layer: CGWindowLevelForKey(.cursorWindow), owner: "Window Server")
        let document = stackRow(11, pid, bounds)
        let popup = stackRow(12, pid, bounds, layer: 1)
        let foreignPopup = stackRow(13, getpid(), bounds, layer: 1)
        let highLayer = CGWindowLevelForKey(.screenSaverWindow) + 100
        let highOverlay = stackRow(14, 97, bounds, layer: highLayer)
        let highOverlayAway = stackRow(15, 97, bounds.offsetBy(dx: 400, dy: 0), layer: highLayer)
        var remoteOverlay = stackRow(16, 97, bounds.insetBy(dx: -200, dy: -200), layer: CGWindowLevelForKey(.maximumWindow))
        remoteOverlay[kCGWindowSharingState as String] = 0
        func verify(_ rows: [[String: Any]], at point: CGPoint? = nil, target: WindowRow = target,
                    verified: Bool = true, hit: (CGPoint) -> CGWindowID? = { _ in nil }) throws {
            try WindowInput.verifyStack(rows, target: target, point: point, refreshRows: { nil },
                                        isWindowServer: { $0 == 99 },
                                        trustedOverlay: { row in
                TrustedRemoteOverlay.matches(row) { verified && $0 == 97 ? Self.verifiedRemoteSigning : nil }
            }, windowHit: hit)
        }
        try verify([cursor, adjacent, expected, helper], at: point)
        try verify([expected, adjacent, helper])
        try rejects("window_coordinate_out_of_bounds") { try verify([expected], at: CGPoint(x: -70, y: 70)) }
        for blocker in [foreignPopup, highOverlay] {
            try rejects("window_occluded") { try verify([blocker, expected], at: point) }
            try rejects("window_occluded") { try verify([blocker, expected]) }
        }
        var alert = stackRow(18, 123, bounds, layer: 3, owner: "universalAccessAuthWarn")
        alert[kCGWindowName as String] = "Private alert title"
        let request = try Wire.request(Data(#"{"v":1,"id":"1","method":"act","includeOccluder":true}"#.utf8))
        let legacy = try Wire.request(Data(#"{"v":1,"id":"1","method":"act"}"#.utf8))
        do {
            try verify([alert, expected])
            throw Failure("self-test: expected alert to block input")
        } catch let failure as Failure where failure.code == "window_occluded" {
            let (reply, _) = try decode(Wire.failure(request, failure))
            let occluder = (reply["error"] as? [String: Any])?["occluder"] as? [String: Any]
            try expect(occluder?["pid"] as? Int == 123 && occluder?["layer"] as? Int == 3 &&
                       occluder?["window"] as? Int == 18 && occluder?["app"] as? String == "universalAccessAuthWarn" &&
                       occluder?["bounds"] as? [Double] == [-200, 50, 120, 100] &&
                       occluder?["title"] == nil, "reports the alert owner and geometry without the title")
            let (legacyReply, _) = try decode(Wire.failure(legacy, failure))
            try expect(legacyReply["error"] as? [String: String] == ["code": "window_occluded"],
                       "a legacy request receives only the error code")
        }
        alert[kCGWindowBounds as String] = nil
        do {
            try verify([alert, expected])
            throw Failure("self-test: expected invalid bounds to block input")
        } catch let failure as Failure where failure.code == "window_occluded" {
            let (reply, _) = try decode(Wire.failure(request, failure))
            try expect(reply["error"] as? [String: String] == ["code": "window_occluded"],
                       "an unverifiable stack has no occluder")
        }
        try expect((try? verify([highOverlayAway, expected], at: point)) != nil,
                   "a high overlay outside the target does not block input")
        try expect((try? verify([remoteOverlay, expected], at: point, hit: { $0 == point ? target.id : nil })) != nil,
                   "a private full-screen remote overlay allows a pointer hit on the bound window")
        let badgeID: CGWindowID = 18
        let badgeBounds = CGRect(x: bounds.minX + 6, y: bounds.minY + 6, width: 66, height: 20)
        let badge = stackRow(badgeID, pid, badgeBounds)
        try verify([badge, expected], at: point)
        try expect((try? verify([remoteOverlay, expected], hit: {
            $0 == CGPoint(x: bounds.midX, y: bounds.midY) ? target.id : nil
        })) != nil,
                   "keyboard input can use a verified pass-through point in the overlap")
        try rejects("window_occluded") { try verify([remoteOverlay, expected], at: point) }
        try rejects("window_occluded") { try verify([remoteOverlay, expected], at: point, verified: false, hit: { _ in target.id }) }
        try rejects("window_occluded") { try verify([remoteOverlay, expected], verified: false, hit: { _ in target.id }) }
        var shareableOverlay = remoteOverlay
        shareableOverlay[kCGWindowSharingState as String] = 1
        try rejects("window_occluded") { try verify([shareableOverlay, expected], at: point, hit: { _ in target.id }) }
        try rejects("window_occluded") { try verify([stackRow(17, pid, bounds, layer: highLayer), expected], hit: { _ in target.id }) }
        try verify([remoteOverlay, helper, expected], at: point, hit: { _ in target.id })
        try rejects("window_occluded") { try verify([remoteOverlay, helper, expected], at: point, hit: { _ in 8 }) }
        try rejects("window_occluded") { try verify([remoteOverlay, helper, expected], hit: { _ in 8 }) }
        try verify([helper, document, expected], at: point)
        try verify([helper, document, popup, expected])
        try rejects("window_occluded") { try verify([popup, expected], at: point) }
        try rejects("window_unavailable") { try verify([adjacent], at: point) }
        try rejects("window_unavailable") { try verify([expected, expected], at: point) }
        try rejects("window_unavailable") { try verify([stackRow(7, getpid(), bounds)], at: point) }
        try rejects("window_unavailable") { try verify([stackRow(7, pid, bounds, alpha: 0)], at: point) }
        try rejects("window_unavailable") { try verify([stackRow(7, pid, bounds.offsetBy(dx: 2, dy: 0))], at: point) }
        try rejects("window_unavailable") { try verify([helper], at: point, target: WindowRow(id: 8, pid: getpid(), bounds: bounds)) }

        func action(_ name: String, _ args: [String: Any]) throws -> WindowInput {
            let data = try JSONSerialization.data(withJSONObject: args)
            let params = try JSONDecoder().decode(ActionStep.Fields.self, from: data)
            guard let input = try WindowInput(action: name, args: params) else { throw Failure("invalid_value") }
            return input
        }

        var events: [CGEvent] = []
        var checks: [CGPoint?] = []
        var feedback: [WindowInput.PointerFeedback] = []
        var eventsAtFeedback: [Int] = []
        var order: [String] = []
        var releases = 0
        var lookup: (String, CGEventFlags) -> (CGKeyCode, CGEventFlags)? = { _, _ in nil }
        let identity = try ProcessIdentity.read(getpid())
        let staleIdentity = ProcessIdentity(pid: identity.pid, uid: identity.uid, seconds: identity.seconds + 1,
                                            microseconds: identity.microseconds, executable: identity.executable,
                                            generation: identity.generation)
        var canPost = { true }
        let worker = DispatchQueue(label: "self-test.post")
        let windows = Windows(worker: worker, access: DesktopAccess(), live: {},
                              accessibilityGranted: { PermissionChecks.accessibilityGranted(trusted: true, canPost: canPost()) })
        func run(_ action: WindowInput, limit: Int = .max, releaseIdentity: ProcessIdentity = identity,
                 afterBatch: () throws -> Void = {},
                 wait: () throws -> Void = {}) throws {
            events.removeAll()
            checks.removeAll()
            feedback.removeAll()
            eventsAtFeedback.removeAll()
            order.removeAll()
            releases = 0
            try action.execute(window: target, locate: { try WindowInput.global($0, in: bounds) },
                               lookupKey: lookup, send: { point, batch in
                guard checks.count < limit else { throw Failure("session_stopped") }
                order.append(batch.isEmpty ? "check" : "post")
                checks.append(point)
                try windows.post(batch, to: target.pid) { event, _ in events.append(event) }
                try afterBatch()
            }, release: { event in
                releases += 1
                try windows.releaseDrag(event, identity: releaseIdentity) { event, _ in events.append(event) }
            }, approach: { point in
                order.append("approach \(point)")
                try wait()
            }, onPointer: {
                order.append("show")
                feedback.append($0)
                eventsAtFeedback.append(events.count)
            })
        }
        try run(action("click", ["x": 10, "y": 20, "button": "middle", "clickCount": 3, "modifiers": ["command", "shift"]]))
        try expect(events.map(\.type) == Array(repeating: [.otherMouseDown, .otherMouseUp], count: 3).flatMap { $0 },
                   "middle triple-click has three down/up pairs")
        try expect(events.map { $0.getIntegerValueField(.mouseEventClickState) } == [1, 1, 2, 2, 3, 3], "click counts advance per pair")
        let local = CGPoint(x: 10, y: 20)
        try expect(checks == [point, point, point] && events.allSatisfy {
            $0.location == local && $0.flags.contains([.maskCommand, .maskShift]) &&
                NSEvent(cgEvent: $0)?.windowNumber == Int(target.id)
        }, "click validates global coordinates and carries AppKit window routing with local coordinates")
        let clickNumbers = events.map { $0.getIntegerValueField(.mouseEventNumber) }
        try expect(clickNumbers[0] == clickNumbers[1] && clickNumbers[2] == clickNumbers[3] &&
                   clickNumbers[4] == clickNumbers[5] && Set(clickNumbers).count == 3, "each click has a paired event number")
        try expect(feedback == [.click(point, .middle, 1), .click(point, .middle, 2), .click(point, .middle, 3)] &&
                   eventsAtFeedback == [2, 4, 6], "multi-click reports each dispatched pair")
        let approach = "approach \(point)"
        try expect(order == [approach, "post", "show", "post", "show", "post", "show"],
                   "multi-click approaches once before posting and reports each pair afterwards")
        try run(action("click", ["x": 10, "y": 20]))
        try expect(feedback == [.click(point, .left, 1)] && eventsAtFeedback == [2], "single click reports its button")
        try rejects("session_stopped") {
            try run(action("click", ["x": 10, "y": 20, "button": "right", "clickCount": 2]), limit: 1)
        }
        try expect(feedback == [.click(point, .right, 1)], "a rejected second click leaves only the first pair's feedback")
        try rejects("session_stopped") { try run(action("click", ["x": 10, "y": 20]), limit: 0) }
        try expect(order == [approach] && feedback.isEmpty, "rejected click gives no feedback after approaching")
        try rejects("binding_unavailable") {
            try run(action("click", ["x": 10, "y": 20]), wait: {
                var now: TimeInterval = 1
                try waitForPointerArrival(1.2, live: { throw Failure("binding_unavailable") },
                                          now: { now }, sleep: { now += $0 })
            })
        }
        try expect(order == [approach] && checks.isEmpty && feedback.isEmpty,
                   "liveness failure during the approach stops input before dispatch")
        let drag = try action("drag", ["x": 10, "y": 20, "toX": 20, "toY": 40, "steps": 2, "button": "right"])
        try run(drag)
        try expect(events.map(\.type) == [.rightMouseDown, .rightMouseDragged, .rightMouseDragged, .rightMouseUp],
                   "drag emits a down, interpolated steps and an up")
        let midpoint = CGPoint(x: 15, y: 30)
        try expect(checks[2] == CGPoint(x: -185, y: 80) && events[1].location == midpoint &&
                   events[3].location == CGPoint(x: 20, y: 40) && releases == 0,
                   "drag hits midpoint and exact endpoint")
        let middleGlobal = CGPoint(x: -185, y: 80), endGlobal = CGPoint(x: -180, y: 90)
        let partialDrag: [WindowInput.PointerFeedback] = [.dragStart(point, .right), .dragMove(middleGlobal)]
        try expect(feedback == partialDrag + [.dragMove(endGlobal), .dragEnd(endGlobal)] && eventsAtFeedback == [1, 2, 3, 4],
                   "drag feedback tracks the dispatched coordinates and release")
        try expect(order == [approach, "check", "post", "show", "post", "show", "post", "show", "post", "show"],
                   "drag approaches the start before the endpoint precheck and mouse-down")
        try rejects("session_stopped") { try run(drag, limit: 3) }
        try expect(events.map(\.type) == [.rightMouseDown, .rightMouseDragged, .rightMouseUp] && releases == 1 &&
                   events.last?.location == midpoint, "interrupted drag releases once at the last point and skips further moves")
        try expect(feedback == partialDrag + [.dragCancel(middleGlobal)] && eventsAtFeedback == [1, 2, 3],
                   "interrupted drag clears the indicator after cleanup at the last dispatched point")
        try rejects("session_stopped") { try run(drag, limit: 3, releaseIdentity: staleIdentity) }
        try expect(events.map(\.type) == [.rightMouseDown, .rightMouseDragged] && releases == 1,
                   "a changed process identity blocks the cleanup mouse-up")
        try expect(feedback == partialDrag + [.dragCancel(middleGlobal)] && eventsAtFeedback == [1, 2, 2],
                   "failed cleanup mouse-up still clears the pressed indicator")
        try rejects("session_stopped") { try run(drag, limit: 1) }
        try expect(events.isEmpty && releases == 0, "a rejected mouse-down needs no cleanup")
        try expect(feedback.isEmpty, "drag precheck alone gives no feedback")
        canPost = { events.isEmpty }
        try rejects("accessibility_permission_required") { try run(drag) }
        try expect(events.map(\.type) == [.rightMouseDown] && releases == 1,
                   "revocation after mouse-down blocks both the next drag step and its cleanup mouse-up")
        try rejects("accessibility_permission_required") {
            try run(action("click", ["x": 10, "y": 20, "clickCount": 2]))
        }
        try expect(events.map(\.type) == [.leftMouseDown, .leftMouseUp], "revocation blocks the second click")
        try rejects("accessibility_permission_required") {
            try run(action("type_text", ["text": String(repeating: "a", count: 17)]))
        }
        try expect(events.count == 32, "revocation blocks the next keyboard batch")
        canPost = { false }
        try rejects("accessibility_permission_required") { _ = try windows.list(application: nil) }
        try expect(!PermissionChecks.accessibilityGranted(trusted: false, canPost: true), "PostEvent alone cannot grant access")
        canPost = { true }
        let missing = OSAllocatedUnfairLock(initialState: [String]())
        let cleanup = EndedBindings()
        let session = SessionPermissions(checks: PermissionChecks(missing: { missing.withLock { $0 } },
            freshGrants: { nil }, openGuide: { _ in false }), locale: .en, mayOpenGuide: false, live: {},
            handoff: { throw Failure("unexpected_handoff") }, clearBindings: { worker.async { cleanup.record("cleared") } },
            end: { cleanup.record($0) })
        defer { session.close() }
        _ = try session.start()
        let admitted = try session.execution(for: "act")
        let typing = try action("type_text", ["text": String(repeating: "a", count: 17)])
        try worker.sync {
            try rejects("binding_unavailable") {
                try windows.withExecution(admitted) {
                    try run(typing, afterBatch: {
                        guard events.count == 32 else { return }
                        missing.withLock { $0 = ["accessibility"] }
                        try expect(try !session.checkLocalAccess(), "the watchdog detects revoked input")
                        try rejects("accessibility_permission_required") { try windows.post([], to: target.pid) }
                        missing.withLock { $0 = [] }
                        let deadline = DispatchTime.now() + .seconds(4)
                        while (try? session.execution()) == nil, DispatchTime.now() < deadline { usleep(10_000) }
                        _ = try session.execution()
                    })
                }
            }
            try expect(events.count == 32 && cleanup.drain().isEmpty,
                       "the old input cannot post its second batch after recovery while cleanup waits for the worker")
        }
        try worker.sync {
            try expect(cleanup.drain() == ["cleared"], "queued binding cleanup ran after input stopped")
            try windows.withExecution(session.execution(for: "act")) { try run(typing) }
            try expect(events.count == 34, "newly admitted input can post both batches")
        }
        try worker.sync {
            try rejects("screen_recording_permission_required") {
                try windows.withExecution(session.execution(for: "act")) {
                    try run(drag, afterBatch: {
                        guard events.count == 2 else { return }
                        missing.withLock { $0 = ["screen_recording"] }
                        try expect(try !session.checkLocalAccess(), "the watchdog detects lost Screen Recording")
                    })
                }
            }
            try expect(events.map(\.type) == [.rightMouseDown, .rightMouseDragged, .rightMouseUp] && releases == 1 &&
                       events.last?.location == midpoint, "lost Screen Recording stops drag batches and still releases the mouse")
        }
        try rejects("window_coordinate_out_of_bounds") {
            try run(action("drag", ["x": 10, "y": 20, "toX": 120, "toY": 40]))
        }
        try expect(events.isEmpty && checks.isEmpty, "invalid drag destination fails before sending")
        let downPage = try WindowInput(scrollAt: local, direction: .down, viewport: CGSize(width: 5, height: 12))
        try run(downPage)
        try expect(events.count == 1 && events[0].type == .scrollWheel && checks == [point] && events[0].location == local &&
                   NSEvent(cgEvent: events[0])?.windowNumber == Int(target.id) &&
                   events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == -12 &&
                   events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 0, "a page scroll uses the viewport height in pixels")
        try expect(feedback == [.scroll(point, 0, 12)] && eventsAtFeedback == [1], "scroll feedback uses the request's direction")
        try expect(order == [approach, "post", "show"], "scroll approaches before posting and reports afterwards")
        try rejects("session_stopped") { try run(downPage, limit: 0) }
        try expect(feedback.isEmpty, "rejected scroll gives no feedback")

        try run(WindowInput(scrollAt: local, direction: .left, viewport: CGSize(width: 5, height: 12)))
        try expect(events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 5, "left uses the viewport width")
        try run(action("key_press", ["key": "ctrl+opt+f12"]))
        try expect(events.map(\.type) == [.keyDown, .keyUp] && checks == [nil] && events.allSatisfy {
            $0.getIntegerValueField(.keyboardEventKeycode) == 111 && $0.flags.contains([.maskControl, .maskAlternate])
        }, "named key emits a pair with modifiers")
        try expect(feedback.isEmpty, "keyboard input gives no pointer feedback")
        lookup = { name, flags in name == "q" ? (12, flags) : nil }
        try run(action("key_press", ["key": "cmd+q"]))
        try expect(events.first?.getIntegerValueField(.keyboardEventKeycode) == 12, "character shortcut uses layout key code")
        try rejects("key_unavailable") { try run(action("key_press", ["key": "cmd+🪴"])) }
        try run(action("key_press", ["key": "🪴"]))
        try expect(events.map(\.type) == [.keyDown, .keyUp], "unmapped unmodified character uses Unicode")
        try run(action("key_press", ["key": "Escape"]))
        try expect(events.map(\.type) == [.keyDown, .keyUp] && checks == [nil] && events.allSatisfy {
            $0.getIntegerValueField(.keyboardEventKeycode) == 53 && $0.flags.isEmpty
        }, "Escape uses a physical down/up pair with clear flags")

        func unicode(_ event: CGEvent) -> [UniChar] {
            var chars = [UniChar](repeating: 0, count: 16)
            var count = 0
            event.keyboardGetUnicodeString(maxStringLength: chars.count, actualStringLength: &count,
                                           unicodeString: &chars)
            return Array(chars.prefix(count))
        }
        let text = "7*8🪴e\u{301}👨‍👩‍👧‍👦"
        try run(action("type_text", ["text": text]))
        let payloads = text.flatMap { character in Array(repeating: Array(character.utf16), count: 2) }
        try expect(events.map(unicode) == payloads && checks == [nil],
                   "each text grapheme gets its own Unicode down/up payload")
        try expect(feedback.isEmpty, "text input gives no pointer feedback")
        let largeCluster = "e" + String(repeating: "\u{301}", count: 30)
        try run(action("type_text", ["text": largeCluster]))
        let down = events.filter { $0.type == .keyDown }
        try expect(down.flatMap(unicode) == Array(largeCluster.utf16) && checks.count == 2,
                   "oversized graphemes preserve all scalars across batches")
        let fullBatch = "0123456789abcdef"
        try rejects("session_stopped") { try run(action("type_text", ["text": fullBatch + "g"]), limit: 1) }
        try expect(events.count == 32 && events.filter { $0.type == .keyDown }.flatMap(unicode) == Array(fullBatch.utf16),
                   "stopped text never sends later batches")
        try run(action("type_text", ["text": String(repeating: fullBatch, count: 1024)]))
        try expect(events.count == 32_768 && checks.count == 1024,
                   "maximum ASCII text revalidates once every 16 graphemes")
        for (name, args): (String, [String: Any]) in [
            ("click", ["x": 1, "y": 2, "clickCount": 4]),
            ("click", ["x": 1, "y": 2, "button": "unknown"]),
            ("drag", ["x": 1, "y": 2, "toX": 3, "toY": 4, "steps": 61]),
            ("scroll", ["x": 1, "y": 2, "deltaX": 2001, "deltaY": 0]),
            ("click", ["x": 1, "y": 2, "modifiers": ["shift", "shift"]]),
            ("key_press", ["key": "unknown"]),
            ("type_text", ["text": ""]),
            ("type_text", ["text": String(repeating: "a", count: 16_385)]),
        ] {
            try rejects("invalid_value") { _ = try action(name, args) }
        }
        try rejects("invalid_request") {
            try Wire.request(Data(#"{"v":1,"id":"test","method":"act","params":{"binding":"id","action":"click","element":"ref","actionId":"old"}}"#.utf8)).validateWindowFields()
        }
        for name in ["move", "press", "increment", "decrement"] {
            let data = try JSONSerialization.data(withJSONObject: ["v": 1, "id": "test", "method": "act",
                                                                   "params": ["action": name, "x": 1, "y": 2]])
            try rejects("invalid_request") { try Wire.request(data).validateWindowFields() }
            let params = try JSONDecoder().decode(ActionStep.Fields.self, from: Data("{}".utf8))
            try expect(try WindowInput(action: name, args: params) == nil, "\(name) is not an input action")
        }
    }

    private func activationPolicy() throws {
        var setCalled = false
        try requireAccessoryPolicy(current: { .accessory }, set: { _ in
            setCalled = true
            return false
        })
        try expect(!setCalled, "already accessory passes without a setter call")
        for setResult in [true, false] {
            var current = NSApplication.ActivationPolicy.regular
            var requested: NSApplication.ActivationPolicy?
            try requireAccessoryPolicy(current: { current }, set: {
                requested = $0
                current = $0
                return setResult
            })
            try expect(requested == .accessory && current == .accessory, "the resulting policy determines success")
        }
        try rejects("console_unavailable") {
            try requireAccessoryPolicy(current: { .regular }, set: { _ in false })
        }
    }

    @MainActor
    private func permissionAlertGuide(grants: Set<PermissionStep>) throws {
        let copy: [(HelperLocale, String, String)] = [
            (.en, "Close the macOS Accessibility alerts",
             "Close any Accessibility alert still on screen. If an alert names Rome Computer Use, click Deny to close it and keep both permissions on."),
            (.zhHans, "关闭 macOS 辅助功能提示",
             "关闭屏幕上仍显示的辅助功能提示。如果提示提到 Rome Computer Use，请点击「拒绝」关闭提示，两项权限都会保持开启。"),
            (.zhHant, "關閉 macOS 輔助使用提示",
             "關閉畫面上仍顯示的輔助使用提示。如果提示提到 Rome Computer Use，請點選「拒絕」關閉提示，兩項權限都會保持開啟。"),
            (.ja, "macOS のアクセシビリティの警告を閉じてください",
             "画面に残っているアクセシビリティの警告を閉じてください。Rome Computer Use の名前が表示されている警告は「拒否」で閉じても、両方の権限が維持されます。"),
        ]
        for (locale, title, detail) in copy {
            let request = try PermissionSetupRequest(["--setup-permissions", "--locale", locale.rawValue], preferred: [])
            var terminated = false
            let guide = PermissionFlow(request, app: .shared, initialGrants: grants, alertsVisible: true) { terminated = true }
            let view = guide.renderForSelfTest()
            try expect(view.title == title && view.detail == detail,
                       "the guide explains how to close any Accessibility alert in \(locale.rawValue)")
            let done = view.done
            try expect(done.isEnabled && done.title == locale[.setupDone] &&
                       done.keyEquivalent == "\u{1b}" && done.keyEquivalentModifierMask.isEmpty,
                       "Done and Escape remain available while the alert hint is visible")
            let panel = try require(done.window, "the guide's panel")
            panel.orderBack(nil)
            try expect(panel.isVisible, "the guide is open with a permission alert")
            done.performClick(nil)
            try expect(!panel.isVisible && terminated, "Done closes the guide and requests termination with an alert present")
        }

        let request = try PermissionSetupRequest([], preferred: ["en"])
        let noAlerts = PermissionFlow(request, app: .shared, initialGrants: grants, alertsVisible: false)
        try expect(noAlerts.renderForSelfTest().title == request.locale[.setupComplete],
                   "the guide uses the supplied clear alert state")
        let noGrants = PermissionFlow(request, app: .shared, initialGrants: [], alertsVisible: true)
        try expect(noGrants.renderForSelfTest().title == request.locale[.setupTitle],
                   "the guide uses the supplied missing grants")
    }

    private func permissionSetup() throws {
        let mode = "--setup-permissions"
        let requests: [([String], PermissionStep?, HelperLocale)] = [
            ([], nil, .ja),
            (["all"], nil, .ja),
            (["accessibility", "--locale", "en-US"], .accessibility, .en),
            (["--locale", "zh-CN", "screen-recording"], .screenRecording, .zhHans),
            (["--locale", "zh-TW"], nil, .zhHant),
            (["--locale", "fr"], nil, .ja),
        ]
        for (args, step, locale) in requests {
            let request = try PermissionSetupRequest([mode] + args, preferred: ["ja-JP"])
            try expect(request.step == step && request.locale == locale, "parse permission setup arguments")
        }
        let defaultRequest = try PermissionSetupRequest([], preferred: ["ja-JP"])
        try expect(defaultRequest.step == nil && defaultRequest.locale == .ja,
                   "empty arguments open the default permission guide")
        for args in [
            ["unknown"], ["--bad"], [mode], ["--locale"], ["--locale", ""], ["--locale", "--bad"],
            ["all", "accessibility"], ["screen-recording", "screen-recording"], ["--locale", "en", "--locale", "ja"],
        ] {
            try rejects("invalid_request") { _ = try PermissionSetupRequest([mode] + args, preferred: []) }
        }

        var setup = PermissionSetupState(step: nil, granted: [])
        try expect(setup.step == .accessibility && setup.takePrompt() == .accessibility, "starts at Accessibility")
        setup.enter(.accessibility)
        try expect(setup.takePrompt() == nil, "clicking the current step does not repeat its prompt")
        setup.update([.accessibility])
        try expect(setup.step == .screenRecording && setup.takePrompt() == .screenRecording, "advances to Screen Recording")
        setup.update([.accessibility])
        try expect(setup.takePrompt() == nil, "polling does not repeat a prompt")
        setup.enter(.accessibility)
        try expect(setup.step == .accessibility && setup.takePrompt() == nil, "can show a granted pane without prompting")
        setup.enter(.screenRecording)
        try expect(setup.takePrompt() == .screenRecording && setup.takePrompt() == nil, "prompts once on reentry")
        setup.update([.accessibility, .screenRecording])
        try expect(setup.step == nil && setup.takePrompt() == nil, "completes once both permissions are granted")
        setup.update([.accessibility])
        try expect(setup.step == .screenRecording, "returns to a revoked permission")

        var explicit = PermissionSetupState(step: .screenRecording, granted: [])
        try expect(explicit.step == .screenRecording && explicit.takePrompt() == .screenRecording, "honors the requested pane")
        explicit.update([.screenRecording])
        try expect(explicit.step == .accessibility, "a recording grant advances to the remaining permission")
        try expect(PermissionSetupState(step: nil, granted: [.accessibility]).step == .screenRecording,
                   "starts at the first missing permission")
        try expect(PermissionSetupState(step: nil, granted: [.accessibility, .screenRecording]).step == nil,
                   "shows completion when setup starts with both grants")

        do {
            for (major, expected) in [(14, true), (15, true), (26, false), (27, false)] {
                let version = OperatingSystemVersion(majorVersion: major, minorVersion: 0, patchVersion: 0)
                var guide = PermissionSetupState(step: .accessibility, granted: [])
                try expect(!guide.takeAccessibilityTrustPrompt(trusted: true, macOS: version),
                           "an already trusted app skips the trust prompt on macOS \(major)")
                try expect(guide.takeAccessibilityTrustPrompt(trusted: false, macOS: version) == expected,
                           "the missing trust prompt follows the macOS \(major) version gate")
                try expect(!guide.takeAccessibilityTrustPrompt(trusted: false, macOS: version),
                           "polling does not repeat the trust prompt on macOS \(major)")
                try expect(guide.takePrompt() == .accessibility,
                           "the trust prompt leaves the event posting request pending")
            }
            var pending = PermissionSetupState(step: nil, granted: [])
            try expect(pending.takePrompt { _ in false } == nil, "waiting for AX trust leaves the request pending")
            try expect(pending.takePrompt { _ in true } == .accessibility && pending.takePrompt() == nil,
                       "PostEvent can be requested when AX trust arrives without a pane change")
            let all = Set(PermissionStep.allCases)
            pending.update([.accessibility], alertsVisible: true)
            try expect(!pending.showsAlertHint, "an alert does not interrupt the remaining grant")
            pending.update(all, alertsVisible: true)
            try expect(pending.step == nil && pending.granted == all && pending.showsAlertHint,
                       "both grants remain complete while alerts are visible")
            pending.update(all, alertsVisible: nil)
            try expect(pending.showsAlertHint, "a failed window read preserves the hint for known alerts")
            try MainActor.assumeIsolated { try permissionAlertGuide(grants: all) }
            pending.update(all, alertsVisible: false)
            try expect(!pending.showsAlertHint, "closing the last alert restores the completion message")
            pending.update(all, alertsVisible: true)
            try expect(pending.showsAlertHint, "a late alert updates an already completed guide")
            pending.update([.screenRecording], alertsVisible: true)
            try expect(pending.step == .accessibility && !pending.showsAlertHint,
                       "a revoked grant takes priority over leftover alerts")
            try expect(PermissionSetupState(step: nil, granted: all, alertsVisible: true).showsAlertHint,
                       "a relaunched guide shows alerts left over after the grants")

            let name = "universalAccessAuthWarn", id = "com.apple.accessibility.universalAccessAuthWarn"
            var row: [String: Any] = [kCGWindowIsOnscreen as String: true, kCGWindowOwnerPID as String: 42]
            try expect(hasMacOSPermissionAlerts(in: [row]) { $0 == 42 ? id : nil },
                       "the owner's bundle identifies an untitled permission alert")
            row[kCGWindowOwnerName as String] = name
            try expect(hasMacOSPermissionAlerts(in: [row]) { _ in nil }, "the owner name covers an unavailable bundle ID")
            try expect(!hasMacOSPermissionAlerts(in: [row]) { _ in "other.app" }, "a different bundle wins over a matching name")
            row[kCGWindowAlpha as String] = 0.0
            try expect(!hasMacOSPermissionAlerts(in: [row]) { _ in id }, "a transparent window does not keep the guide waiting")
            row[kCGWindowAlpha as String] = 1.0
            row[kCGWindowIsOnscreen as String] = false
            try expect(!hasMacOSPermissionAlerts(in: [row]) { _ in id }, "an offscreen window does not keep the guide waiting")

            let files = FileManager.default
            let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try files.createDirectory(at: root, withIntermediateDirectories: false)
            defer { try? files.removeItem(at: root) }
            let markers = root.appendingPathComponent("markers")
            let bundle = root.appendingPathComponent("Rome Computer Use.app")
            let replacement = root.appendingPathComponent("replacement")
            try files.createDirectory(at: bundle, withIntermediateDirectories: false)
            try files.createDirectory(at: replacement, withIntermediateDirectories: false)
            let oldGuide = try PermissionSetupRequest([], preferred: [], bundleURL: bundle)
            try expect(renamex_np(bundle.path, replacement.path, UInt32(RENAME_SWAP)) == 0,
                       "swap the helper bundle at the running guide's path")
            var original = stat()
            try expect(stat(replacement.path, &original) == 0 && oldGuide.installation == FileIdentity(original),
                       "the old guide keeps the swapped-out bundle's identity")
            let newGuide = try PermissionSetupRequest([], preferred: [], bundleURL: bundle)
            let relaunched = try PermissionSetupRequest([], preferred: [], bundleURL: bundle)
            let unsafe = root.appendingPathComponent("unsafe")
            try files.createDirectory(at: unsafe, withIntermediateDirectories: false)
            try files.setAttributes([.posixPermissions: 0o777], ofItemAtPath: unsafe.path)
            for prompt in AccessibilityPrompt.allCases {
                let won = OSAllocatedUnfairLock(initialState: 0)
                DispatchQueue.concurrentPerform(iterations: 8) { _ in
                    if prompt.claim(for: oldGuide.installation, in: markers) {
                        won.withLock { $0 += 1 }
                    }
                }
                try expect(won.withLock { $0 } == 1, "competing guides claim one \(prompt) request per install")
                try expect(!prompt.claim(for: oldGuide.installation, in: unsafe),
                           "a writable shared directory cannot claim a \(prompt) request")
            }
            let suffix = "\(original.st_dev)-\(original.st_ino)"
            try expect(try Set(files.contentsOfDirectory(atPath: markers.path)) == [
                "requested-accessibility-\(suffix)", "requested-post-event-\(suffix)",
            ], "the two markers identify the swapped-out bundle")
            try expect(try files.contentsOfDirectory(atPath: unsafe.path).isEmpty, "the unsafe directory stays empty")
            for prompt in AccessibilityPrompt.allCases {
                try expect(prompt.claim(for: newGuide.installation, in: markers),
                           "the replacement at the same path retains its own \(prompt) request")
                try expect(!prompt.claim(for: relaunched.installation, in: markers),
                           "a later guide sees the persisted \(prompt) claim")
            }
        }

        let visible = CGRect(x: 100, y: 100, width: 1000, height: 800)
        let panel = CGSize(width: 220, height: 150)
        let anchors: [(CGRect?, CGPoint)] = [
            (CGRect(x: 200, y: 300, width: 500, height: 500), CGPoint(x: 712, y: 650)),
            (CGRect(x: 500, y: 300, width: 500, height: 500), CGPoint(x: 268, y: 650)),
            (CGRect(x: 230, y: 390, width: 740, height: 480), CGPoint(x: 750, y: 228)),
            (CGRect(x: 100, y: 100, width: 1000, height: 840), CGPoint(x: 880, y: 750)),
            (nil, CGPoint(x: 868, y: 738)),
        ]
        for (rect, point) in anchors {
            try expect(dockPermissionPanel(size: panel, settings: rect, visible: visible) == point,
                       "docks or clamps within the visible screen")
        }

        let settings = CGRect(x: 200, y: 300, width: 500, height: 500)
        let movedSettings = settings.offsetBy(dx: 50, dy: -100)
        let transitions: [(CGRect?, PermissionPanelDockState, CGPoint?, String)] = [
            (nil, .floating, CGPoint(x: 868, y: 738), "initial open places the floating panel"),
            (nil, .floating, nil, "the first floating tick preserves the panel origin"),
            (nil, .floating, nil, "repeated floating ticks preserve the panel origin"),
            (settings, .docked, CGPoint(x: 712, y: 650), "docks beside System Settings when it opens"),
            (movedSettings, .docked, CGPoint(x: 762, y: 550), "follows System Settings when it moves"),
            (nil, .floating, nil, "floats in place when System Settings closes or minimizes"),
            (nil, .floating, nil, "floating after docking preserves the panel origin"),
            (settings, .docked, CGPoint(x: 712, y: 650), "docks again when System Settings reappears"),
        ]
        let initialFrame = CGRect(origin: .zero, size: panel)
        var placement = PermissionPanelDockState.unpositioned
        var panelFrame = initialFrame
        for (settingsFrame, next, origin, message) in transitions {
            let update = placement.update(settings: settingsFrame, frame: panelFrame, size: panel, visible: visible)
            let movable = next == .floating
            try expect(update.state == next && update.frame?.origin == origin, message)
            try expect(update.isMovable == movable && update.isMovableByWindowBackground == movable,
                       "window movement matches the placement after \(message)")
            placement = update.state
            panelFrame = update.frame ?? panelFrame
        }
        let initiallyDocked = PermissionPanelDockState.unpositioned.update(settings: settings, frame: initialFrame,
                                                                           size: panel, visible: visible)
        try expect(initiallyDocked.state == .docked && initiallyDocked.frame?.origin == CGPoint(x: 712, y: 650) &&
                   !initiallyDocked.isMovable && !initiallyDocked.isMovableByWindowBackground,
                   "starts docked when System Settings is already open")

        let lowSettings = CGRect(x: 200, y: 0, width: 500, height: 260)
        let lowDock = initiallyDocked.state.update(settings: lowSettings, frame: initialFrame, size: panel, visible: visible)
        let lowFrame = try require(lowDock.frame, "docked panel frame near the bottom of the screen")
        try expect(lowDock.state == .docked && lowFrame.minY == visible.minY + 10,
                   "System Settings docks the panel near the bottom of the screen")
        let taller = CGSize(width: panel.width, height: 266)
        let undocked = lowDock.state.update(settings: nil, frame: lowFrame, size: taller, visible: visible)
        try expect(undocked.state == .floating && undocked.isMovable && undocked.isMovableByWindowBackground,
                   "losing System Settings during a resize enables window movement")
        let undockedFrame = try require(undocked.frame, "resized floating panel frame")
        try expect(visible.contains(undockedFrame) && undockedFrame.size == taller &&
                   undockedFrame.minX == lowFrame.minX && undockedFrame.minY == visible.minY,
                   "losing System Settings during a resize clamps the panel at the bottom of the screen")

        let secondary = CGRect(x: -1000, y: -200, width: 1000, height: 800)
        let dragged = CGRect(x: -400, y: 0, width: panel.width, height: panel.height)
        var resized = resizeFloatingPermissionPanel(frame: dragged, size: CGSize(width: 220, height: 250),
                                                    visible: secondary)
        try expect(resized == CGRect(x: -400, y: -100, width: 220, height: 250),
                   "a floating panel grows down from its dragged top-left on a secondary screen")
        try expect(resizeFloatingPermissionPanel(frame: resized, size: panel, visible: secondary) == dragged,
                   "shrinking a floating panel preserves its top-left")
        resized = resizeFloatingPermissionPanel(frame: dragged, size: CGSize(width: 440, height: 370),
                                                visible: secondary)
        try expect(resized == CGRect(x: -440, y: -200, width: 440, height: 370),
                   "clamps only the overflow at the right and bottom of the current screen")
        let partlyOffscreen = dragged.offsetBy(dx: -620, dy: 475)
        try expect(resizeFloatingPermissionPanel(frame: partlyOffscreen, size: panel, visible: secondary) == partlyOffscreen,
                   "rendering at the same size does not move a floating panel")
        let floatingTick = PermissionPanelDockState.floating.update(settings: nil, frame: partlyOffscreen,
                                                                    size: panel, visible: secondary)
        try expect(floatingTick.frame == nil, "a floating dock tick leaves a user-dragged frame alone")
        resized = resizeFloatingPermissionPanel(frame: partlyOffscreen, size: CGSize(width: 220, height: 100),
                                                visible: secondary)
        try expect(resized == CGRect(x: -1000, y: 500, width: 220, height: 100),
                   "clamps a resized panel at the left and top of the current screen")
        resized = resizeFloatingPermissionPanel(frame: dragged, size: CGSize(width: 220, height: 250), visible: nil)
        try expect(resized.origin == CGPoint(x: -400, y: -100), "anchors the resize when no screen is available")

        let dragCard = PermissionDragCard(icon: NSImage(size: CGSize(width: 40, height: 40)), locale: .en)
        try expect(!dragCard.mouseDownCanMoveWindow, "the app icon card handles its own drag")
        let cardHost = NSView(frame: CGRect(x: 0, y: 0, width: 424, height: 100))
        dragCard.frame = CGRect(x: 20, y: 20, width: 384, height: 62)
        cardHost.addSubview(dragCard)
        cardHost.layoutSubtreeIfNeeded()
        let row = try require(dragCard.contentView as? NSStackView, "drag card row")
        let iconView = try require(row.arrangedSubviews.first as? NSImageView, "drag card icon")
        let labels = try require(row.arrangedSubviews.last as? NSStackView, "drag card labels")
        for child in [iconView] + labels.arrangedSubviews {
            let point = child.convert(CGPoint(x: child.bounds.midX, y: child.bounds.midY), to: cardHost)
            try expect(!child.bounds.isEmpty && dragCard.hitTest(point) === dragCard,
                       "the drag card handles hits over its icon and text")
        }

        func os(_ major: Int, _ minor: Int = 0) -> OperatingSystemVersion {
            OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: 0)
        }
        try expect(PermissionStep.accessibility.title(macOS: os(15)) == .setupAccessibility,
                   "macOS 15 uses Accessibility label")
        try expect(PermissionStep.accessibility.title(macOS: os(26, 4)) == .setupAccessibility,
                   "macOS 26 uses Accessibility label")
        try expect(PermissionStep.accessibility.title(macOS: os(27, 0)) == .setupDeviceControl,
                   "macOS 27.0 uses Device Control and Data Access label")
        try expect(PermissionStep.accessibility.title(macOS: os(27, 2)) == .setupDeviceControl,
                   "macOS 27.2 uses Device Control and Data Access label")
        try expect(PermissionStep.accessibility.title(macOS: os(27, 3)) == .setupSystemProtectionOverride,
                   "macOS 27.3+ uses System & App Protection Override label")
        try expect(PermissionStep.accessibility.title(macOS: os(28, 0)) == .setupSystemProtectionOverride,
                   "macOS 28+ uses System & App Protection Override label")
        try expect(PermissionStep.screenRecording.title(macOS: os(13, 6)) == .setupScreenRecording,
                   "pre-Sonoma uses Screen Recording label")
        try expect(PermissionStep.screenRecording.title(macOS: os(14, 0)) == .setupScreenAndAudioRecording,
                   "macOS 14+ uses Screen & System Audio Recording label")
    }

    /// Computer Use has no local Stop: the person stops the conversation, and macOS shows its capture indicator.
    @MainActor
    private func noStatusItem() throws {
        let session = DesktopSession(admission: Admission())
        let fields = Mirror(reflecting: session).children.map { String(describing: type(of: $0.value)) }
        try expect(!fields.contains { $0.contains("NSStatusItem") || $0.contains("NSMenu") },
                   "the helper keeps no menu bar item")
    }

    private func locales() throws {
        for (tag, locale) in [
            ("zh-CN", HelperLocale.zhHans), ("zh-SG", .zhHans), ("zh-Hans-CN", .zhHans), ("zh", .zhHans),
            ("zh-TW", .zhHant), ("zh-HK", .zhHant), ("zh-MO", .zhHant), ("ZH-hANT-TW", .zhHant),
            ("en-US", .en), ("ja-JP", .ja),
        ] {
            try expect(resolveLocale(requested: tag, preferred: []) == locale, "resolve \(tag)")
        }
        for tag in ["fr", "english", "ja--JP", "zh-CN\nInjected", "ja_JP", ""] {
            try expect(resolveLocale(requested: tag, preferred: ["fr", "zh-TW", "ja"]) == .zhHant,
                       "unrecognized locale falls back to preferred languages")
        }
        try expect(resolveLocale(requested: nil, preferred: ["ja-JP"]) == .ja, "omitted locale uses system preference")
        try expect(resolveLocale(requested: "fr", preferred: ["de"]) == .en, "English is the final fallback")
        for locale in HelperLocale.allCases {
            for text in HelperLocale.Text.allCases {
                try expect(!locale[text].isEmpty, "\(locale.rawValue) translates \(text)")
            }
        }
    }

    private func require<T>(_ value: T?, _ message: String) throws -> T {
        guard let value else { throw Failure("self-test: \(message)") }
        return value
    }

    private func decode(_ data: Data) throws -> ([String: Any], Data) {
        let (json, binary) = try Wire.lengths(data.prefix(8), request: false)
        try expect(data.count == 8 + json + binary, "frame uses both lengths")
        guard let result = try JSONSerialization.jsonObject(with: data[8..<(8 + json)]) as? [String: Any]
        else { throw Failure("self-test: invalid JSON") }
        return (result, data.suffix(binary))
    }

    private func frames() throws {
        let (normal, flat) = try decode(Wire.reply("normal", result: ["ready": true]))
        try expect(normal["v"] as? Int == 1 && normal["id"] as? String == "normal" && normal["ok"] as? Bool == true,
                   "normal envelope")
        try expect(flat.isEmpty, "normal has no binary")
        let (failed, none) = try decode(Wire.failure("failed", "window_unavailable"))
        try expect(failed["ok"] as? Bool == false &&
                   (failed["error"] as? [String: String])?["code"] == "window_unavailable" &&
                   failed["result"] == nil && none.isEmpty, "failure envelope")
        let occluderRequest = try Wire.request(Data(#"{"v":1,"id":"a","method":"act","includeOccluder":true}"#.utf8))
        for bundleId in [nil, "", "com.example.app"] as [String?] {
            let occluder = WindowOccluder(pid: 42, bundleId: bundleId, app: "App", layer: 3, window: 7,
                                          bounds: CGRect(x: 0, y: 0, width: 100, height: 100))
            let (reply, _) = try decode(Wire.failure(occluderRequest, Failure("window_occluded", occluder: occluder)))
            let error = reply["error"] as? [String: Any]
            let metadata = error?["occluder"] as? [String: Any]
            try expect(metadata?["app"] as? String == "App", "the reply names an occluder with or without a bundle ID")
            if let bundleId, !bundleId.isEmpty {
                try expect(metadata?["bundleId"] as? String == bundleId, "the reply preserves a nonempty bundle ID")
            } else {
                try expect(metadata?["bundleId"] == nil, "the reply omits a missing or empty bundle ID")
            }
        }
        let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=")!
        let image = try Wire.Image(png: png, width: 1, height: 1)
        let screenshot = try Wire.reply("capture", result: ["binding": "a"], image: image)
        let (capture, bytes) = try decode(screenshot)
        let result = capture["result"] as? [String: Any]
        let descriptor = result?["screenshot"] as? [String: Any]
        try expect(capture["ok"] as? Bool == true && result?["binding"] as? String == "a" &&
                   descriptor?["mimeType"] as? String == "image/png" && descriptor?["width"] as? Int == 1 &&
                   descriptor?["height"] as? Int == 1 && descriptor?["bytes"] as? Int == png.count &&
                   bytes == png, "screenshot uses same envelope and raw PNG payload")
        try rejects("frame_limit") { _ = try Wire.lengths(screenshot.prefix(8), request: true) }
        try rejects("invalid_frame") { _ = try Wire.lengths(Data(), request: false) }
        try rejects("frame_limit") { _ = try Wire.lengths(Data([0, 4, 0, 1, 0, 0, 0, 0]), request: false) }
        try rejects("frame_limit") { _ = try Wire.lengths(Data([0, 0, 0, 1, 0, 128, 0, 1]), request: false) }
        try rejects("capture_limit") { _ = try Wire.Image(png: png, width: 2, height: 1) }
        try rejects("capture_limit") { _ = try Wire.Image(png: Data(count: Wire.imageLimit + 1), width: 1, height: 1) }
        try Wire.Image.checkSize(1568, 1568)
        try rejects("capture_limit") { try Wire.Image.checkSize(1569, 1) }
        try rejects("capture_limit") { try Wire.Image.checkSize(1, 1569) }
        try rejects("capture_limit") { try Wire.Image.checkSize(0, 1) }
        let fields = try JSONDecoder().decode(ActionStep.Fields.self, from: Data(#"{"value":true}"#.utf8))
        if case .checked(true) = fields.value { assertions += 1 }
        else { throw Failure("self-test: request boolean") }
    }

    private func admission() throws {
        let gate = Admission()
        try expect(!gate.needsAccessCheck, "idle admission needs no console scan")
        try gate.begin()
        try expect(gate.needsAccessCheck, "an active slot needs a console scan")
        gate.finish(hasBinding: true)
        try expect(gate.needsAccessCheck, "a live binding needs a console scan")
        try gate.begin()
        // Another host's call waits for the window worker instead of failing as busy.
        try gate.begin()
        try expect(!gate.idle, "queued calls keep the helper busy")
        let cancelled = gate.stop()
        try expect(cancelled["stop"] as? String == "cancel_requested", "cancel while slot is active")
        try expect(!gate.needsAccessCheck, "sealed admission needs no console scan")
        try rejects("session_stopped") { try gate.check() }
        gate.finish(hasBinding: false)
        try expect(gate.status()["stop"] as? String == "cancel_requested", "stop waits for every queued call")
        gate.finish(hasBinding: false)
        try expect(gate.status()["stop"] as? String == "stop_confirmed" && gate.idle, "confirm once slot retires")
        try rejects("session_stopped") { try gate.begin() }

        let idle = Admission()
        let ended = EndedBindings()
        idle.updateBindings(true)
        idle.whenStopped { ended.record("cleanup") }
        try expect(idle.stop()["stop"] as? String == "cancel_requested", "stop waits for idle bindings to clear")
        idle.terminate("local_stop")
        try expect(ended.drain() == ["cleanup"] && idle.terminating, "stop and terminate schedule one cleanup")
        idle.updateBindings(false)
        try expect(idle.status()["stop"] as? String == "stop_confirmed", "stop confirms once bindings clear")
        let handedOff = Admission()
        handedOff.setExecutionHelperRunning(true)
        try expect(handedOff.stop()["stop"] as? String == "cancel_requested", "stop waits for the execution helper")
        handedOff.setExecutionHelperRunning(false)
        try expect(handedOff.status()["stop"] as? String == "stop_confirmed", "execution exit confirms stop")
        let early = Admission()
        _ = early.stop()
        early.whenStopped { ended.record("late observer") }
        try expect(ended.drain() == ["late observer"], "cleanup observes a stop that happened before registration")
    }

    func blockedApps() throws {
        for bundle in BlockedApps.bundles.sorted() + ["com.rome.desktop.helper.renderer"] {
            try expect(BlockedApps.blocked(bundleID: bundle), "\(bundle) is blocked")
        }
        try expect(BlockedApps.blocked(bundleID: "com.apple.systempreferences"), "System Settings is always blocked")
        try expect(!BlockedApps.blocked(bundleID: "com.apple.TextEdit"), "an ordinary app is open")
        for browser in ["com.google.Chrome", "com.apple.Safari", "org.mozilla.firefox"] {
            try expect(!BlockedApps.blocked(bundleID: browser), "\(browser) is an ordinary app")
        }
        var floatingSettings = stackRow(169, 200, CGRect(x: 40, y: 40, width: 420, height: 320), layer: 8)
        floatingSettings[kCGWindowIsOnscreen as String] = true
        try rejects("app_blocked") {
            _ = try Windows.bindingRows([floatingSettings], for: 169) { _ in "com.apple.systempreferences" }
        }
    }

    private func transport() throws {
        var template = Array("/private/tmp/rome-native.XXXXXX".utf8CString)
        let path = try template.withUnsafeMutableBufferPointer { buffer in
            guard let base = buffer.baseAddress, let temporary = mkdtemp(base) else { throw Failure("self-test: mkdtemp") }
            return String(cString: temporary)
        }
        defer { try? FileManager.default.removeItem(atPath: path) }
        var foreignDirectory = stat()
        try expect(lstat(path, &foreignDirectory) == 0, "read private directory owner")
        foreignDirectory.st_uid = getuid() + 1
        try expect(!StateDirectory.userOwnsPrivateDirectory(foreignDirectory), "refuse a foreign-owned private directory")
        let home = URL(fileURLWithPath: path)
        let parent = home.appendingPathComponent(".rome-computer-use")
        let temporary = parent.appendingPathComponent(".Rome Computer Use.staging-test")
        let copy = temporary.appendingPathComponent("Rome Computer Use.app")
        let installed = parent.appendingPathComponent(copy.lastPathComponent)
        let fm = FileManager.default
        try fm.createDirectory(at: copy, withIntermediateDirectories: true)
        try rejects("publish_failed") { try publishStagedUpgrade(copy: copy, home: home) }
        try fm.createDirectory(at: installed, withIntermediateDirectories: false)
        try Data("previous".utf8).write(to: installed.appendingPathComponent("build"))
        try Data("upgrade".utf8).write(to: copy.appendingPathComponent("build"))
        try publishStagedUpgrade(copy: copy, home: home)
        try expect(try Data(contentsOf: installed.appendingPathComponent("build")) == Data("upgrade".utf8) &&
                   Data(contentsOf: copy.appendingPathComponent("build")) == Data("previous".utf8),
                   "the upgrade and original bundle exchange places")
        try rejects("publish_failed") { try publishStagedUpgrade(copy: installed, home: home) }
        let socket = path + "/helper.sock"
        let link = path + "/alias"
        try expect(chmod(path, 0o755) == 0, "set unsafe mode")
        try rejects("unsafe_state_directory") { _ = try StateDirectory(path) }
        try expect(chmod(path, 0o700) == 0, "restore private mode")
        try expect(symlink(path, link) == 0, "make directory alias")
        try rejects("unsafe_state_directory") { _ = try StateDirectory(link) }
        try rejects("unsafe_state_directory") { _ = try StateDirectory(link + "/..") }

        let handoff = Process()
        handoff.executableURL = Bundle.main.executableURL
        handoff.arguments = ["--self-test-handoff", path + "/execution"]
        let completion = Pipe()
        handoff.standardOutput = completion
        try handoff.run()
        let evidence = completion.fileHandleForReading.readDataToEndOfFile()
        handoff.waitUntilExit()
        try expect(handoff.terminationStatus == 0 && evidence == Data("handoff cleanup complete\n".utf8),
                   "the disconnected handoff process exits only after its drag cleanup")

        var pair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0, "socket pair")
        defer { pair.forEach { close($0) } }
        let me = try ProcessIdentity.read(getpid())
        let other = ProcessIdentity(pid: me.pid + 1, uid: me.uid, seconds: me.seconds,
                                    microseconds: me.microseconds, executable: me.executable, generation: me.generation)
        let first = try Peer.authenticate(pair[0], expecting: me, signed: false)
        let second = try Peer.authenticate(pair[1], expecting: me, signed: false)
        try expect(first.audit == second.audit && first.identity == me, "both endpoints bind to audit identity")
        try rejects("peer_rejected") { _ = try Peer.authenticate(pair[1], expecting: other, signed: false) }
        let foreign = ProcessIdentity(pid: me.pid, uid: me.uid + 1, seconds: me.seconds, microseconds: me.microseconds,
                                      executable: me.executable, generation: me.generation)
        try rejects("peer_rejected") { _ = try Peer.authenticate(pair[1], expecting: foreign, signed: false) }
        var reachedWindowHandler = false
        try rejects("peer_rejected") {
            _ = try Peer.authenticate(pair[1], expecting: foreign, signed: false) { _, uid, gid in
                uid?.pointee = foreign.uid
                gid?.pointee = getgid()
                return 0
            }
            reachedWindowHandler = true
        }
        try expect(!reachedWindowHandler, "a foreign peer cannot dispatch a window read or input")
        let sameUser = try Peer.sameUser(pair[1])
        try expect(sameUser.identity == me, "any process of this user is admitted by its kernel peer identity")
        var readForeignPeer = false
        try rejects("peer_rejected") {
            _ = try Peer.sameUser(pair[1]) { _, uid, gid in
                uid?.pointee = getuid() + 1
                gid?.pointee = getgid()
                return 0
            }
            readForeignPeer = true
        }
        try expect(!readForeignPeer, "a peer of another user is refused before anything else is read")
        let server = pair[0]
        pair[0] = -1
        try localStopDuringResponse(path, server: server, client: pair[1], peer: first)

        try runServer(path, socket: socket, mode: .notHello)
        try runServer(path, socket: socket, mode: .localStop)
        try runServer(path, socket: socket, mode: .replaceSocket)
        try runServer(path, socket: socket, mode: .disconnect)
        try runServer(path, socket: socket, mode: .terminate)
        try runServer(path, socket: socket, mode: .shared)
        try runServer(path, socket: socket, mode: .outdated)
        try runtimeDirectory(path + "-home")
        try execConnection(path, executable: me.executable)
        try sessionTransport(path)
        try sharedSessions(path)
    }

    func cachedScreenHandoff(_ path: String) throws {
        try expect(mkdir(path, 0o700) == 0, "create a private handoff directory")
        let listener = try Listener(state: StateDirectory(path))
        var pair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0, "connect the execution fixture")
        let client = pair[1]
        defer { close(client) }
        let peer = try Peer.authenticate(pair[0], expecting: ProcessIdentity.read(getpid()), signed: false)
        try rejects("authentication_failed") { try peer.requireSameHelper() }
        let admission = Admission()
        let channel = try Connection(fd: pair[0], listener: listener, peer: peer, admission: admission)
        func greet(trusted: Bool, recording: Bool) throws {
            try sendBytes(client, ExecutionHandoff.greeting)
            try ExecutionHandoff.acceptGreeting(on: channel) {
                try ExecutionHandoff.checkAccess(DesktopAccess(), trusted: trusted, recording: recording, console: nil)
            }
        }
        try rejects("accessibility_permission_required") { try greet(trusted: false, recording: true) }
        try rejects("screen_recording_permission_required") { try greet(trusted: true, recording: false) }
        var ready = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
        try expect(poll(&ready, 1, 0) == 0, "the execution helper waits for both grants before signalling ready")
        try greet(trusted: true, recording: true)
        try expect(try readBytes(client, count: 1) == Data([1]), "the execution helper acknowledged both grants")
        let execution = ExecutionHandoff(channel: channel, listener: listener, onExit: {})
        let starts = EndedBindings()
        let checks = PermissionChecks(missing: { ["screen_recording"] },
                                      freshGrants: { PermissionGrants(accessibility: true, screenRecording: true) },
                                      openGuide: { _ in true })
        let permissions = SessionPermissions(checks: checks, locale: .en, mayOpenGuide: true, live: { try admission.check() },
            handoff: { starts.record("handoff"); return execution }, end: { admission.terminate($0) })
        defer { permissions.close() }
        try expect(try permissions.start()["status"] as? String == "needs_system_permission", "cached false blocks execution")
        try rejects("needs_system_permission") { _ = try permissions.execution().child }
        permissions.monitor()
        let deadline = DispatchTime.now() + .seconds(3)
        while (try? permissions.execution().child) == nil, DispatchTime.now() < deadline { usleep(10_000) }
        try expect(try permissions.execution().child === execution && starts.drain() == ["handoff"],
                   "a fresh grant with cached false selects the new executor once")

        let admitted = try permissions.execution()
        try rejects("connection_closed") {
            _ = try admitted.forward(Data(), caller: { throw Failure("connection_closed") })
        }
        var waiting = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
        try expect(poll(&waiting, 1, 0) == 0 && admission.stopReason == nil,
                   "a caller that disconnected in the queue sends nothing and leaves the shared executor running")
        let request = try Wire.frame(["v": 1, "id": "test", "method": "windows"])
        let response = try Wire.reply("test", result: ["windows": []])
        try sendBytes(client, Data(count: 4) + response)
        let (forwarded, count) = try execution.execute(Data(request.dropFirst(8)))
        try expect(try readBytes(client, count: request.count) == request && forwarded == response && count == 0,
                   "the private socket forwards the approved request and its framed response")
        let denied = try Wire.failure("test", "accessibility_permission_required")
        try sendBytes(client, Data(repeating: 0xff, count: 4) + denied)
        try rejects("accessibility_permission_required") { _ = try execution.execute(Data(request.dropFirst(8))) }
        _ = try readBytes(client, count: request.count)
        let occluded = try Wire.failure("test", "window_occluded")
        try sendBytes(client, Data(count: 3) + Data([1]) + occluded)
        let (refused, held) = try execution.execute(Data(request.dropFirst(8)))
        try expect(try readBytes(client, count: request.count) == request && refused == occluded && held == 1,
                   "a refusal in the child answers only the running call and leaves its binding")
        try sendBytes(client, Data(count: 4) + response)
        let resumed = try admitted.forward(Data(request.dropFirst(8)), caller: {})
        try expect(try readBytes(client, count: request.count) == request && resumed?.0 == response,
                   "the same execution child answers the next call after a refusal")
        admission.whenStopped { [weak permissions] in permissions?.stopExecution() }
        do {
            let child = Admission()
            let revoked = DispatchSemaphore(value: 0)
            child.whenStopped { revoked.signal() }
            let childPeer = try Peer.authenticate(client, expecting: ProcessIdentity.read(getpid()), signed: false)
            let childChannel = try Connection(fd: dup(client), peer: childPeer, admission: child, intact: { true })
            let finished = DispatchGroup()
            finished.enter()
            let watchdog = ExecutionHandoff.watchParent(childChannel, until: finished)
            defer { watchdog.cancel(); finished.leave() }
            let fields = try JSONDecoder().decode(ActionStep.Fields.self, from: Data(#"{"x":1,"y":1,"toX":2,"toY":2}"#.utf8))
            let drag = try require(WindowInput(action: "drag", args: fields), "drag fixture")
            let target = WindowRow(id: 1, pid: getpid(), bounds: CGRect(x: 0, y: 0, width: 10, height: 10))
            try rejects("connection_closed") {
                try drag.execute(window: target, locate: { $0 }, lookupKey: { _, _ in nil }, send: { _, events in
                    try child.check()
                    if events.first?.type == .leftMouseDown {
                        starts.record("down")
                        _ = admission.stop()
                        try expect(revoked.wait(timeout: .now() + .seconds(1)) == .success, "parent watchdog seals input")
                    }
                }, release: { if $0.type == .leftMouseUp { starts.record("up") } })
            }
            try expect(starts.drain() == ["down", "up"], "handoff disconnect releases the drag before process exit")
            var event = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            try expect(poll(&event, 1, 250) > 0 && recv(client, &byte, 1, MSG_DONTWAIT) == 0,
                       "stopping the original admission immediately closes the execution channel")
            try rejects("cancelled") { _ = try permissions.execution().child }
        }

        let loginWindow = "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow"
        let privacyExtension = "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex/Contents/MacOS/SecurityPrivacyExtension"
        let systemSettings = "/System/Applications/System Settings.app/Contents/MacOS/System Settings"
        let osascript = "/usr/bin/osascript"
        let plainQuit = NSAppleEventDescriptor(eventClass: AEEventClass(kCoreEventClass),
                                               eventID: AEEventID(kAEQuitApplication),
                                               targetDescriptor: nil, returnID: AEReturnID(kAutoGenerateReturnID),
                                               transactionID: AETransactionID(kAnyTransactionID))
        let quitReasons = EndedBindings()
        let terminateReplies = EndedBindings()
        let runImmediate: (@escaping @Sendable () -> Void) -> Void = { $0() }
        try expect(TerminationPolicy.reply(for: nil, schedule: runImmediate,
                                           replyTerminate: { terminateReplies.record("\($0)") },
                                           onQuit: { quitReasons.record($0) }) == .terminateLater &&
                   quitReasons.drain() == ["local_stop"] && terminateReplies.drain().isEmpty,
                   "nil termination events fail open to graceful local stop")
        try expect(TerminationPolicy.reply(for: plainQuit, schedule: runImmediate,
                                           replyTerminate: { terminateReplies.record("\($0)") },
                                           onQuit: { quitReasons.record($0) }) == .terminateLater &&
                   quitReasons.drain() == ["local_stop"] && terminateReplies.drain().isEmpty,
                   "ordinary Quit AppleEvents without a sender fail open to graceful local stop")
        try expect(TerminationPolicy.reply(for: plainQuit, senderPID: { _ in 4242 },
                                           executablePath: { _ in osascript }, schedule: runImmediate,
                                           replyTerminate: { terminateReplies.record("\($0)") },
                                           onQuit: { quitReasons.record($0) }) == .terminateLater &&
                   quitReasons.drain() == ["local_stop"] && terminateReplies.drain().isEmpty,
                   "ordinary osascript Quit AppleEvents terminate the session cleanly")
        for settingsSender in [privacyExtension, systemSettings] {
            try expect(TerminationPolicy.reply(for: plainQuit, senderPID: { _ in 4242 },
                                               executablePath: { _ in settingsSender },
                                               checkScreenRecording: { true }, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateLater &&
                       quitReasons.drain().isEmpty && terminateReplies.drain() == ["false"],
                       "plain Quit & Reopen from \(settingsSender) cancels when fresh Screen Recording is granted")
            try expect(TerminationPolicy.reply(for: plainQuit, senderPID: { _ in 4242 },
                                               executablePath: { _ in settingsSender },
                                               checkScreenRecording: { false }, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateLater &&
                       quitReasons.drain() == ["local_stop"] && terminateReplies.drain().isEmpty,
                       "plain Quit from \(settingsSender) terminates when fresh Screen Recording is revoked")
            try expect(TerminationPolicy.reply(for: plainQuit, terminateNow: true, senderPID: { _ in 4242 },
                                               executablePath: { _ in settingsSender },
                                               checkScreenRecording: { false }, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateLater &&
                       quitReasons.drain() == ["local_stop"] && terminateReplies.drain() == ["true"],
                       "modal error state replies true when System Settings Quit arrives with Screen Recording revoked")
        }
        for reason in [OSType(kAELogOut), OSType(kAEReallyLogOut), OSType(kAERestart),
                       OSType(kAEShutDown), OSType(kAEShowRestartDialog), OSType(kAEShowShutdownDialog)] {
            let quitEvent = NSAppleEventDescriptor(eventClass: AEEventClass(kCoreEventClass),
                                                   eventID: AEEventID(kAEQuitApplication),
                                                   targetDescriptor: nil, returnID: AEReturnID(kAutoGenerateReturnID),
                                                   transactionID: AETransactionID(kAnyTransactionID))
            quitEvent.setAttribute(NSAppleEventDescriptor(enumCode: reason),
                                   forKeyword: AEKeyword(kAEQuitReason))
            for settingsSender in [privacyExtension, systemSettings] {
                try expect(TerminationPolicy.reply(for: quitEvent, senderPID: { _ in 4242 },
                                                   executablePath: { _ in settingsSender },
                                                   checkScreenRecording: { true }, schedule: runImmediate,
                                                   replyTerminate: { terminateReplies.record("\($0)") },
                                                   onQuit: { quitReasons.record($0) }) == .terminateLater &&
                           quitReasons.drain().isEmpty && terminateReplies.drain() == ["false"],
                           "System Settings Quit & Reopen from \(settingsSender) cancels when fresh Screen Recording is granted")
                try expect(TerminationPolicy.reply(for: quitEvent, senderPID: { _ in 4242 },
                                                   executablePath: { _ in settingsSender },
                                                   checkScreenRecording: { false }, schedule: runImmediate,
                                                   replyTerminate: { terminateReplies.record("\($0)") },
                                                   onQuit: { quitReasons.record($0) }) == .terminateLater &&
                           quitReasons.drain() == ["local_stop"] && terminateReplies.drain().isEmpty,
                           "System Settings Quit from \(settingsSender) terminates when fresh Screen Recording is missing")
            }
            try expect(TerminationPolicy.reply(for: quitEvent, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateLater &&
                       quitReasons.drain() == ["console_unavailable"] && terminateReplies.drain().isEmpty,
                       "system shutdown Quit with unresolvable sender fails open and never blocks logout")
            try expect(TerminationPolicy.reply(for: quitEvent, senderPID: { _ in 4242 },
                                               executablePath: { $0 == 4242 ? loginWindow : nil }, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateLater &&
                       quitReasons.drain() == ["console_unavailable"] && terminateReplies.drain().isEmpty,
                       "loginwindow shutdown/logout Quit AppleEvents trigger graceful exit")
            try expect(TerminationPolicy.reply(for: quitEvent, terminateNow: true, senderPID: { _ in 4242 },
                                               executablePath: { $0 == 4242 ? loginWindow : nil }, schedule: runImmediate,
                                               replyTerminate: { terminateReplies.record("\($0)") },
                                               onQuit: { quitReasons.record($0) }) == .terminateNow &&
                       quitReasons.drain() == ["console_unavailable"] && terminateReplies.drain().isEmpty,
                       "modal error state allows immediate exit on loginwindow shutdown")
        }

        for (index, lostGrant) in ["accessibility", "screen_recording", ""].enumerated() {
            try revokedHandoff(path + "-revoked-\(index)", lostGrant: lostGrant)
        }

        try revokedHandoff(path + "-probe-timeout", lostGrant: "", probeTimesOut: true)
        try revokedHandoff(path + "-child-revoked", lostGrant: "accessibility", childDetectsRevocation: true)

        let cleanupPath = path + "-close-cleanup"
        defer { try? FileManager.default.removeItem(atPath: cleanupPath) }
        try expect(mkdir(cleanupPath, 0o700) == 0, "create execution cleanup directory")
        var cleanupPair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &cleanupPair) == 0, "connect cleanup fixture")
        let cleanupFD = cleanupPair[0]
        defer { close(cleanupPair[1]) }
        let cleanupAdmission = Admission()
        let cleanupChecks = PermissionChecks(missing: { ["screen_recording"] },
                                             freshGrants: { PermissionGrants(accessibility: true, screenRecording: true) },
                                             openGuide: { _ in true })
        let cleanupPermissions = SessionPermissions(checks: cleanupChecks, locale: .en, mayOpenGuide: false,
            live: { try cleanupAdmission.check() }, handoff: {
                let cleanupListener = try Listener(state: StateDirectory(cleanupPath))
                let cleanupPeer = try Peer.authenticate(cleanupFD, expecting: ProcessIdentity.read(getpid()), signed: false)
                let cleanupChannel = try Connection(fd: cleanupFD, listener: cleanupListener,
                                                    peer: cleanupPeer, admission: cleanupAdmission)
                return ExecutionHandoff(channel: cleanupChannel, listener: cleanupListener, onExit: {})
            }, end: { cleanupAdmission.terminate($0) })
        _ = try cleanupPermissions.start()
        cleanupPermissions.monitor()
        let cleanupDeadline = DispatchTime.now() + .seconds(3)
        while (try? cleanupPermissions.execution().child) == nil, DispatchTime.now() < cleanupDeadline { usleep(10_000) }
        try expect(FileManager.default.fileExists(atPath: cleanupPath + "/helper.sock"),
                   "handoff socket exists before close")
        cleanupPermissions.close()
        try expect(!FileManager.default.fileExists(atPath: cleanupPath),
                   "SessionPermissions.close synchronously removes the private execution socket directory")

        // Verify that a stop racing handoff() stops and waits for the child so executionHelperRunning clears.
        let racePath = path + "-handoff-race"
        defer { try? FileManager.default.removeItem(atPath: racePath) }
        try expect(mkdir(racePath, 0o700) == 0, "create handoff race directory")
        var racePair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &racePair) == 0, "connect handoff race fixture")
        let raceFD = racePair[0]
        defer { close(racePair[1]) }
        let sleeper = Process()
        sleeper.executableURL = URL(fileURLWithPath: "/bin/sleep")
        sleeper.arguments = ["10"]
        try sleeper.run()
        defer { if sleeper.isRunning { kill(sleeper.processIdentifier, SIGKILL); sleeper.waitUntilExit() } }
        let raceAdmission = Admission()
        let raceEnded = DispatchSemaphore(value: 0)
        let racePermissions = SessionPermissions(checks: cleanupChecks, locale: .en, mayOpenGuide: false,
            live: { try raceAdmission.check() }, handoff: {
                let raceListener = try Listener(state: StateDirectory(racePath))
                let racePeer = try Peer.authenticate(raceFD, expecting: ProcessIdentity.read(getpid()), signed: false)
                let raceChannel = try Connection(fd: raceFD, listener: raceListener,
                                                 peer: racePeer, admission: raceAdmission)
                let childIdentity = try ProcessIdentity.read(sleeper.processIdentifier)
                raceAdmission.setExecutionHelperRunning(true)
                let handoff = ExecutionHandoff(channel: raceChannel, listener: raceListener, childIdentity: childIdentity) {
                    raceAdmission.setExecutionHelperRunning(false)
                }
                // Simulate a stop arriving right after handoff() succeeds and before child is stored.
                _ = raceAdmission.stop("local_stop")
                return handoff
            }, end: { _ in raceEnded.signal() })
        defer { racePermissions.close() }
        _ = try racePermissions.start()
        racePermissions.monitor()
        try expect(raceEnded.wait(timeout: .now() + .seconds(5)) == .success,
                   "handoff race terminates permissions monitoring")
        try expect(raceAdmission.status()["stop"] as? String == "stop_confirmed",
                   "handoff race stops and waits for the child so stop_confirmed is reached")
        try expect(!FileManager.default.fileExists(atPath: racePath),
                   "handoff race removes the temporary execution socket directory")
    }

    private func localStopDuringResponse(_ path: String, server: Int32, client: Int32, peer: Peer) throws {
        let listener = try Listener(state: StateDirectory(path))
        defer { listener.removeSocket() }
        let admission = Admission()
        let connection = try Connection(fd: server, listener: listener, peer: peer, admission: admission)
        defer { shutdown(server, SHUT_RDWR) }
        var sendBuffer: Int32 = 4096
        var receiveTimeout = timeval(tv_sec: 2, tv_usec: 0)
        try expect(setsockopt(server, SOL_SOCKET, SO_SNDBUF, &sendBuffer, socklen_t(MemoryLayout.size(ofValue: sendBuffer))) == 0 &&
                   setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &receiveTimeout, socklen_t(MemoryLayout.size(ofValue: receiveTimeout))) == 0,
                   "bound the socket fixture's buffer and read timeout")
        let response = try Wire.reply("in-flight", result: ["data": String(repeating: "x", count: 64 * 1024)])
        try connection.send(response)
        let header = try readBytes(client, count: 8)
        let (length, _) = try Wire.lengths(header, request: false)
        admission.terminate("local_stop")
        connection.end()
        connection.notifyLocalStop()
        try expect(try header + readBytes(client, count: length) == response, "the in-flight response remains intact")
        let stopHeader = try readBytes(client, count: 8)
        let (stopLength, stopBinaryLength) = try Wire.lengths(stopHeader, request: false)
        let stop = try JSONSerialization.jsonObject(with: readBytes(client, count: stopLength)) as? NSDictionary
        let expected: [String: Any] = ["v": 1, "id": NSNull(), "ok": false, "error": ["code": "session_stopped"]]
        try expect(stopBinaryLength == 0 && stop?.isEqual(to: expected) == true,
                   "the terminal stop notice follows the response")
        connection.flush()
    }

    private func revokedHandoff(_ path: String, lostGrant: String, probeTimesOut: Bool = false,
                                childDetectsRevocation: Bool = false) throws {
        try expect(mkdir(path, 0o700) == 0, "create the handoff revocation fixture")
        let listener = try Listener(state: StateDirectory(path))
        var pair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0, "connect the handoff revocation fixture")
        let peer = try Peer.authenticate(pair[0], expecting: ProcessIdentity.read(getpid()), signed: false)
        let admission = Admission()
        let channel = try Connection(fd: pair[0], listener: listener, peer: peer, admission: admission)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/cat")
        process.standardInput = FileHandle(fileDescriptor: pair[1], closeOnDealloc: true)
        process.standardOutput = FileHandle.nullDevice
        try process.run()
        defer { if process.isRunning { process.terminate(); process.waitUntilExit() } }
        let identity = try ProcessIdentity.read(process.processIdentifier)
        let logs = EndedBindings()
        enum GrantState { case initial, revoked, restored }
        let grants = OSAllocatedUnfairLock(initialState: GrantState.initial)
        let checks = PermissionChecks(missing: {
            grants.withLock { state in
                if state == .restored { return [] }
                if state == .revoked && lostGrant == "accessibility" && !childDetectsRevocation {
                    return ["accessibility", "screen_recording"]
                }
                return ["screen_recording"]
            }
        }, freshGrants: {
            logs.record("probe")
            let changed = grants.withLock { $0 == .revoked }
            if changed && probeTimesOut { return nil }
            return PermissionGrants(accessibility: !(changed && childDetectsRevocation),
                                    screenRecording: !changed || lostGrant != "screen_recording")
        }, openGuide: { _ in false })
        let permissions = SessionPermissions(checks: checks, locale: .en, mayOpenGuide: false, live: { try admission.check() },
            handoff: {
                ExecutionHandoff(channel: channel, listener: listener, childIdentity: identity) { logs.record("exit") }
            }, clearBindings: { logs.record("clear") }, end: { admission.terminate($0) })
        defer { permissions.close() }
        _ = try permissions.start()
        permissions.monitor()
        let deadline = DispatchTime.now() + .seconds(3)
        while (try? permissions.execution().child) == nil, DispatchTime.now() < deadline { usleep(10_000) }
        let execution = try require(try permissions.execution().child, "the child owns the fresh screen grant")
        try expect(try !permissions.checkLocalAccess() && logs.drain() == ["probe"],
                   "the healthy child needs no new probe despite the parent's cached denial")
        if childDetectsRevocation {
            var host: [Int32] = [-1, -1]
            try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &host) == 0, "connect the access status fixture")
            defer { close(host[1]) }
            let connection = try Connection(fd: host[0], listener: listener, peer: peer, admission: admission)

            func watch(after revision: Int, id: String = "watch") throws {
                let frame = try Wire.frame(["v": 1, "id": id, "method": "access_status", "params": ["afterRevision": revision]])
                try permissions.respond(Wire.request(Data(frame.dropFirst(8))), on: connection)
            }

            func nextStatus(id: String = "watch") throws -> [String: Any] {
                var event = pollfd(fd: host[1], events: Int16(POLLIN), revents: 0)
                try expect(poll(&event, 1, 3_000) > 0, "access status waiter receives an update")
                let header = try readBytes(host[1], count: 8)
                let (length, _) = try Wire.lengths(header, request: false)
                let (reply, _) = try decode(header + readBytes(host[1], count: length))
                try expect(reply["id"] as? String == id && reply["ok"] as? Bool == true, "access status reply matches the waiter")
                return try require(reply["result"] as? [String: Any], "access status result")
            }

            try watch(after: 2, id: "timed-out")
            try watch(after: 2)
            try expect(try nextStatus(id: "timed-out")["revision"] as? Int == 2,
                       "a replacement subscription settles its predecessor")
            grants.withLock { $0 = .revoked }
            execution.stop()
            execution.waitForExit()
            try expect(execution.hasExited && checks.missing() == ["screen_recording"],
                       "the child exits before the parent sees the Accessibility revocation")
            try expect(try !permissions.checkLocalAccess(), "a fresh Accessibility denial downgrades the live session")
            let revoked = try nextStatus()
            try expect(revoked["status"] as? String == "needs_system_permission" && revoked["revision"] as? Int == 3 &&
                       revoked["missing"] as? [String] == ["accessibility"], "the waiter sees only the freshly denied grant")
            try rejects("accessibility_permission_required") { _ = try permissions.execution(for: "act") }
            try admission.check()
            try expect(logs.drain().starts(with: ["exit", "probe", "clear"]), "the downgrade probes the grants and clears bindings")

            try watch(after: 3)
            grants.withLock { $0 = .restored }
            let recovered = try nextStatus()
            try expect(recovered["status"] as? String == "authorized" && recovered["revision"] as? Int == 4 &&
                       (try permissions.checkLocalAccess()), "restoring permissions authorizes the same session")
            return
        }
        grants.withLock { $0 = .revoked }
        if lostGrant != "accessibility" {
            process.terminate()
            execution.waitForExit()
        }
        if lostGrant.isEmpty {
            try rejects("connection_closed") { _ = try permissions.checkLocalAccess() }
            try rejects("connection_closed") { try admission.check() }
            let events = logs.drain()
            try expect(events.contains("probe") && !events.contains("clear"), "a crash without an explicit denial closes the connection")
        } else {
            try expect(try !permissions.checkLocalAccess() && execution.hasExited, "revocation tears down the child")
            try rejects(lostGrant + "_permission_required") { _ = try permissions.execution(for: "act") }
            try admission.check()
            let events = logs.drain()
            try expect(events.contains("clear") && (lostGrant != "accessibility" || !events.contains("probe")),
                       "the parent clears bindings and checks Accessibility without a screen probe")
        }
    }

    private func withSessionSocket(_ path: String,
                                   permissions: PermissionChecks? = nil, accessWatchdogInterval: DispatchTimeInterval = .seconds(1),
                                   worker: DispatchQueue = DispatchQueue(label: "self-test.window"),
                                   _ test: (Int32, Admission) throws -> Void) throws {
        let listener = try Listener(state: StateDirectory(path), backlog: 16)
        defer { listener.removeSocket() }
        let admission = Admission()
        let fd = try sessionSocket(path)
        let done = DispatchGroup()
        defer {
            _ = shutdown(fd, SHUT_RDWR)
            close(fd)
            admission.terminate()
            _ = done.wait(timeout: .now() + .seconds(3))
        }
        done.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { done.leave() }
            HelperHub(listener: listener, admission: admission, desktop: nil, permissionChecks: permissions,
                      accessWatchdogInterval: accessWatchdogInterval, idleGrace: 0.2, worker: worker).run()
        }
        try test(fd, admission)
        _ = shutdown(fd, SHUT_RDWR)
        try expect(done.wait(timeout: .now() + .seconds(3)) == .success, "session helper drains after disconnect")
    }

    private func sessionSocket(_ path: String) throws -> Int32 {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("self-test: session socket") }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: 2, tv_usec: 0)
        try expect(setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0 &&
                   setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                   "session fixture has a bounded read")
        try expect(try socketAddress(path + "/helper.sock", { connect(fd, $0, $1) }) == 0, "connect session socket")
        return fd
    }

    private func sessionTransport(_ path: String) throws {
        func reply(_ fd: Int32, _ method: String) throws -> [String: Any] {
            let header = try readBytes(fd, count: 8)
            let (length, binary) = try Wire.lengths(header, request: false)
            let (reply, _) = try decode(header + readBytes(fd, count: length))
            try expect(binary == 0 && reply["id"] as? String == method, "\(method) reply matches its request")
            return reply
        }

        func rpc(_ fd: Int32, _ method: String, _ params: [String: Any] = [:]) throws -> [String: Any] {
            try sendBytes(fd, Wire.frame(["v": 1, "id": method, "method": method, "params": params]))
            return try reply(fd, method)
        }

        func result(_ reply: [String: Any]) throws -> [String: Any] {
            try expect(reply["ok"] as? Bool == true, "successful session RPC")
            return try require(reply["result"] as? [String: Any], "session result")
        }

        func failed(_ reply: [String: Any], _ code: String) throws {
            try expect(reply["ok"] as? Bool == false && (reply["error"] as? [String: String])?["code"] == code,
                       "session RPC fails with \(code)")
        }

        func closed(_ fd: Int32, line: UInt = #line) throws {
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            try expect(poll(&event, 1, 2_000) > 0 && recv(fd, &byte, 1, MSG_DONTWAIT) == 0, "session socket closes at line \(line)")
        }

        func notice(_ fd: Int32, _ code: String) throws {
            let header = try readBytes(fd, count: 8)
            let (length, _) = try Wire.lengths(header, request: false)
            let (reply, _) = try decode(header + readBytes(fd, count: length))
            try expect(reply["id"] is NSNull, "local revocation is unsolicited")
            try failed(reply, code)
        }

        func hello(_ fd: Int32, _ options: [String: Any], method: String = "hello") throws -> [String: Any] {
            let reply = try rpc(fd, method, options.merging(["sessionApi": 5]) { _, required in required })
            if let result = reply["result"] as? [String: Any] {
                try expect(result["helperPid"] as? pid_t == getpid() && result["instance"] is String &&
                           result["helperProof"] == nil, "hello needs no launch secret")
            }
            return reply
        }

        final class Grants: @unchecked Sendable {
            let lock = NSLock()
            var missing = ["accessibility", "screen_recording"]
            var opens = 0
            var checks = 0
        }
        let grants = Grants()
        for grant in ["accessibility", "screen_recording"] {
            let cleanup = EndedBindings()
            let session = SessionPermissions(checks: .headless, locale: .en, mayOpenGuide: false, live: {},
                handoff: { throw Failure("unexpected_handoff") }, clearBindings: { cleanup.record("cleared") },
                end: { cleanup.record($0) })
            _ = try session.start()
            let code = grant + "_permission_required"
            let execution = try session.execution(for: "act")
            let first = session.windowFailure(Failure(code, completedSteps: 2), from: execution)
            try expect(first.code == code && first.completedSteps == 2,
                       "the operation keeps its permission error and completed step count")
            let second = session.windowFailure(Failure(code, completedSteps: 3), from: execution)
            try expect(second.code == code && second.completedSteps == 3,
                       "a stale execution revocation still preserves completedSteps")
            try rejects(code) { _ = try session.execution(for: "act") }
            try expect(cleanup.drain() == ["cleared"], "an operation can downgrade before the next watchdog check")
            session.close()
        }
        let permissions = PermissionChecks(missing: {
            grants.lock.withLock { grants.checks += 1; return grants.missing }
        }, freshGrants: { nil }, openGuide: { _ in
            grants.lock.withLock { grants.opens += 1; return grants.opens > 1 }
        })
        try withSessionSocket(path, permissions: permissions) { fd, _ in
            let grant = try result(hello(fd, ["includeAccess": true]))
            let first = try require(grant["access"] as? [String: Any], "initial permission snapshot")
            try expect(first["status"] as? String == "needs_system_permission" && first["revision"] as? Int == 1 &&
                       first["missing"] as? [String] == ["accessibility", "screen_recording"] &&
                       first["guideOpened"] as? Bool == false, "both missing grants survive an unsuccessful guide launch")
            for method in ["windows", "bind", "observe", "act", "unbind"] {
                try failed(rpc(fd, method), "needs_system_permission")
            }
            let second = try result(rpc(fd, "open_permission_guide"))
            try expect(second["revision"] as? Int == 2 && second["guideOpened"] as? Bool == true,
                       "the approved connection can reopen the guide")
            grants.lock.withLock { grants.missing = [] }
            let ready = try result(rpc(fd, "access_status", ["afterRevision": 2]))
            try expect(ready["status"] as? String == "authorized" && ready["revision"] as? Int == 3,
                       "the pending watch receives authorization when both process-local grants are present")
            _ = try result(rpc(fd, "open_permission_guide"))
            try expect(grants.lock.withLock { grants.opens == 2 }, "ready sessions never reopen the guide")
            try failed(rpc(fd, "windows"), "desktop_disabled")
        }
        for viaGuide in [true, false] {
            let worker = DispatchQueue(label: "self-test.revoked.window")
            try withSessionSocket(path, permissions: permissions, accessWatchdogInterval: viaGuide ? .never : .seconds(1),
                                     worker: worker) { fd, admission in
                let grant = try result(hello(fd, ["includeAccess": true]))
                try expect((grant["access"] as? [String: Any])?["status"] as? String == "authorized", "start with both grants")
                let opens = grants.lock.withLock { grants.opens }
                let healthy = try result(rpc(fd, "open_permission_guide"))
                try expect(healthy["revision"] as? Int == 1 && grants.lock.withLock { grants.opens } == opens,
                           "rechecking a healthy session preserves its revision")
                admission.updateBindings(true)
                try sendBytes(fd, Wire.frame(["v": 1, "id": "watch", "method": "access_status",
                                              "params": ["afterRevision": 1]]))
                _ = try result(rpc(fd, "status"))
                grants.lock.withLock { grants.missing = ["accessibility"] }
                if viaGuide {
                    try sendBytes(fd, Wire.frame(["v": 1, "id": "guide", "method": "open_permission_guide"]))
                }
                let revoked = try result(reply(fd, "watch"))
                try expect(revoked["status"] as? String == "needs_system_permission" && revoked["revision"] as? Int == 2 &&
                           revoked["missing"] as? [String] == ["accessibility"] && revoked["guideOpened"] as? Bool == viaGuide,
                           "the guide and the watchdog can each wake a watch on revocation")
                if viaGuide {
                    let guide = try result(reply(fd, "guide"))
                    try expect(guide as NSDictionary == revoked as NSDictionary, "the caller and watcher see the same downgrade")
                }
                worker.sync {}
                try expect(!admission.needsAccessCheck && grants.lock.withLock { grants.opens } == opens + (viaGuide ? 1 : 0),
                           "revocation clears bindings and opens the guide only on request")
                try failed(rpc(fd, "act", ["action": "key_press", "key": "Enter", "binding": "revoked"]),
                           "accessibility_permission_required")
                grants.lock.withLock { grants.missing = [] }
                let recovered = try result(rpc(fd, "access_status", ["afterRevision": 2]))
                try expect(recovered["status"] as? String == "authorized" && recovered["revision"] as? Int == 3,
                           "restoring the grant authorizes the same connection")
            }
        }
        let allGranted = PermissionGrants(accessibility: true, screenRecording: true)
        let fresh = OSAllocatedUnfairLock<PermissionGrants?>(initialState: allGranted)
        let laggingChecks = PermissionChecks(missing: { [] }, freshGrants: { fresh.withLock { $0 } }, openGuide: { _ in true })
        try withSessionSocket(path, permissions: laggingChecks) { fd, _ in
            let grant = try result(hello(fd, ["includeAccess": true]))
            try expect((grant["access"] as? [String: Any])?["status"] as? String == "authorized",
                       "the direct session starts authorized")
            try sendBytes(fd, Wire.frame(["v": 1, "id": "watch", "method": "access_status",
                                          "params": ["afterRevision": 1]]))
            _ = try result(rpc(fd, "status"))
            fresh.withLock { $0 = PermissionGrants(accessibility: false, screenRecording: true) }
            try sendBytes(fd, Wire.frame(["v": 1, "id": "guide", "method": "open_permission_guide"]))
            let revoked = try result(reply(fd, "watch"))
            let guide = try result(reply(fd, "guide"))
            try expect(revoked["status"] as? String == "needs_system_permission" && revoked["revision"] as? Int == 2 &&
                       revoked["missing"] as? [String] == ["accessibility"] && revoked["guideOpened"] as? Bool == true &&
                       guide as NSDictionary == revoked as NSDictionary, "the guide and watcher see the fresh denial")
            let stillRevoked = try result(rpc(fd, "open_permission_guide"))
            try expect(stillRevoked as NSDictionary == revoked as NSDictionary, "the fresh denial survives a recovery check")
            fresh.withLock { $0 = nil }
            let timedOut = try result(rpc(fd, "open_permission_guide"))
            try expect(timedOut as NSDictionary == revoked as NSDictionary, "a probe timeout keeps the last missing grants")
            fresh.withLock { $0 = allGranted }
            let recovered = try result(rpc(fd, "access_status", ["afterRevision": 2]))
            try expect(recovered["status"] as? String == "authorized" && recovered["revision"] as? Int == 3,
                       "fresh grants authorize the same connection")
        }
        grants.lock.withLock { grants.missing = ["accessibility"] }
        let opensBeforeLegacy = grants.lock.withLock { grants.opens }
        try withSessionSocket(path, permissions: permissions) { fd, _ in
            let grant = try result(hello(fd, [:]))
            try expect(grant["access"] == nil, "a session without includeAccess omits the access snapshot")
            try failed(rpc(fd, "open_permission_guide"), "method_unavailable")
            try failed(rpc(fd, "windows"), "desktop_disabled")
            try expect(grants.lock.withLock { grants.opens == opensBeforeLegacy }, "a session without includeAccess never opens the guide")
        }
        try withSessionSocket(path, permissions: permissions) { fd, _ in
            let grant = try result(hello(fd, ["includeAccess": true]))
            let first = try require(grant["access"] as? [String: Any], "initial permission snapshot")
            try expect(first["status"] as? String == "needs_system_permission" && first["guideOpened"] as? Bool == true,
                       "the handshake reports a successful first guide launch")
        }
        try withSessionSocket(path) { fd, admission in
            let grant = try result(hello(fd, ["includeAccess": true]))
            try expect((grant["access"] as? [String: Any])?["status"] as? String == "authorized", "host receives authorization")
            admission.terminate("console_unavailable")
            try notice(fd, "session_stopped")
            try closed(fd)
        }
        let worker = DispatchQueue(label: "self-test.busy-window")
        try withSessionSocket(path, worker: worker) { fd, admission in
            _ = try result(hello(fd, ["includeAccess": true]))
            try admission.begin()
            let release = DispatchSemaphore(value: 0)
            worker.async { release.wait(); admission.finish(hasBinding: false) }
            defer { release.signal() }
            admission.terminate("local_stop")
            try expect(admission.status()["stop"] as? String == "cancel_requested", "host sees revocation while cleanup is blocked")
            release.signal()
            try notice(fd, "session_stopped")
            try closed(fd)
        }
        try withSessionSocket(path) { fd, admission in
            let grant = try result(hello(fd, ["locale": "ja-JP", "consentMode": "persistent_only", "source": "Desk"]))
            try expect(grant["locale"] as? String == "ja" && grant["auth"] == nil && grant["challenge"] == nil,
                       "hello starts a session at once and ignores fields of the old approval")
            admission.terminate("local_stop")
            // A local stop ends the session with no pause: the helper never sends stopped or resumed.
            try notice(fd, "session_stopped")
            try closed(fd)
        }
        try withSessionSocket(path) { fd, _ in
            try failed(hello(fd, [:], method: "handshake"), "invalid_request")
            try closed(fd)
        }
        try withSessionSocket(path) { fd, _ in
            try failed(hello(fd, ["locale": 8]), "invalid_request")
            try closed(fd)
        }
    }

    /// Stands in for the desktop windows so the hub's session bookkeeping runs without a display.
    /// Like `Windows`, it starts a session's capture again on its next act after a capture end.
    private final class FakeWindows: WindowWorker, @unchecked Sendable {
        private let bindings = WindowBindings<Int>(pointer: PointerRecorder())
        private let log = EndedBindings()
        private let worker: DispatchQueue
        // The worker writes the streams. A test thread ends one as the capture indicator would.
        private let streams = NSLock()
        private var latest: [String: TestCapture] = [:]
        private var created: TestCapture?
        private var starts = 0
        private var inputs = 0
        // Only the worker reads or writes the remaining fields.
        private var windowOf: [String: CGWindowID] = [:]
        var consoleFailure: Failure?
        func checkAccess() throws { try DesktopAccess.require(trusted: true, console: consoleFailure) }

        var holdAction: DispatchSemaphore?
        /// Signals once a held act has started its capture and waits.
        let holding = DispatchSemaphore(value: 0)
        /// Holds the next call after the worker took it and before any window code runs.
        var holdBeforeWindowCode: DispatchSemaphore?
        /// Signals once a call waits at `holdBeforeWindowCode`.
        let waitingBeforeWindowCode = DispatchSemaphore(value: 0)
        /// Runs on the worker as a binding is released, before the release commits.
        var whileReleasing: (() -> Void)?
        var lastActBudget: Int?
        var lastBindBudget: Int?
        var observationElapsedMs: Int?
        var bindDelay: useconds_t = 0

        init(worker: DispatchQueue) { self.worker = worker }

        var bindingCount: Int { bindings.count }
        var activeCount: Int { bindings.activeContexts.count }
        var captureStarts: Int { streams.withLock { starts } }
        /// Acts that sent input.
        var inputCount: Int { streams.withLock { inputs } }
        func stopAll() {
            bindings.stopAll()
            windowOf.removeAll()
        }
        func released() -> [String] { log.drain() }
        /// Ends a session's capture from outside the worker, as Stop Sharing does.
        func endCapture(_ binding: String) { streams.withLock { latest[binding] }?.systemStop() }

        func release(binding: String, owner: String?) {
            whileReleasing?()
            let before = bindings.count
            bindings.release(binding, owner: owner)
            if bindings.count < before, let window = windowOf.removeValue(forKey: binding) { log.record("\(window)") }
        }

        private func makeCapture(_ onEnd: @escaping @Sendable () -> Void) -> any ControlCapture {
            let stream = TestCapture(starts: true, onEnd: onEnd)
            streams.withLock {
                created = stream
                starts += 1
            }
            return stream
        }

        private var captureEnded: @Sendable (String) -> Void {
            { [weak self, worker] _ in
                guard let cutoff = self?.bindings.currentCaptureGeneration else { return }
                worker.async { [weak self] in self?.bindings.stopCaptures(through: cutoff) }
            }
        }

        private func record(_ id: String) {
            streams.withLock {
                if let created { latest[id] = created }
                created = nil
            }
        }

        private func resume(_ id: String) throws -> WindowBindings<Int>.Binding {
            let value = try bindings.current(id)
            let resumed = try bindings.restart(id, context: value.context, makeCapture: makeCapture,
                                               onEnd: captureEnded, check: {})
            record(id)
            return resumed
        }

        func respond(to request: Request, execution: SessionPermissions.Execution?,
                     caller: (() throws -> Void)?) throws -> Data {
            try caller?()
            if let hold = holdBeforeWindowCode {
                holdBeforeWindowCode = nil
                waitingBeforeWindowCode.signal()
                _ = hold.wait(timeout: .now() + .seconds(3))
            }
            let params = request.params
            switch request.method {
            case "bind":
                lastBindBudget = request.budgetMs
                let window = try params?.window ?? { throw Failure("invalid_request") }()
                return try bindings.bind(window, owner: request.owner, stillMatches: { _ in true }, reuse: { held in
                    _ = try resume(held.id)
                    return try Wire.reply(request.id, result: ["binding": held.id, "window": ["window": window]])
                }, create: {
                    // A host can leave while its bind runs, after its last check.
                    if bindDelay > 0 { usleep(bindDelay) }
                    let id = try bindings.bind(window: window, context: Int(window), owner: request.owner,
                                               makeCapture: makeCapture, onEnd: captureEnded, check: {})
                    record(id)
                    windowOf[id] = window
                    return try Wire.reply(request.id, result: ["binding": id, "window": ["window": window]])
                })
            case "unbind", "act":
                guard let id = params?.binding, let held = try? bindings.current(id), held.owner == request.owner else {
                    throw Failure("binding_not_found")
                }
                if request.method == "act" {
                    lastActBudget = request.budgetMs
                    try checkAccess()
                    _ = try resume(id)
                    if let hold = holdAction {
                        holdAction = nil
                        holding.signal()
                        _ = hold.wait(timeout: .now() + .seconds(3))
                    }
                    streams.withLock { inputs += 1 }
                    var result: [String: Any] = ["binding": id, "dispatched": true, "completedSteps": 1]
                    if params?.observe != nil {
                        let budget = Double(request.budgetMs ?? 9_500) / 1000
                        var time = 3.0
                        result["settled"] = waitForWindow(beforeObservationBy: budget, now: { time },
                                                          sleep: { time += $0 }, sample: { _ in time })
                        time += 0.8
                        result["tree"] = "window"
                        result["truncated"] = false
                        observationElapsedMs = Int((time * 1000).rounded())
                    }
                    return try Wire.reply(request.id, result: result)
                }
                whileReleasing?()
                try bindings.unbind(id)
                windowOf[id] = nil
                log.record("\(held.window)")
                return try Wire.reply(request.id, result: ["binding": id, "released": true])
            default:
                return try Wire.reply(request.id, result: ["windows": []])
            }
        }
    }

    private func sharedSessions(_ path: String) throws {
        func reply(_ fd: Int32) throws -> [String: Any] {
            let header = try readBytes(fd, count: 8)
            let (length, _) = try Wire.lengths(header, request: false)
            return try decode(header + readBytes(fd, count: length)).0
        }
        func rpc(_ fd: Int32, _ method: String, _ params: [String: Any] = [:]) throws -> [String: Any] {
            try sendBytes(fd, Wire.frame(["v": 1, "id": method, "method": method, "params": params]))
            let answer = try reply(fd)
            try expect(answer["id"] as? String == method, "\(method) reply matches its request")
            return answer
        }
        func code(_ answer: [String: Any]) -> String? { (answer["error"] as? [String: Any])?["code"] as? String }
        func binding(_ answer: [String: Any]) throws -> String {
            try require((answer["result"] as? [String: Any])?["binding"] as? String, "binding")
        }
        func connect(build: Int = HelperHub.ownBuild, promptCode: Bool? = nil, includeAccess: Bool = false) throws -> Int32 {
            let fd = try sessionSocket(path)
            var params: [String: Any] = ["sessionApi": 5, "build": build]
            params["promptCode"] = promptCode
            if includeAccess { params["includeAccess"] = true }
            let hello = try rpc(fd, "hello", params)
            try expect(hello["ok"] as? Bool == true, "a host joins the shared helper")
            return fd
        }
        func waitFor(_ condition: () -> Bool) -> Bool {
            let deadline = DispatchTime.now() + .seconds(2)
            while !condition(), DispatchTime.now() < deadline { usleep(10_000) }
            return condition()
        }

        let listener = try Listener(state: StateDirectory(path), backlog: 16)
        defer { listener.removeSocket() }
        let admission = Admission()
        let worker = DispatchQueue(label: "self-test.shared-window")
        let probing = DispatchSemaphore(value: 0)
        let resumeProbe = DispatchSemaphore(value: 0)
        let checks = PermissionChecks(missing: { [] }, freshGrants: {
            probing.signal()
            _ = resumeProbe.wait(timeout: .now() + .seconds(3))
            return PermissionGrants(accessibility: true, screenRecording: true)
        }, openGuide: { _ in false })
        var fake: FakeWindows?
        let done = DispatchGroup()
        done.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { done.leave() }
            HelperHub(listener: listener, admission: admission, desktop: nil, permissionChecks: checks,
                      idleGrace: 0.3, worker: worker,
                      windows: {
                          let windows = FakeWindows(worker: worker)
                          fake = windows
                          return windows
                      }).run()
        }
        defer {
            admission.terminate()
            _ = done.wait(timeout: .now() + .seconds(3))
        }
        let first = try connect(promptCode: true), second = try connect(build: 8)
        let windows = try require(fake, "fake windows")
        let mine = try binding(rpc(first, "bind", ["window": 1]))
        try expect(code(rpc(second, "bind", ["window": 1])) == "window_in_use", "a window is exclusive across hosts")
        let theirs = try binding(rpc(second, "bind", ["window": 2]))
        try expect(try binding(rpc(first, "bind", ["window": 1])) == mine, "binding the same window again returns its session")
        try expect(code(rpc(second, "act", ["binding": mine, "steps": [["type": "key_press", "key": "a"]]])) == "binding_not_found",
                   "a host cannot act through another host's session")
        try expect(rpc(first, "act", ["binding": mine, "steps": [["type": "key_press", "key": "a"]]])["ok"] as? Bool == true,
                   "different windows run for different hosts")

        let pressDuringPrompt: [[String: String]] = [["type": "key_press", "key": "a"]]
        let action: [String: Any] = ["binding": mine, "steps": pressDuringPrompt]
        let legacy = try connect(build: 9)
        let legacyBinding = try binding(rpc(legacy, "bind", ["window": 3]))
        let stagedAction: [String: Any] = ["binding": legacyBinding, "steps": pressDuringPrompt]
        let inputsBeforePrompt = windows.inputCount
        try worker.sync {
            windows.consoleFailure = Failure("security_prompt_active")
            var checked = false
            let keptRunning: Void? = try? admission.checkAccessWhileInUse {
                checked = true
                try windows.checkAccess()
            }
            try expect(checked && keptRunning != nil, "a password prompt keeps the watchdog running with a window bound")
        }
        try expect(code(rpc(first, "act", action)) == "security_prompt_active" && windows.inputCount == inputsBeforePrompt,
                   "the prompt refuses input on the bound window")
        let legacyAction: [String: Any] = ["binding": theirs, "steps": pressDuringPrompt]
        try expect(code(rpc(second, "act", legacyAction)) == "console_unavailable" && windows.inputCount == inputsBeforePrompt,
                   "a host reporting staged build 8 receives its known prompt refusal")
        try expect(code(rpc(legacy, "act", stagedAction)) == "console_unavailable" && windows.inputCount == inputsBeforePrompt,
                   "a host reporting staged build 9 without promptCode receives console_unavailable")
        worker.sync { windows.consoleFailure = nil }
        try expect(rpc(first, "act", action)["ok"] as? Bool == true && windows.inputCount == inputsBeforePrompt + 1,
                   "the same binding sends input once the password prompt clears")
        try expect(rpc(legacy, "unbind", ["binding": legacyBinding])["ok"] as? Bool == true && windows.released() == ["3"],
                   "the host without promptCode can release its binding after the prompt clears")
        close(legacy)

        close(first)
        try expect(waitFor { worker.sync { windows.bindingCount } == 1 }, "a closed host releases its own session")
        try expect(windows.released() == ["1"], "only the closed host's window is released")
        try expect(rpc(second, "act", ["binding": theirs, "steps": [["type": "key_press", "key": "a"]]])["ok"] as? Bool == true,
                   "the other host's session survives the disconnect")
        let reclaimed = try binding(rpc(second, "bind", ["window": 1]))

        // A host that leaves while its bind runs gets nothing: its window is released at once.
        let late = try connect()
        worker.sync { windows.bindDelay = 300_000 }
        try sendBytes(late, Wire.frame(["v": 1, "id": "bind", "method": "bind", "params": ["window": 3]]))
        usleep(50_000)
        close(late)
        var undone: [String] = []
        try expect(waitFor { undone += windows.released(); return undone == ["3"] }, "the late connection's bind is undone")
        worker.sync { windows.bindDelay = 0 }
        try expect(worker.sync { windows.bindingCount } == 2, "the remaining host keeps both sessions")

        let idle = try connect()
        let other = try connect()
        let fresh = try binding(rpc(other, "bind", ["window": 4]))
        let idleBinding = try binding(rpc(idle, "bind", ["window": 6]))
        let press = [["type": "key_press", "key": "a"]]
        func act(_ fd: Int32, _ session: String) throws -> Bool { try rpc(fd, "act", ["binding": session, "steps": press])["ok"] as? Bool == true }

        // Stop Sharing while no call runs: every capture stops, and no host hears anything.
        try expect(worker.sync { windows.activeCount } == 4, "each session runs its own capture")
        windows.endCapture(reclaimed)
        try expect(waitFor { worker.sync { windows.activeCount } == 0 }, "a capture end stops every capture")
        try expect(worker.sync { windows.bindingCount } == 4, "every session stays bound")
        var starts = windows.captureStarts
        try expect(try act(second, reclaimed) && act(other, fresh), "the next calls on two sessions run")
        try expect(windows.captureStarts == starts + 2 && worker.sync { windows.activeCount } == 2,
                   "each of those calls starts only its own capture again")
        try expect(try act(second, reclaimed) && windows.captureStarts == starts + 2, "a running capture is reused")

        // Stop Sharing while a call runs: the call completes, and only the captures stop.
        let held = DispatchSemaphore(value: 0)
        worker.sync { windows.holdAction = held }
        try sendBytes(other, Wire.frame(["v": 1, "id": "running", "method": "act",
                                         "params": ["binding": fresh, "steps": press], "queueWaitMs": 2_000]))
        try expect(try reply(other)["event"] as? String == "started", "the act runs on the worker")
        try expect(windows.holding.wait(timeout: .now() + .seconds(2)) == .success, "the act holds its running capture")
        windows.endCapture(reclaimed)
        held.signal()
        let finished = try reply(other)
        try expect(finished["id"] as? String == "running" && finished["ok"] as? Bool == true,
                   "the running act completes")
        try expect(waitFor { worker.sync { windows.activeCount } == 0 } && worker.sync { windows.bindingCount } == 4,
                   "the capture end stops every capture and keeps every session")
        starts = windows.captureStarts
        try expect(try act(other, fresh), "the same session runs its next call")
        try expect(try act(second, theirs), "another host's session runs its next call")
        try expect(try act(idle, idleBinding), "a session that was idle gets no refusal")
        try expect(windows.captureStarts == starts + 3, "each next call starts its session's capture again")
        for fd in [second, other, idle] {
            try expect(rpc(fd, "status")["ok"] as? Bool == true, "no host hears a capture notice")
        }

        // Stop Sharing after an act's host heard `started` and before its window code ran.
        let inputs = windows.inputCount
        let claimed = DispatchSemaphore(value: 0)
        worker.sync { windows.holdBeforeWindowCode = claimed }
        try sendBytes(other, Wire.frame(["v": 1, "id": "claimed", "method": "act",
                                         "params": ["binding": fresh, "steps": press], "queueWaitMs": 2_000]))
        try expect(try reply(other)["event"] as? String == "started", "the worker takes the act")
        try expect(windows.waitingBeforeWindowCode.wait(timeout: .now() + .seconds(2)) == .success,
                   "the act waits before its window code")
        windows.endCapture(theirs)
        claimed.signal()
        let beforeWindowCode = try reply(other)
        try expect(beforeWindowCode["id"] as? String == "claimed" && beforeWindowCode["ok"] as? Bool == true,
                   "an act that started before the capture end completes")
        try expect(windows.inputCount == inputs + 1, "that act sends its input")
        try expect(try act(second, theirs) && act(other, fresh) && act(idle, idleBinding), "the next calls run")
        try expect(windows.inputCount == inputs + 4, "each of those calls sends its input")
        let blocked = DispatchSemaphore(value: 0)
        worker.sync { windows.holdAction = blocked }
        try sendBytes(other, Wire.frame(["v": 1, "id": "hold", "method": "act",
                                         "params": ["binding": fresh, "steps": [["type": "key_press", "key": "a"]]],
                                         "queueWaitMs": 2_000]))
        try expect(try reply(other)["event"] as? String == "started", "the other host's act owns the worker")
        func queue(_ fd: Int32, _ id: String, _ wait: Int, window: Int) throws {
            try sendBytes(fd, Wire.frame(["v": 1, "id": id, "method": "bind",
                                          "params": ["window": window], "queueWaitMs": wait, "budgetMs": 2_000]))
            _ = try rpc(fd, "status")
        }
        try sendBytes(second, Wire.frame(["v": 1, "id": "budget", "method": "act",
                                          "params": ["binding": theirs, "steps": press], "queueWaitMs": 2_000, "budgetMs": 2_000]))
        _ = try rpc(second, "status")
        try queue(idle, "expires", 100, window: 5)
        try queue(other, "first", 2_000, window: 5)
        try queue(second, "second", 2_000, window: 5)
        try sendBytes(second, Wire.frame(["v": 1, "id": "budget-only", "method": "act", "budgetMs": 50,
                                          "params": ["binding": theirs, "steps": press]]))
        try expect(code(reply(idle)) == "queue_timeout", "a queued request expires while the worker is occupied")
        let expiredAct = try reply(second)
        try expect(expiredAct["id"] as? String == "budget-only" && code(expiredAct) == "queue_timeout",
                   "an act without queueWaitMs can expire before the worker is free")
        blocked.signal()
        try expect(try reply(other)["id"] as? String == "hold", "the running act finishes first")
        try expect(try reply(other)["event"] as? String == "started" && binding(reply(other)).isEmpty == false,
                   "the first live request gets its execution notice and the contested window")
        try expect(try reply(second)["event"] as? String == "started" && reply(second)["ok"] as? Bool == true,
                   "the queued act runs after its predecessor")
        try expect(worker.sync { (windows.lastActBudget ?? 2_000) <= 1_950 },
                   "the worker passes only the remaining execution budget")
        try expect(try reply(second)["event"] as? String == "started" && code(reply(second)) == "window_in_use",
                   "the next host executes second and the expired request never takes the window")
        try expect(worker.sync { (windows.lastBindBudget ?? 2_000) < 2_000 },
                   "the bind spends its execution budget in the shared queue")
        try expect(rpc(other, "act", ["binding": fresh, "steps": [["type": "key_press", "key": "a"]]])["ok"] as? Bool == true,
                   "queue contention keeps existing sessions usable")
        try expect(rpc(idle, "act", ["binding": idleBinding, "steps": [["type": "key_press", "key": "a"]]])["ok"] as? Bool == true,
                   "the host whose queued call timed out keeps its earlier session")

        let beforeObserve = DispatchSemaphore(value: 0)
        worker.sync { windows.holdAction = beforeObserve }
        try sendBytes(other, Wire.frame(["v": 1, "id": "before-observe", "method": "act", "queueWaitMs": 4_500,
                                         "params": ["binding": fresh, "steps": press]]))
        try expect(try reply(other)["event"] as? String == "started", "another host holds the worker")
        try sendBytes(idle, Wire.frame(["v": 1, "id": "observe-after-act", "method": "act",
                                        "params": ["binding": idleBinding, "steps": press, "observe": true],
                                        "queueWaitMs": 4_500, "budgetMs": 4_500]))
        _ = try rpc(idle, "status")
        beforeObserve.signal()
        try expect(try reply(other)["ok"] as? Bool == true, "the other host finishes its act")
        try expect(try reply(idle)["event"] as? String == "started", "the waiting act starts on the same connection")
        let observed = try reply(idle)["result"] as? [String: Any]
        try expect(observed?["settled"] as? Bool == false && observed?["tree"] as? String == "window" &&
                   worker.sync { (windows.observationElapsedMs ?? Int.max) <= (windows.lastActBudget ?? 0) },
                   "a queued act reads a moving window before its remaining budget expires")
        try expect(try act(idle, idleBinding) && act(other, fresh), "both hosts reuse their bindings after the observation")

        let checking = try connect(includeAccess: true)
        try sendBytes(checking, Wire.frame(["v": 1, "id": "probe", "method": "open_permission_guide"]))
        try expect(probing.wait(timeout: .now() + .seconds(2)) == .success, "the probe holds the permission queue")
        let previousInputs = windows.inputCount
        try sendBytes(second, Wire.frame(["v": 1, "id": "with-wait", "method": "act", "queueWaitMs": 50, "budgetMs": 2_000,
                                          "params": ["binding": theirs, "steps": press]]))
        try sendBytes(idle, Wire.frame(["v": 1, "id": "without-wait", "method": "act", "budgetMs": 50,
                                        "params": ["binding": idleBinding, "steps": press]]))
        try sendBytes(other, Wire.frame(["v": 1, "id": "remaining", "method": "act", "budgetMs": 2_000,
                                         "params": ["binding": fresh, "steps": press]]))
        usleep(250_000)
        resumeProbe.signal()
        try expect(try reply(checking)["ok"] as? Bool == true, "the simulated grants remain available")
        let withWait = try reply(second), withoutWait = try reply(idle), remaining = try reply(other)
        try expect(code(withWait) == "queue_timeout" && code(withoutWait) == "queue_timeout",
                   "the permission wait spends both deadlines: with queueWaitMs \(withWait), without it \(withoutWait)")
        try expect(remaining["ok"] as? Bool == true && windows.inputCount == previousInputs + 1,
                   "only the act with time remaining sends input, without a started event")
        try expect(worker.sync { (windows.lastActBudget ?? 2_000) <= 1_900 },
                   "an act without queueWaitMs spends its budget from receipt")
        close(checking)

        // A host leaves, and a capture ends while its binding is released.
        let leaving = try connect()
        _ = try binding(rpc(leaving, "bind", ["window": 7]))
        let holding = worker.sync { windows.bindingCount }
        _ = windows.released()
        worker.sync { windows.whileReleasing = { [unowned windows] in windows.endCapture(fresh) } }
        close(leaving)
        try expect(waitFor { worker.sync { windows.bindingCount } == holding - 1 },
                   "the closed host's binding is released although a capture ended")
        worker.sync { windows.whileReleasing = nil }
        try expect(windows.released() == ["7"], "only the closed host's window is released")
        try expect(try binding(rpc(other, "bind", ["window": 7])).isEmpty == false,
                   "a host that stays connected binds the released window")
        try expect(try act(other, fresh), "the session whose capture ended runs its next call")
        close(other)
        close(second)
        close(idle)
        try expect(done.wait(timeout: .now() + .seconds(3)) == .success, "the helper exits after the last host and session")
        try expect(!FileManager.default.fileExists(atPath: path + "/helper.sock"), "the idle helper removes its socket")

        let cutoff = try Listener(state: StateDirectory(path))
        let justConnected = try sessionSocket(path)
        let accepted = try require(cutoff.lastConnectionOrClose(), "the idle cutoff drains an arriving host")
        try sendBytes(justConnected, Data([1]))
        try expect(try readBytes(accepted, count: 1) == Data([1]) && cutoff.intact, "an accepted connection survives the idle decision")
        close(accepted)
        close(justConnected)
        try expect(cutoff.lastConnectionOrClose() == nil && !cutoff.intact, "the socket is withdrawn before idle exit")

        // Another user's process is closed before the helper reads its request.
        let foreign = try Listener(state: StateDirectory(path), backlog: 16)
        defer { foreign.removeSocket() }
        let foreignAdmission = Admission()
        let foreignDone = DispatchGroup()
        foreignDone.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { foreignDone.leave() }
            HelperHub(listener: foreign, admission: foreignAdmission, desktop: nil, idleGrace: 2,
                      credentials: { _, uid, gid in
                          uid?.pointee = getuid() + 1
                          gid?.pointee = getgid()
                          return 0
                      }).run()
        }
        defer {
            foreignAdmission.terminate()
            _ = foreignDone.wait(timeout: .now() + .seconds(3))
        }
        let stranger = try sessionSocket(path)
        defer { close(stranger) }
        try? sendBytes(stranger, Wire.frame(["v": 1, "id": "hello", "method": "hello", "params": ["sessionApi": 5]]))
        var event = pollfd(fd: stranger, events: Int16(POLLIN), revents: 0)
        var byte: UInt8 = 0
        try expect(poll(&event, 1, 2_000) > 0 && recv(stranger, &byte, 1, 0) <= 0, "a foreign uid gets no reply")
    }

    private func execConnection(_ path: String, executable: String) throws {
        let admission = Admission()
        let listener = try Listener(state: StateDirectory(path))
        defer { listener.removeSocket() }
        let command = Pipe()
        let ready = Pipe()
        let child = Process()
        child.executableURL = URL(fileURLWithPath: executable)
        child.arguments = ["--self-test-exec-peer", path + "/helper.sock"]
        child.standardInput = command
        child.standardOutput = ready
        try child.run()
        defer {
            if child.isRunning { kill(child.processIdentifier, SIGKILL) }
            child.waitUntilExit()
        }
        func marker(_ expected: UInt8) throws {
            let fd = ready.fileHandleForReading.fileDescriptor
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            try expect(poll(&event, 1, 3_000) > 0, "exec fixture responds")
            try expect(try readBytes(fd, count: 1) == Data([expected]), "exec fixture reaches expected phase")
        }
        try marker(1)
        let original = try ProcessIdentity.read(child.processIdentifier)
        let (fd, peer) = try listener.acceptHost(original, admission: admission, signed: false)
        let connection = try Connection(fd: fd, listener: listener, peer: peer, admission: admission)
        try connection.verify()
        try command.fileHandleForWriting.write(contentsOf: Data([1]))
        try marker(2)
        let current = try ProcessIdentity.read(child.processIdentifier)
        try expect(current.pid == original.pid && current.uid == original.uid &&
                   current.executable == original.executable && current.seconds == original.seconds &&
                   current.microseconds == original.microseconds, "same-path exec preserves the legacy identity")
        try expect(current.generation.idVersion != original.generation.idVersion, "exec advances the audit PID version")
        try rejects("process_identity_changed") { try connection.verify() }
        try rejects("process_identity_changed") { try admission.begin() }
        child.waitUntilExit()
        try expect(child.terminationStatus == 0, "the inherited socket observes the server closing it")
        print("Same-path exec with an inherited socket is rejected.")
    }

    static func execPeer(_ socket: String) throws -> Never {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0, try socketAddress(socket, { connect(fd, $0, $1) }) == 0 else {
            throw Failure("self-test: exec fixture connection")
        }
        try FileHandle.standardOutput.write(contentsOf: Data([1]))
        _ = try readBytes(STDIN_FILENO, count: 1)
        let executable = try ProcessIdentity.read(getpid()).executable
        var arguments = [strdup(executable), strdup("--self-test-exec-ready"), strdup(String(fd)), nil]
        defer { arguments.forEach { free($0) } }
        _ = arguments.withUnsafeMutableBufferPointer { execv(executable, $0.baseAddress!) }
        throw Failure("self-test: same-path exec failed")
    }

    static func inheritedSocket(_ fd: Int32) throws {
        var address = sockaddr_un()
        var length = socklen_t(MemoryLayout<sockaddr_un>.size)
        let connected = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getpeername(fd, $0, &length) }
        }
        guard connected == 0 else { throw Failure("self-test: missing inherited connection") }
        try FileHandle.standardOutput.write(contentsOf: Data([2]))
        var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        var byte: UInt8 = 0
        guard poll(&event, 1, 3_000) > 0, recv(fd, &byte, 1, MSG_DONTWAIT) == 0 else {
            throw Failure("self-test: inherited connection stayed open")
        }
    }

    private enum Mode {
        case notHello, localStop, replaceSocket, disconnect, terminate, shared, outdated
    }

    private func connectHelper(_ socket: String, while running: () -> Bool) throws -> Int32 {
        let deadline = DispatchTime.now() + .seconds(5)
        while running(), DispatchTime.now() < deadline {
            let candidate = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard candidate >= 0 else { throw Failure("self-test: socket") }
            if try socketAddress(socket, { connect(candidate, $0, $1) }) == 0 {
                var noSignal: Int32 = 1
                var timeout = timeval(tv_sec: 5, tv_usec: 0)
                try expect(setsockopt(candidate, SOL_SOCKET, SO_NOSIGPIPE, &noSignal,
                                      socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0 &&
                           setsockopt(candidate, SOL_SOCKET, SO_RCVTIMEO, &timeout,
                                      socklen_t(MemoryLayout.size(ofValue: timeout))) == 0, "bound test socket")
                return candidate
            }
            close(candidate)
            usleep(10_000)
        }
        throw Failure("self-test: connect to helper")
    }

    private func runServer(_ path: String, socket: String, mode: Mode) throws {
        // The launcher is the helper's parent. Any process of this user connects as a host.
        let host = try ProcessIdentity.read(getpid())
        let child = Process()
        let pidOutput = Pipe()
        child.executableURL = URL(fileURLWithPath: "/bin/sh")
        child.arguments = ["-c", #""$@" >/dev/null & server=$!; printf '%s\n' "$server"; exec >&-; wait "$server""#,
                           "rome-native-test", host.executable, "--self-test-server", path]
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = pidOutput
        try child.run()
        var helper: pid_t?
        defer {
            if child.isRunning { kill(helper ?? child.processIdentifier, SIGKILL) }
            child.waitUntilExit()
        }
        guard let output = try pidOutput.fileHandleForReading.read(upToCount: 32),
              let pid = pid_t(String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)),
              pid > 0 else { throw Failure("self-test: missing helper pid") }
        helper = pid

        var fd = try connectHelper(socket) { child.isRunning }
        var others: [Int32] = []
        defer {
            if fd >= 0 { close(fd) }
            others.forEach { close($0) }
        }
        if mode == .disconnect {
            let lock = open(path + "/helper.lock", O_RDWR | O_NOFOLLOW | O_CLOEXEC)
            defer { if lock >= 0 { close(lock) } }
            try expect(lock >= 0 && flock(lock, LOCK_EX | LOCK_NB) == -1 && errno == EWOULDBLOCK,
                       "helper holds the per-user lock")
        }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        try expect(proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size &&
                   info.pbi_ppid == UInt32(child.processIdentifier), "host and launcher have different PIDs")
        let target = try ProcessIdentity.read(pid)
        let peer = try Peer.authenticate(fd, expecting: target, signed: false)
        try expect(peer.identity == target, "host verifies helper peer")

        func response(_ fd: Int32, _ method: String) throws -> [String: Any] {
            let (length, binary) = try Wire.lengths(readBytes(fd, count: 8), request: false)
            let data = try readBytes(fd, count: length)
            guard binary == 0, let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  result["id"] as? String == method else { throw Failure("self-test: bad \(method) reply") }
            return result
        }

        func rpc(_ fd: Int32, _ method: String, params: [String: Any] = [:]) throws -> [String: Any] {
            try sendBytes(fd, Wire.frame(["v": 1, "id": method, "method": method, "params": params]))
            return try response(fd, method)
        }

        func closed(_ fd: Int32, _ message: String) throws {
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            try expect(poll(&event, 1, 3_000) > 0 && recv(fd, &byte, 1, 0) == 0, message)
        }

        func hello(_ fd: Int32, _ params: [String: Any] = [:]) throws -> [String: Any] {
            try rpc(fd, "hello", params: params.merging(["sessionApi": 5]) { _, required in required })
        }

        if mode == .notHello {
            let reply = try rpc(fd, "handshake")
            try expect((reply["error"] as? [String: String])?["code"] == "invalid_request", "the first request must be hello")
            try closed(fd, "a connection that skips hello closes")
        } else {
            let reply = try hello(fd)
            let result = try require(reply["result"] as? [String: Any], "hello result")
            let instance = try require(result["instance"] as? String, "instance")
            try expect(result["helperPid"] as? Int32 == pid && result["build"] as? Int == HelperHub.ownBuild &&
                       result["nonce"] == nil && result["helperProof"] == nil,
                       "hello needs no secret and reports the helper process and build")
            for method in ["windows", "bind", "unbind", "observe", "act"] {
                let refused = try rpc(fd, method)
                try expect((refused["error"] as? [String: String])?["code"] == "desktop_disabled",
                           "test helper refuses \(method) (\(mode))")
            }
            if mode == .localStop {
                try expect(kill(pid, SIGUSR1) == 0, "send local stop signal")
                let header = try readBytes(fd, count: 8)
                let (length, _) = try Wire.lengths(header, request: false)
                let (notice, _) = try decode(header + readBytes(fd, count: length))
                try expect(notice["id"] is NSNull && (notice["error"] as? [String: String])?["code"] == "session_stopped",
                           "SIGUSR1 ends the session with session_stopped, never stopped")
                var byte: UInt8 = 0
                try expect(recv(fd, &byte, 1, 0) == 0, "nothing follows the end of the session")
            } else if mode == .terminate {
                try expect(kill(pid, SIGTERM) == 0, "send terminate signal")
                try closed(fd, "terminate closes the active socket with no data")
            } else if mode == .replaceSocket {
                try expect(rename(socket, socket + ".old") == 0, "unlink old socket name")
                let replacement = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
                guard replacement >= 0 else { throw Failure("self-test: replacement socket") }
                defer { close(replacement) }
                let oldMask = umask(0o177)
                defer { umask(oldMask) }
                try expect(try socketAddress(socket, { bind(replacement, $0, $1) }) == 0, "replace socket inode")
                try closed(fd, "replaced socket does not service requests")
            } else if mode == .shared {
                let second = try connectHelper(socket) { child.isRunning }
                others.append(second)
                let joined = try require(hello(second)["result"] as? [String: Any], "second hello")
                try expect(joined["instance"] as? String == instance && joined["helperPid"] as? Int32 == pid,
                           "a second host joins the same helper")
                close(fd)
                fd = -1
                usleep(300_000)
                try expect(child.isRunning, "the helper keeps serving while another host stays connected")
                let status = try rpc(second, "status")
                try expect((status["result"] as? [String: Any])?["instance"] as? String == instance,
                           "the remaining host keeps its connection")
            } else if mode == .outdated {
                let newer = try connectHelper(socket) { child.isRunning }
                others.append(newer)
                let refused = try hello(newer, ["build": HelperHub.ownBuild + 1])
                try expect((refused["error"] as? [String: String])?["code"] == "helper_outdated",
                           "a host with a newer staged build is refused")
                // No window is bound, so the old helper exits and the next start runs the upgrade.
                try closed(fd, "the outdated helper releases hosts without sessions")
            }
        }

        if fd >= 0 { close(fd) }
        fd = -1
        others.forEach { close($0) }
        others = []
        let exitDeadline = DispatchTime.now() + .seconds(4)
        while child.isRunning, DispatchTime.now() < exitDeadline { usleep(10_000) }
        try expect(!child.isRunning && child.terminationStatus == 0, "helper exits after \(mode)")
        if mode == .replaceSocket {
            try expect(FileManager.default.fileExists(atPath: socket), "helper preserves replacement socket")
            try expect(unlink(socket) == 0, "clean replacement test socket")
        } else {
            try expect(!FileManager.default.fileExists(atPath: socket), "helper cleans its socket")
        }
    }

    private func runtimeDirectory(_ home: String) throws {
        defer { try? FileManager.default.removeItem(atPath: home) }
        try expect(mkdir(home, 0o700) == 0, "create a fixture home")
        let run = try RuntimeDirectory.agent(home: home)
        var info = stat()
        try expect(run == home + "/.rome-computer-use/run" && lstat(run, &info) == 0 &&
                   StateDirectory.userOwnsPrivateDirectory(info), "the run folder is private to the user")
        try expect(lstat(home + "/.rome-computer-use", &info) == 0 && info.st_mode & 0o777 == 0o755,
                   "the bundle folder stays readable")
        let stale = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        defer { close(stale) }
        let mask = umask(0o177)
        try expect(try socketAddress(run + "/helper.sock", { bind(stale, $0, $1) }) == 0, "leave a stale socket")
        umask(mask)
        let (state, lock) = try RuntimeDirectory.prepare(run)
        try expect(!FileManager.default.fileExists(atPath: run + "/helper.sock"), "a stale socket is replaced")
        try rejects("helper_running") { _ = try RuntimeDirectory.prepare(run) }
        close(lock)
        withExtendedLifetime(state) {}
        try expect(chmod(run, 0o755) == 0, "loosen the run folder")
        try rejects("unsafe_state_directory") { _ = try RuntimeDirectory.prepare(run) }
        try expect(chmod(run, 0o700) == 0 && unlink(run + "/helper.lock") == 0 && rmdir(run) == 0 && symlink(home, run) == 0,
                   "replace the run folder with a link")
        try rejects("unsafe_state_directory") { _ = try RuntimeDirectory.prepare(run) }
        try expect(unlink(run) == 0 && mkdir(run, 0o700) == 0, "restore the run folder")
        try expect(mkdir(run + "/helper.sock", 0o700) == 0, "put a folder where the socket goes")
        try rejects("unsafe_state_directory") { _ = try RuntimeDirectory.prepare(run) }
    }
}

#endif
