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
import Security

final class SelfTest {
    private static let certificateDate = Date(timeIntervalSince1970: 1_800_000_000)

    static func cloudTrust(trustFixtureRoots: Bool) throws -> RomeCloudTrust {
        var roots = RomeCloudTrust.productionRoots
        if trustFixtureRoots {
            guard let old = RomeCloudTrust.fixtures["rootA"], let new = RomeCloudTrust.fixtures["rootB"] else {
                throw Failure("invalid_certificate")
            }
            roots = [old, new]
        }
        return RomeCloudTrust(roots: roots, verifyDate: certificateDate)
    }
    private var assertions = 0
    private static let verifiedRemoteSigning = TrustedRemoteOverlay.SigningIdentity(
        teamID: "PU9BNSBJW7", identifier: "com.netease.uuremote.server", flags: SecCodeSignatureFlags.runtime.rawValue
    )

    static func run() throws {
        let test = SelfTest()
        try test.identity()
        try test.windows()
        try test.windowFocus()
        try test.bindings()
        try test.dockIdentity()
        try test.pointerMotion()
        try test.pointerCurves()
        try test.pointerKinematics()
        try test.pointerApproach()
        try test.pointerFeedback()
        try test.accessibilityPointerFrames()
        try test.accessibilityDispatch()
        try test.pointerDrag()
        try test.pointerPulseBursts()
        try test.pointerTarget()
        try MainActor.assumeIsolated {
            try test.pointerAppearance()
            try test.pointerTimerLifetime()
        }
        try test.input()
        try test.dockInput()
        try test.consent()
        try test.activationPolicy()
        try test.permissionSetup()
        try test.authorizationOptions()
        try test.cloudCertificates()
        try test.trustedKeyStorage()
        try test.frames()
        try test.wireFixtures()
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
        let refs = ["subtree": 1]
        try expect(try observedElement("subtree", in: refs, expires: 15, at: 14, belongs: { $0 == 1 }) == 1, "an observation can use a current subtree")
        try rejects("element_unavailable") { _ = try observedElement("subtree", in: refs, expires: 15, at: 15, belongs: { _ in true }) }
        try rejects("element_unavailable") { _ = try observedElement("another binding", in: refs, expires: 15, at: 14, belongs: { _ in true }) }
        let currentOwner = [1: "other-window"]
        try rejects("element_unavailable") {
            _ = try observedElement("subtree", in: refs, expires: 15, at: 14) { currentOwner[$0] == "bound-window" }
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
            try DesktopAccess.require(trusted: false, console: true)
        }
        try rejects("console_unavailable") { try DesktopAccess.require(trusted: true, console: false) }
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
            DesktopAccess.visibleLayersClear(rows, isWindowServer: { $0 == 12 }, executablePath: { paths[$0] }, trustedOverlay: trust)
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
        try expect(!DesktopAccess.visibleLayersClear(nil), "missing window list fails closed")
        let access = DesktopAccess()
        try access.recording(granted: false, required: false)
        try rejects("screen_recording_permission_required") { try access.recording(granted: false, required: true) }
        try access.recording(granted: true, required: true)
        try rejects("screen_recording_permission_required") { try access.recording(granted: false, required: false) }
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

    private final class TestCapture: ControlCapture {
        private let output: ScreenControlCapture.Output
        private(set) var startCount = 0
        private(set) var stopCount = 0
        private(set) var reentered = false
        private var inside = false
        private var active = false
        var isActive: Bool {
            if inside { reentered = true }
            return active
        }
        let starts: Bool

        init(starts: Bool, onEnd: @escaping @Sendable () -> Void) {
            self.starts = starts
            output = ScreenControlCapture.Output(onEnd: onEnd)
        }

        func start(check: () throws -> Void) throws {
            startCount += 1
            try check()
            guard starts else { throw Failure("capture_failed") }
            active = output.didStart()
        }

        // The real capture holds a non-recursive lock here, so reading isActive inside would deadlock.
        func whileActive<T>(_ body: () throws -> T) throws -> T {
            guard active else { throw Failure("binding_unavailable") }
            inside = true
            defer { inside = false }
            return try body()
        }

        func stop() {
            stopCount += 1
            active = false
            _ = output.end(notify: false)
        }

        func systemStop() {
            active = false
            _ = output.end(notify: true)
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
        func feedback(_ frame: CGRect?, action: String = "press") -> WindowInput.PointerFeedback? {
            Windows.accessibilityPointerFeedback(action: action, elementBounds: frame, windowBounds: window)
        }
        try expect(feedback(inside) == .click(CGPoint(x: -20, y: 105), .left, 1), "AX frame uses the global center")
        let clipped = CGRect(x: -80, y: 70, width: 40, height: 20)
        try expect(feedback(clipped) == .click(CGPoint(x: -45, y: 85), .left, 1), "AX frame uses the clipped center")
        let sliverWindow = CGRect(x: -100, y: 0, width: 100, height: 100)
        let sliver = CGRect(x: -1e-15, y: 10, width: 1e-15, height: 10)
        try expect(Windows.accessibilityPointerFeedback(action: "press", elementBounds: sliver, windowBounds: sliverWindow) ==
                   .click(CGPoint(x: -5e-16, y: 15), .left, 1), "AX feedback keeps a center just inside the window edge")
        try expect(feedback(nil) == nil, "a missing AX frame has no pointer feedback")
        try expect(feedback(inside, action: "click") == nil, "an unsupported AX action has no pointer feedback")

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
            try expect(Windows.accessibilityPointerFeedback(action: "press", elementBounds: inside, windowBounds: frame) == nil,
                       "invalid AX window bounds: \(frame)")
        }
        for (dx, dy): (CGFloat, CGFloat) in [(-100, 0), (100, 0), (0, -100), (0, 100)] {
            try expect(feedback(window.offsetBy(dx: dx, dy: dy)) == nil, "edge contact has no pointer feedback")
            try expect(feedback(window.offsetBy(dx: dx * 2, dy: dy * 2)) == nil, "a disjoint AX frame has no pointer feedback")
        }
    }

    private func accessibilityDispatch() throws {
        let window = WindowRow(id: 24, pid: 42, bounds: CGRect(x: 120, y: 80, width: 100, height: 100))
        let frame = CGRect(x: 130, y: 100, width: 20, height: 10)
        let binding = "ax-binding"
        let expected = PointerRecorder.Show(feedback: .click(CGPoint(x: 140, y: 105), .left, 1),
                                            binding: binding, window: window.id, pid: window.pid, bounds: window.bounds)

        for action in ["press", "set_value", "increment", "decrement"] {
            let capture = TestCapture(starts: true, onEnd: {})
            try capture.start(check: {})
            let successPointer = PointerRecorder(arrival: 0)
            let result = try Windows.dispatchAccessibilityAction(action, binding: binding, window: window, capture: capture,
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
                try Windows.dispatchAccessibilityAction(action, binding: binding, window: window, capture: capture,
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
            capture.stop()
            try rejects("binding_unavailable") { _ = try dispatch(frame) { throw Failure("unexpected dispatch") } }
            try expect(pointer.shows.isEmpty, "\(action) with an inactive capture has no pointer feedback")
        }

        let capture = TestCapture(starts: true, onEnd: {})
        try capture.start(check: {})
        let pointer = PointerRecorder(arrival: ProcessInfo.processInfo.systemUptime + 1)
        try rejects("session_stopped") {
            _ = try Windows.dispatchAccessibilityAction("press", binding: binding, window: window, capture: capture,
                                                         pointer: pointer, elementBounds: frame, live: {
                throw Failure("session_stopped")
            }, revalidate: { throw Failure("unexpected revalidation") }) { throw Failure("unexpected dispatch") }
        }
        try expect(pointer.events == ["approach \(expected.feedback.point)"], "AX cancellation during the wait skips dispatch")

        let lost = TestCapture(starts: true, onEnd: {})
        try lost.start(check: {})
        let lostPointer = PointerRecorder(arrival: ProcessInfo.processInfo.systemUptime + 1)
        try rejects("binding_unavailable") {
            _ = try Windows.dispatchAccessibilityAction("press", binding: binding, window: window, capture: lost,
                                                         pointer: lostPointer, elementBounds: frame, live: { lost.stop() },
                                                         revalidate: { throw Failure("unexpected revalidation") }) {
                throw Failure("unexpected dispatch")
            }
        }
        try expect(lostPointer.events == ["approach \(expected.feedback.point)"], "AX capture loss during the wait skips dispatch")
        let checked = TestCapture(starts: true, onEnd: {})
        try checked.start(check: {})
        _ = try Windows.dispatchAccessibilityAction("press", binding: binding, window: window, capture: checked,
                                                    pointer: PointerRecorder(arrival: ProcessInfo.processInfo.systemUptime + 0.05),
                                                    elementBounds: frame, live: {}, revalidate: { window }) { .success }
        try expect(!checked.reentered, "AX dispatch never reads capture state inside its capture lock")

        let moved = WindowRow(id: window.id, pid: window.pid, bounds: window.bounds.offsetBy(dx: 40, dy: 0))
        let movedPointer = PointerRecorder(arrival: 0)
        let movedResult = try Windows.dispatchAccessibilityAction("press", binding: binding, window: window, capture: capture,
                                                                  pointer: movedPointer, elementBounds: frame, live: {},
                                                                  revalidate: { moved }) { .success }
        try expect(movedResult["dispatched"] as? Bool == true && movedPointer.shows.isEmpty,
                   "AX dispatch skips the ripple when the window moved during the approach")

        let start = ProcessInfo.processInfo.systemUptime
        let lateArrival = PointerRecorder(arrival: start + 10)
        _ = try Windows.dispatchAccessibilityAction("press", binding: binding, window: window, capture: capture,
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
        if #available(macOS 14.2, *) { try expect(!config.includeChildWindows, "control excludes child windows") }
        if #available(macOS 15.0, *) { try expect(!config.captureMicrophone, "control excludes microphone audio") }
        try rejects("capture_limit") {
            _ = try ScreenControlCapture.configuration(rect: .zero, pixelScale: 2)
        }

        let ended = EndedBindings()
        let early = ScreenControlCapture.Output { ended.record("early") }
        try expect(!early.end(notify: true) && early.hasEnded, "stream can end before start completes")
        try expect(!early.didStart() && early.latestFrame == nil, "late start cannot restore an ended stream")
        _ = early.end(notify: true)
        try rejects("binding_unavailable") { try early.whileActive { throw Failure("unexpected dispatch") } }
        try expect(ended.drain() == ["early"], "a stream notifies revocation once")

        let pointer = PointerRecorder()
        var registry = WindowBindings<Int>(pointer: pointer)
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
        captures[2].systemStop()
        captures[2].systemStop()
        try rejects("binding_unavailable") { _ = try registry.current(second) }
        let revoked = ended.drain()
        try expect(revoked == [second], "system stop posts revocation for only its binding")
        revoked.forEach { registry.remove($0) }
        try expect(pointer.hides == [first, second], "an ended binding hides its pointer only once")
        try expect(try registry.current(rebound).capture.isActive, "system stop leaves other streams active")
        let other = try bind(2)
        captures[4].systemStop()
        for id in ended.drain() { registry.remove(id) }
        try expect(pointer.hides == [first, second, other], "a capture-end callback hides its pointer without an RPC")
        try rejects("binding_not_found") { try registry.unbind(other) }
        try expect(registry.count == 1, "callback removes binding without an RPC")

        _ = try bind(2)
        registry.stopAll()
        try expect(pointer.hides == [first, second, other, "all"], "stop hides every pointer")
        try expect(registry.count == 0, "stop clears all binding state")
        try expect(captures[3].stopCount == 1 && captures[5].stopCount == 1, "stop ends every active stream once")
        try rejects("binding_unavailable") { _ = try registry.current(rebound) }
        let fresh = try bind(1)
        registry.remove(rebound)
        let active = try registry.current(fresh).capture
        try expect(active.isActive, "stale callback cannot revoke a newer binding")
        try registry.requireAvailable(1, stillMatches: { $0 == 2 })
        try rejects("binding_unavailable") { _ = try registry.current(fresh) }
        try expect(!active.isActive, "a replacement AX root releases an active capture")
        try expect(pointer.hides == [first, second, other, "all", fresh], "replacement hides the stale binding's pointer")
        let replacement = try bind(1)
        try expect(replacement != fresh && (try registry.current(replacement).capture.isActive),
                   "a reused CG window ID can bind without an action on the stale binding")
        registry.stopAll()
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
            var args = args
            args["action"] = name
            let data = try JSONSerialization.data(withJSONObject: ["v": 1, "id": "test", "method": "act", "params": args])
            guard let params = try Wire.request(data).params, let input = try WindowInput(action: name, args: params) else {
                throw Failure("self-test: input request")
            }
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
                              accessibilityGranted: { PermissionChecks.accessibilityGranted(trusted: true, canPost: canPost()) },
                              onRevocation: { _ in })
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
        try run(action("move", ["x": 10, "y": 20]))
        try expect(events.map(\.type) == [.mouseMoved] && checks == [point], "move validates and posts one event")
        try expect(feedback == [.move(point)] && eventsAtFeedback == [1], "move reports the dispatched global point")
        try expect(order == [approach, "post", "show"], "move approaches before posting and reports afterwards")
        try rejects("session_stopped") { try run(action("move", ["x": 10, "y": 20]), limit: 0) }
        try expect(order == [approach] && feedback.isEmpty, "rejected move gives no feedback after approaching")
        try rejects("binding_unavailable") {
            try run(action("move", ["x": 10, "y": 20]), wait: {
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
        try run(action("scroll", ["x": 10, "y": 20, "deltaX": -5, "deltaY": 12]))
        try expect(events.count == 1 && events[0].type == .scrollWheel && checks == [point] && events[0].location == local &&
                   NSEvent(cgEvent: events[0])?.windowNumber == Int(target.id) &&
                   events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == -12 &&
                   events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 5, "scroll direction uses pixel units")
        try expect(feedback == [.scroll(point, -5, 12)] && eventsAtFeedback == [1], "scroll feedback uses the request's direction")
        try expect(order == [approach, "post", "show"], "scroll approaches before posting and reports afterwards")
        try rejects("session_stopped") { try run(action("scroll", ["x": 10, "y": 20, "deltaX": 0, "deltaY": 12]), limit: 0) }
        try expect(feedback.isEmpty, "rejected scroll gives no feedback")

        try run(action("key_press", ["key": "f12", "modifiers": ["control", "option"]]))
        try expect(events.map(\.type) == [.keyDown, .keyUp] && checks == [nil] && events.allSatisfy {
            $0.getIntegerValueField(.keyboardEventKeycode) == 111 && $0.flags.contains([.maskControl, .maskAlternate])
        }, "named key emits a pair with modifiers")
        try expect(feedback.isEmpty, "keyboard input gives no pointer feedback")
        lookup = { name, flags in name == "q" ? (12, flags) : nil }
        try run(action("key_press", ["key": "q", "modifiers": ["command"]]))
        try expect(events.first?.getIntegerValueField(.keyboardEventKeycode) == 12, "character shortcut uses layout key code")
        try rejects("key_unavailable") { try run(action("key_press", ["key": "🪴", "modifiers": ["command"]])) }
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
            ("move", ["x": 1, "y": 2, "modifiers": ["shift", "shift"]]),
            ("key_press", ["key": "unknown"]),
            ("type_text", ["text": ""]),
            ("type_text", ["text": String(repeating: "a", count: 16_385)]),
        ] {
            try rejects("invalid_value") { _ = try action(name, args) }
        }
    }

    private func consent() throws {
        let modeButtons: [(ConsentMode, [HelperLocale.Text])] = [
            (.sessionOnly, [.deny, .allowSession]),
            (.persistentOnly, [.deny, .allowPersistent]),
            (.sessionOrPersistent, [.deny, .allowSession, .allowPersistent]),
        ]
        for (mode, titles) in modeButtons {
            try expect(mode.choices.map(\.buttonTitle) == titles,
                       "\(mode.rawValue) maps each decision to a response button with Deny first")
        }
        let start = DispatchTime(uptimeNanoseconds: 1_000_000_000)
        let deadline = start + .seconds(180)
        try expect(ConsentCountdown.seconds(until: deadline, now: start) == 180, "show the full consent period at presentation")
        try expect(ConsentCountdown.seconds(until: deadline, now: start + .milliseconds(999)) == 180,
                   "a fraction of a second rounds up so zero is never shown before expiration")
        try expect(ConsentCountdown.seconds(until: deadline, now: start + .seconds(1)) == 179,
                   "the countdown changes only across a whole-second boundary")
        try expect(ConsentCountdown.seconds(until: deadline, now: deadline - .milliseconds(1)) == 1,
                   "one remains visible until the actual deadline")
        try expect(ConsentCountdown.seconds(until: deadline, now: deadline) == 0 &&
                   ConsentCountdown.seconds(until: deadline, now: deadline + .seconds(1)) == 0,
                   "consent expires at the server deadline without negative time")
        for (locale, title) in [(HelperLocale.en, "Deny (179s)"), (.zhHans, "拒绝 (179s)"),
                                (.zhHant, "拒絕 (179s)"), (.ja, "拒否 (179s)")] {
            try expect(ConsentCountdown.title(locale, seconds: 179) == title, "localize Deny with the remaining time")
        }

        var poll = ConsentPoll()
        try expect(poll.begin() == nil, "do not sample a modal that has not begun")
        poll.start()
        let stale = try require(poll.begin(), "start an asynchronous visibility sample")
        try expect(poll.begin() == nil, "coalesce timer ticks while WindowServer sampling is in flight")
        poll.invalidate()
        try expect(poll.begin() == nil && !poll.finish(stale), "discard a result after focus or layout changes without queueing more work")
        let current = try require(poll.begin(), "start a fresh visibility sample after invalidation")
        try expect(poll.finish(current), "apply the current sample")
        let closed = try require(poll.begin(), "sample before the modal exits")
        poll.stop()
        poll.start()
        try expect(!poll.finish(closed), "a newly presented modal cannot consume a previous modal's sample")

        var state = ConsentUnlock()
        try expect(state.state(focused: false, raised: true, at: 0) == .needsFocus, "consent prompts for a click when inactive")
        try expect(state.state(focused: true, raised: true, at: 0.05) == .checking, "consent shows its initial focused wait")
        try expect(state.state(focused: true, raised: true, at: 0.5) == .checking, "consent remains waiting before the dwell ends")
        try expect(state.state(focused: true, raised: true, at: 0.55) == .ready, "consent becomes ready after a full focused half-second")
        try expect(state.state(focused: true, raised: false, at: 0.6) == .occluded, "a temporary cover pauses consent")
        try expect(state.state(focused: false, raised: false, at: 0.625) == .occluded,
                   "a covering window can also take focus without ending consent")
        try expect(!state.revalidate(clear: false, focused: false, eligible: true, at: 0.625),
                   "approval is rejected under a covering window")
        try expect(state.state(focused: true, raised: true, at: 0.65) == .checking, "consent waits again after being raised")
        try expect(state.state(focused: true, raised: true, at: 1.145) == .checking, "clearing a cover starts a full half-second of dwell")
        try expect(state.state(focused: true, raised: true, at: 1.155) == .ready, "consent unlocks after the full uncovered dwell")
        try expect(!state.revalidate(clear: false, focused: true, eligible: true, at: 1.16),
                   "a stale enabled button cannot approve under a new overlay")
        try expect(state.state(focused: false, raised: true, at: 1.2) == .needsFocus, "consent prompts again on focus loss")
        let host = Admission()
        _ = host.stop("host_disconnected")
        let hostLive = (try? host.check()) != nil
        try expect(state.state(eligible: hostLive, focused: true, raised: false, at: 1.5) == nil,
                   "host shutdown ends consent even while covered")
        let consoleAvailable = false
        try expect(state.state(eligible: consoleAvailable, focused: true, raised: true, at: 2) == nil,
                   "loss of the console ends consent even with an unobstructed window")
        let prompt = CGRect(x: 140, y: 260, width: 320, height: 220)
        let helper: pid_t = 42
        let server: pid_t = 43
        let other: pid_t = 44
        let cursor = CGWindowLevelForKey(.cursorWindow)
        let layerKey = kCGWindowLayer as String
        func row(_ pid: pid_t, _ bounds: CGRect, layer: Int32 = 0, owner: String = "Other App",
                 alpha: Double = 1) -> [String: Any] {
            [kCGWindowOwnerPID as String: pid, kCGWindowBounds as String: bounds.dictionaryRepresentation,
             layerKey: layer, kCGWindowOwnerName as String: owner, kCGWindowAlpha as String: alpha]
        }
        func clear(_ above: ArraySlice<[String: Any]>?, bounds: CGRect? = prompt, verifiedOverlay: Bool = false) -> Bool {
            ConsentOcclusion.clear(alertBounds: bounds, above: above, helperPID: helper, isWindowServer: { $0 == server },
                                   allowsOverlay: { row in
                TrustedRemoteOverlay.matches(row) { verifiedOverlay && $0 == other ? Self.verifiedRemoteSigning : nil }
            })
        }
        try expect(ConsentOcclusion.alertLevel > Int(CGWindowLevelForKey(.statusWindow)) &&
                   ConsentOcclusion.alertLevel > Int(CGWindowLevelForKey(.popUpMenuWindow)) &&
                   DesktopAccess.visibleLayersClear([[layerKey: ConsentOcclusion.alertLevel]]),
                   "consent is above menus and status windows without blocking the console")
        try expect(!clear([row(other, prompt)]), "overlapping window from another process blocks consent")
        try expect(!clear([row(other, prompt, layer: CGWindowLevelForKey(.screenSaverWindow) + 100)]),
                   "a high third-party overlay blocks consent at overlapping bounds")
        var remoteCover = row(other, prompt.insetBy(dx: -100, dy: -100), layer: CGWindowLevelForKey(.maximumWindow))
        remoteCover[kCGWindowSharingState as String] = 0
        try expect(!clear([remoteCover]) && clear([remoteCover], verifiedOverlay: true),
                   "a private remote overlay at the maximum level requires a verified input path")
        try expect(!clear([remoteCover, row(other, prompt)], verifiedOverlay: true),
                   "a verified remote overlay never overrides an ordinary foreground cover")
        var titleCover = row(other + 1, CGRect(x: prompt.minX, y: prompt.minY + 10, width: prompt.width, height: 20),
                             layer: CGWindowLevelForKey(.maximumWindow))
        titleCover[kCGWindowSharingState as String] = 0
        try expect(!clear([titleCover], verifiedOverlay: true),
                   "an untrusted strip over the title blocks consent even when dialog and button centers remain clear")
        var shareableCover = remoteCover
        shareableCover[kCGWindowSharingState as String] = 1
        try expect(!clear([shareableCover], verifiedOverlay: true),
                   "a signed remote process's shareable window still blocks consent")
        try expect(!clear([row(other, prompt, alpha: 0)]), "transparent click-through window blocks consent")
        try expect(clear([row(other, prompt.offsetBy(dx: 400, dy: 0))]), "nonoverlapping window leaves consent clear")
        try expect(clear([row(other, .zero), row(helper, prompt)]), "empty and helper-owned windows leave consent clear")
        try expect(clear([row(server, prompt, layer: cursor, owner: "Window Server")]), "system cursor leaves consent clear")
        try expect(!clear([row(server, prompt, owner: "Window Server")]), "other Window Server layers block consent")
        try expect(!clear([row(other, prompt, layer: cursor, owner: "Window Server")]), "cursor exemption requires the Window Server PID")
        try expect(!clear(nil) && !clear([], bounds: nil) && !clear([[kCGWindowOwnerPID as String: other]]),
                   "missing window data fails closed")
        let numberKey = kCGWindowNumber as String
        let onScreenKey = kCGWindowIsOnscreen as String
        let realSurface: [[String: Any]] = [[numberKey: 22, onScreenKey: true]]
        try expect(ConsentOcclusion.isHiddenParent(21, surfaces: [21, 22], info: [numberKey: 21], onScreen: realSurface),
                   "the offscreen AppKit backing window does not block checks of its visible child")
        try expect(!ConsentOcclusion.isHiddenParent(21, surfaces: [21], info: nil, onScreen: []),
                   "an offscreen root alone does not qualify for consent")
        try expect(!ConsentOcclusion.isHiddenParent(22, surfaces: [21, 22], info: nil, onScreen: []),
                   "a reported child must always pass visibility checks")
        try expect(!ConsentOcclusion.isHiddenParent(21, surfaces: [21, 22], info: [onScreenKey: true], onScreen: realSurface) &&
                   !ConsentOcclusion.isHiddenParent(21, surfaces: [21, 22], info: nil, onScreen: [[numberKey: 21]]),
                   "a parent reported on screen by either snapshot must be checked")
        let ownerKey = kCGWindowOwnerPID as String
        let backingRow: [String: Any] = [numberKey: 21, ownerKey: helper, layerKey: ConsentOcclusion.alertLevel]
        try expect(ConsentOcclusion.ownsAlertSurface(backingRow, id: 21, pid: helper) &&
                   !ConsentOcclusion.ownsAlertSurface(backingRow, id: 21, pid: other) &&
                   !ConsentOcclusion.ownsAlertSurface(backingRow, id: 23, pid: helper),
                   "a backing window must match both the known AppKit ID and the helper owner")
        try expect(!ConsentOcclusion.ownsAlertSurface([numberKey: 21, ownerKey: helper, layerKey: 0], id: 21, pid: helper),
                   "an alert backing window must remain at the alert level")
        let visibleWithBacking = ConsentVisibility(surfaces: [22], backingWindow: 21, needsHitTest: true)
        try expect(visibleWithBacking.acceptsHit(21, backingIsCurrent: true) &&
                   visibleWithBacking.acceptsHit(22, backingIsCurrent: false),
                   "AppKit mouse hits can land on the verified parent or the rendered child")
        try expect(!visibleWithBacking.acceptsHit(21, backingIsCurrent: false),
                   "the reported backing ID still has to resolve to the current alert in AppKit")
        try expect(!visibleWithBacking.acceptsHit(23, backingIsCurrent: true) &&
                   !visibleWithBacking.acceptsHit(nil, backingIsCurrent: true) &&
                   !ConsentVisibility(surfaces: [], backingWindow: 21, needsHitTest: true).acceptsHit(21, backingIsCurrent: true),
                   "an unrelated surface, missing hit or backing window alone cannot unlock the alert")
        var remote = ConsentUnlock()
        let clearRemoteHit = clear([remoteCover], verifiedOverlay: visibleWithBacking.acceptsHit(21, backingIsCurrent: true))
        try expect(remote.state(focused: true, raised: clearRemoteHit, at: 1) == .checking &&
                   remote.state(focused: true, raised: clearRemoteHit, at: 1.5) == .ready,
                   "a verified backing-window hit under a remote overlay still requires a full dwell")
        remote.mouseDown(at: 1.625, clickCount: 0, enabled: true)
        try expect(remote.revalidate(clear: clearRemoteHit, focused: true, eligible: true, at: 1.625) &&
                   remote.accept(currentClickCount: 0, doubleClickInterval: 0.5),
                   "a zero-count click can approve through the verified backing window")

        var unlock = ConsentUnlock()
        try expect(!unlock.update(focused: true, at: 0), "consent starts locked")
        try expect(!unlock.update(focused: true, at: 0.495), "consent stays locked for the first half-second")
        try expect(unlock.update(focused: true, at: 0.5), "consent unlocks after one focused half-second")
        try expect(!unlock.update(focused: false, at: 0.55), "focus loss relocks consent immediately")
        unlock = ConsentUnlock()
        try expect(!unlock.update(focused: true, at: 0), "a new confirmation starts locked")
        try expect(!unlock.update(focused: false, at: 0.4), "focus loss clears the partial delay")
        try expect(!unlock.update(focused: true, at: 0.5), "regaining focus restarts the delay")
        try expect(!unlock.update(focused: true, at: 0.6), "prior focus time does not count")
        try expect(unlock.update(focused: true, at: 1), "consent unlocks after a full half-second of renewed focus")

        unlock = ConsentUnlock()
        try expect(!unlock.update(focused: true, at: 0), "consent starts locked before repeated clicks")
        for timestamp in stride(from: 0.125, through: 0.625, by: 0.125) {
            let enabled = unlock.update(focused: true, at: timestamp)
            try expect(!enabled, "repeated clicks keep consent locked past one focused half-second")
            unlock.mouseDown(at: timestamp, clickCount: 1, enabled: enabled)
        }
        try expect(!unlock.update(focused: true, at: 0.625), "the last click restarts the delay")
        try expect(!unlock.update(focused: true, at: 1.12), "consent needs a full quiet half-second")
        try expect(unlock.update(focused: true, at: 1.125), "one focused half-second without clicks unlocks consent")

        unlock.mouseDown(at: 1.125, clickCount: 0, enabled: true)
        try expect(unlock.accept(currentClickCount: 0, doubleClickInterval: 0.5),
                   "a remote single click can approve after a full dwell following a disabled focus click")
        try expect(unlock.update(focused: true, at: 1.625), "approval consumes the gesture without changing the dwell")

        unlock.mouseDown(at: 1.625, clickCount: 2, enabled: true)
        try expect(!unlock.accept(currentClickCount: nil, doubleClickInterval: 0.5),
                   "a recorded double-click is rejected even when the current event has changed")
        try expect(!unlock.update(focused: true, at: 1.625), "rejecting a double-click relocks consent")
        try expect(unlock.update(focused: true, at: 2.125), "consent unlocks after a quiet half-second")

        unlock.mouseDown(at: 2.125, clickCount: 1, enabled: true)
        unlock.mouseDown(at: 2.25, clickCount: 1, enabled: true)
        try expect(!unlock.accept(currentClickCount: 1, doubleClickInterval: 0.5),
                   "a single click too close to another unlocked click is rejected")
        try expect(!unlock.update(focused: true, at: 2.25), "the close single click relocks consent")
        try expect(unlock.update(focused: true, at: 2.75), "consent unlocks after the final quiet half-second")
        unlock.mouseDown(at: 2.875, clickCount: 1, enabled: true)
        try expect(unlock.accept(currentClickCount: 1, doubleClickInterval: 0.5),
                   "a single click past the double-click interval approves consent")

        unlock = ConsentUnlock()
        unlock.mouseDown(at: 0, clickCount: 0, enabled: true)
        try expect(!unlock.accept(currentClickCount: 0, doubleClickInterval: 0.5),
                   "invalid clock samples cannot record a gesture")
        unlock.mouseDown(at: 1, clickCount: 0, enabled: true)
        unlock.mouseDown(at: 0.75, clickCount: 0, enabled: true)
        try expect(!unlock.accept(currentClickCount: 0, doubleClickInterval: 0.5),
                   "a backward clock sample clears any pending gesture")
        unlock.mouseDown(at: 1.5, clickCount: 0, enabled: true)
        try expect(!unlock.accept(currentClickCount: 0, doubleClickInterval: 0.5),
                   "a backward sample cannot shorten a prior enabled click interval")
        unlock.mouseDown(at: 2.125, clickCount: 0, enabled: true)
        try expect(!unlock.accept(currentClickCount: 2, doubleClickInterval: 0.5),
                   "an AppKit double-click on release cannot approve a recorded single click")
        unlock.mouseDown(at: 2.75, clickCount: 0, enabled: true)
        try expect(unlock.accept(currentClickCount: nil, doubleClickInterval: 0.5),
                   "a recorded remote single click survives an AppKit change of current event")

        unlock = ConsentUnlock()
        try expect(!unlock.update(focused: true, at: 0), "consent starts locked before typing")
        for timestamp in stride(from: 0.125, through: 0.625, by: 0.125) {
            let enabled = unlock.update(focused: true, at: timestamp)
            try expect(!enabled, "key presses keep consent locked past one focused half-second")
            unlock.keyDown(enabled: enabled)
        }
        try expect(!unlock.update(focused: true, at: 0.625), "the last key press restarts the delay")
        try expect(!unlock.update(focused: true, at: 1.12), "typing requires a full quiet half-second")
        try expect(unlock.update(focused: true, at: 1.125), "one focused half-second without typing unlocks consent")
        unlock.keyDown(enabled: true)
        try expect(unlock.update(focused: true, at: 1.15), "keyboard navigation remains available after unlocking")

        for choice in ConsentMode.sessionOrPersistent.choices.dropFirst() {
            var shared = ConsentUnlock()
            try expect(!shared.update(focused: true, at: 0), "\(choice) starts locked")
            shared.mouseDown(at: 0.495, clickCount: 1, enabled: false)
            try expect(!shared.update(focused: true, at: 0.5), "a locked click restarts both choices")
            try expect(shared.update(focused: true, at: 1), "\(choice) shares the full quiet half-second")
            shared.keyDown(enabled: true, isRepeat: true)
            try expect(!shared.accept(currentClickCount: nil, doubleClickInterval: 0.5), "a held key cannot approve")
            try expect(!shared.update(focused: true, at: 1.125), "a repeat relocks both choices")
            try expect(shared.update(focused: true, at: 1.625), "both choices unlock after a quiet half-second")
            shared.keyDown(enabled: true)
            try expect(shared.accept(currentClickCount: nil, doubleClickInterval: 0.5), "fresh keyboard approval works")
            try expect(shared.revalidate(clear: true, focused: true, eligible: true, at: 1.625), "approval still qualifies")
            shared.mouseDown(at: 1.75, clickCount: 2, enabled: true)
            try expect(!shared.accept(currentClickCount: nil, doubleClickInterval: 0.5), "\(choice) rejects a double-click")
            try expect(!shared.update(focused: true, at: 2) && shared.update(focused: true, at: 2.5),
                       "double-click rejection relocks both choices")
            var uptime = 2.5
            for (clear, focused, eligible) in [(false, true, true), (true, false, true), (true, true, false)] {
                try expect(!shared.revalidate(clear: clear, focused: focused, eligible: eligible, at: uptime),
                           "approval rechecks visibility, focus and eligibility")
                try expect(!shared.update(focused: true, at: uptime), "failed recheck relocks all approval choices")
                uptime += 0.5
                try expect(shared.update(focused: true, at: uptime), "approval can be checked again after refocusing")
            }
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

    private func authorizationOptions() throws {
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
        try expect(sanitizeLabel("  Desk\u{0000}\u{0007}\n\t  \u{202E}\u{2066}\u{061C}取引\u{200F}\u{2069}  ") == "Desk 取引",
                   "remove control and bidi scalars and collapse whitespace")
        try expect(sanitizeLabel(String(repeating: "界", count: 70)) == String(repeating: "界", count: 64),
                   "labels are limited to 64 characters")
        try expect(sanitizeLabel(" \t\n\u{202E}\u{200B}\u{0301}") == nil, "invisible labels are rejected")
        try expect(sanitizeLabel(String(repeating: "x", count: 63) + " a") == String(repeating: "x", count: 63),
                   "clipping leaves no trailing space")
        let combining = try require(sanitizeLabel("a" + String(repeating: "\u{0301}", count: 300)), "combining label")
        try expect(combining.unicodeScalars.count == 256 && sanitizeLabel(combining) == combining,
                   "a single grapheme has bounded storage and idempotent sanitation")

        let encoded = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="
        let key = try ControllerKey(encoded)
        try expect(key.fingerprint == "21FE-31DF-A154-A261-626B-F854-046F-D227" && ControllerKey.validFingerprint(key.fingerprint),
                   "fingerprint matches the first 16 SHA-256 bytes")
        try expect(try ControllerKey(encoded).fingerprint == key.fingerprint, "fingerprinting is deterministic")
        for malformed in ["21FE-31DF-A154", key.fingerprint.lowercased(), String(key.fingerprint.dropLast()),
                          key.fingerprint.replacingOccurrences(of: "D227", with: "ZZZZ"),
                          key.fingerprint.replacingOccurrences(of: "-", with: "")] {
            try expect(!ControllerKey.validFingerprint(malformed), "fingerprint syntax rejects \(malformed)")
        }
        for encoded in [
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "JuiVj8KyJ7BFw/SJ8u+Y8NXfrAXTxjM5sTgCiG1T/IU=", "xxdqcD1N2E+6PAt2DRBnDyogU/osOczGTsf9d5KsA3o=",
            "7P///////////////////////////////////////38=", "7f///////////////////////////////////////38=",
        ] {
            try rejects("invalid_request") { _ = try ControllerKey(encoded) }
        }
        try expect(ConsentMode.sessionOnly.choices == [.deny, .allowSession], "session-only choices")
        try expect(ConsentMode.persistentOnly.choices == [.deny, .allowPersistent], "persistent-only choices")
        try expect(ConsentMode.sessionOrPersistent.choices == [.deny, .allowSession, .allowPersistent],
                   "both approval choices follow deny")

        let host = ProcessIdentity(pid: 456, uid: 501, seconds: 1, microseconds: 0, executable: "/opt/Example/Rome",
                                   generation: ProcessGeneration(uniqueID: 1, idVersion: 0))
        let signing = Peer.SigningSummary(identifier: "com.example.rome", teamID: "ABCDEFG123", isAdHoc: false)
        for locale in HelperLocale.allCases {
            let claim = ControllerClaim(key: key, label: "Controller", scope: .remote)
            let prompt = ConsentPrompt(locale: locale, mode: .sessionOrPersistent,
                                       controller: claim, host: host, signingSummary: signing, deadline: .now())
            try expect(prompt.claimedSource == claim.label, "the consent identifies the proven controller's display claim")
            try expect(prompt.accessText == locale[.access] &&
                       prompt.persistentNotice?.contains(locale[.persistentAccess]) == true &&
                       prompt.persistentNotice?.contains(locale[.remoteRisk]) == true &&
                       !prompt.accessText.contains(host.executable) && !prompt.accessText.contains(claim.label),
                       "the system explanation stays distinct from the declared source and audit fields")
            let fingerprint = [locale.keyFingerprint("21FE-31DF-A154-A261"),
                               locale.keyFingerprint("626B-F854-046F-D227")].joined(separator: "\n")
            try expect(prompt.fingerprintLines == fingerprint, "consent displays all 128 fingerprint bits across two lines")
            try expect(prompt.verifiedExecutable == host.executable && prompt.verifiedSigningIdentifier == signing.identifier &&
                       prompt.verifiedTeam == "ABCDEFG123",
                       "full verified identity and fingerprint are directly available in \(locale.rawValue)")
        }
        let unsigned = ConsentPrompt(locale: .en, mode: .sessionOnly,
                                     controller: nil, host: host, signingSummary: nil, deadline: .now())
        try expect(unsigned.accessText == HelperLocale.en[.access] && unsigned.fingerprintLines == nil &&
                   unsigned.claimedSource == nil, "consent without a controller omits both the claim and the fingerprint")
        try expect(unsigned.verifiedExecutable == host.executable &&
                   unsigned.verifiedSigningIdentifier == unsigned.locale[.signingUnavailable] && unsigned.verifiedTeam == unsigned.locale[.noTeamID],
                   "missing signing metadata is visible without inventing a signer")
        try expect(auditDisplayValue("/tmp/Desk\n\u{202E}App") == "/tmp/Desk\\u{a}\\u{202e}App" &&
                   auditDisplayValue("/tmp/Desk\\u{a}") == "/tmp/Desk\\\\u{a}",
                   "audit fields visibly distinguish controls from literal escape sequences")
        let longPath = "/opt/" + String(repeating: "very-long-install-directory/", count: 8) + "bin/node"
        let longHost = ProcessIdentity(pid: host.pid, uid: host.uid, seconds: host.seconds, microseconds: host.microseconds,
                                       executable: longPath, generation: host.generation)
        let adHoc = Peer.SigningSummary(identifier: "node", teamID: nil, isAdHoc: true)
        let local = ConsentPrompt(locale: .zhHans, mode: .persistentOnly,
                                  controller: ControllerClaim(key: key, label: "Controller", scope: .local),
                                  host: longHost, signingSummary: adHoc, deadline: .now())
        try expect(local.persistentNotice == local.locale[.localRisk] && local.fingerprintLines != nil,
                   "persistent-only consent displays the local-key risk and fingerprint")
        try expect(local.verifiedExecutable == longPath && local.verifiedTeam == local.locale[.adHoc],
                   "consent preserves the full long path and distinguishes ad hoc signing")
        let translations: [(HelperLocale, String, String)] = [
            (.en, "Claimed by requester", "Always Allow This Source"),
            (.zhHans, "请求方声称", "总是允许该来源"),
            (.zhHant, "請求方聲稱", "一律允許此來源"),
            (.ja, "要求元の申告", "この接続元を常に許可"),
        ]
        for (locale, claimed, approval) in translations {
            try expect(locale[.claimedSource] == claimed &&
                       locale[ConsentDecision.allowPersistent.buttonTitle] == approval,
                       "consent separates the display claim from approval in \(locale.rawValue)")
        }

        func claimedSource(_ options: [String: Any]) throws -> String? {
            try Hello(JSONSerialization.data(withJSONObject: ["params": options]), preferred: []).controller?.label
        }
        try expect(try claimedSource(["source": "Rome Desktop"]) == nil && claimedSource(["source": 42]) == nil,
                   "legacy source fields never name an unauthenticated requester")
        for mode in [ConsentMode.sessionOnly, .persistentOnly, .sessionOrPersistent] {
            let label = try claimedSource(["consentMode": mode.rawValue,
                                           "controller": ["label": " Rome\n\u{202E} App ", "publicKey": encoded, "scope": "local"],
                                           "source": "Rome Desktop"])
            try expect(label == "Rome App", "only the sanitized controller label supplies a display claim in \(mode.rawValue)")
        }

        let privateKey = Curve25519.Signing.PrivateKey()
        let claim = ControllerClaim(key: try ControllerKey(privateKey.publicKey.rawRepresentation.base64EncodedString()),
                                    label: "Controller", scope: .remote)
        let start = DispatchTime(uptimeNanoseconds: 1)
        let challenge = ControllerChallenge(instance: "instance", helper: 123, host: 456, controller: claim,
                                            mode: .sessionOnly, now: start)
        let message = Data(["rome-computer-use-auth-v1", "instance", "123", "456", challenge.base64,
                            claim.key.base64, "remote", "session_only"].joined(separator: "\n").utf8)
        let signature = try privateKey.signature(for: message).base64EncodedString()
        try expect(challenge.verifies(signature, now: start + .seconds(59)), "proof works before expiration")
        try expect(!challenge.verifies(signature, now: start + .seconds(60)), "proof expires at the deadline")
    }

    private func cloudCertificates() throws {
        let certs = RomeCloudTrust.fixtures
        func cert(_ name: String) throws -> String { try require(certs[name], "certificate fixture " + name) }
        let key = try ControllerKey("11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=")
        let roots = try [cert("rootA"), cert("rootB")]
        let direct = try cert("direct")
        let intermediate = try cert("intermediate")
        let chained = try cert("chained")
        let date = SelfTest.certificateDate
        func verify(_ chain: [String], _ pins: [String], at time: Date = date) throws -> OriginCertificate {
            try RomeCloudTrust(roots: pins, verifyDate: time).verify(chain, key: key)
        }
        let proof = try verify([direct], roots)
        try expect(proof.origin == .romeCloud && proof.digest.count == 64, "direct leaf binds Rome Cloud and its digest")
        try expect(try verify([chained, intermediate], roots).origin == .romeCloud, "rotated root verifies the intermediate")
        let rotation = try [chained, intermediate, cert("crossSignedRootB")]
        try expect(try verify(rotation, [roots[0]]).origin == .romeCloud, "the old pin verifies the cross-signed root")
        try expect(try verify(rotation, roots).origin == .romeCloud, "both pins allow the shorter path to the new root")
        try rejects("invalid_certificate") { _ = try verify([chained], roots) }
        let path = try [chained, intermediate, roots[1]].map { encoded in
            let der = try require(Data(base64Encoded: encoded), "path fixture DER")
            return try require(SecCertificateCreateWithData(nil, der as CFData), "path fixture certificate")
        }
        try expect(!RomeCloudTrust.accepts(path: path, supplied: [path[0]], anchors: [path[2]]),
                   "an evaluated path cannot borrow its intermediate from the Keychain")
        try rejects("invalid_certificate") { _ = try verify([direct], [direct]) }
        try rejects("invalid_certificate") { _ = try verify([cert("longLived")], roots) }
        try rejects("invalid_certificate") { _ = try SelfTest.cloudTrust(trustFixtureRoots: false).verify([direct], key: key) }
        try expect(try verify([cert("yearBoundary")], roots, at: Date(timeIntervalSince1970: 2_524_564_800)).origin == .romeCloud,
                   "leaf validity can span UTCTime and GeneralizedTime")
        func time(_ tag: UInt8, _ value: String) -> Data { Data([tag, UInt8(value.utf8.count)] + value.utf8) }
        let start = time(0x17, "270115000000Z")
        for end in [start, time(0x17, "270114235959Z"), time(0x17, "270122000001Z"), time(0x17, "2701150100Z"),
                    time(0x17, "270115010000+0100"), time(0x17, "270115006000Z"), time(0x17, "27011501000xZ"),
                    time(0x18, "20270230000000Z"), time(0x18, "20270115010000.0Z"), time(0x16, "270115010000Z")] {
            try rejects("invalid_certificate") { try RomeCloudTrust.checkValidity(start + end) }
        }
        try RomeCloudTrust.checkValidity(time(0x17, "500101000000Z") + time(0x18, "19500102000000Z"))
        try rejects("invalid_certificate") { _ = try verify([chained, intermediate], [roots[0]]) }
        try rejects("invalid_certificate") { _ = try verify([direct], []) }
        try rejects("invalid_certificate") { _ = try verify([direct], roots, at: Date(timeIntervalSince1970: 1_500_000_000)) }
        try rejects("invalid_certificate") { _ = try verify([cert("expired")], roots) }
        let random = try ControllerKey(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation.base64EncodedString())
        try rejects("invalid_certificate") { _ = try RomeCloudTrust(roots: roots, verifyDate: date).verify([direct], key: random) }
        let foreign = try [cert("foreignLeaf"), cert("foreignRoot")]
        for chain in [foreign, [try cert("caLeaf")], [try cert("missingSAN")], [try cert("wrongSAN")],
                      [direct, intermediate], [direct, direct, direct, direct, direct], [], [""], ["AAAA"],
                      [Data(repeating: 1, count: 16_385).base64EncodedString()]] {
            try rejects("invalid_certificate") { _ = try verify(chain, roots) }
        }
        var damaged = try require(Data(base64Encoded: direct), "leaf DER")
        damaged[damaged.count - 1] ^= 1
        try rejects("invalid_certificate") { _ = try verify([damaged.base64EncodedString()], roots) }

        let certified = CertifiedController(leaf: proof, nodeId: "target-node", peerId: "requesting-peer")
        let host = try ProcessIdentity.read(getpid())
        try MainActor.assumeIsolated {
            try statusMenuSources(key: key, proof: certified, host: host)
            @MainActor func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
            for (locale, title) in [(HelperLocale.en, "Verified source"), (.zhHans, "已验证来源"),
                                    (.zhHant, "已驗證來源"), (.ja, "確認済みの接続元")] {
                for certificate in [nil, certified] {
                    let controller = ControllerClaim(key: key, label: "Untrusted label", scope: .remote, certified: certificate)
                    let prompt = ConsentPrompt(locale: locale, mode: .sessionOnly, controller: controller,
                                               host: host, signingSummary: nil, deadline: .now())
                    func chatScope(_ id: String) throws -> ConsentScope {
                        let data = try JSONSerialization.data(withJSONObject: [
                            "scopeId": id, "instanceId": "instance-a",
                            "chatName": "Design\n\u{202E}\u{01} " + String(repeating: "x", count: 75),
                            "instanceName": "  Rome\u{202E}  CLOUD ",
                        ])
                        return try JSONDecoder().decode(ConsentScope.self, from: data)
                    }
                    var scoped = prompt
                    scoped.scope = try chatScope("first-sharedid")
                    let rows = scoped.scope!.claimedRows(locale)
                    try expect(rows != chatScope("other-sharedid").claimedRows(locale),
                               "same-name chats with the same ID suffix have distinct claimed rows")
                    for instance in [["instanceName": " rome cloud "], ["instanceName": "\u{202E}"], ["instanceId": ""]] {
                        let data = try JSONSerialization.data(withJSONObject: ["scopeId": "chat-a"].merging(instance) { $1 })
                        try expect(JSONDecoder().decode(ConsentScope.self, from: data).claimedRows(locale).count == 1,
                                   "an instance claim with nothing left to show omits its row")
                    }
                    let chat = locale.sourceLabel("Design " + String(repeating: "x", count: 57))
                    try expect(rows.count == 2 && rows[0] == String(format: locale[.claimedChat], chat + " · #19e1c3d8") &&
                               rows[1] == String(format: locale[.claimedInstance], "#69856ec0"),
                               "claimed names are localized, bounded and stripped of controls, direction overrides and the reserved source")
                    let menu = DesktopSession(admission: Admission(), store: MemoryKeychainItems().store)
                        .makeStatusMenu(SessionAuthorization(prompt: scoped))
                    let views = descendants(ConsentAccessory(prompt: scoped).view)
                    for row in rows + [locale[.claimedNote]] {
                        try expect(views.contains { ($0 as? NSTextField)?.stringValue == row } &&
                                   menu.items.contains { $0.title == row }, "consent and the menu show the same claimed identity and note")
                    }
                    try expect(!descendants(ConsentAccessory(prompt: prompt).view).contains {
                        ($0 as? NSTextField)?.stringValue == locale[.claimedNote]
                    }, "legacy consent omits the requester note")
                    let text = views.compactMap { ($0 as? NSTextField)?.stringValue }
                    let icons = views.compactMap { ($0 as? NSImageView)?.image }
                    try expect(text.contains(prompt.fingerprintLines!), "both dialogs render the key fingerprint")
                    try expect(text.contains(title + ": Rome Cloud") == (certificate != nil), "localized authoritative source row")
                    try expect(text.contains { $0.contains("Untrusted label") && $0.contains(locale[.claimedSource]) } == (certificate == nil),
                               "only the unverified dialog shows the controller label")
                    try expect(icons.count == (certificate == nil ? 1 : 2), "verified source renders its seal")
                }
                for label in ["Rome Cloud", "  rome   cloud  "] {
                    let controller = ControllerClaim(key: key, label: label, scope: .remote)
                    let prompt = ConsentPrompt(locale: locale, mode: .sessionOnly, controller: controller,
                                               host: host, signingSummary: nil, deadline: .now())
                    let views = descendants(ConsentAccessory(prompt: prompt).view)
                    let text = views.compactMap { ($0 as? NSTextField)?.stringValue }
                    try expect(prompt.claimedSource == nil && !text.contains { $0.contains(locale[.claimedSource]) || $0.contains("Rome Cloud") },
                               "unverified consent omits a claim to the reserved name")
                    try expect(text.contains(prompt.fingerprintLines!) && views.compactMap { ($0 as? NSImageView)?.image }.count == 1,
                               "unverified consent keeps the fingerprint and omits the seal")
                }
            }
        }
    }

    @MainActor private func statusMenuSources(key: ControllerKey, proof: CertifiedController, host: ProcessIdentity) throws {
        let translations: [(HelperLocale, String, String)] = [
            (.en, "Verified Source", "Unverified Source"), (.zhHans, "已验证来源", "未验证来源"),
            (.zhHant, "已驗證來源", "未驗證來源"), (.ja, "確認済みの接続元", "未確認の接続元"),
        ]
        for (locale, verified, unverified) in translations {
            let store = MemoryKeychainItems().store
            func session(_ label: String, _ certificate: CertifiedController?, _ decision: ConsentDecision) throws -> SessionAuthorization {
                let claim = ControllerClaim(key: key, label: label, scope: .remote, certified: certificate)
                let prompt = ConsentPrompt(locale: locale, mode: .sessionOrPersistent, controller: claim,
                                           host: host, signingSummary: nil, deadline: .now() + .seconds(60))
                return try authorize(prompt, store: store, consent: { _, _ in decision }, canContinue: { true })
            }
            func checkMenu(_ authorization: SessionAuthorization, source: String, label: String = "Rome Cloud",
                           excluding otherLabel: String = "Fake Label") throws {
                let desktop = DesktopSession(admission: Admission(), store: store)
                let menu = desktop.makeStatusMenu(authorization)
                desktop.menuNeedsUpdate(menu)
                let name = locale.sourceLabel(label)
                let fingerprint = locale.keyFingerprint(key.fingerprint)
                let active = try require(menu.items.first?.title, "active source menu item")
                let revoke = try require(menu.items.first { $0.action == NSSelectorFromString("revokeCurrent") }?.title,
                                         "revoke current source menu item")
                try expect(authorization.result["label"] as? String == label, "\(locale) authorization returns the displayed label")
                try expect(active.hasPrefix(source) && active.contains(name), "\(locale) active source shows its verification status")
                try expect(menu.items.contains { $0.title == fingerprint }, "\(locale) active source shows the entire fingerprint")
                try expect(revoke.contains(active) && revoke.contains(fingerprint), "\(locale) revoke identifies the same source and key")
                try expect(!menu.items.contains { $0.title.contains(otherLabel) }, "\(locale) menu omits the hostile label")
            }
            let desk = try session("Desk Controller", nil, .allowPersistent)
            try expect(desk.enrolled, "the user enrolled the unverified controller")
            try checkMenu(session("Rome Cloud", nil, .deny), source: unverified, label: "Desk Controller", excluding: "Rome Cloud")
            try store.revokeAll()
            let fallback = URL(fileURLWithPath: host.executable).lastPathComponent
            for label in ["Rome Cloud", "  rome   cloud  "] {
                try checkMenu(session(label, nil, .allowPersistent), source: unverified, label: fallback, excluding: "Rome Cloud")
                try store.revokeAll()
            }
            let enrolled = try session("Fake Label", proof, .allowPersistent)
            try expect(enrolled.enrolled && (try store.lookup(publicKey: key.base64))?.label == "Rome Cloud",
                       "verified enrollment stores the source shown at consent")
            try checkMenu(enrolled, source: verified)
            let reused = try session("Rome Cloud", nil, .deny)
            try expect(reused.persistent != nil && !reused.enrolled, "the unverified session reuses the enrolled key")
            try checkMenu(reused, source: unverified, label: fallback, excluding: "Rome Cloud")
            try store.enroll(TrustedKeyRecord(key: key, label: "Fake Label", scope: .remote))
            try checkMenu(session("Fake Label", proof, .deny), source: verified)
        }
    }

    private func trustedKeyStorage() throws {
        func key() throws -> ControllerKey {
            try ControllerKey(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation.base64EncodedString())
        }
        let first = try key()
        let other = try key()
        let remote = TrustedKeyRecord(key: first, label: "Remote", scope: .remote)
        let local = TrustedKeyRecord(key: first, label: "Local", scope: .local)
        let unrelated = TrustedKeyRecord(key: other, label: "Other", scope: .remote)
        let items = MemoryKeychainItems()
        let store = items.store

        try expect(try store.list().isEmpty && store.lookup(publicKey: first.base64) == nil, "empty service and missing account")
        try store.enroll(remote)
        try store.enroll(unrelated)
        let beforeLookup = items.calls.count
        try expect(try store.lookup(publicKey: first.base64) == remote, "lookup returns one account's JSON record")
        try expect(Array(items.calls.dropFirst(beforeLookup)) == [.copy(first.base64)], "lookup issues one account-scoped read")
        try store.enroll(local)
        try expect(Array(items.calls.suffix(2)) == [.add(first.base64), .update(first.base64)],
                   "duplicate enrollment updates the existing account")
        try expect(try store.lookup(publicKey: first.base64) == local && store.lookup(publicKey: other.base64) == unrelated,
                   "scope replacement leaves the other key intact")

        items.seed(account: "v1", data: try JSONEncoder().encode([remote]))
        items.seed(account: try key().base64, data: try JSONEncoder().encode(unrelated))
        try expect(try store.list().count == 2, "the list skips legacy or mismatched records")
        try store.revoke(fingerprint: local.fingerprint)
        try expect(items.calls.last == .delete(first.base64), "fingerprint revocation deletes only its full-key account")
        try store.revoke(fingerprint: local.fingerprint)
        try store.revoke(.publicKey(first.base64))
        try expect(try store.lookup(publicKey: first.base64) == nil && store.lookup(publicKey: other.base64) == unrelated,
                   "revoking a missing grant is idempotent")

        let beforeDelete = items.calls.count
        try store.revokeAll()
        try expect(Array(items.calls.dropFirst(beforeDelete)) == [.delete(nil)], "revoke-all uses one service-wide delete")
        try expect(try store.list().isEmpty, "revoke-all clears every account")
        try store.revokeAll()
        try expect(items.calls.last == .delete(nil), "revoke-all on an empty service succeeds")

        let missingEntitlement = KeychainTrustedKeyStore(accessGroup: nil, items: items)
        let beforeMissingEntitlement = items.calls.count
        try rejects("key_store_unavailable") { try missingEntitlement.revokeAll() }
        try expect(items.calls.count == beforeMissingEntitlement, "a missing access group never uses a wildcard")
        let readFailure = MemoryKeychainItems(copyError: errSecInteractionNotAllowed).store
        try rejects("key_store_unavailable") { _ = try readFailure.lookup(publicKey: first.base64) }
        try rejects("key_store_unavailable") { _ = try readFailure.list() }

        let revokedDuringUpdate = MemoryKeychainItems(removeOnUpdate: true)
        try revokedDuringUpdate.store.enroll(remote)
        try rejects("key_store_unavailable") { try revokedDuringUpdate.store.enroll(local) }
        try expect(try revokedDuringUpdate.store.lookup(publicKey: first.base64) == nil, "a revoked duplicate is never added again")

        let deleteFailure = MemoryKeychainItems(deleteError: errSecNotAvailable).store
        try deleteFailure.enroll(remote)
        try rejects("key_store_unavailable") { _ = try manageKeys(["--revoke-key", remote.fingerprint], store: deleteFailure) }
        try rejects("key_store_unavailable") { _ = try manageKeys(["--revoke-keys"], store: deleteFailure) }
        let admission = Admission()
        var feedback: String?
        var admissionSealed = false
        var terminatingAtFeedback = true
        revokeTrustedKeys(admission: admission, persistent: true, remove: {
            admissionSealed = admission.status()["stop"] as? String == "stop_confirmed"
            try deleteFailure.revokeAll()
        }, reportFailure: {
            feedback = $0
            terminatingAtFeedback = admission.terminating
        })
        try expect(admissionSealed && feedback == "key_store_unavailable" && !terminatingAtFeedback && !admission.terminating,
                   "menu revocation seals admission and reports a failed delete without exiting")
        try expect(try deleteFailure.lookup(publicKey: first.base64) == remote, "failed revocation leaves the grant in the store")
        let successfulRevocation = Admission()
        revokeTrustedKeys(admission: successfulRevocation, persistent: true, remove: { try store.revokeAll() },
                          reportFailure: { feedback = $0 })
        try expect(successfulRevocation.terminating, "a successful menu revocation ends the persistent session")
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
        try rejects("capture_limit") { try Wire.Image.checkSize(2049, 1) }
        try rejects("capture_limit") { try Wire.Image.checkSize(2048, 1537) }
        try rejects("capture_limit") { try Wire.Image.checkSize(0, 1) }
        let request = try Wire.request(Data(#"{"v":1,"id":"a","method":"act","params":{"value":true}}"#.utf8))
        if case .checked(true) = request.params?.value { assertions += 1 }
        else { throw Failure("self-test: request boolean") }
    }

    // The TypeScript fake helper in packages/core/src/test/computer-use checks the same file.
    private func wireFixtures() throws {
        let url = try require(Bundle.main.url(forResource: "wire-protocol", withExtension: "json"), "wire fixture")
        let fixture = try require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any], "wire fixture JSON")
        func object(_ value: Any?, _ name: String) throws -> [String: Any] { try require(value as? [String: Any], name) }
        func same(_ actual: [String: Any], _ expected: Any?) -> Bool {
            guard let expected = expected as? [String: Any] else { return false }
            return NSDictionary(dictionary: actual).isEqual(to: expected)
        }

        let handshake = try object(fixture["handshake"], "handshake fixture")
        let secret = try require((handshake["secret"] as? String).flatMap { hex in
            stride(from: 0, to: hex.count, by: 2).reduce(into: Data?.some(Data())) { data, offset in
                let start = hex.index(hex.startIndex, offsetBy: offset)
                guard let byte = UInt8(hex[start..<hex.index(start, offsetBy: 2)], radix: 16) else { data = nil; return }
                data?.append(byte)
            }
        }, "handshake secret")
        let host = try require(handshake["hostPid"] as? Int, "host PID")
        let helper = try require(handshake["helperPid"] as? Int, "helper PID")
        let nonce = try require((handshake["nonce"] as? String).flatMap { Data(base64Encoded: $0) }, "nonce")
        let instance = try require(handshake["instance"] as? String, "instance")
        let hostProof = try require((handshake["hostProof"] as? String).flatMap { Data(base64Encoded: $0) }, "host proof")
        let keyed = Handshake(key: SymmetricKey(data: secret), host: pid_t(host))
        try expect(keyed.verifyHost(hostProof, nonce: nonce), "the fixture host proof verifies")
        try expect(keyed.helperProof(helper: pid_t(helper), nonce: nonce, instance: instance).base64EncodedString() ==
                   handshake["helperProof"] as? String, "the helper proof matches the fixture")

        for case let reply as [String: Any] in try require(fixture["replies"] as? [Any], "reply fixtures") {
            let (decoded, binary) = try decode(Wire.reply(reply["id"] as? String, result: try object(reply["result"], "result")))
            try expect(same(decoded, reply["message"]) && binary.isEmpty, "reply envelope matches the fixture")
        }
        for case let failure as [String: Any] in try require(fixture["failures"] as? [Any], "failure fixtures") {
            let code = try require(failure["code"] as? String, "failure code")
            let (decoded, _) = try decode(Wire.failure(failure["id"] as? String, code))
            try expect(same(decoded, failure["message"]), "failure envelope matches the fixture for \(code)")
        }
        let limits = try object(fixture["frameLimits"], "frame limits")
        try expect(limits["metadata"] as? Int == Wire.metadataLimit && limits["binary"] as? Int == Wire.imageLimit,
                   "frame limits match the fixture")

        let stop = try object(fixture["stop"], "stop fixtures")
        let gate = Admission()
        try expect(same(gate.status(), stop["idle"]), "an idle helper reports running")
        try gate.begin()
        try expect(same(gate.stop(), stop["draining"]), "a stop during a window operation drains")
        gate.finish(hasBinding: false)
        try expect(same(gate.status(), stop["drained"]), "a drained stop confirms")

        let access = try object(fixture["access"], "access fixtures")
        func snapshot(_ missing: [String]) throws -> [String: Any] {
            let checks = PermissionChecks(missing: { missing }, freshGrants: { nil }, openGuide: { _ in true })
            let permissions = SessionPermissions(checks: checks, locale: .en, mayOpenGuide: true, live: {},
                                                 handoff: { throw Failure("cancelled") }, end: { _ in })
            defer { permissions.close() }
            return try permissions.start()
        }
        try expect(same(try snapshot([]), access["authorized"]), "an authorized snapshot matches the fixture")
        try expect(same(try snapshot(["screen_recording"]), access["missingScreenRecording"]),
                   "a missing grant snapshot matches the fixture")
    }

    private func admission() throws {
        let gate = Admission()
        try expect(!gate.needsAccessCheck, "idle admission needs no console scan")
        try gate.begin()
        try expect(gate.needsAccessCheck, "an active slot needs a console scan")
        gate.finish(hasBinding: true)
        try expect(gate.needsAccessCheck, "a live binding needs a console scan")
        try gate.begin()
        try rejects("busy") { try gate.begin() }
        let cancelled = gate.stop()
        try expect(cancelled["stop"] as? String == "cancel_requested", "cancel while slot is active")
        try expect(!gate.needsAccessCheck, "sealed admission needs no console scan")
        try rejects("session_stopped") { try gate.check() }
        gate.finish(hasBinding: false)
        try expect(gate.status()["stop"] as? String == "stop_confirmed", "confirm once slot retires")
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

    private func transport() throws {
        var template = Array("/private/tmp/rome-native.XXXXXX".utf8CString)
        let path = try template.withUnsafeMutableBufferPointer { buffer in
            guard let base = buffer.baseAddress, let temporary = mkdtemp(base) else { throw Failure("self-test: mkdtemp") }
            return String(cString: temporary)
        }
        defer { try? FileManager.default.removeItem(atPath: path) }
        let socket = path + "/helper.sock"
        let link = path + "/alias"
        try expect(chmod(path, 0o755) == 0, "set unsafe mode")
        try rejects("unsafe_state_directory") { _ = try StateDirectory(path) }
        try expect(chmod(path, 0o700) == 0, "restore private mode")
        try expect(symlink(path, link) == 0, "make directory alias")
        try rejects("unsafe_state_directory") { _ = try StateDirectory(link) }
        try rejects("unsafe_state_directory") { _ = try StateDirectory(link + "/..") }

        try bootstrap(path)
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
        let server = pair[0]
        pair[0] = -1
        try localStopDuringResponse(path, server: server, client: pair[1], peer: first)

        try runServer(path, socket: socket, mode: .wrongProof)
        try runServer(path, socket: socket, mode: .localStop)
        try runServer(path, socket: socket, mode: .replaceSocket)
        try runServer(path, socket: socket, mode: .disconnect)
        try runServer(path, socket: socket, mode: .terminate)
        try runServer(path, socket: socket, mode: .consentExpired)
        try runServer(path, socket: socket, mode: .consentDenied)
        try runServer(path, socket: socket, mode: .consentDisconnect)
        try runServer(path, socket: socket, mode: .consentTerminate)
        try runServer(path, socket: socket, mode: .consentStop)
        try execConnection(path, executable: me.executable)
        try controllerTransport(path)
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
                try ExecutionHandoff.checkAccess(DesktopAccess(), trusted: trusted, recording: recording, console: true)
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
            let dragRequest = try Wire.frame(["v": 1, "id": "drag", "method": "act",
                "params": ["action": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2]])
            let drag = try require(WindowInput(action: "drag", args: Wire.request(Data(dragRequest.dropFirst(8))).params!), "drag fixture")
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

    private final class ConsentProbe: @unchecked Sendable {
        private let lock = NSLock()
        private var received: [ConsentPrompt] = []

        var prompts: [ConsentPrompt] { lock.withLock { received } }

        func provider(_ decision: ConsentDecision) -> ConsentProvider {
            { prompt, _ in
                self.lock.withLock { self.received.append(prompt) }
                return decision
            }
        }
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

            func watch(after revision: Int) throws {
                let frame = try Wire.frame(["v": 1, "id": "watch", "method": "access_status", "params": ["afterRevision": revision]])
                try permissions.respond(Wire.request(Data(frame.dropFirst(8))), on: connection)
            }

            func nextStatus() throws -> [String: Any] {
                var event = pollfd(fd: host[1], events: Int16(POLLIN), revents: 0)
                try expect(poll(&event, 1, 3_000) > 0, "access status waiter receives an update")
                let header = try readBytes(host[1], count: 8)
                let (length, _) = try Wire.lengths(header, request: false)
                let (reply, _) = try decode(header + readBytes(host[1], count: length))
                try expect(reply["id"] as? String == "watch" && reply["ok"] as? Bool == true, "access status reply matches the waiter")
                return try require(reply["result"] as? [String: Any], "access status result")
            }

            try watch(after: 2)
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

    private func withControllerSocket(_ path: String, store: KeychainTrustedKeyStore, consent: @escaping ConsentProvider,
                                      permissions: PermissionChecks? = nil, accessWatchdogInterval: DispatchTimeInterval = .seconds(1),
                                      worker: DispatchQueue = DispatchQueue(label: "self-test.window"),
                                      _ test: (Int32, Admission, SymmetricKey) throws -> Void) throws {
        let listener = try Listener(state: StateDirectory(path))
        defer { listener.removeSocket() }
        let host = try ProcessIdentity.read(getpid())
        let key = SymmetricKey(size: .bits256)
        let admission = Admission()
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("self-test: controller socket") }
        let done = DispatchGroup()
        defer {
            _ = shutdown(fd, SHUT_RDWR)
            close(fd)
            admission.terminate()
            _ = done.wait(timeout: .now() + .seconds(3))
        }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: 2, tv_usec: 0)
        try expect(setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0 &&
                   setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                   "controller fixture has a bounded read")
        try expect(try socketAddress(path + "/helper.sock", { connect(fd, $0, $1) }) == 0, "connect controller socket")
        let trust = try SelfTest.cloudTrust(trustFixtureRoots: true)
        done.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { done.leave() }
            do {
                try serve(listener: listener, host: host, handshake: Handshake(key: key, host: host.pid),
                          admission: admission, desktop: nil, store: store, consent: consent, cloudTrust: trust, permissionChecks: permissions,
                          accessWatchdogInterval: accessWatchdogInterval, worker: worker)
            } catch {
                _ = admission.stop((error as? Failure)?.code ?? "internal_error")
            }
        }
        try test(fd, admission, key)
        _ = shutdown(fd, SHUT_RDWR)
        try expect(done.wait(timeout: .now() + .seconds(3)) == .success, "controller helper drains after disconnect")
    }

    private func controllerTransport(_ path: String) throws {
        let keychain = MemoryKeychainItems()
        let store = keychain.store
        let privateKey = Curve25519.Signing.PrivateKey()
        let publicKey = privateKey.publicKey.rawRepresentation.base64EncodedString()
        let fingerprint = try ControllerKey(publicKey).fingerprint
        let controller = ["publicKey": publicKey, "label": "  Desk\n\u{202E} Controller  ", "scope": "remote"]
        let mode = ConsentMode.sessionOrPersistent
        var replay: String?
        var priorChallenge: String?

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
            try expect(reply["ok"] as? Bool == true, "successful controller RPC")
            return try require(reply["result"] as? [String: Any], "controller result")
        }

        func failed(_ reply: [String: Any], _ code: String) throws {
            try expect(reply["ok"] as? Bool == false && (reply["error"] as? [String: String])?["code"] == code,
                       "controller RPC fails with \(code)")
        }

        func closed(_ fd: Int32, line: UInt = #line) throws {
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            try expect(poll(&event, 1, 2_000) > 0 && recv(fd, &byte, 1, MSG_DONTWAIT) == 0, "controller socket closes at line \(line)")
        }

        func notice(_ fd: Int32, _ code: String) throws {
            let header = try readBytes(fd, count: 8)
            let (length, _) = try Wire.lengths(header, request: false)
            let (reply, _) = try decode(header + readBytes(fd, count: length))
            try expect(reply["id"] is NSNull, "local revocation is unsolicited")
            try failed(reply, code)
        }

        func hello(_ fd: Int32, _ key: SymmetricKey, _ options: [String: Any], method: String = "hello") throws -> [String: Any] {
            let nonce = Curve25519.Signing.PrivateKey().rawRepresentation.base64EncodedString()
            let host = String(getpid())
            let hostMessage = Data(["rome-computer-use-v1", "host", host, nonce].joined(separator: "\n").utf8)
            let mac = Data(HMAC<SHA256>.authenticationCode(for: hostMessage, using: key)).base64EncodedString()
            let params = options.merging(["nonce": nonce, "proof": mac]) { _, proven in proven }
            let reply = try rpc(fd, method, params)
            if let result = reply["result"] as? [String: Any] {
                let pid = try require(result["helperPid"] as? pid_t, "helper PID")
                let instance = try require(result["instance"] as? String, "instance")
                let proof = try require(result["helperProof"] as? String, "helper proof")
                let message = Data(["rome-computer-use-v1", "helper", host, String(pid), nonce, instance].joined(separator: "\n").utf8)
                let expected = Data(HMAC<SHA256>.authenticationCode(for: message, using: key)).base64EncodedString()
                try expect(pid == getpid() && proof == expected, "verify the helper HMAC")
                try expect(result["pid"] == nil && result["proof"] == nil, "hello returns only the canonical helper fields")
            }
            return reply
        }

        func challenge(_ fd: Int32, _ key: SymmetricKey, _ consentMode: ConsentMode = .sessionOrPersistent,
                       claim: [String: String]? = nil, includeAccess: Bool = false) throws -> [String: Any] {
            let reply = try result(hello(fd, key, ["controller": claim ?? controller, "consentMode": consentMode.rawValue,
                                                   "locale": "zh-CN", "includeAccess": includeAccess]))
            let encoded = try require(reply["challenge"] as? String, "challenge")
            try expect(reply["status"] as? String == "challenge_required" && reply["locale"] as? String == "zh-Hans",
                       "hello requests proof of possession in the resolved locale")
            try expect(Data(base64Encoded: encoded)?.count == 32 && encoded != priorChallenge &&
                       reply["fingerprint"] as? String == fingerprint, "each challenge has 32 fresh bytes and a fingerprint")
            priorChallenge = encoded
            return reply
        }

        func sign(_ reply: [String: Any], mode: ConsentMode = .sessionOrPersistent, scope: String = "remote",
                  signer: Curve25519.Signing.PrivateKey? = nil) throws -> Data {
            let instance = try require(reply["instance"] as? String, "sign the helper instance")
            let pid = try require(reply["helperPid"] as? pid_t, "sign the helper PID")
            let nonce = try require(reply["challenge"] as? String, "sign the challenge")
            let message = Data(["rome-computer-use-auth-v1", instance, String(pid), String(getpid()),
                                nonce, publicKey, scope, mode.rawValue].joined(separator: "\n").utf8)
            return try (signer ?? privateKey).signature(for: message)
        }

        func answer(_ fd: Int32, _ signature: Data) throws -> [String: Any] {
            try rpc(fd, "authorize", ["signature": signature.base64EncodedString()])
        }

        func granted(_ reply: [String: Any], auth: String, enrolled: Bool, scope: String = "remote") throws {
            let grant = try result(reply)
            try expect(grant["auth"] as? String == auth && grant["enrolled"] as? Bool == enrolled &&
                       grant["label"] as? String == "Desk Controller" && grant["scope"] as? String == scope &&
                       grant["fingerprint"] as? String == fingerprint && grant["locale"] as? String == "zh-Hans",
                       "controller grant records its source, scope and locale")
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
            try expect(session.windowFailure(Failure(code), from: nil).code == code, "the operation keeps its permission error")
            try rejects(code) { _ = try session.execution(for: "act") }
            try expect(cleanup.drain() == ["cleared"], "an operation can downgrade before the next watchdog check")
            session.close()
        }
        let permissions = PermissionChecks(missing: {
            grants.lock.withLock { grants.checks += 1; return grants.missing }
        }, freshGrants: { nil }, openGuide: { _ in
            grants.lock.withLock { grants.opens += 1; return grants.opens > 1 }
        })
        try withControllerSocket(path, store: store, consent: { _, _ in .deny }, permissions: permissions) { fd, _, key in
            try failed(hello(fd, key, [:]), "consent_denied")
        }
        try expect(grants.lock.withLock { grants.opens == 0 && grants.checks == 0 }, "denial never probes TCC or opens the guide")
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }, permissions: permissions) { fd, _, key in
            let grant = try result(hello(fd, key, ["includeAccess": true]))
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
            try withControllerSocket(path, store: store, consent: { _, _ in .allowSession },
                                     permissions: permissions, accessWatchdogInterval: viaGuide ? .never : .seconds(1),
                                     worker: worker) { fd, admission, key in
                let grant = try result(hello(fd, key, ["includeAccess": true]))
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
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }, permissions: laggingChecks) { fd, _, key in
            let grant = try result(hello(fd, key, ["includeAccess": true]))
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
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }, permissions: permissions) { fd, _, key in
            let grant = try result(hello(fd, key, [:]))
            try expect(grant["access"] == nil, "legacy consent keeps its original reply")
            try failed(rpc(fd, "open_permission_guide"), "method_unavailable")
            try failed(rpc(fd, "windows"), "desktop_disabled")
            try expect(grants.lock.withLock { grants.opens == opensBeforeLegacy }, "legacy approval never opens the guide")
        }
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }, permissions: permissions) { fd, _, key in
            let grant = try result(hello(fd, key, ["includeAccess": true]))
            let first = try require(grant["access"] as? [String: Any], "initial permission snapshot")
            try expect(first["status"] as? String == "needs_system_permission" && first["guideOpened"] as? Bool == true,
                       "the handshake reports a successful first guide launch")
        }
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }) { fd, admission, key in
            let grant = try result(hello(fd, key, ["includeAccess": true]))
            try expect((grant["access"] as? [String: Any])?["status"] as? String == "authorized", "host receives authorization")
            admission.terminate("console_unavailable")
            try notice(fd, "cancel_requested")
            try notice(fd, "session_stopped")
            try closed(fd)
        }
        let worker = DispatchQueue(label: "self-test.busy-window")
        try withControllerSocket(path, store: store, consent: { _, _ in .allowSession }, worker: worker) { fd, admission, key in
            _ = try result(hello(fd, key, ["includeAccess": true]))
            try admission.begin()
            let release = DispatchSemaphore(value: 0)
            worker.async { release.wait(); admission.finish(hasBinding: false) }
            defer { release.signal() }
            admission.terminate("local_stop")
            try notice(fd, "cancel_requested")
            try expect(admission.status()["stop"] as? String == "cancel_requested", "host sees revocation while cleanup is blocked")
            release.signal()
            try notice(fd, "session_stopped")
            try closed(fd)
        }
        let legacy = ConsentProbe()
        try withControllerSocket(path, store: store, consent: legacy.provider(.allowSession)) { fd, admission, key in
            let grant = try result(hello(fd, key, ["locale": "ja-JP"]))
            try expect(grant["auth"] as? String == "session" && grant["locale"] as? String == "ja" &&
                       grant["challenge"] == nil, "hello without a controller directly grants a session")
            admission.terminate("local_stop")
            let header = try readBytes(fd, count: 8)
            let (length, _) = try Wire.lengths(header, request: false)
            let (reply, _) = try decode(header + readBytes(fd, count: length))
            try expect(reply["id"] is NSNull && (reply["error"] as? [String: String])?["code"] == "session_stopped",
                       "a local stop sends a terminal error before the socket closes")
            try closed(fd)
        }
        try expect(legacy.prompts.count == 1 && legacy.prompts.first?.controller == nil &&
                   legacy.prompts.first?.mode == .sessionOnly, "hello without a controller uses session-only consent")
        try expect(try legacy.prompts.first?.host == ProcessIdentity.read(getpid()), "session consent receives the authenticated host")
        let introduced = ConsentProbe()
        try withControllerSocket(path, store: store, consent: introduced.provider(.allowSession)) { fd, _, key in
            let grant = try result(hello(fd, key, ["source": "Desk\n Helper"]))
            try expect(grant["auth"] as? String == "session" && grant["label"] == nil,
                       "an ignored legacy source preserves the session-only reply")
        }
        try expect(introduced.prompts.first?.claimedSource == nil &&
                   introduced.prompts.first?.label == legacy.prompts.first?.label,
                   "an unauthenticated source cannot replace the authenticated host's display identity")

