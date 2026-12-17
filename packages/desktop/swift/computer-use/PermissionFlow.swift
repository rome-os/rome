import AppKit
import ApplicationServices
import Darwin
import Foundation

private let setupRequestNotification = Notification.Name("com.rome.computer-use.permission-setup")

@MainActor
func runPermissionSetup(_ request: PermissionSetupRequest) throws {
    let lock = open(NSTemporaryDirectory() + "rome-computer-use-permission-setup.lock",
                    O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, S_IRUSR | S_IWUSR)
    guard lock >= 0 else { throw Failure("permission_setup_unavailable") }
    defer { close(lock) }
    var entry = stat()
    guard fstat(lock, &entry) == 0, entry.st_uid == getuid(), entry.st_nlink == 1,
          entry.st_mode & S_IFMT == S_IFREG, entry.st_mode & 0o077 == 0 else {
        throw Failure("permission_setup_unavailable")
    }
    let notifications = DistributedNotificationCenter.default()
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
        if errno == EWOULDBLOCK {
            notifications.postNotificationName(setupRequestNotification, object: bundleIdentifier,
                                               userInfo: ["pane": request.step?.rawValue ?? "all"],
                                               deliverImmediately: true)
            try? FileHandle.standardOutput.write(contentsOf: Data("ready\n".utf8))
            return
        }
        throw Failure("permission_setup_unavailable")
    }

    let app = NSApplication.shared
    try requireAccessoryPolicy(current: app.activationPolicy, set: app.setActivationPolicy)
    let flow = PermissionFlow(request, app: app,
                              initialGrants: PermissionFlow.grants(trusted: AXIsProcessTrusted(), probedScreenGrant: nil),
                              alertsVisible: PermissionFlow.permissionAlertsVisible())
    let observer = notifications.addObserver(forName: setupRequestNotification, object: bundleIdentifier, queue: .main) {
        [weak flow] notification in
        guard let pane = notification.userInfo?["pane"] as? String, pane.count <= 16 else { return }
        let step = PermissionStep(rawValue: pane)
        guard step != nil || pane == "all" else { return }
        MainActor.assumeIsolated { flow?.focus(step) }
    }
    defer { notifications.removeObserver(observer) }
    try? FileHandle.standardOutput.write(contentsOf: Data("ready\n".utf8))
    flow.show(request.step)
    withExtendedLifetime(flow) { app.run() }
}

/// Asks a new helper process for the grants. It runs as a child, so macOS checks the Rome Mac app,
/// and as a new process it sees Screen Recording granted after this one started.
enum ScreenRecordingProbe {
    static func read() -> PermissionGrants? {
        guard let executable = try? ProcessIdentity.read(getpid()).executable else { return nil }
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = ["--check-permissions"]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        do { try process.run() } catch { return nil }
        if exited.wait(timeout: .now() + 2.5) == .timedOut, process.isRunning {
            process.terminate()
            process.waitUntilExit()
            return nil
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        return try? JSONDecoder().decode(PermissionGrants.self, from: data)
    }
}

enum ScreenCapturePrewarm {
    /// Runs in a child, so the guide never waits on the alert. The child exits on its own.
    static func start() {
        guard let executable = try? ProcessIdentity.read(getpid()).executable else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = ["--prewarm-screen-capture"]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }
}

private final class PermissionPanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

private final class PermissionHeaderIcon: NSImageView {
    override var mouseDownCanMoveWindow: Bool { true }
}

final class PermissionDragCard: NSBox, NSDraggingSource {
    private let icon: NSImage

    init(icon: NSImage, locale: HelperLocale) {
        self.icon = icon
        super.init(frame: .zero)
        boxType = .custom
        cornerRadius = 12
        borderWidth = 1
        borderColor = .separatorColor
        fillColor = .controlBackgroundColor.withAlphaComponent(0.65)
        contentViewMargins = NSSize(width: 12, height: 10)

        let image = NSImageView(image: icon)
        image.imageScaling = .scaleProportionallyDown
        image.widthAnchor.constraint(equalToConstant: 40).isActive = true
        image.heightAnchor.constraint(equalToConstant: 40).isActive = true
        let name = NSTextField(labelWithString: "Rome")
        name.font = .systemFont(ofSize: 13, weight: .semibold)
        let hint = NSTextField(labelWithString: locale[.setupDragHint])
        hint.textColor = .secondaryLabelColor
        hint.font = .systemFont(ofSize: 11)
        let label = NSStackView(views: [name, hint])
        label.orientation = .vertical
        label.alignment = .leading
        label.spacing = 2
        let row = NSStackView(views: [image, label])
        row.alignment = .centerY
        row.spacing = 10
        contentView = row
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(name.stringValue)
        setAccessibilityHelp(hint.stringValue)
    }

