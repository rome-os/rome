import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit
import Security
import UniformTypeIdentifiers

struct WindowRow {
    let id: CGWindowID
    let pid: pid_t
    let bounds: CGRect
    var visible = true
    var title: String?
    var layer: Int32 = 0

    var fitsCaptureBadge: Bool { bounds.width <= 100 && bounds.height <= 32 }
}

struct WindowRoot {
    let bounds: CGRect
    var title: String?
}

// Pass visible layer-0 rows in Core Graphics front-to-back order, including the candidate.
func isCaptureBadge(_ candidate: WindowRow, among windows: [WindowRow], capturedWindows: Set<CGWindowID>,
                    subrole: String?) -> Bool {
    guard subrole == kAXDialogSubrole, candidate.fitsCaptureBadge,
          let index = windows.firstIndex(where: { $0.id == candidate.id }) else { return false }
    return windows.dropFirst(index + 1).contains { window in
        capturedWindows.contains(window.id) && window.pid == candidate.pid &&
            window.bounds.width > candidate.bounds.width && window.bounds.height > candidate.bounds.height &&
            window.bounds.contains(candidate.bounds) && candidate.bounds.maxY <= window.bounds.minY + 40
    }
}

private func chromeTitleMatches(_ cgTitle: String, _ axTitle: String) -> Bool {
    let browserTitle = cgTitle + " - Google Chrome"
    let profilePrefix = browserTitle + " - "
    return axTitle == cgTitle || axTitle == browserTitle ||
        (axTitle.hasPrefix(profilePrefix) && axTitle.count > profilePrefix.count)
}

func uniqueRoot(_ row: WindowRow, rows: [WindowRow], roots: [WindowRoot],
                pinned: [CGWindowID: Int] = [:], focused: Int? = nil, chromeTitles: Bool = false) -> Int? {
    guard row.visible, rows.lazy.filter({ $0.visible && $0.id == row.id }).count == 1 else { return nil }
    let windows = rows.filter { $0.visible && $0.pid == row.pid && $0.bounds == row.bounds }
    let candidates = roots.indices.filter { roots[$0].bounds == row.bounds }
    guard windows.contains(where: { $0.id == row.id }) else { return nil }
    if windows.count == 1, candidates.count == 1 { return candidates.first }

    let ids = Set(windows.map(\.id))
    var pairs = pinned.filter { ids.contains($0.key) && candidates.contains($0.value) }
    if let pinned = pairs[row.id] { return pinned }
    if chromeTitles {
        // Chrome adds the product and profile to AX titles. Require a complete, unambiguous match.
        if ids.count == windows.count, candidates.count == windows.count {
            let named = windows.compactMap { window -> (CGWindowID, Int)? in
                guard let title = window.title, !title.isEmpty else { return nil }
                let matches = candidates.filter { index in
                    roots[index].title.map { chromeTitleMatches(title, $0) } ?? false
                }
                guard matches.count == 1, let index = matches.first,
                      pairs[window.id].map({ $0 == index }) ?? true else { return nil }
                return (window.id, index)
            }
            if named.count == windows.count, Set(named.map { $0.1 }).count == windows.count {
                pairs = Dictionary(uniqueKeysWithValues: named)
            }
        }
    } else {
        for window in windows {
            guard pairs[window.id] == nil, let title = window.title, !title.isEmpty,
                  windows.filter({ $0.title == title }).count == 1 else { continue }
            let named = candidates.filter { roots[$0].title == title }
            if named.count == 1, let index = named.first, !pairs.values.contains(index) { pairs[window.id] = index }
        }
    }
    if let named = pairs[row.id] { return named }
    guard windows.count == candidates.count else { return nil }
    // Core Graphics gives front-to-back order. AXWindows makes no order guarantee.
    if let front = windows.first, let focused, candidates.contains(focused),
       pairs[front.id] == nil, !pairs.values.contains(focused) {
        pairs[front.id] = focused
    }
    if let paired = pairs[row.id] { return paired }
    let remaining = candidates.filter { !pairs.values.contains($0) }
    return remaining.count == 1 ? remaining.first : nil
}

func pinnedWindow(_ previous: WindowRow, rows: [WindowRow], rootBounds: CGRect) -> WindowRow? {
    let windows = rows.filter { $0.visible && $0.id == previous.id }
    guard windows.count == 1, let window = windows.first,
          window.pid == previous.pid, window.bounds == rootBounds else { return nil }
    return window
}

func observedElement<Element>(_ ref: Int, in refs: [Int: Element], expires: TimeInterval,
                              at uptime: TimeInterval, belongs: (Element) -> Bool) throws -> Element {
    guard uptime < expires, let element = refs[ref], belongs(element) else { throw Failure("element_unavailable") }
    return element
}

func observedTextValue(_ source: String, expanded: Bool) -> (value: String, truncated: Bool) {
    let scalars = source.unicodeScalars
    guard expanded else {
        let prefix = scalars.prefix(160)
        return (String(prefix), prefix.endIndex != scalars.endIndex)
    }
    let bytes = source.utf8
    guard var end = bytes.index(bytes.startIndex, offsetBy: 16_384, limitedBy: bytes.endIndex),
          end != bytes.endIndex else { return (source, false) }
    while end.samePosition(in: scalars) == nil { bytes.formIndex(before: &end) }
    return (String(decoding: bytes[..<end], as: UTF8.self), true)
}

enum TrustedRemoteOverlay {
    struct SigningIdentity {
        let teamID: String
        let identifier: String
        let flags: UInt32
    }

    private static let teamID = "PU9BNSBJW7"
    private static let identifier = "com.netease.uuremote.server"

    static func matches(_ row: [String: Any]) -> Bool { matches(row, verify: verify) }

    static func matches(_ row: [String: Any], verify: (pid_t) -> SigningIdentity?) -> Bool {
        guard let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value,
              layer >= CGWindowLevelForKey(.screenSaverWindow),
              (row[kCGWindowSharingState as String] as? NSNumber)?.intValue == 0,
              let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
              let signing = verify(pid) else { return false }
        return signing.teamID == teamID && signing.identifier == identifier &&
            signing.flags & SecCodeSignatureFlags.runtime.rawValue != 0
    }

    private static func verify(_ pid: pid_t) -> SigningIdentity? {
        guard let process = try? ProcessIdentity.read(pid) else { return nil }
        let expression = """
            anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and \
            certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "\(teamID)" and \
            identifier "\(identifier)"
            """
        var code: SecCode?
        var requirement: SecRequirement?
        var staticCode: SecStaticCode?
        var rawInfo: CFDictionary?
        let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess, let requirement,
              SecCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess,
              SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &rawInfo) == errSecSuccess,
              let info = rawInfo as? [String: Any],
              let team = info[kSecCodeInfoTeamIdentifier as String] as? String,
              let identifier = info[kSecCodeInfoIdentifier as String] as? String,
              let flags = info[kSecCodeInfoFlags as String] as? NSNumber,
              (try? process.verify()) != nil else { return nil }
        return SigningIdentity(teamID: team, identifier: identifier, flags: flags.uint32Value)
    }
}

enum TrustedDockOverlay {
    static let executablePath = "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
    static let identifier = "com.apple.dock"
    private static let expectedCanonicalPath = canonicalPath(executablePath)

    struct Identity {
        let executablePath: String
        let canonicalPath: String?
        let identifier: String
    }

    static func verified(_ row: [String: Any]) -> (() -> Bool)? {
        verified(row, expectedCanonicalPath: expectedCanonicalPath, verify: verify)
    }

    static func verified(_ row: [String: Any], expectedCanonicalPath: String?,
                         verify: (pid_t) -> (identity: Identity, recheck: () -> Bool)?) -> (() -> Bool)? {
        guard let expectedCanonicalPath, !expectedCanonicalPath.isEmpty,
              (row[kCGWindowLayer as String] as? NSNumber)?.int32Value == CGWindowLevelForKey(.dockWindow),
              let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id != 0,
              let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
              let (identity, recheck) = verify(pid), identity.canonicalPath == expectedCanonicalPath,
              identity.executablePath == executablePath || identity.executablePath == expectedCanonicalPath,
              identity.identifier == identifier else { return nil }
        return recheck
    }

    private static func verify(_ pid: pid_t) -> (identity: Identity, recheck: () -> Bool)? {
        guard let process = try? ProcessIdentity.read(pid),
              let actualCanonical = canonicalPath(process.executable) else { return nil }
        let expression = "anchor apple and identifier \"\(identifier)\""
        let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
        var code: SecCode?
        var requirement: SecRequirement?
        var staticCode: SecStaticCode?
        var rawInfo: CFDictionary?
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess, let requirement,
              SecCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess,
              SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &rawInfo) == errSecSuccess,
              let info = rawInfo as? [String: Any],
              let signingIdentifier = info[kSecCodeInfoIdentifier as String] as? String, signingIdentifier == identifier,
              (try? process.verify()) != nil else { return nil }
        let identity = Identity(executablePath: process.executable, canonicalPath: actualCanonical, identifier: signingIdentifier)
        return (identity, { (try? process.verify()) != nil })
    }
}

final class DesktopAccess: @unchecked Sendable {
    private let lock = NSLock()
    private var screenGranted = false

    func check(rows: [[String: Any]]? = nil) throws {
        try Self.require(trusted: PermissionChecks.accessibilityGranted(), console: Self.consoleFailure(rows ?? Windows.onScreen()))
        try recording(granted: CGPreflightScreenCaptureAccess(), required: false)
    }

    func recording(granted: Bool, required: Bool) throws {
        try lock.withLock {
            if granted { screenGranted = true }
            else if required || screenGranted { throw Failure("screen_recording_permission_required") }
        }
    }