        let invalid = ConsentProbe()
        try withControllerSocket(path, store: store, consent: invalid.provider(.allowSession)) { fd, _, key in
            try failed(hello(fd, key, [:], method: "handshake"), "authentication_failed")
            try closed(fd)
        }
        for options: [String: Any] in [
            ["consentMode": "persistent_only"], ["consentMode": "session_or_persistent"],
            ["controller": controller, "consentMode": "always"], ["controller": NSNull()],
            ["controller": controller, "consentMode": NSNull()], ["locale": 8],
            ["controller": controller.merging(["publicKey": "AAAA"]) { _, new in new }],
            ["controller": controller.merging(["scope": "other"]) { _, new in new }],
            ["controller": controller.merging(["label": "\n\u{202E}"]) { _, new in new }],
        ] {
            try withControllerSocket(path, store: store, consent: invalid.provider(.allowPersistent)) { fd, _, key in
                try failed(hello(fd, key, options), "invalid_request")
                try closed(fd)
            }
        }
        try expect(invalid.prompts.isEmpty && (try store.list()).isEmpty, "invalid hellos never prompt or enroll")

        for chain: Any in [NSNull(), [], ["AAAA"], [try require(RomeCloudTrust.fixtures["direct"], "leaf for a different key")]] {
            var claim: [String: Any] = controller
            claim["nodeId"] = "target-node"
            claim["peerId"] = "requesting-peer"
            claim["certificateChain"] = chain
            try withControllerSocket(path, store: store, consent: invalid.provider(.allowSession)) { fd, _, key in
                try failed(hello(fd, key, ["controller": claim]), "invalid_certificate")
                try closed(fd)
            }
        }
        try expect(invalid.prompts.isEmpty, "invalid certificates close the socket before consent")