    required init?(coder: NSCoder) { nil }

    override func hitTest(_ point: NSPoint) -> NSView? {
        super.hitTest(point) == nil ? nil : self
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override var mouseDownCanMoveWindow: Bool { false }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .openHand)
    }

    override func mouseDown(with event: NSEvent) {}

    override func mouseDragged(with event: NSEvent) {
        let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
        let point = convert(event.locationInWindow, from: nil)
        item.setDraggingFrame(NSRect(x: point.x - 20, y: point.y - 20, width: 40, height: 40), contents: icon)
        beginDraggingSession(with: [item], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext)
        -> NSDragOperation {
        .copy
    }

    func draggingSession(_ session: NSDraggingSession, willBeginAt screenPoint: NSPoint) {
        window?.ignoresMouseEvents = true
    }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        window?.ignoresMouseEvents = false
    }
}

@MainActor
final class PermissionFlow: NSObject {
    private let locale: HelperLocale
    private let installation: FileIdentity?
    private let terminate: @MainActor () -> Void
    private let appIcon: NSImage
    private let panel: PermissionPanel
    private let card: PermissionDragCard
    private let stack = NSStackView()
    private let heading = NSTextField(labelWithString: "")
    private let instructions = NSTextField(wrappingLabelWithString: "")
    private let settings = NSButton()
    private let finder = NSButton()
    private let done = NSButton()
    private var stepButtons: [NSButton] = []
    private var badges: [(NSBox, NSTextField)] = []
    private var state: PermissionSetupState
    private var pollTimer: Timer?
    private var dockTimer: Timer?
    private var dockInterval: TimeInterval = 0
    private var dockState: PermissionPanelDockState = .unpositioned
    private var lastSettingsFrame: CGRect?
    private var settingsWindow: (id: CGWindowID, pid: pid_t)?
    private var fastDockUntil: TimeInterval = 0
    private var nextProbe: TimeInterval = 0
    private var probing = false
    private var probedScreenGrant: Bool?
    private var closing = false
    private static let width: CGFloat = 424
    private static let inset: CGFloat = 20
    private static let activeDockInterval: TimeInterval = 0.04
    private static let frontDockInterval: TimeInterval = 0.12
    private static let idleDockInterval: TimeInterval = 0.25
    private static let pendingScreenProbeInterval: TimeInterval = 2.5
    private static let grantedScreenProbeInterval: TimeInterval = 5.0