    static func require(trusted: Bool, console: @autoclosure () -> Failure?) throws {
        guard trusted else { throw Failure("accessibility_permission_required") }
        if let failure = console() { throw failure }
    }

    static func consoleSessionAvailable(requireFrontmost: Bool = false) -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              (session[kCGSessionUserIDKey as String] as? NSNumber)?.uint32Value == getuid(),
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true,
              CGDisplayIsAsleep(CGMainDisplayID()) == 0 else { return false }
        let front = NSWorkspace.shared.frontmostApplication
        return (!requireFrontmost || front != nil) && front?.bundleIdentifier != "com.apple.loginwindow"
    }

    private static let authAgents: Set<String> = [
        "/System/Library/Frameworks/LocalAuthentication.framework/Support/coreautha.bundle/Contents/MacOS/coreautha",
        "/System/Library/Frameworks/LocalAuthentication.framework/Versions/A/Support/coreautha.bundle/Contents/MacOS/coreautha",
    ]

    static func consoleFailure(_ rows: [[String: Any]]?, sessionAvailable: Bool = consoleSessionAvailable(requireFrontmost: true),
                               isWindowServer: (pid_t) -> Bool = WindowServerRows.isWindowServer,
                               executablePath: (pid_t) -> String? = WindowServerRows.executablePath,
                               trustedOverlay: ([String: Any]) -> Bool = TrustedRemoteOverlay.matches) -> Failure? {
        let unavailable = Failure("console_unavailable")
        guard sessionAvailable, let rows, !rows.isEmpty else { return unavailable }
        let screenSaver = CGWindowLevelForKey(.screenSaverWindow)
        let systemPaths = ["/System/", "/usr/libexec/", "/usr/bin/", "/usr/sbin/", "/bin/", "/sbin/"]
        var prompt: Failure?
        for row in rows {
            guard let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value else { return unavailable }
            if layer < screenSaver { continue }
            guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0 else { return unavailable }
            if layer == CGWindowLevelForKey(.cursorWindow),
               row[kCGWindowOwnerName as String] as? String == "Window Server", isWindowServer(pid) { continue }
            if layer >= CGShieldingWindowLevel() {
                guard trustedOverlay(row) else { return unavailable }
                continue
            }
            guard let path = executablePath(pid), path.hasPrefix("/") else { return unavailable }
            if layer == screenSaver, authAgents.contains(path) {
                prompt = Failure("security_prompt_active")
            } else if systemPaths.contains(where: path.hasPrefix) {
                return unavailable
            }
        }
        return prompt
    }

    @MainActor
    static func windowHit(at point: CGPoint) -> CGWindowID? {
        guard let primary = NSScreen.screens.first else { return nil }
        let appKitPoint = CGPoint(x: point.x, y: primary.frame.maxY - point.y)
        return CGWindowID(exactly: NSWindow.windowNumber(at: appKitPoint, belowWindowWithWindowNumber: 0))
    }
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func elements(_ element: AXUIElement, _ key: String, limit: Int) -> [AXUIElement]? {
    var values: CFArray?
    guard AXUIElementCopyAttributeValues(element, key as CFString, 0, limit, &values) == .success else { return nil }
    return values as? [AXUIElement]
}

private func owner(_ element: AXUIElement) -> pid_t? {
    var pid: pid_t = 0
    return AXUIElementGetPid(element, &pid) == .success ? pid : nil
}

private func axElement(_ node: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(node, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func focusedRoot(_ app: AXUIElement) -> AXUIElement? {
    guard let root = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(root) == AXUIElementGetTypeID()
    else { return nil }
    return (root as! AXUIElement)
}

func isScrollArea(role: String?, horizontalBar: Bool, verticalBar: Bool, direction: ScrollDirection) -> Bool {
    if horizontalBar || verticalBar { return direction.isHorizontal ? horizontalBar : verticalBar }
    return role == kAXScrollAreaRole
}

private func isScrollArea(_ node: AXUIElement, direction: ScrollDirection) throws -> Bool {
    let keys = [kAXRoleAttribute, kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute] as CFArray
    var result: CFArray?
    let status = AXUIElementCopyMultipleAttributeValues(node, keys, [], &result)
    return try isScrollArea(status: status, values: result, direction: direction)
}

func isScrollArea(status: AXError, values: CFArray?, direction: ScrollDirection) throws -> Bool {
    guard status == .success, let values = values as? [AnyObject], values.count == 3,
          let role = values[0] as? String else { throw Failure("element_unavailable") }
    // AX can return success for the batch and an error in an individual attribute's slot.
    func hasBar(_ value: AnyObject) throws -> Bool {
        let type = CFGetTypeID(value)
        if type == AXUIElementGetTypeID() { return true }
        if type == CFNullGetTypeID() { return false }
        var error = AXError.success
        guard type == AXValueGetTypeID(), AXValueGetValue(value as! AXValue, .axError, &error),
              error == .attributeUnsupported || error == .noValue else { throw Failure("element_unavailable") }
        return false
    }
    return try isScrollArea(role: role, horizontalBar: hasBar(values[1]), verticalBar: hasBar(values[2]), direction: direction)
}

private func boundsOfElement(_ element: AXUIElement) -> CGRect? {
    let attributes = [kAXPositionAttribute, kAXSizeAttribute] as CFArray
    var values: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &values) == .success,
          let values = values as? [AnyObject], values.count == 2,
          CFGetTypeID(values[0]) == AXValueGetTypeID(), CFGetTypeID(values[1]) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(values[0] as! AXValue, .cgPoint, &point),
          AXValueGetValue(values[1] as! AXValue, .cgSize, &dimensions) else { return nil }
    let bounds = CGRect(origin: point, size: dimensions)
    return validBounds(bounds) ? bounds : nil
}

// Notification Center hosts banners in a transparent window that can span a display.
// Use geometry only. An incomplete or unfamiliar AX hierarchy keeps the Window Server bounds.
func notificationBannerFrames(_ row: [String: Any], bounds: CGRect) -> [CGRect]? {
    guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 21,
          let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          let process = try? ProcessIdentity.read(pid),
          process.executable == "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter",
          WindowInput.activeDisplayBounds()?.contains(bounds) == true else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.04)
    let limit = 32
    guard let windows = elements(app, kAXWindowsAttribute, limit: limit + 1),
          !windows.isEmpty, windows.count <= limit else { return nil }
    let bannerRoles: Set<String> = ["AXNotificationCenterBanner", "AXNotificationCenterAlert",
                                    "AXNotificationCenterBannerStack", "AXNotificationCenterAlertStack"]
    let deadline = ProcessInfo.processInfo.systemUptime + 0.15
    var remaining = limit
    func frames(_ node: AXUIElement) -> [CGRect]? {
        guard remaining > 0, ProcessInfo.processInfo.systemUptime < deadline, owner(node) == pid else { return nil }
        remaining -= 1
        AXUIElementSetMessagingTimeout(node, 0.04)
        guard let role = attribute(node, kAXRoleAttribute) as? String else { return nil }
        let frame = boundsOfElement(node)
        if [role, attribute(node, kAXSubroleAttribute) as? String, attribute(node, kAXIdentifierAttribute) as? String]
            .compactMap({ $0 }).contains(where: bannerRoles.contains), let frame, frame != bounds {
            return [frame]
        }
        guard [kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, kAXListRole].contains(role),
              let children = elements(node, kAXChildrenAttribute, limit: remaining + 1),
              !children.isEmpty, children.count <= remaining else { return nil }
        var result: [CGRect] = []
        for child in children {
            guard let childFrames = frames(child) else { return nil }
            result += childFrames
        }
        return result
    }
    var result: [CGRect] = []
    for window in windows {
        guard let frame = boundsOfElement(window) else { return nil }
        if !frame.intersects(bounds) { continue }
        guard let banners = frames(window) else { return nil }
        result += banners
    }
    guard !result.isEmpty, (try? process.verify()) != nil else { return nil }
    return result
}

private func readable(_ node: AXUIElement, _ key: String) -> String? {
    (attribute(node, key) as? String).map { String($0.unicodeScalars.prefix(512)) }
}

// Walks an accessibility tree breadth first within a node and time budget. Visit returns false to skip a subtree.
private func walk(_ root: AXUIElement, depth limit: Int, nodes: Int, seconds: TimeInterval,
                  visit: (AXUIElement, String?) -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    while !queue.isEmpty, visited < nodes, ProcessInfo.processInfo.systemUptime < deadline {
        let (node, depth) = queue.removeFirst()
        visited += 1
        AXUIElementSetMessagingTimeout(node, 0.04)
        guard visit(node, attribute(node, kAXRoleAttribute) as? String), depth < limit,
              let children = elements(node, kAXChildrenAttribute, limit: 64) else { continue }
        queue += children.map { ($0, depth + 1) }
    }
}

// Reads which pane a System Settings window shows from the selected sidebar row and the window title.
private func settingsPane(_ root: AXUIElement) -> BlockedApps.SettingsPane {
    let names = BlockedApps.privacyPaneNames
    if let title = readable(root, kAXTitleAttribute), names.contains(title) { return .privacy }
    var selected: [String] = []
    walk(root, depth: 10, nodes: 400, seconds: 0.3) { node, role in
        guard role == kAXOutlineRole || role == kAXTableRole else { return true }
        for row in elements(node, kAXSelectedRowsAttribute, limit: 4) ?? [] {
            walk(row, depth: 4, nodes: 32, seconds: 0.1) { cell, _ in
                selected += [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute].compactMap { readable(cell, $0) }
                return true
            }
        }
        return false
    }
    if selected.contains(where: names.contains) { return .privacy }
    return selected.isEmpty ? .unknown : .other
}