        // RFC 8032 test vector 1 signs the transcript with the key named in the leaf SAN.
        let seed = Data([0x9d, 0x61, 0xb1, 0x9d, 0xef, 0xfd, 0x5a, 0x60, 0xba, 0x84, 0x4a, 0xf4, 0x92, 0xec, 0x2c, 0xc4,
                         0x44, 0x49, 0xc5, 0x69, 0x7b, 0x32, 0x69, 0x19, 0x70, 0x3b, 0xac, 0x03, 0x1c, 0xae, 0x7f, 0x60])
        let signer = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        let certifiedKey = signer.publicKey.rawRepresentation.base64EncodedString()
        let leaf = try require(RomeCloudTrust.fixtures["direct"], "certified controller leaf")
        let digest = SHA256.hash(data: try require(Data(base64Encoded: leaf), "leaf DER")).map { String(format: "%02x", $0) }.joined()
        let certified: [String: Any] = ["publicKey": certifiedKey, "label": "Cloud", "scope": "remote", "certificateChain": [leaf],
                                         "nodeId": "target-node", "peerId": "requesting-peer"]
        for (field, value): (String, Any?) in [("nodeId", nil), ("peerId", nil), ("nodeId", "node\n"), ("peerId", "a\rb"),
                                              ("nodeId", ""), ("peerId", "a\u{7f}"), ("nodeId", String(repeating: "x", count: 129)),
                                              ("peerId", "é"), ("scope", "local")] {
            var claim = certified
            claim[field] = value
            try withControllerSocket(path, store: store, consent: invalid.provider(.allowSession)) { fd, _, key in
                try failed(hello(fd, key, ["controller": claim]), "invalid_request")
                try closed(fd)
            }
        }
        let approved = ConsentProbe()
        for changedField: Int? in [0, 8, 9, 10, 11, nil] {
            try withControllerSocket(path, store: store, consent: approved.provider(.allowSession)) { fd, _, key in
                let reply = try result(hello(fd, key, ["controller": certified]))
                try expect(reply["authVersion"] as? Int == 2 && reply["nodeId"] as? String == "target-node" &&
                           reply["peerId"] as? String == "requesting-peer", "v2 echoes both recipient IDs")
                let instance = try require(reply["instance"] as? String, "v2 instance")
                let nonce = try require(reply["challenge"] as? String, "v2 challenge")
                var fields = ["rome-computer-use-auth-v2", instance, String(getpid()), String(getpid()), nonce, certifiedKey,
                              "remote", "session_only", "rome_cloud", digest, "target-node", "requesting-peer"]
                if let changedField { fields[changedField] += "x" }
                let signature = try signer.signature(for: Data(fields.joined(separator: "\n").utf8))
                let grant = try answer(fd, signature)
                if changedField != nil {
                    try failed(grant, "auth_failed")
                    try closed(fd)
                } else {
                    try expect(try result(grant)["verifiedOrigin"] as? String == "rome_cloud", "v2 grants the verified source")
                }
            }
        }
        try expect(invalid.prompts.isEmpty && approved.prompts.count == 1, "only the matching v2 signature reaches consent")