    init(_ request: PermissionSetupRequest, app: NSApplication,
         initialGrants: Set<PermissionStep>, alertsVisible: @autoclosure () -> Bool?,
         terminate: @escaping @MainActor () -> Void = { NSApp.terminate(nil) }) {
        locale = request.locale
        installation = request.installation
        self.terminate = terminate
        appIcon = app.applicationIconImage
        card = PermissionDragCard(icon: appIcon, locale: request.locale)
        panel = PermissionPanel(contentRect: NSRect(x: 0, y: 0, width: Self.width, height: 300),
                                styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel],
                                backing: .buffered, defer: false)
        state = PermissionSetupState(step: request.step, granted: initialGrants, alertsVisible: alertsVisible())
        if initialGrants.contains(.screenRecording) {
            nextProbe = ProcessInfo.processInfo.systemUptime + Self.grantedScreenProbeInterval
        }
        super.init()
        configurePanel()
    }

    func show(_ requested: PermissionStep?) {
        focus(requested)
        let pollTimer = Timer(timeInterval: 0.75, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        pollTimer.tolerance = 0.15
        self.pollTimer = pollTimer
        RunLoop.main.add(pollTimer, forMode: .common)
        scheduleDock(interval: Self.activeDockInterval)
    }

    func focus(_ requested: PermissionStep?) {
        guard !closing else { return }
        state.enter(requested ?? PermissionStep.allCases.first { !state.granted.contains($0) })
        fastDockUntil = ProcessInfo.processInfo.systemUptime + 1.0
        render()
        panel.orderFrontRegardless()
        if let step = state.step ?? requested { NSWorkspace.shared.open(step.settingsURL) }
        poll()
        if dockTimer != nil { scheduleDock(interval: Self.activeDockInterval) }
    }

    private func configurePanel() {
        panel.title = locale[.setupTitle]
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.standardWindowButton(.closeButton)?.isHidden = true
        panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
        panel.standardWindowButton(.zoomButton)?.isHidden = true
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]

        let effect = NSVisualEffectView()
        effect.material = .popover
        effect.blendingMode = .behindWindow
        effect.state = .active
        panel.contentView = effect

        let headerIcon = PermissionHeaderIcon(image: appIcon)
        headerIcon.imageScaling = .scaleProportionallyDown
        headerIcon.widthAnchor.constraint(equalToConstant: 32).isActive = true
        headerIcon.heightAnchor.constraint(equalToConstant: 32).isActive = true
        heading.font = .systemFont(ofSize: 17, weight: .semibold)
        let brand = NSTextField(labelWithString: "Rome")
        brand.font = .systemFont(ofSize: 11, weight: .medium)
        brand.textColor = .secondaryLabelColor
        let titleStack = NSStackView(views: [heading, brand])
        titleStack.orientation = .vertical
        titleStack.alignment = .leading
        titleStack.spacing = 1
        let header = NSStackView(views: [headerIcon, titleStack])
        header.alignment = .centerY
        header.spacing = 10

        instructions.font = .systemFont(ofSize: 13)
        instructions.textColor = .secondaryLabelColor
        instructions.isSelectable = false
        instructions.preferredMaxLayoutWidth = Self.width - Self.inset * 2
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.distribution = .fill
        stack.spacing = 12
        stack.addArrangedSubview(header)

        let steps = NSStackView()
        steps.orientation = .vertical
        steps.alignment = .leading
        steps.distribution = .fill
        steps.spacing = 5
        for (index, step) in PermissionStep.allCases.enumerated() {
            let button = NSButton(title: "\(index + 1). \(locale[step.title])", target: self,
                                  action: #selector(selectStep(_:)))
            button.tag = index
            button.setButtonType(.pushOnPushOff)
            button.bezelStyle = .recessed
            stepButtons.append(button)

            let badge = NSTextField(labelWithString: "")
            badge.font = .systemFont(ofSize: 11, weight: .medium)
            badge.alignment = .center
            badge.stringValue = "✓ \(locale[.setupGranted])"
            let grantedWidth = badge.intrinsicContentSize.width
            badge.stringValue = locale[.setupPending]
            let pendingSize = badge.intrinsicContentSize
            let pill = NSBox()
            pill.boxType = .custom
            pill.cornerRadius = 8
            pill.borderWidth = 0
            pill.contentViewMargins = NSSize(width: 7, height: 3)
            pill.contentView = badge
            pill.widthAnchor.constraint(equalToConstant: ceil(max(grantedWidth, pendingSize.width)) + 14).isActive = true
            pill.heightAnchor.constraint(equalToConstant: ceil(pendingSize.height) + 6).isActive = true
            badges.append((pill, badge))
            let row = controlRow([button, NSView(), pill])
            steps.addArrangedSubview(row)
            fillWidth(row)
        }
        stack.addArrangedSubview(steps)
        let separator = NSBox()
        separator.boxType = .separator
        separator.heightAnchor.constraint(equalToConstant: 1).isActive = true
        stack.addArrangedSubview(separator)
        stack.addArrangedSubview(instructions)
        stack.addArrangedSubview(card)
        card.heightAnchor.constraint(equalToConstant: 62).isActive = true

        settings.title = locale[.setupOpenSettings]
        settings.target = self
        settings.action = #selector(openSettings)
        finder.title = locale[.setupShowInFinder]
        finder.target = self
        finder.action = #selector(showInFinder)
        done.target = self
        done.action = #selector(close)
        done.keyEquivalent = "\u{1b}"
        done.keyEquivalentModifierMask = []
        for button in [settings, finder, done] { button.bezelStyle = .rounded }
        let controls = controlRow([settings, finder, NSView(), done])
        stack.addArrangedSubview(controls)
        for view in [separator, instructions, card, controls] { fillWidth(view) }

        effect.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: Self.inset),
            stack.topAnchor.constraint(equalTo: effect.topAnchor, constant: Self.inset),
            stack.widthAnchor.constraint(equalToConstant: Self.width - Self.inset * 2),
        ])
        panel.recalculateKeyViewLoop()
    }

    private func controlRow(_ views: [NSView]) -> NSStackView {
        let row = NSStackView(views: views)
        row.distribution = .fill
        row.alignment = .centerY
        row.spacing = 6
        return row
    }

    private func fillWidth(_ view: NSView) {
        view.widthAnchor.constraint(equalToConstant: Self.width - 2 * Self.inset).isActive = true
    }

    private func render() {
        _ = updatePlacement(contentSize: renderContents())
        panel.invalidateShadow()
    }

    private func renderContents() -> NSSize {
        let complete = state.step == nil
        var title = HelperLocale.Text.setupTitle
        let detail: HelperLocale.Text
        if state.showsAlertHint {
            title = .setupCloseAlerts
            detail = .setupCloseAlertsDetail
        } else if complete {
            title = .setupComplete
            detail = .setupCompleteDetail
        } else if state.step.map(state.granted.contains) == true {
            detail = .setupGrantedDetail
        } else if state.step == .screenRecording {
            detail = .setupScreenInstructions
        } else {
            detail = .setupInstructions
        }
        heading.stringValue = locale[title]
        instructions.stringValue = locale[detail]
        card.isHidden = complete || state.step.map(state.granted.contains) == true
        settings.isHidden = complete
        finder.isHidden = complete
        done.title = locale[complete ? .setupDone : .setupClose]
        for (index, step) in PermissionStep.allCases.enumerated() {
            let granted = state.granted.contains(step)
            let (pill, badge) = badges[index]
            badge.stringValue = granted ? "✓ \(locale[.setupGranted])" : locale[.setupPending]
            badge.textColor = granted ? .labelColor : .secondaryLabelColor
            pill.fillColor =
                (granted ? NSColor.systemGreen : .labelColor).withAlphaComponent(granted ? 0.16 : 0.07)
            stepButtons[index].state = step == state.step ? .on : .off
            stepButtons[index].isEnabled = !complete
        }
        panel.contentView?.layoutSubtreeIfNeeded()
        return NSSize(width: Self.width, height: ceil(stack.fittingSize.height) + 2 * Self.inset)
    }

    #if SELF_TEST_BUILD
    func renderForSelfTest() -> (done: NSButton, title: String, detail: String) {
        _ = renderContents()
        return (done, heading.stringValue, instructions.stringValue)
    }
    #endif

    private func requestSystemPermissionIfNeeded(trusted: Bool) {
        if state.takeAccessibilityTrustPrompt(trusted: trusted, macOS: ProcessInfo.processInfo.operatingSystemVersion),
           AccessibilityPrompt.trust.claim(for: installation) {
            let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
        }
        let needsPostEvent = trusted && !state.granted.contains(.accessibility)
        let prompt = state.takePrompt { step in
            switch step {
            case .accessibility: needsPostEvent
            case .screenRecording: !CGPreflightScreenCaptureAccess()
            }
        }
        switch prompt {
        case .accessibility:
            if AccessibilityPrompt.postEvent.claim(for: installation) { _ = CGRequestPostEventAccess() }
        case .screenRecording:
            _ = CGRequestScreenCaptureAccess()
        case nil: break
        }
    }

    @objc private func selectStep(_ sender: NSButton) {
        focus(PermissionStep.allCases[sender.tag])
    }

    @objc private func openSettings() {
        if let step = state.step { NSWorkspace.shared.open(step.settingsURL) }
    }

    @objc private func showInFinder() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    @objc private func close() {
        closing = true
        pollTimer?.invalidate()
        dockTimer?.invalidate()
        panel.orderOut(nil)
        if !probing { terminate() }
    }

    fileprivate static func grants(trusted: Bool, probedScreenGrant: Bool?) -> Set<PermissionStep> {
        var grants: Set<PermissionStep> = []
        if PermissionChecks.accessibilityGranted(trusted: trusted) { grants.insert(.accessibility) }
        if probedScreenGrant ?? CGPreflightScreenCaptureAccess() { grants.insert(.screenRecording) }
        return grants
    }

    fileprivate static func permissionAlertsVisible() -> Bool? {
        Windows.onScreen().map { rows in
            hasMacOSPermissionAlerts(in: rows) { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
        }
    }

    private func poll() {
        let previous = state
        let trusted = AXIsProcessTrusted()
        let grants = Self.grants(trusted: trusted, probedScreenGrant: probedScreenGrant)
        state.update(grants, alertsVisible: Self.permissionAlertsVisible())
        if state != previous { render() }
        if state.step != previous.step { openSettings() }
        requestSystemPermissionIfNeeded(trusted: trusted)
        let now = ProcessInfo.processInfo.systemUptime
        let screenGranted = grants.contains(.screenRecording)
        if state.takeCapturePrewarm(screenRecording: screenGranted) { ScreenCapturePrewarm.start() }
        let shouldProbe = (screenGranted && lastSettingsFrame != nil)
            || (!screenGranted && (state.step == .screenRecording || grants.contains(.accessibility)))
        guard shouldProbe, !probing, now >= nextProbe else { return }
        probing = true
        nextProbe = now + (screenGranted ? Self.grantedScreenProbeInterval : Self.pendingScreenProbeInterval)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let granted = ScreenRecordingProbe.read()?.screenRecording
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.probing = false
                if self.closing {
                    self.terminate()
                    return
                }
                if let granted { self.probedScreenGrant = granted }
                self.poll()
            }
        }
    }

    private func scheduleDock(interval: TimeInterval) {
        guard !closing, interval != dockInterval else { return }
        dockTimer?.invalidate()
        dockInterval = interval
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.trackDock() }
        }
        timer.tolerance = interval <= Self.activeDockInterval ? 0 : interval * 0.2
        dockTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func trackDock() {
        let now = ProcessInfo.processInfo.systemUptime
        if updatePlacement() { fastDockUntil = now + 0.6 }
        let desired: TimeInterval
        if NSEvent.pressedMouseButtons != 0 || now < fastDockUntil {
            desired = Self.activeDockInterval
        } else if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.systempreferences" {
            desired = Self.frontDockInterval
        } else {
            desired = Self.idleDockInterval
        }
        scheduleDock(interval: desired)
    }

    private func updatePlacement(contentSize: CGSize? = nil) -> Bool {
        let frame = panel.frame
        let size = contentSize.map { panel.frameRect(forContentRect: CGRect(origin: .zero, size: $0)).size }
            ?? frame.size
        guard !panel.ignoresMouseEvents, let primary = NSScreen.screens.first else {
            guard size != frame.size else { return false }
            let resized = resizeFloatingPermissionPanel(frame: frame, size: size,
                                                       visible: (panel.screen ?? NSScreen.main)?.visibleFrame)
            panel.setFrame(resized, display: true)
            return false
        }
        let settings = settingsFrame(primaryTop: primary.frame.maxY)
        let changed = settings != lastSettingsFrame
        lastSettingsFrame = settings
        let screen = settings.flatMap { frame in
            NSScreen.screens.max { lhs, rhs in
                func area(_ screen: NSScreen) -> CGFloat {
                    let overlap = screen.frame.intersection(frame)
                    return overlap.isNull ? 0 : overlap.width * overlap.height
                }
                return area(lhs) < area(rhs)
            }
        } ?? (dockState == .unpositioned ? nil : panel.screen) ?? NSScreen.main ?? primary
        let update = dockState.update(settings: settings, frame: frame, size: size, visible: screen.visibleFrame)
        dockState = update.state
        if panel.isMovable != update.isMovable { panel.isMovable = update.isMovable }
        if panel.isMovableByWindowBackground != update.isMovableByWindowBackground {
            panel.isMovableByWindowBackground = update.isMovableByWindowBackground
        }
        if let nextFrame = update.frame, nextFrame != frame {
            if nextFrame.size == frame.size {
                panel.setFrameOrigin(nextFrame.origin)
            } else {
                panel.setFrame(nextFrame, display: true)
            }
            return true
        }
        return changed
    }

    private static func extractSettingsFrame(from row: [String: Any], primaryTop: CGFloat) -> CGRect? {
        guard row[kCGWindowLayer as String] as? Int == 0,
              let bounds = row[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              frame.width > 200, frame.height > 200 else { return nil }
        return CGRect(x: frame.minX, y: primaryTop - frame.maxY, width: frame.width, height: frame.height)
    }

    private func settingsFrame(primaryTop: CGFloat) -> CGRect? {
        if let cached = settingsWindow,
           let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], cached.id) as? [[String: Any]],
           let row = rows.first,
           row[kCGWindowOwnerPID as String] as? pid_t == cached.pid,
           row[kCGWindowIsOnscreen as String] as? Bool == true,
           let frame = Self.extractSettingsFrame(from: row, primaryTop: primaryTop) {
            return frame
        }
        settingsWindow = nil
        let pids = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences")
            .map(\.processIdentifier)
        guard !pids.isEmpty,
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                    kCGNullWindowID) as? [[String: Any]] else { return nil }
        for row in rows {
            guard let pid = row[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid),
                  let frame = Self.extractSettingsFrame(from: row, primaryTop: primaryTop) else { continue }
            if let wid = row[kCGWindowNumber as String] as? CGWindowID {
                settingsWindow = (wid, pid)
            }
            return frame
        }
        return nil
    }
}