private func eligibleRoot(_ root: AXUIElement, pid: pid_t) -> CGRect? {
    AXUIElementSetMessagingTimeout(root, 0.06)
    guard owner(root) == pid, attribute(root, kAXRoleAttribute) as? String == kAXWindowRole,
          attribute(root, kAXMinimizedAttribute) as? Bool == false,
          attribute(root, kAXModalAttribute) as? Bool != true else { return nil }
    return boundsOfElement(root)
}

func validBounds(_ bounds: CGRect) -> Bool {
    !bounds.isNull && !bounds.isEmpty && !bounds.isInfinite &&
        bounds.size.width > 0 && bounds.size.height > 0 &&
        [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, bounds.size.width, bounds.size.height].allSatisfy(\.isFinite)
}

/// Stands in for a capture that a capture end stopped, so the binding's next call starts a new one.
struct StoppedCapture: ControlCapture {
    var isActive: Bool { false }
    func start(check: () throws -> Void) throws { throw Failure("capture_failed") }
    func stop() {}
}

// The window worker owns both indexes. A binding outlives its capture: after a capture
// end, the call that runs goes on, and the next call on the binding starts a new capture.
final class WindowBindings<Context> {
    struct Binding {
        let id: String
        let window: CGWindowID
        let owner: String?
        var capture: any ControlCapture
        var context: Context
    }

    private var bindings: [String: Binding] = [:]
    private var owners: [CGWindowID: String] = [:]
    let pointer: any PointerOverlayControlling

    init(pointer: any PointerOverlayControlling = VirtualPointer()) { self.pointer = pointer }

    var count: Int { bindings.count }
    var contexts: [Context] { bindings.values.map(\.context) }
    var activeContexts: [Context] { bindings.values.filter { $0.capture.isActive }.map(\.context) }

    func bound(_ window: CGWindowID, stillMatches: (Context) -> Bool) -> Binding? {
        guard let id = owners[window] else { return nil }
        if let binding = bindings[id], stillMatches(binding.context) { return binding }
        remove(id)
        return nil
    }

    func requireAvailable(_ window: CGWindowID, stillMatches: (Context) -> Bool = { _ in true }) throws {
        if bound(window, stillMatches: stillMatches) != nil { throw Failure("window_already_bound") }
    }

    func bind<Result>(_ window: CGWindowID, owner: String?, stillMatches: (Context) -> Bool,
                      reuse: (Binding) throws -> Result, create: () throws -> Result) throws -> Result {
        guard let held = bound(window, stillMatches: stillMatches) else { return try create() }
        guard held.owner == owner else { throw Failure("window_in_use") }
        return try reuse(held)
    }

    func bind(window: CGWindowID, context: Context, owner: String? = nil,
                       makeCapture: (@escaping @Sendable () -> Void) throws -> any ControlCapture,
                       onEnd: @escaping @Sendable (String) -> Void, check: () throws -> Void) throws -> String {
        try requireAvailable(window)
        // Each binding can run a capture. Leave room for four hosts at their eight-session limit.
        guard bindings.count < 32 else { throw Failure("busy") }
        try check()
        let id = UUID().uuidString
        let capture = try startCapture(id, makeCapture: makeCapture, onEnd: onEnd, check: check)
        bindings[id] = Binding(id: id, window: window, owner: owner, capture: capture, context: context)
        owners[window] = id
        return id
    }

    /// Starts the binding's capture again when a capture end stopped it. A running capture is kept.
    func restart(_ id: String, context: Context,
                 makeCapture: (@escaping @Sendable () -> Void) throws -> any ControlCapture,
                 onEnd: @escaping @Sendable (String) -> Void, check: () throws -> Void) throws -> Binding {
        var value = try current(id)
        guard !value.capture.isActive else { return value }
        value.capture = try startCapture(id, makeCapture: makeCapture, onEnd: onEnd, check: check)
        value.context = context
        bindings[id] = value
        return value
    }

    private func startCapture(_ id: String, makeCapture: (@escaping @Sendable () -> Void) throws -> any ControlCapture,
                              onEnd: @escaping @Sendable (String) -> Void, check: () throws -> Void) throws -> any ControlCapture {
        let capture = try makeCapture { onEnd(id) }
        do {
            try capture.start(check: check)
            try check()
        } catch {
            capture.stop()
            throw error
        }
        return capture
    }

    /// The binding, whether or not its capture runs.
    func current(_ id: String) throws -> Binding {
        guard let value = bindings[id] else { throw Failure("binding_unavailable") }
        return value
    }

    func update(_ value: Binding) { bindings[value.id] = value }

    /// Reads may retry while AX and WindowServer catch up. Dispatch belongs after this returns.
    func validate<T>(_ value: Binding, windowGone: () -> Bool,
                     now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                     sleep: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:),
                     read: () throws -> T) throws -> T {
        var deadline: TimeInterval?
        while true {
            _ = try current(value.id)
            do { return try read() }
            catch let failure as Failure {
                switch failure.code {
                case "window_unavailable", "window_focus_unavailable":
                    let time = now()
                    let end = deadline ?? time + 0.75
                    deadline = end
                    let remaining = end - time
                    if remaining > 0 {
                        sleep(min(0.05, remaining))
                        continue
                    }
                    if failure.code == "window_unavailable", windowGone() {
                        remove(value.id)
                        throw Failure("binding_unavailable")
                    }
                case "binding_unavailable", "process_identity_changed", "app_blocked",
                     "accessibility_permission_required", "screen_recording_permission_required":
                    remove(value.id)
                default: break
                }
                throw failure
            }
        }
    }

    func unbind(_ id: String) throws {
        guard let value = detach(id) else { throw Failure("binding_not_found") }
        stop(value)
    }

    /// Releases a binding of a closed connection. Does nothing when the binding is gone or
    /// another owner holds it, so a retry is safe.
    func release(_ id: String, owner: String?) {
        guard let value = bindings[id], value.owner == owner else { return }
        remove(id)
    }

    func remove(_ id: String) {
        if let value = detach(id) { stop(value) }
    }

    private func detach(_ id: String) -> Binding? {
        guard let value = bindings.removeValue(forKey: id) else { return nil }
        owners.removeValue(forKey: value.window)
        return value
    }

    private func stop(_ value: Binding) {
        pointer.hide(binding: value.id)
        value.capture.stop()
    }

    /// After a capture end, stops every capture so the capture indicator goes away. Every binding
    /// stays, holding a `StoppedCapture`, so its next call starts a new capture.
    func stopCaptures() {
        pointer.hideAll()
        for id in Array(bindings.keys) {
            bindings[id]?.capture.stop()
            bindings[id]?.capture = StoppedCapture()
        }
    }

    func stopAll() {
        let previous = bindings
        bindings.removeAll()
        owners.removeAll()
        pointer.hideAll()
        for value in previous.values { value.capture.stop() }
    }
}

// The serial window worker owns all mutable window state.
final class Windows: @unchecked Sendable {
    private static let hitTestTimeout: Float = 0.06

    private struct Match {
        let row: WindowRow
        let identity: ProcessIdentity
        let root: AXUIElement
        let app: NSRunningApplication
    }

    private struct Context {
        let match: Match
        var filter: SCContentFilter
        var nextIndex = 1
        var refs: [Int: AXUIElement] = [:]
        var listed: [Int: [String]] = [:]
        var expires: TimeInterval = 0
        var covering: [(row: WindowRow, root: AXUIElement)] = []
    }

    private typealias Binding = WindowBindings<Context>.Binding
    private var bindings: WindowBindings<Context>
    var bindingCount: Int { bindings.count }
    let access: DesktopAccess
    private let verifySession: () throws -> Void
    // The caller of the current request. A closed connection stops its work at the next check.
    private var verifyCaller: (() throws -> Void)?
    private var requestDeadline = TimeInterval.infinity
    private var timeoutCode = "request_timeout"
    private var execution: SessionPermissions.Execution?
    private let worker: DispatchQueue
    private let accessibilityGranted: () -> Bool

    init(worker: DispatchQueue, access: DesktopAccess, live: @escaping () throws -> Void,
         accessibilityGranted: @escaping () -> Bool = { PermissionChecks.accessibilityGranted() },
         pointer: any PointerOverlayControlling = VirtualPointer()) {
        self.worker = worker
        self.access = access
        self.verifySession = live
        self.accessibilityGranted = accessibilityGranted
        bindings = WindowBindings(pointer: pointer)
    }

    func stopAll() { bindings.stopAll() }

    func release(binding id: String, owner: String?) { bindings.release(id, owner: owner) }

    /// Answers one window request. A capture end while it runs stops only the capture indicator.
    func response(to request: Request) throws -> Data {
        try request.validateWindowFields()
        let args = request.params
        let startedAt = ProcessInfo.processInfo.systemUptime
        requestDeadline = request.windowBudgetMs.map { startedAt + Double($0) / 1000 } ?? .infinity
        timeoutCode = request.method == "act" ? "action_outcome_unknown" : "request_timeout"
        defer { requestDeadline = .infinity }
        var result: [String: Any] = [:]
        var image: Wire.Image?
        switch request.method {
        case "windows": result = try list(application: args?.application, owner: request.owner)
        case "bind":
            guard let id = args?.window, id != 0 else { throw Failure("invalid_request") }
            result = try bind(id, owner: request.owner)
        case "unbind":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            result = try unbind(id)
        case "observe":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            (result, image) = try observe(id, element: args?.element, screenshot: args?.screenshot ?? false)
        case "act":
            guard let args, let id = args.binding, let steps = args.steps else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            (result, image) = try batch(id, steps: steps, observe: args.observe)
        default: throw Failure("method_unavailable")
        }
        return try Wire.reply(request.id, result: result, image: image)
    }