        let unavailable = KeychainTrustedKeyStore(accessGroup: nil, items: MemoryKeychainItems())
        let once = ConsentProbe()
        for mode in [ConsentMode.sessionOnly, .persistentOnly, .sessionOrPersistent] {
            try withControllerSocket(path, store: unavailable, consent: once.provider(.allowSession)) { fd, _, key in
                let pending = try challenge(fd, key, mode)
                let reply = try answer(fd, sign(pending, mode: mode))
                if mode == .sessionOnly { try granted(reply, auth: "session", enrolled: false) }
                else { try failed(reply, "key_store_unavailable") }
            }
        }
        try expect(once.prompts.map(\.mode) == [.sessionOnly], "only session consent works without a Keychain entitlement")

        let denied = ConsentProbe()
        for scenario in ["tampered", "wrong-key", "wrong-mode", "wrong-scope", "malformed"] {
            try withControllerSocket(path, store: store, consent: denied.provider(.allowPersistent)) { fd, _, key in
                let pending = try challenge(fd, key)
                var signature: Data
                switch scenario {
                case "wrong-key": signature = try sign(pending, signer: .init())
                case "wrong-mode": signature = try sign(pending, mode: .sessionOnly)
                case "wrong-scope": signature = try sign(pending, scope: "local")
                case "malformed": signature = Data(count: 63)
                default:
                    signature = try sign(pending)
                    signature[0] ^= 1
                    for method in ["windows", "bind", "unbind", "observe", "act", "input", "status", "access_status", "open_permission_guide", "cancel", "hello"] {
                        try failed(rpc(fd, method), "auth_required")
                    }
                    try expect(denied.prompts.isEmpty, "preauthorization calls never prompt")
                }
                try failed(answer(fd, signature), "auth_failed")
                try closed(fd)
            }
        }
        try withControllerSocket(path, store: store, consent: denied.provider(.allowPersistent)) { fd, _, key in
            _ = try challenge(fd, key)
            try failed(rpc(fd, "authorize", ["signature": 1]), "auth_failed")
            try closed(fd)
        }
        try withControllerSocket(path, store: store, consent: denied.provider(.allowPersistent)) { fd, _, key in
            _ = try challenge(fd, key)
            try expect(try result(rpc(fd, "stop"))["stop"] as? String == "stop_confirmed", "pending authorization accepts stop")
            try closed(fd)
        }
        try expect(denied.prompts.isEmpty && (try store.list()).isEmpty, "failed or stopped proofs never prompt or enroll")

        let ephemeral = ConsentProbe()
        for choice in [ConsentMode.sessionOnly, .sessionOrPersistent] {
            try withControllerSocket(path, store: store, consent: ephemeral.provider(.allowSession)) { fd, _, key in
                let pending = try challenge(fd, key, choice)
                let signature = try sign(pending, mode: choice)
                try granted(answer(fd, signature), auth: "session", enrolled: false)
                try failed(rpc(fd, "windows"), "desktop_disabled")
                try failed(answer(fd, signature), "auth_failed")
                replay = signature.base64EncodedString()
                try closed(fd)
            }
        }
        try expect(ephemeral.prompts.map(\.mode) == [.sessionOnly, .sessionOrPersistent] && (try store.list()).isEmpty,
                   "session approval never enrolls and a new connection prompts again")
        try withControllerSocket(path, store: store, consent: denied.provider(.allowPersistent)) { fd, _, key in
            _ = try challenge(fd, key)
            try failed(rpc(fd, "authorize", ["signature": try require(replay, "previous signature")]), "auth_failed")
            try closed(fd)
        }
        try expect(denied.prompts.isEmpty, "a proof replayed on a new connection never prompts")

        let incompatible = ConsentProbe()
        try withControllerSocket(path, store: store, consent: incompatible.provider(.allowSession)) { fd, _, key in
            let pending = try challenge(fd, key, .persistentOnly)
            try failed(answer(fd, sign(pending, mode: .persistentOnly)), "consent_denied")
            try closed(fd)
        }
        try expect(incompatible.prompts.first?.mode == .persistentOnly && (try store.list()).isEmpty,
                   "a provider cannot return a choice missing from the dialog")