    // Only the serial window worker installs an execution and a caller, for the duration of one request.
    func withExecution<T>(_ execution: SessionPermissions.Execution?, caller: (() throws -> Void)? = nil,
                          _ operation: () throws -> T) throws -> T {
        self.execution = execution
        verifyCaller = caller
        defer {
            self.execution = nil
            verifyCaller = nil
        }
        try caller?()
        try execution?.whileCurrent {}
        return try operation()
    }

    private func whileCurrent<T>(_ dispatch: () throws -> T) throws -> T {
        if let execution { return try execution.whileCurrent(dispatch) }
        return try dispatch()
    }

    private func checkDeadline() throws {
        guard ProcessInfo.processInfo.systemUptime < requestDeadline else { throw Failure(timeoutCode) }
    }

    private func live() throws {
        try checkDeadline()
        try verifySession()
        try verifyCaller?()
        try execution?.whileCurrent {}
    }



    func unbind(_ id: String) throws -> [String: Any] {
        try live()
        try bindings.unbind(id)
        return ["binding": id, "released": true]
    }

    static func onScreen() -> [[String: Any]]? {
        CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    }

    private func rawRows() throws -> [[String: Any]] {
        try live()
        try requireAccessibility()
        guard let raw = Self.onScreen() else { throw Failure("console_unavailable") }
        try access.check(rows: raw)
        return raw
    }

    private static func standardRows(_ raw: [[String: Any]]) -> [WindowRow] {
        raw.compactMap {
            guard $0[kCGWindowIsOnscreen as String] as? Bool == true,
                  ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let id = ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id != 0,
                  let pid = ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != getpid(),
                  let dictionary = $0[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary), validBounds(bounds)
            else { return nil }
            return WindowRow(id: id, pid: pid, bounds: bounds, title: $0[kCGWindowName as String] as? String)
        }
    }

    private func applicationRoots(_ axApp: AXUIElement) -> [AXUIElement]? {
        AXUIElementSetMessagingTimeout(axApp, 0.06)
        guard let roots = elements(axApp, kAXWindowsAttribute, limit: 129), roots.count <= 128 else { return nil }
        return roots
    }

    private func matches(_ rows: [WindowRow], pid: pid_t, deadline: TimeInterval) -> [Match] {
        guard let identity = try? ProcessIdentity.read(pid), identity.uid == getuid(),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.activationPolicy == .regular, let bundleID = app.bundleIdentifier, bundleID != "com.apple.loginwindow",
              let executable = app.executableURL?.path, canonicalPath(executable) == identity.executable else { return [] }

        let axApp = AXUIElementCreateApplication(pid)
        guard let roots = applicationRoots(axApp) else { return [] }
        var verifiedRoots: [AXUIElement] = []
        var candidates: [WindowRoot] = []
        for root in roots {
            guard ProcessInfo.processInfo.systemUptime < deadline else { return [] }
            guard let bounds = eligibleRoot(root, pid: pid) else { continue }
            verifiedRoots.append(root)
            candidates.append(WindowRoot(bounds: bounds, title: attribute(root, kAXTitleAttribute) as? String))
        }
        var focused: Int?
        if app.isActive, let root = focusedRoot(axApp), app.isActive {
            focused = verifiedRoots.firstIndex { CFEqual($0, root) }
        }
        var pinned: [CGWindowID: Int] = [:]
        for context in bindings.contexts where context.match.identity == identity {
            if let index = verifiedRoots.firstIndex(where: { CFEqual($0, context.match.root) }) {
                pinned[context.match.row.id] = index
            }
        }
        guard (try? identity.verify()) != nil else { return [] }
        return rows.compactMap { row in
            guard ProcessInfo.processInfo.systemUptime < deadline, row.pid == pid,
                  let index = uniqueRoot(row, rows: rows, roots: candidates, pinned: pinned, focused: focused,
                                         chromeTitles: bundleID == "com.google.Chrome") else { return nil }
            return Match(row: row, identity: identity, root: verifiedRoots[index], app: app)
        }
    }

    static func metadata(_ row: WindowRow, appName: String, bundleId: String, bundleName: String,
                         title: String, focused: Bool = false) -> [String: Any] {
        let bounds = row.bounds
        var result: [String: Any] = ["window": row.id, "appName": String(appName.unicodeScalars.prefix(128)),
                "bundleId": String(bundleId.unicodeScalars.prefix(128)),
                "bundleName": String(bundleName.unicodeScalars.prefix(128)), "title": title,
                "bounds": [bounds.minX, bounds.minY, bounds.width, bounds.height]]
        if focused { result["focused"] = true }
        return result
    }

    private func blocked(_ match: Match) -> Bool {
        BlockedApps.blocked(bundleID: match.app.bundleIdentifier, settingsPane: { settingsPane(match.root) })
    }

    private func requireAllowed(_ match: Match) throws {
        if blocked(match) { throw Failure("app_blocked") }
    }

    private func metadata(_ match: Match) -> [String: Any] {
        Self.metadata(match.row, appName: match.app.localizedName ?? "", bundleId: match.app.bundleIdentifier ?? "",
                      bundleName: match.app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
                      title: text(match.root, kAXTitleAttribute) ?? "",
                      focused: focusedRoot(AXUIElementCreateApplication(match.row.pid)).map { CFEqual($0, match.root) } == true)
    }

    func list(application: String?, owner: String? = nil) throws -> [String: Any] {
        let rows = Self.standardRows(try rawRows())
        let deadline = min(requestDeadline, ProcessInfo.processInfo.systemUptime + 0.7)
        var windows: [[String: Any]] = []
        var seen = Set<pid_t>()
        for row in rows where row.visible && seen.insert(row.pid).inserted {
            try live()
            if ProcessInfo.processInfo.systemUptime >= deadline || windows.count >= 64 { break }
            let bundle = NSRunningApplication(processIdentifier: row.pid)?.bundleIdentifier
            if BlockedApps.hiddenFromList(bundleID: bundle, title: { row.title }) { continue }
            if let application {
                guard application.utf8.count <= 256,
                      let app = NSRunningApplication(processIdentifier: row.pid),
                      [app.bundleIdentifier, app.localizedName, app.bundleURL?.deletingPathExtension().lastPathComponent]
                        .compactMap({ $0 }).contains(where: { $0.caseInsensitiveCompare(application) == .orderedSame })
                else { continue }
            }
            for match in matches(rows, pid: row.pid, deadline: deadline) {
                try checkDeadline()
                if windows.count == 64 { break }
                if bindings.count != 0, match.row.fitsCaptureBadge,
                   let subrole = attribute(match.root, kAXSubroleAttribute) as? String {
                    let capturedWindows = Set(bindings.activeContexts.map { $0.match.row.id })
                    if isCaptureBadge(match.row, among: rows, capturedWindows: capturedWindows, subrole: subrole) { continue }
                }
                if blocked(match) { continue }
                var item = metadata(match)
                let bound = bindings.bound(match.row.id) { context in
                    context.match.identity == match.identity
                }
                if let bound {
                    guard CFEqual(bound.context.match.root, match.root) else { continue }
                    item["ownership"] = bound.owner == owner ? "mine" : "other"
                    if bound.owner == owner { item["binding"] = bound.id }
                } else { item["ownership"] = "free" }
                windows.append(item)
            }
        }
        try live()
        return ["windows": windows]
    }

    func requireOwner(_ owner: String?, binding id: String) throws {
        guard try bindings.current(id).owner == owner else { throw Failure("binding_not_found") }
    }

    /// Opens a binding, or returns the caller's binding on the same window.
    func bind(_ id: CGWindowID, owner: String? = nil) throws -> [String: Any] {
        try live()
        return try bindings.bind(id, owner: owner, stillMatches: { !windowGone($0.match) }, reuse: { bound in
            ["binding": bound.id, "window": metadata(try revalidate(resume(bound.id)))]
        }, create: { try bindNew(id, owner: owner) })
    }