        let enrollment = ConsentProbe()
        try withControllerSocket(path, store: store, consent: enrollment.provider(.allowPersistent), permissions: permissions) { fd, _, key in
            let pending = try challenge(fd, key, .persistentOnly, includeAccess: true)
            let reply = try answer(fd, sign(pending, mode: .persistentOnly))
            try granted(reply, auth: "persistent", enrolled: true)
            let access = try require(result(reply)["access"] as? [String: Any], "newly enrolled access")
            try expect(access["guideOpened"] as? Bool == true, "interactive enrollment opens the guide")
        }
        let enrolled = try require(store.lookup(publicKey: publicKey), "saved record")
        try expect(enrollment.prompts.count == 1 && enrolled.label == "Desk Controller" && enrolled.scope == .remote,
                   "the first persistent approval stores the sanitized claim")
        let summary = try require(manageKeys(["--list-keys"], store: store), "key list output")
        let entries = try require(JSONSerialization.jsonObject(with: summary) as? [[String: Any]], "key list JSON")
        try expect(entries.count == 1 && Set(entries[0].keys) == Set(["fingerprint", "label", "scope", "enrolledAt"]),
                   "key list only exposes summary fields")
        try rejects("invalid_request") { _ = try manageKeys(["--revoke-key", "invalid"], store: store) }
        try rejects("invalid_request") { _ = try manageKeys(["--enroll-key", publicKey], store: store) }

        for scoped in [false, true] {
            let probe = ConsentProbe()
            let before = keychain.calls
            try withControllerSocket(path, store: store, consent: probe.provider(.deny)) { fd, _, key in
                var options: [String: Any] = ["controller": controller, "consentMode": "session_only"]
                if scoped {
                    let info = try result(hello(fd, key, [:], method: "scope_info"))
                    try expect(info["scopedConsent"] as? Bool == true && probe.prompts.isEmpty,
                               "the helper negotiates scope before asking for consent")
                    options["scope"] = ["scopeId": "chat-a", "chatName": "Planning"]
                }
                let pending = try result(hello(fd, key, options))
                try failed(answer(fd, sign(pending, mode: .sessionOnly)), "consent_denied")
            }
            try expect(probe.prompts.count == 1 && keychain.calls == before,
                       "session-only consent asks again without looking up an enrolled key")
            try expect(probe.prompts.first?.scope?.scopeId == (scoped ? "chat-a" : nil),
                       "the consent provider receives the original chat scope")
        }

        try withControllerSocket(path, store: store, consent: { _, _ in .deny }) { fd, _, key in
            _ = try result(hello(fd, key, [:], method: "scope_info"))
            try failed(hello(fd, key, [:], method: "scope_info"), "authentication_failed")
        }
        let scope = ["scopeId": "chat-a"]
        for options: [String: Any] in [
            [:],
            ["scope": scope, "consentMode": "persistent_only"],
            ["scope": scope, "consentMode": "session_or_persistent"],
            ["scope": ["scopeId": 1]],
            ["scope": ["scopeId": "chat-a", "chatName": true] as [String: Any]],
            ["scope": ["scopeId": "chat-a", "unknown": "value"]],
            ["scope": ["scopeId": ""]],
            ["scope": ["scopeId": " \t\n"]],
        ] {
            try withControllerSocket(path, store: store, consent: { _, _ in .deny }) { fd, _, key in
                _ = try result(hello(fd, key, [:], method: "scope_info"))
                let params: [String: Any] = ["controller": controller, "consentMode": "session_only"]
                try failed(hello(fd, key, params.merging(options) { _, supplied in supplied }), "invalid_request")
            }
        }

        let silent = ConsentProbe()
        let opensBeforeReuse = grants.lock.withLock { grants.opens }
        try withControllerSocket(path, store: store, consent: silent.provider(.deny), permissions: permissions) { fd, admission, key in
            let renamed = controller.merging(["label": "Supplied display name"]) { _, new in new }
            let pending = try challenge(fd, key, .sessionOrPersistent, claim: renamed, includeAccess: true)
            let reply = try answer(fd, sign(pending, mode: .sessionOrPersistent))
            try granted(reply, auth: "persistent", enrolled: false)
            let access = try require(result(reply)["access"] as? [String: Any], "silent grant access")
            try expect(access["status"] as? String == "needs_system_permission" && access["missing"] as? [String] == ["accessibility"]
                       && access["guideOpened"] as? Bool == false, "silent Keychain reuse reports missing permissions")
            let reopened = try result(rpc(fd, "open_permission_guide"))
            try expect(reopened["guideOpened"] as? Bool == false && grants.lock.withLock { grants.opens == opensBeforeReuse },
                       "the silent connection cannot launch or refocus the guide")
            try expect(silent.prompts.isEmpty, "matching key and scope bypass the consent provider")
            try expect(try store.list() == [enrolled], "using a matching key preserves its original label and timestamp")
            _ = try manageKeys(["--revoke-key", fingerprint], store: store)
            try closed(fd)
            try expect(admission.status()["reason"] as? String == "key_revoked", "revoking the key stops an active persistent session")
        }
        let afterRevocation = ConsentProbe()
        try withControllerSocket(path, store: store, consent: afterRevocation.provider(.deny)) { fd, _, key in
            try failed(answer(fd, sign(challenge(fd, key))), "consent_denied")
            try closed(fd)
        }
        try expect(afterRevocation.prompts.count == 1 && (try store.list()).isEmpty, "the revoked key prompts again")

        let scopeChange = ConsentProbe()
        let local = controller.merging(["scope": "local"]) { _, new in new }
        try store.enroll(enrolled)
        try withControllerSocket(path, store: store, consent: scopeChange.provider(.allowPersistent)) { fd, admission, key in
            let pending = try challenge(fd, key, mode, claim: local)
            try granted(answer(fd, sign(pending, scope: "local")), auth: "persistent", enrolled: true, scope: "local")
            try expect(scopeChange.prompts.first?.controller?.scope == .local && (try store.list()).first?.scope == .local,
                       "a scope change requires explicit approval and replaces the record")
            _ = try manageKeys(["--revoke-keys"], store: store)
            try closed(fd)
            try expect(admission.status()["reason"] as? String == "key_revoked", "revoke all stops a persistent session")
        }
        try withControllerSocket(path, store: store, consent: afterRevocation.provider(.deny)) { fd, _, key in
            try failed(answer(fd, sign(challenge(fd, key, mode, claim: local), scope: "local")), "consent_denied")
            try closed(fd)
        }
        try expect(afterRevocation.prompts.count == 2 && (try store.list()).isEmpty, "all revoked keys require consent")

        for _ in 0..<32 {
            let rawKey = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
            let other = try ControllerKey(rawKey.base64EncodedString())
            try store.enroll(TrustedKeyRecord(key: other, label: "Other", scope: .local))
        }
        try withControllerSocket(path, store: store, consent: enrollment.provider(.allowPersistent)) { fd, _, key in
            try failed(answer(fd, sign(challenge(fd, key))), "trusted_key_limit")
            try closed(fd)
        }
        try expect(try store.list().count == 32, "a failed persistent write closes the session without changing the store")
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

    private func writeBootstrap(_ path: String, _ data: Data) throws {
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure("self-test: create bootstrap") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.close()
    }

    private func bootstrapData(secret: String, pid: pid_t, executable: String) throws -> Data {
        try JSONSerialization.data(withJSONObject: ["secret": secret, "hostPid": pid, "hostExecutable": executable])
    }