    static func bindingRows(_ raw: [[String: Any]], for id: CGWindowID,
                            bundleID: (pid_t) -> String?) throws -> (target: WindowRow, rows: [WindowRow]) {
        if let target = raw.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id }),
           target[kCGWindowIsOnscreen as String] as? Bool == true,
           let pid = (target[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
           BlockedApps.hiddenFromList(bundleID: bundleID(pid), title: { target[kCGWindowName as String] as? String }) {
            throw Failure("app_blocked")
        }
        let rows = standardRows(raw)
        guard let row = rows.first(where: { $0.id == id }) else { throw Failure("window_unavailable") }
        return (row, rows)
    }

    private func bindNew(_ id: CGWindowID, owner: String?) throws -> [String: Any] {
        let raw = try rawRows()
        try requireRecording()
        let (row, rows) = try Self.bindingRows(raw, for: id) { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
        let deadline = min(requestDeadline, ProcessInfo.processInfo.systemUptime + 0.5)
        let match = matches(rows, pid: row.pid, deadline: deadline).first(where: { $0.row.id == id })
        try checkDeadline()
        guard let match else { throw Failure("window_unavailable") }
        try requireAllowed(match)
        let metadata = metadata(match)
        let filter = try captureFilter(for: match, check: live)
        let binding = try bindings.bind(window: id, context: Context(match: match, filter: filter), owner: owner,
                                        makeCapture: { try ScreenControlCapture(filter: filter, onEnd: $0) },
                                        onEnd: captureEnded, check: { [self] in try checkCaptureAccess(match) })
        do {
            _ = try revalidate(bindings.current(binding))
        } catch {
            bindings.remove(binding)
            throw error
        }
        return ["binding": binding, "window": metadata]
    }

    /// Runs when a capture ends on its own, such as through Stop Sharing. The worker stops the other
    /// captures once the running request finishes, so the capture indicator goes away while every
    /// binding stays.
    private var captureEnded: @Sendable (String) -> Void {
        { [weak self, worker] _ in
            worker.async { [weak self] in self?.bindings.stopCaptures() }
        }
    }

    /// The binding, with its capture started again after a capture end stopped it, so the capture
    /// indicator shows while the call runs. A window that is gone ends the binding.
    private func resume(_ id: String) throws -> Binding {
        let value = try bindings.current(id)
        if value.capture.isActive { return value }
        return try bindings.validate(value, windowGone: { windowGone(value.context.match) }) {
            let match = try sameWindow(value.context.match)
            let filter = try captureFilter(for: value.context.match, check: live)
            var context = value.context
            context.filter = filter
            return try bindings.restart(id, context: context,
                                        makeCapture: { try ScreenControlCapture(filter: filter, onEnd: $0) },
                                        onEnd: captureEnded, check: { [self] in try checkCaptureAccess(match) })
        }
    }

    private func requireRecording() throws {
        try access.recording(granted: CGPreflightScreenCaptureAccess(), required: true)
    }

    private func checkCaptureAccess(_ match: Match) throws {
        try live()
        try access.check()
        try requireRecording()
        try match.identity.verify()
        try requireAllowed(match)
    }

    private func sameWindow(_ previous: Match) throws -> Match {
        let rows = Self.standardRows(try rawRows())
        try previous.identity.verify()
        let app = AXUIElementCreateApplication(previous.identity.pid)
        guard let roots = applicationRoots(app), roots.contains(where: { CFEqual($0, previous.root) }),
              let bounds = eligibleRoot(previous.root, pid: previous.identity.pid),
              let row = pinnedWindow(previous.row, rows: rows, rootBounds: bounds) else {
            throw Failure("window_unavailable")
        }
        try previous.identity.verify()
        return Match(row: row, identity: previous.identity, root: previous.root, app: previous.app)
    }

    private func windowGone(_ match: Match) -> Bool {
        // A minimized window or a menu tracking loop can disappear from the on-screen or AX list.
        // Ask WindowServer about the original ID, including off-screen windows, before releasing it.
        if match.app.isTerminated { return true }
        let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, match.row.id) as? [[String: Any]]
        return Self.windowGone(match.row, descriptions: rows)
    }

    static func windowGone(_ original: WindowRow, descriptions: [[String: Any]]?) -> Bool {
        guard let descriptions else { return false }
        if descriptions.isEmpty { return true }
        guard descriptions.count == 1, let row = descriptions.first,
              (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value == original.id,
              let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { return false }
        return pid != original.pid
    }

    private func validate<T>(_ binding: Binding, read: () throws -> T) throws -> T {
        try bindings.validate(binding, windowGone: { windowGone(binding.context.match) }) {
            try live()
            return try read()
        }
    }

    private func checkedMatch(_ value: Binding) throws -> Match {
        let match = try sameWindow(value.context.match)
        try requireAllowed(match)
        try live()
        return match
    }

    private func revalidate(_ value: Binding) throws -> Match {
        try validate(value) { try checkedMatch(value) }
    }

    private func surfaces(_ match: Match, near hit: AXUIElement? = nil,
                          until deadline: TimeInterval = .infinity) -> WindowSurfaces<AXUIElement> {
        let pid = match.row.pid, app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.04)
        // Popup candidates and their parents can belong to a slow AX app. Bound each read in the observation.
        func canRead(_ node: AXUIElement) -> Bool {
            guard deadline.isFinite else { return true }
            guard ProcessInfo.processInfo.systemUptime < deadline else { return false }
            AXUIElementSetMessagingTimeout(node, 0.04)
            return true
        }
        let owns: (AXUIElement) -> Bool = { canRead($0) && owner($0) == pid }
        let parent: (AXUIElement) -> AXUIElement? = { canRead($0) ? axElement($0, kAXParentAttribute) : nil }
        let attached = (elements(match.root, "AXSheets", limit: 32) ?? []) +
            (elements(match.root, kAXChildrenAttribute, limit: 96) ?? [])
        let focused = focusedRoot(app)
        var candidates = attached + (applicationRoots(app) ?? []) + (elements(app, kAXChildrenAttribute, limit: 96) ?? [])
        for node in [hit, focused, axElement(app, kAXShownMenuUIElementAttribute), axElement(match.root, kAXShownMenuUIElementAttribute), axElement(app, kAXFocusedUIElementAttribute)].compactMap({ $0 }) {
            candidates += WindowSurfaces.ancestry(node, parent: parent, owns: owns)
        }
        // A combo box can expose its transient list separately from the app's AXWindows.
        var transientLists = Set<AXUIElement>()
        if let focus = axElement(app, kAXFocusedUIElementAttribute), owns(focus),
           [kAXComboBoxRole, kAXPopUpButtonRole].contains(attribute(focus, kAXRoleAttribute) as? String ?? ""),
           axElement(focus, kAXWindowAttribute) == match.root {
            let children = elements(focus, kAXChildrenAttribute, limit: 64) ?? []
            transientLists = Set(children.filter { owns($0) && attribute($0, kAXRoleAttribute) as? String == kAXListRole })
            candidates += children
        }
        return WindowSurfaces(window: match.root, menuBar: axElement(app, kAXMenuBarAttribute), candidates: candidates,
                              main: axElement(app, kAXMainWindowAttribute), focused: focused, owns: owns, parent: parent,
                              windowOf: { canRead($0) ? axElement($0, kAXWindowAttribute) : nil },
                              role: { canRead($0) ? attribute($0, kAXRoleAttribute) as? String : nil },
                              modal: { canRead($0) && attribute($0, kAXModalAttribute) as? Bool == true }, attached: Set(attached), lists: transientLists)
    }

    private func belongs(_ node: AXUIElement, to match: Match) -> Bool {
        surfaces(match).contains(node)
    }

    private func actionable(_ node: AXUIElement, in match: Match) -> Bool {
        let scope = surfaces(match)
        guard scope.contains(node) else { return false }
        let parents = WindowSurfaces.ancestry(node, parent: scope.parent, owns: scope.owns)
        guard let bar = scope.menuBar, parents.contains(bar) else { return true }
        let app = AXUIElementCreateApplication(match.row.pid)
        guard let focus = focusedRoot(app) ?? axElement(app, kAXMainWindowAttribute) else { return false }
        return focus == match.root || scope.popups.contains(focus)
    }

    private func text(_ node: AXUIElement, _ key: String) -> String? {
        (attribute(node, key) as? String).map { String($0.unicodeScalars.prefix(160)) }
    }

    private func nativeActions(_ node: AXUIElement) -> [String] {
        guard attribute(node, kAXEnabledAttribute) as? Bool != false else { return [] }
        var names: CFArray?
        guard AXUIElementCopyActionNames(node, &names) == .success else { return [] }
        return Array((names as? [String] ?? []).filter { (1...256).contains($0.utf8.count) }.prefix(64))
    }

    private func canSetValue(_ node: AXUIElement, role: String) -> Bool {
        guard attribute(node, kAXEnabledAttribute) as? Bool != false else { return false }
        let textInput = [kAXTextFieldRole, kAXTextAreaRole].contains(role)
        let subrole = attribute(node, kAXSubroleAttribute) as? String
        if textInput && subrole != kAXSecureTextFieldSubrole || role == kAXCheckBoxRole ||
            role == kAXSliderRole && sliderRange(node) != nil {
            var settable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue {
                return true
            }
        }
        return false
    }

    private func sliderRange(_ node: AXUIElement) -> ClosedRange<Double>? {
        guard let minimum = attribute(node, kAXMinValueAttribute) as? NSNumber,
              let maximum = attribute(node, kAXMaxValueAttribute) as? NSNumber,
              minimum.doubleValue.isFinite, maximum.doubleValue.isFinite,
              minimum.doubleValue <= maximum.doubleValue else { return nil }
        return minimum.doubleValue...maximum.doubleValue
    }

    func observe(_ id: String, element: Int?, screenshot: Bool) throws -> ([String: Any], Wire.Image?) {
        let binding = try resume(id)
        return try validate(binding) { try readObservation(binding, element: element, screenshot: screenshot) }
    }

    private func readObservation(_ binding: Binding, element: Int?, screenshot: Bool) throws -> ([String: Any], Wire.Image?) {
        var value = binding
        let match = try checkedMatch(value)
        let now = ProcessInfo.processInfo.systemUptime
        let scope = try whileCurrent { surfaces(match, until: requestDeadline) }
        try checkDeadline()
        let deadline = ProcessInfo.processInfo.systemUptime + 0.8
        let previous = value.context.expires > now ? value.context.refs : [:]
        let root = try element.map { ref in
            try whileCurrent {
                try observedElement(ref, in: previous, expires: value.context.expires, at: now, belongs: scope.contains)
            }
        } ?? match.root
        var refs: [Int: AXUIElement] = [:], listed: [Int: [String]] = [:]
        var lines: [String] = [], popupRoots = scope.popups
        var sectionLimit = 96, sectionDeadline = deadline
        var readingPopups = false
        var inSection: (AXUIElement) -> Bool = scope.contains
        var byteCount = 0, truncated = false

        func readNode(_ node: AXUIElement, depth: Int) throws -> [AXUIElement] {
            AXUIElementSetMessagingTimeout(node, 0.04)
            guard inSection(node), !refs.values.contains(where: { CFEqual($0, node) }),
                  let role = text(node, kAXRoleAttribute), !role.isEmpty,
                  role.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return [] }
            if element == nil && depth > 0 && !readingPopups && (popupRoots.contains(node) || WindowSurfaces<AXUIElement>.isPopup(role)) {
                if !popupRoots.contains(node) { popupRoots.append(node) }
                return []
            }
            let index = previous.first(where: { CFEqual($0.value, node) })?.key ?? value.context.nextIndex
            let actions = nativeActions(node)
            var fields: [String: Any] = ["actions": actions]
            if canSetValue(node, role: role) { fields["settable"] = true }
            fields["title"] = text(node, kAXTitleAttribute)
            fields["description"] = text(node, kAXDescriptionAttribute)
            if attribute(node, kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole {
                let raw = attribute(node, kAXValueAttribute)
                if let string = raw as? String {
                    let preview = observedTextValue(string, expanded: depth == 0 && element != nil)
                    fields["value"] = preview.value
                    if preview.truncated { fields["valueTruncated"] = true; truncated = true }
                } else if let number = raw as? NSNumber, number.doubleValue.isFinite { fields["value"] = number }
            }
            let line = try Self.treeLine(index: index, role: role, fields: fields, depth: depth)
            // The tree itself is a JSON string in the reply. Count its escaped size before publishing refs.
            let size = try JSONEncoder().encode(line).count + 2
            guard byteCount + size <= Wire.metadataLimit - 2048 else { truncated = true; return [] }
            byteCount += size
            if index == value.context.nextIndex { value.context.nextIndex += 1 }
            refs[index] = node
            listed[index] = actions
            lines.append(line)
            let children = elements(node, kAXChildrenAttribute, limit: 97) ?? []
            if children.count > 96 { truncated = true }
            return children
        }

        func visit(_ node: AXUIElement, depth: Int) throws {
            try live()
            guard depth <= 12, refs.count < sectionLimit, ProcessInfo.processInfo.systemUptime < sectionDeadline else {
                truncated = true
                return
            }
            let children = try whileCurrent { try readNode(node, depth: depth) }
            for child in children.prefix(96) { try visit(child, depth: depth + 1) }
        }

        if element == nil {
            lines.append("window")
            sectionDeadline = deadline - 0.4
            sectionLimit = 56
        }
        try visit(root, depth: 0)
        guard !refs.isEmpty else { throw Failure(element == nil ? "window_unavailable" : "element_unavailable") }
        if element == nil {
            lines.append("menuBar")
            sectionDeadline = deadline - 0.2
            sectionLimit = 80
            if let menu = scope.menuBar { try visit(menu, depth: 0) }
            lines.append("popups")
            sectionDeadline = deadline
            sectionLimit = 96
            readingPopups = true
            for popup in popupRoots { try visit(popup, depth: 0) }
        }
        let tree = lines.joined(separator: "\n")
        guard let rows = Self.onScreen() else { throw Failure("console_unavailable") }
        let covers = Covering.rows(rows, over: match.row)
        var covering: [[String: Any]] = [], trees: [(row: WindowRow, root: AXUIElement)] = []
        readingPopups = true
        sectionDeadline = ProcessInfo.processInfo.systemUptime + 0.3
        for cover in covers.prefix(8) {
            let app = NSRunningApplication(processIdentifier: cover.pid)
            let name = app?.localizedName ?? WindowServerRows.executablePath(cover.pid).map { URL(fileURLWithPath: $0).lastPathComponent }
            var entry: [String: Any] = [
                "app": String((name ?? "").unicodeScalars.prefix(128)),
                "bundleId": String((app?.bundleIdentifier ?? "").unicodeScalars.prefix(128)),
                "title": "", "kind": Covering.kind(cover.pid), "tree": "",
                "bounds": [cover.bounds.minX, cover.bounds.minY, cover.bounds.width, cover.bounds.height],
            ]
            let root = Covering.isProtected(cover.pid) ? nil : coveringRoot(cover, among: covers)
            if !Covering.isProtected(cover.pid) {
                entry["title"] = root.flatMap { text($0, kAXTitleAttribute) } ?? cover.title.map { String($0.unicodeScalars.prefix(160)) } ?? ""
            }
            let size = try JSONSerialization.data(withJSONObject: entry).count + 2
            guard byteCount + size <= Wire.metadataLimit - 2048 else { truncated = true; break }
            byteCount += size
            if let root {
                lines = []
                inSection = { owner($0) == cover.pid }
                sectionLimit = refs.count + 64
                try visit(root, depth: 0)
                entry["tree"] = lines.joined(separator: "\n")
                trees.append((row: cover, root: root))
            }
            covering.append(entry)
        }
        if covers.count > 8 { truncated = true }
        let area = covers.isEmpty ? [] : Covering.area(rows, window: match.row) { Covering.isProtected($0) && Covering.kind($0) == "app" }
        let image = screenshot ? try capture(value, area: area, window: match.row) : nil
        _ = try checkedMatch(value)
        value.context.refs = refs
        value.context.listed = listed
        value.context.covering = trees
        value.context.expires = ProcessInfo.processInfo.systemUptime + 15
        bindings.update(value)
        return (["binding": value.id, "tree": tree, "covering": covering, "truncated": truncated], image)
    }

    /// The covering window's accessibility root, matched to its Core Graphics row by bounds and title.
    private func coveringRoot(_ cover: WindowRow, among covers: [WindowRow]) -> AXUIElement? {
        let app = AXUIElementCreateApplication(cover.pid)
        guard let roots = applicationRoots(app) else { return nil }
        let candidates = roots.map { root in
            AXUIElementSetMessagingTimeout(root, 0.04)
            return WindowRoot(bounds: boundsOfElement(root) ?? .null, title: attribute(root, kAXTitleAttribute) as? String)
        }
        return uniqueRoot(cover, rows: covers, roots: candidates).map { roots[$0] }
    }

    /// The current row of the covering window whose observed tree holds `node`.
    private func coveringHolder(_ node: AXUIElement, _ value: Binding, match: Match) -> WindowRow? {
        guard let rows = Self.onScreen() else { return nil }
        let current = Covering.rows(rows, over: match.row).filter { !Covering.isProtected($0.pid) }
        return Covering.holder(of: node, in: value.context.covering, current: current, owner: owner) { node in
            let pid = owner(node)
            return WindowSurfaces.ancestry(node, parent: { axElement($0, kAXParentAttribute) }, owns: { owner($0) == pid })
        }
    }

    static func treeLine(index: Int, role: String, fields: [String: Any], depth: Int) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
        let json = String(decoding: data, as: UTF8.self)
            .replacingOccurrences(of: "\u{0085}", with: "\\u0085")
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return String(repeating: "  ", count: depth) + "\(index) \(role) \(json)"
    }

    static func permits(_ action: String, listed: [String], current: [String]) -> Bool {
        listed.contains(action) && current.contains(action)
    }

    private func act(_ id: String, element ref: Int, action: String, input: Request.Value?, native: Bool) throws -> [String: Any] {
        let value = try bindings.current(id)
        let match = try revalidate(value)
        var cover: WindowRow?
        let node = try observedElement(ref, in: value.context.refs, expires: value.context.expires,
                                       at: ProcessInfo.processInfo.systemUptime) { node in
            if actionable(node, in: match) { return true }
            cover = coveringHolder(node, value, match: match)
            return cover != nil
        }
        guard let role = text(node, kAXRoleAttribute) else { throw Failure("element_unavailable") }
        let listed = value.context.listed[ref] ?? []
        let menuPick = role == kAXMenuItemRole && !listed.contains(kAXPressAction) && listed.contains(kAXPickAction)
        let axAction = native ? action : (menuPick ? kAXPickAction : kAXPressAction)
        func available() -> Bool {
            if !native && action == "set_value" { return canSetValue(node, role: role) }
            return Self.permits(axAction, listed: value.context.listed[ref] ?? [], current: nativeActions(node))
        }
        guard available() else { throw Failure("action_unavailable") }

        let property: CFTypeRef?
        switch (native ? "perform" : action, role, input) {
        case ("set_value", kAXTextFieldRole, .text(let value)), ("set_value", kAXTextAreaRole, .text(let value)):
            property = value as CFString
        case ("set_value", kAXCheckBoxRole, .checked(let checked)):
            property = NSNumber(value: checked ? 1 : 0)
        case ("set_value", kAXSliderRole, .number(let number)):
            guard sliderRange(node)?.contains(number) == true else { throw Failure("invalid_value") }
            property = NSNumber(value: number)
        case ("click", _, nil), ("perform", _, nil):
            property = nil
        default:
            throw Failure("invalid_value")
        }

        // Read the frame before the final checks because AX can block and the action can move or dismiss the element.
        let elementBounds = boundsOfElement(node)
        return try Self.dispatchAccessibilityAction(action, binding: id, window: cover ?? match.row,
                                                    pointer: bindings.pointer, elementBounds: elementBounds,
                                                    approachUntil: value.context.expires - 0.1, role: role, scrollPage: { direction in
            let (point, viewport) = try scrollViewport(id, target: .element(ref), direction: direction)
            let wheel = try WindowInput(scrollAt: point, direction: direction, viewport: viewport)
            return try self.input(id, wheel, element: ref, pageAction: (axAction, direction))
        }, live: live, revalidate: {
            let latest = try revalidate(value)
            let holder = cover.flatMap { _ in coveringHolder(node, value, match: latest) }
            guard value.context.expires > ProcessInfo.processInfo.systemUptime,
                  cover.map({ $0.id == holder?.id }) ?? actionable(node, in: latest), available(),
                  text(node, kAXRoleAttribute) == role else { throw Failure("element_unavailable") }
            try access.check()
            return holder ?? latest.row
        }) {
            try whileCurrent {
                if let property {
                    return AXUIElementSetAttributeValue(node, kAXValueAttribute as CFString, property)
                }
                return AXUIElementPerformAction(node, axAction as CFString)
            }
        }
    }

    static func accessibilityPointerFeedback(action: String, elementBounds: CGRect?,
                                             windowBounds: CGRect) -> WindowInput.PointerFeedback? {
        guard ["click", "set_value"].contains(action),
              let elementBounds, validBounds(elementBounds), validBounds(windowBounds) else { return nil }
        let visible = elementBounds.intersection(windowBounds)
        guard validBounds(visible) else { return nil }
        let point = CGPoint(x: visible.midX, y: visible.midY)
        guard point.x.isFinite, point.y.isFinite, windowBounds.contains(point) else { return nil }
        return .click(point, .left, 1)
    }

    static func dispatchAccessibilityAction(_ action: String, binding id: String, window: WindowRow,
                                            pointer: any PointerOverlayControlling,
                                            elementBounds: CGRect?, approachUntil limit: TimeInterval = .infinity,
                                            role: String? = nil, scrollPage: (ScrollDirection) throws -> [String: Any] = { _ in
                                                throw Failure("action_unavailable")
                                            },
                                            live: () throws -> Void, revalidate: () throws -> WindowRow,
                                            perform: () throws -> AXError) throws -> [String: Any] {
        if let feedback = accessibilityPointerFeedback(action: action, elementBounds: elementBounds, windowBounds: window.bounds) {
            // Shorten the glide rather than let it expire the element reference.
            try pointer.approachAndWait(feedback.point, binding: id, window: window, until: limit) { try live() }
        }
        let latest = try revalidate()
        try live()
        let status = try perform()
        if status == .cannotComplete { throw Failure("action_outcome_unknown") }
        if status == .actionUnsupported || status == .failure,
           role == kAXScrollAreaRole, let direction = PageScroll.accessibilityActions[action] {
            // Some AppKit scroll areas list page actions that they reject when invoked.
            try live()
            return try scrollPage(direction)
        }
        guard status == .success else { throw Failure("action_rejected") }
        // The frame was read before the wait, so a window that moved since then gets no ripple.
        if latest.bounds == window.bounds,
           let feedback = accessibilityPointerFeedback(action: action, elementBounds: elementBounds, windowBounds: latest.bounds) {
            pointer.show(feedback, binding: id, window: latest.id, pid: latest.pid, bounds: latest.bounds)
        }
        return ["binding": id, "dispatched": true]
    }

    static func verifyKeyboardTarget(_ target: AXUIElement, focused: AXUIElement?,
                                     recover: () throws -> AXUIElement? = { nil }) throws {
        // PID-directed keys follow the app's focus, which can belong to a sibling window.
        if let focused, CFEqual(focused, target) { return }
        guard let recovered = try recover(), CFEqual(recovered, target) else {
            throw Failure("window_focus_unavailable")
        }
    }

    private func requireAccessibility() throws {
        guard accessibilityGranted() else { throw Failure("accessibility_permission_required") }
    }

    func post(_ events: [CGEvent], to pid: pid_t, dispatch: (CGEvent, pid_t) -> Void = { $0.postToPid($1) }) throws {
        try requireAccessibility()
        try whileCurrent { for event in events { dispatch(event, pid) } }
    }

    func releaseDrag(_ event: CGEvent, identity: ProcessIdentity,
                     dispatch: (CGEvent, pid_t) -> Void = { $0.postToPid($1) }) throws {
        try WindowInput.releaseDrag(event, identity: identity) { event in
            // Losing Screen Recording can stop the drag while PostEvent can still release the button.
            try requireAccessibility()
            dispatch(event, identity.pid)
        }
    }

    static func pointerTarget(at point: CGPoint, window: WindowRow, rows: [[String: Any]],
                              popupBounds: () -> [CGRect]) throws -> WindowRow {
        guard point.x.isFinite, point.y.isFinite else { throw Failure("window_coordinate_out_of_bounds") }
        let bound = rows.indices.filter { (rows[$0][kCGWindowNumber as String] as? NSNumber)?.uint32Value == window.id }
        guard bound.count == 1, let index = bound.first else { throw Failure("window_unavailable") }
        let base = rows[index]
        guard (base[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == window.pid,
              WindowServerRows.bounds(base) == window.bounds else { throw Failure("window_unavailable") }
        for row in rows[..<index] {
            guard let bounds = WindowServerRows.bounds(row), bounds.contains(point),
                  let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value,
                  (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue != 0 else { continue }
            if pid == getpid() { continue }
            if pid == window.pid {
                let identical = rows.filter {
                    ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid && WindowServerRows.bounds($0) == bounds
                }
                if layer < CGWindowLevelForKey(.screenSaverWindow), identical.count == 1, popupBounds().contains(bounds) {
                    return WindowRow(id: id, pid: pid, bounds: bounds, layer: layer)
                }
                throw occludingWindow(row, bounds: bounds)
            }
            // Only a point inside the bound window may reach another process's window.
            if window.bounds.contains(point), let cover = Covering.row(row, over: window) { return cover }
            if layer == 0 { throw occludingWindow(row, bounds: bounds) }
        }
        if window.bounds.contains(point) { return window }
        throw Failure("window_coordinate_out_of_bounds")
    }

    private func pointerTarget(at point: CGPoint, match: Match, rows: [[String: Any]]) throws -> WindowRow {
        try Self.pointerTarget(at: point, window: match.row, rows: rows) {
            let app = AXUIElementCreateApplication(match.row.pid)
            AXUIElementSetMessagingTimeout(app, 0.04)
            var hit: AXUIElement?
            _ = AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit)
            let scope = surfaces(match, near: hit)
            return scope.popups.compactMap(boundsOfElement)
        }
    }

    func input(_ id: String, _ action: WindowInput, element: Int? = nil,
               pageAction: (name: String, direction: ScrollDirection)? = nil) throws -> [String: Any] {
        let value = try bindings.current(id)
        let match = try revalidate(value)
        let row = match.row
        let app = AXUIElementCreateApplication(row.pid)
        AXUIElementSetMessagingTimeout(app, Self.hitTestTimeout)
        var firstKeyboardBatch = true

        func global(_ local: CGPoint) -> CGPoint {
            CGPoint(x: row.bounds.minX + local.x, y: row.bounds.minY + local.y)
        }
        var target = row
        if let start = action.startPoint {
            guard let rows = Self.onScreen() else { throw Failure("console_unavailable") }
            target = try pointerTarget(at: global(start), match: match, rows: rows)
        }
        // Keys go to the bound window. A pointer step can go to a covering window.
        if target.pid != row.pid, Covering.isProtected(target.pid) { throw Failure("app_blocked") }
        // A covering process that went away ends this action, not the binding.
        guard let identity = target.pid == row.pid ? match.identity : try? ProcessIdentity.read(target.pid) else {
            throw Failure("window_unavailable")
        }
        func verifyReceiver() throws {
            guard identity != match.identity else { return }
            do { try identity.verify() } catch { throw Failure("window_unavailable") }
        }
        func validateBatch(at point: CGPoint?, target: WindowRow, events: [CGEvent]) throws {
            try match.identity.verify()
            try verifyReceiver()
            try requireRecording()
            try live()
            guard let rows = Self.onScreen() else { throw Failure("console_unavailable") }
            try access.check(rows: rows)
            if let point {
                var count: UInt32 = 0
                guard CGGetDisplaysWithPoint(point, 0, nil, &count) == .success, count > 0 else {
                    throw Failure("window_coordinate_out_of_bounds")
                }
                let current = try pointerTarget(at: point, match: match, rows: rows)
                guard current.id == target.id, current.bounds == target.bounds, current.layer == target.layer else {
                    throw Failure("window_occluded")
                }
            }
            try WindowInput.verifyStack(rows, target: target, point: point, refreshRows: Self.onScreen,
                                        isWindowServer: WindowServerRows.isWindowServer,
                                        windowHit: { point in
                DispatchQueue.main.sync { DesktopAccess.windowHit(at: point) }
            })
            if point == nil {
                let focused = focusedRoot(app)
                let keyRoot = focused.flatMap { surfaces(match, near: $0).popups.contains($0) ? $0 : nil } ?? match.root
                try Self.verifyKeyboardTarget(keyRoot, focused: focused) {
                    guard firstKeyboardBatch, let focused, eligibleRoot(focused, pid: row.pid) != nil,
                          eligibleRoot(match.root, pid: row.pid) == target.bounds else { return nil }
                    try match.identity.verify()
                    try requireRecording()
                    try live()
                    // Switching a foreground sibling would move the user's keyboard focus.
                    guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != row.pid,
                          !match.app.isActive else { return nil }
                    firstKeyboardBatch = false
                    guard try whileCurrent({ AXUIElementSetAttributeValue(match.root, kAXMainAttribute as CFString, kCFBooleanTrue) })
                            == .success else { return nil }
                    let recovered = focusedRoot(app)
                    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == front.processIdentifier
                    else { return nil }
                    return recovered
                }
                firstKeyboardBatch = false
            }
            try match.identity.verify()
            try verifyReceiver()
            try requireRecording()
            if let point, let element, !events.isEmpty {
                var hit: AXUIElement?
                guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success else {
                    throw Failure("element_unavailable")
                }
                let scope = surfaces(match, near: hit)
                let node = try observedElement(element, in: value.context.refs, expires: value.context.expires,
                                               at: ProcessInfo.processInfo.systemUptime, belongs: scope.contains)
                guard boundsOfElement(node)?.contains(point) == true else { throw Failure("element_unavailable") }
                guard let surface = scope.scrollSurface(hit: hit, target: node),
                      target.id == row.id || (scope.popups.contains(surface) && boundsOfElement(surface) == target.bounds)
                else { throw Failure("window_occluded") }
                if let pageAction {
                    guard let hit, text(node, kAXRoleAttribute) == kAXScrollAreaRole,
                          Self.permits(pageAction.name, listed: value.context.listed[element] ?? [], current: nativeActions(node)),
                          try scope.scrollPath(hit).first(where: { try isScrollArea($0, direction: pageAction.direction) }) == node
                    else { throw Failure("action_unavailable") }
                }
            }
            try requireAllowed(match)
            if identity.pid != row.pid, Covering.isProtected(identity.pid) { throw Failure("app_blocked") }
        }
        try action.execute(window: target, locate: { local in
            let point = global(local)
            guard target.bounds.contains(point) else { throw Failure("window_coordinate_out_of_bounds") }
            return point
        }, lookupKey: { name, flags in
            DispatchQueue.main.sync { WindowInput.physicalKey(name, flags: flags) }
        }, send: { point, events in
            if let point {
                try validateBatch(at: point, target: target, events: events)
            } else {
                var retrying = false
                try validate(value) {
                    if retrying { target = try checkedMatch(value).row }
                    retrying = true
                    try validateBatch(at: nil, target: target, events: events)
                }
            }
            try live()
            try post(events, to: identity.pid)
        }, release: { event in
            // Drag cleanup runs before the input slot drains, even after admission closes.
            try releaseDrag(event, identity: identity)
        }, approach: { point in
            try bindings.pointer.approachAndWait(point, binding: id, window: target) { try live() }
        }, onPointer: { feedback in
            bindings.pointer.show(feedback, binding: id, window: target.id, pid: target.pid, bounds: target.bounds)
        })
        return ["binding": id, "dispatched": true]
    }

    private func scrollViewport(_ id: String, target: PageScroll.Target, direction: ScrollDirection) throws -> (CGPoint, CGSize) {
        let value = try bindings.current(id)
        let match = try revalidate(value)
        let window = match.row.bounds
        let app = AXUIElementCreateApplication(match.row.pid)
        AXUIElementSetMessagingTimeout(app, Self.hitTestTimeout)
        let (anchor, size) = try WindowSurfaces<AXUIElement>.scrollTarget(target, windowFrame: window, element: { ref in
            let scope = surfaces(match)
            let node = try observedElement(ref, in: value.context.refs, expires: value.context.expires,
                                           at: ProcessInfo.processInfo.systemUptime, belongs: scope.contains)
            return (scope, node)
        }, hitAt: { anchor in
            var hit: AXUIElement?
            let status = AXUIElementCopyElementAtPosition(app, Float(anchor.x), Float(anchor.y), &hit)
            return (status, hit)
        }, surfaceAt: { anchor, hit in
            guard let rows = Self.onScreen() else { throw Failure("console_unavailable") }
            let scope = surfaces(match, near: hit)
            let physical = try Self.pointerTarget(at: anchor, window: match.row, rows: rows) { scope.popups.compactMap(boundsOfElement) }
            return (scope, physical.bounds)
        }, bounds: boundsOfElement, scrollable: { try isScrollArea($0, direction: direction) })
        return (CGPoint(x: anchor.x - window.minX, y: anchor.y - window.minY), size)
    }

    private func batch(_ id: String, steps: [ActionStep], observe options: Request.ObserveOptions?) throws -> ([String: Any], Wire.Image?) {
        _ = try resume(id)
        try ActionStep.run(steps) { step in
            try live()
            switch step {
            case .element(let ref, let action, let value, let native):
                _ = try act(id, element: ref, action: action, input: value, native: native)
            case .input(let action): _ = try input(id, action)
            case .scroll(let scroll):
                try scroll.run(resolve: { try scrollViewport(id, target: $0, direction: scroll.direction) }, send: { action in
                    if case .element(let index) = scroll.target { _ = try input(id, action, element: index) }
                    else { _ = try input(id, action) }
                })
            }
        }
        var result: [String: Any] = ["binding": id, "dispatched": true, "completedSteps": steps.count]
        guard let options else { return (result, nil) }
        do {
            let value = try bindings.current(id)
            let settled = try waitForWindow(beforeObservationBy: requestDeadline, screenshot: options.screenshot,
                                            now: { ProcessInfo.processInfo.systemUptime }, sleep: Thread.sleep(forTimeInterval:)) { deadline -> Data? in
                try live()
                let config = SCStreamConfiguration()
                Self.includeChildren(config)
                config.width = 48
                config.height = 32
                config.showsCursor = false
                config.ignoreShadowsSingleWindow = true
                let image: CGImage
                do {
                    image = try captureCall(check: { try live() }, until: deadline) {
                        SCScreenshotManager.captureImage(contentFilter: value.context.filter, configuration: config, completionHandler: $0)
                    }
                } catch let failure as Failure where failure.code == "capture_failed" { return nil }
                try live()
                return image.dataProvider?.data as Data?
            }
            try live()
            let (observation, image) = try observe(id, element: options.element, screenshot: options.screenshot)
            result.merge(observation) { _, observed in observed }
            result["settled"] = settled
            return (result, image)
        } catch var failure as Failure {
            failure.completedSteps = steps.count
            throw failure
        }
    }

    private func captureFilter(for previous: Match, check: () throws -> Void) throws -> SCContentFilter {
        try check()
        let content: SCShareableContent = try captureCall(check: check) {
            SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true, completionHandler: $0)
        }
        let match = try sameWindow(previous)
        try requireAllowed(match)
        let windows = content.windows.filter {
            $0.windowID == match.row.id && $0.owningApplication?.processID == match.identity.pid &&
                $0.isOnScreen && $0.frame == match.row.bounds
        }
        guard windows.count == 1, let window = windows.first else { throw Failure("window_unavailable") }
        try checkCaptureAccess(match)
        return SCContentFilter(desktopIndependentWindow: window)
    }

    static func includeChildren(_ config: SCStreamConfiguration) {
        if #available(macOS 14.2, *) { config.includeChildWindows = true }
    }

    /// With `area`, the image shows those windows as the person sees them, cropped to the bound
    /// window's current frame `window`, when it lies within one display. Otherwise it shows the bound window alone.
    private func capture(_ value: Binding, area: [CGWindowID] = [], window: WindowRow? = nil) throws -> Wire.Image {
        try requireRecording()
        var filter = try captureFilter(for: value.context.match) { try live() }
        var source: CGRect?
        if !area.isEmpty {
            let content: SCShareableContent = try captureCall(check: { try live() }) {
                SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true, completionHandler: $0)
            }
            let bound = window ?? value.context.match.row, bounds = bound.bounds
            if let display = content.displays.first(where: { $0.frame.contains(bounds) }) {
                let windows = content.windows.filter { area.contains($0.windowID) }
                guard windows.contains(where: { $0.windowID == bound.id }) else { throw Failure("window_unavailable") }
                filter = SCContentFilter(display: display, including: windows)
                source = bounds.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
            }
        }
        try live()
        let config = SCStreamConfiguration()
        let rect = source ?? filter.contentRect
        guard validBounds(rect) else { throw Failure("capture_limit") }
        let edge = Double(Wire.dimensionLimit)
        let scale = min(Double(filter.pointPixelScale), edge / rect.width, edge / rect.height)
        guard scale.isFinite, scale > 0 else { throw Failure("capture_limit") }
        config.width = max(1, Int((rect.width * scale).rounded(.down)))
        config.height = max(1, Int((rect.height * scale).rounded(.down)))
        try Wire.Image.checkSize(config.width, config.height)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        Self.includeChildren(config)
        if let source { config.sourceRect = source }
        try requireRecording()
        let image: CGImage = try captureCall(check: { try live() }) {
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config, completionHandler: $0)
        }
        try live()
        try requireRecording()
        try Wire.Image.checkSize(image.width, image.height)
        let png = NSMutableData()
        guard let writer = CGImageDestinationCreateWithData(png as CFMutableData, UTType.png.identifier as CFString, 1, nil)
        else { throw Failure("capture_failed") }
        CGImageDestinationAddImage(writer, image, nil)
        guard CGImageDestinationFinalize(writer) else { throw Failure("capture_failed") }
        return try Wire.Image(png: png as Data, width: image.width, height: image.height)
    }

    func captureCall<T>(check: () throws -> Void, until limit: TimeInterval = .infinity,
                        _ start: (@escaping @Sendable (T?, Error?) -> Void) -> Void) throws -> T {
        let result = CaptureResult<T>()
        try check()
        // Hold the execution gate through the ScreenCaptureKit submission, then wait with it released.
        try whileCurrent {
            try checkDeadline()
            start { value, _ in result.complete(value) }
        }
        let deadline = min(requestDeadline, limit, ProcessInfo.processInfo.systemUptime + 3)
        while result.ready.wait(timeout: .now() + min(0.05, max(0, deadline - ProcessInfo.processInfo.systemUptime))) == .timedOut {
            try check()
            try checkDeadline()
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw Failure("capture_failed") }
        }
        guard let value = result.value else { throw Failure("capture_failed") }
        return value
    }
}

private final class CaptureResult<T>: @unchecked Sendable {
    let ready = DispatchSemaphore(value: 0)
    private(set) var value: T?

    func complete(_ value: T?) {
        self.value = value
        ready.signal()
    }
}