    private func bootstrap(_ path: String) throws {
        let state = try StateDirectory(path)
        let file = path + "/bootstrap.json"
        let alias = path + "/bootstrap-target"
        let host = try ProcessIdentity.read(getpid())
        let secret = String(repeating: "a1", count: 32)
        let valid = try bootstrapData(secret: secret, pid: host.pid, executable: host.executable)

        try writeBootstrap(file, valid)
        try expect(chmod(file, 0o644) == 0, "change bootstrap mode")
        try rejects("authentication_failed") { _ = try state.consumeBootstrap() }
        try expect(chmod(file, 0o600) == 0, "restore bootstrap mode")
        try expect(link(file, alias) == 0, "make hard link to bootstrap")
        try rejects("authentication_failed") { _ = try state.consumeBootstrap() }
        try expect(unlink(file) == 0 && symlink(alias, file) == 0, "make symlink to bootstrap")
        try rejects("authentication_failed") { _ = try state.consumeBootstrap() }
        try expect(FileManager.default.fileExists(atPath: alias), "bootstrap symlink target stays intact")
        try expect(unlink(file) == 0 && unlink(alias) == 0, "clean aliased bootstrap")

        let expired = Process()
        expired.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        try expired.run()
        expired.waitUntilExit()
        for invalid in [
            Data("{".utf8),
            Data(count: 16385),
            try bootstrapData(secret: secret.uppercased(), pid: host.pid, executable: host.executable),
            try bootstrapData(secret: secret, pid: host.pid, executable: "/usr/bin/true"),
            try bootstrapData(secret: secret, pid: expired.processIdentifier, executable: "/usr/bin/true"),
        ] {
            try writeBootstrap(file, invalid)
            try rejects("authentication_failed") { _ = try state.consumeBootstrap() }
            try expect(!FileManager.default.fileExists(atPath: file), "consume bootstrap before validating its contents")
        }
        try writeBootstrap(file, valid)
        let bootstrap = try state.consumeBootstrap()
        try expect(bootstrap.host == host, "bootstrap pins the host identity")
        try expect(bootstrap.key.withUnsafeBytes { $0.allSatisfy { $0 == 0xa1 } }, "decode lowercase hex key")
        try expect(!FileManager.default.fileExists(atPath: file), "valid bootstrap is consumed once")
        try rejects("authentication_failed") { _ = try state.consumeBootstrap() }
    }

    static func consentProvider(_ mode: String, path: String) throws -> ConsentProvider {
        switch mode {
        case "allow": return { _, _ in .allowSession }
        case "deny": return { _, _ in .deny }
        case "unexpected": return { _, _ in exit(99) }
        case "wait":
            return { _, canContinue in
                if !FileManager.default.createFile(atPath: path + "/consent-waiting", contents: Data()) { return .deny }
                while canContinue() { usleep(10_000) }
                return .allowSession
            }
        default: throw Failure("self-test: invalid consent fixture")
        }
    }

    private enum Mode {
        case wrongProof, localStop, replaceSocket, disconnect, terminate
        case consentDenied, consentExpired, consentDisconnect, consentTerminate, consentStop

        var provider: String {
            switch self {
            case .wrongProof: "unexpected"
            case .consentDenied: "deny"
            case .consentExpired, .consentDisconnect, .consentTerminate, .consentStop: "wait"
            default: "allow"
            }
        }
    }

    private func runServer(_ path: String, socket: String, mode: Mode) throws {
        let key = SymmetricKey(size: .bits256)
        let secret = key.withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() }
        let host = try ProcessIdentity.read(getpid())
        let bootstrap = path + "/bootstrap.json"
        try writeBootstrap(bootstrap, bootstrapData(secret: secret, pid: host.pid, executable: host.executable))

        // The launcher is the helper's parent, while this process owns the socket and key.
        let child = Process()
        let pidOutput = Pipe()
        child.executableURL = URL(fileURLWithPath: "/bin/sh")
        child.arguments = ["-c", #""$@" >/dev/null & server=$!; printf '%s\n' "$server"; exec >&-; wait "$server""#,
                           "rome-native-test", host.executable, "--self-test-server", path, mode.provider]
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

        let deadline = DispatchTime.now() + .seconds(5)
        var fd: Int32 = -1
        while child.isRunning, DispatchTime.now() < deadline {
            let candidate = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard candidate >= 0 else { throw Failure("self-test: socket") }
            if try socketAddress(socket, { connect(candidate, $0, $1) }) == 0 {
                fd = candidate
                break
            }
            close(candidate)
            usleep(10_000)
        }
        try expect(fd >= 0, "connect to helper for \(mode)")
        defer { if fd >= 0 { close(fd) } }
        try expect(!FileManager.default.fileExists(atPath: bootstrap), "bootstrap removed before handshake")
        if mode == .disconnect {
            let contender = try StateDirectory(path)
            try expect(flock(contender.fd, LOCK_EX | LOCK_NB) == -1 && errno == EWOULDBLOCK,
                       "helper holds the state directory lock")
        }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        try expect(setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0,
                   "suppress SIGPIPE")
        try expect(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                   "bound test read")
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        try expect(proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size &&
                   info.pbi_ppid == UInt32(child.processIdentifier), "host and launcher have different PIDs")
        let target = try ProcessIdentity.read(pid)
        let peer = try Peer.authenticate(fd, expecting: target, signed: false)
        try expect(peer.identity == target, "host verifies helper peer")

        func response(_ method: String) throws -> [String: Any] {
            let (length, binary) = try Wire.lengths(readBytes(fd, count: 8), request: false)
            let data = try readBytes(fd, count: length)
            guard binary == 0, let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  result["id"] as? String == method else { throw Failure("self-test: bad \(method) reply") }
            return result
        }

        func rpc(_ method: String, params: [String: Any] = [:]) throws -> [String: Any] {
            try sendBytes(fd, Wire.frame(["v": 1, "id": method, "method": method, "params": params]))
            return try response(method)
        }

        let nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        func mac(_ fields: [String]) -> Data {
            let payload = Data((["rome-computer-use-v1"] + fields).joined(separator: "\n").utf8)
            return Data(HMAC<SHA256>.authenticationCode(for: payload, using: key))
        }
        let nonceText = nonce.base64EncodedString()
        let proof = mode == .wrongProof ? Data(count: 32) : mac(["host", String(host.pid), nonceText])
        try sendBytes(fd, Wire.frame(["v": 1, "id": "hello", "method": "hello", "params": [
            "nonce": nonceText, "proof": proof.base64EncodedString(), "consentTimeoutMs": mode == .consentExpired ? 300 : 180_000,
        ]]))
        if mode.provider == "wait" {
            let marker = path + "/consent-waiting"
            let deadline = DispatchTime.now() + .seconds(2)
            while !FileManager.default.fileExists(atPath: marker), DispatchTime.now() < deadline { usleep(10_000) }
            try expect(unlink(marker) == 0, "provider waits after authentication")
            if mode == .consentDisconnect {
                var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                try expect(poll(&event, 1, 5_100) == 0, "consent can outlast the five-second handshake deadline")
                try expect(shutdown(fd, SHUT_WR) == 0, "disconnect while retaining the receive side")
            } else if mode != .consentExpired {
                try expect(kill(pid, mode == .consentStop ? SIGUSR1 : SIGTERM) == 0, "signal during consent")
            }
        }
        let reply = try response("hello")
        if mode == .wrongProof {
            try expect((reply["error"] as? [String: String])?["code"] == "authentication_failed", "refuse invalid proof")
        } else if mode.provider != "allow" {
            let expected = mode == .consentExpired ? "consent_expired" : mode == .consentDenied ? "consent_denied" : "cancelled"
            try expect(reply["v"] as? Int == 1 && reply["ok"] as? Bool == false &&
                       (reply["error"] as? [String: String])?["code"] == expected, "reject session after \(mode)")
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            try expect(poll(&event, 1, 2_000) > 0 && recv(fd, &byte, 1, MSG_DONTWAIT) == 0,
                       "consent denial seals and closes the session")
            print("Consent denial and shutdown verified for \(mode).")
        } else {
            let result = reply["result"] as? [String: Any]
            guard let instance = result?["instance"] as? String, let proofString = result?["helperProof"] as? String,
                  let proof = Data(base64Encoded: proofString) else { throw Failure("self-test: handshake result") }
            try expect(result?["helperPid"] as? Int32 == pid, "handshake pid")
            try expect(proof == mac(["helper", String(host.pid), String(pid), nonceText, instance]), "helper proof")
            try expect(proof != mac(["host", String(host.pid), nonceText]), "proofs are role separated")
            for method in ["windows", "bind", "unbind", "observe", "act"] {
                let disabled = try rpc(method)
                try expect((disabled["error"] as? [String: String])?["code"] == "desktop_disabled",
                           "test helper cannot contact desktop via \(method)")
            }
            if mode == .localStop {
                try expect(kill(pid, SIGUSR1) == 0, "send local stop signal")
                let header = try readBytes(fd, count: 8)
                let (length, _) = try Wire.lengths(header, request: false)
                let (notice, _) = try decode(header + readBytes(fd, count: length))
                try expect(notice["id"] is NSNull && (notice["error"] as? [String: String])?["code"] == "session_stopped",
                           "local stop signals the host without a status request")
            } else if mode == .terminate {
                try expect(kill(pid, SIGTERM) == 0, "send terminate signal")
                var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                try expect(poll(&event, 1, 2_000) > 0, "terminate closes active socket")
                var byte: UInt8 = 0
                try expect(recv(fd, &byte, 1, 0) == 0, "no data follows terminate")
            } else if mode == .replaceSocket {
                try expect(rename(socket, socket + ".old") == 0, "unlink old socket name")
                let replacement = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
                guard replacement >= 0 else { throw Failure("self-test: replacement socket") }
                defer { close(replacement) }
                let oldMask = umask(0o177)
                defer { umask(oldMask) }
                try expect(try socketAddress(socket, { bind(replacement, $0, $1) }) == 0, "replace socket inode")
                var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                try expect(poll(&event, 1, 2_000) > 0, "replacement closes active socket")
                var byte: UInt8 = 0
                try expect(recv(fd, &byte, 1, 0) == 0, "replaced socket does not service requests")
            }
        }

        close(fd)
        fd = -1
        let exitDeadline = DispatchTime.now() + .seconds(3)
        while child.isRunning, DispatchTime.now() < exitDeadline { usleep(10_000) }
        try expect(!child.isRunning && child.terminationStatus == 0, "helper exits after \(mode)")
        if mode == .replaceSocket {
            try expect(FileManager.default.fileExists(atPath: socket), "helper preserves replacement socket")
            try expect(unlink(socket) == 0, "clean replacement test socket")
        } else {
            try expect(!FileManager.default.fileExists(atPath: socket), "helper cleans its socket")
        }
    }
}

final class MemoryKeychainItems: KeychainItems, @unchecked Sendable {
    enum Call: Equatable {
        case copy(String?), add(String), update(String), delete(String?)
    }

    private static let group = "TESTTEAMID.com.rome.computer-use"
    // The lock covers the item data and operation log shared by server and test threads.
    private let lock = NSLock()
    private var records: [String: Data] = [:]
    private var log: [Call] = []
    private let copyError: OSStatus?
    private let deleteError: OSStatus?
    private let removeOnUpdate: Bool

    init(copyError: OSStatus? = nil, deleteError: OSStatus? = nil, removeOnUpdate: Bool = false) {
        self.copyError = copyError
        self.deleteError = deleteError
        self.removeOnUpdate = removeOnUpdate
    }

    var store: KeychainTrustedKeyStore { KeychainTrustedKeyStore(accessGroup: Self.group, items: self) }
    var calls: [Call] { lock.withLock { log } }

    func seed(account: String, data: Data) { lock.withLock { records[account] = data } }

    private func scoped(_ query: [String: Any]) -> Bool {
        query[kSecClass as String] as? String == kSecClassGenericPassword as String &&
            query[kSecAttrService as String] as? String == "com.rome.computer-use.authorized-keys" &&
            query[kSecAttrAccessGroup as String] as? String == Self.group &&
            query[kSecUseDataProtectionKeychain as String] as? Bool == true &&
            query[kSecAttrSynchronizable as String] as? Bool == false
    }

    func copy(_ query: [String: Any]) -> (OSStatus, Any?) {
        lock.withLock {
            guard scoped(query), query[kSecReturnData as String] as? Bool == true else { return (errSecParam, nil) }
            let account = query[kSecAttrAccount as String] as? String
            log.append(.copy(account))
            if let copyError { return (copyError, nil) }
            if let account {
                guard let data = records[account] else { return (errSecItemNotFound, nil) }
                return (errSecSuccess, data)
            }
            guard query[kSecMatchLimit as String] as? String == kSecMatchLimitAll as String,
                  query[kSecReturnAttributes as String] as? Bool == true else { return (errSecParam, nil) }
            if records.isEmpty { return (errSecItemNotFound, nil) }
            let entries: [[String: Any]] = records.map { account, data in
                [kSecAttrAccount as String: account, kSecValueData as String: data]
            }
            return (errSecSuccess, entries)
        }
    }

    func add(_ item: [String: Any]) -> OSStatus {
        lock.withLock {
            guard scoped(item), let account = item[kSecAttrAccount as String] as? String,
                  let data = item[kSecValueData as String] as? Data,
                  item[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
            else { return errSecParam }
            log.append(.add(account))
            guard records[account] == nil else { return errSecDuplicateItem }
            records[account] = data
            return errSecSuccess
        }
    }

    func update(_ query: [String: Any], values: [String: Any]) -> OSStatus {
        lock.withLock {
            guard scoped(query), let account = query[kSecAttrAccount as String] as? String,
                  values.count == 1, let data = values[kSecValueData as String] as? Data else { return errSecParam }
            log.append(.update(account))
            if removeOnUpdate { records.removeValue(forKey: account) }
            guard records[account] != nil else { return errSecItemNotFound }
            records[account] = data
            return errSecSuccess
        }
    }

    func delete(_ query: [String: Any]) -> OSStatus {
        lock.withLock {
            guard scoped(query) else { return errSecParam }
            let account = query[kSecAttrAccount as String] as? String
            log.append(.delete(account))
            if let deleteError { return deleteError }
            if let account { return records.removeValue(forKey: account) == nil ? errSecItemNotFound : errSecSuccess }
            guard !records.isEmpty else { return errSecItemNotFound }
            records.removeAll()
            return errSecSuccess
        }
    }
}
#endif
