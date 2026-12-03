import AppKit
import CoreGraphics
import Foundation

protocol PointerOverlayControlling: AnyObject, Sendable {
    // Returns the arrival in system uptime, or nil when the overlay cannot approach now.
    func approach(_ point: CGPoint, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect) -> TimeInterval?
    func finishApproach(binding: String)
    func show(_ feedback: WindowInput.PointerFeedback, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect)
    func hide(binding: String)
    func hideAll()
}

extension PointerOverlayControlling {
    // Blocks the calling window worker until the cursor arrives. Calling it on the main thread would stall the overlay.
    func approachAndWait(_ point: CGPoint, binding: String, window: WindowRow, until limit: TimeInterval = .infinity,
                         live: () throws -> Void) throws {
        guard let arrival = approach(point, binding: binding, window: window.id, pid: window.pid, bounds: window.bounds)
        else { return }
        try waitForPointerArrival(arrival, until: limit, live: live)
        finishApproach(binding: binding)
    }
}

func waitForPointerArrival(_ arrival: TimeInterval, until limit: TimeInterval = .infinity, live: () throws -> Void,
                           now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                           sleep: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) throws {
    let start = now()
    let deadline = min(arrival, start + 0.5, limit)
    var current = start
    while current < deadline {
        sleep(min(deadline - current, 0.016))
        if now() >= deadline { return }
        try live()
        current = now()
    }
}

private final class PointerPanel: NSPanel {
    let pointerView: PointerView
    private(set) var windowID: CGWindowID?

    init(showsCursor: Bool) {
        let frame = CGRect(origin: .zero, size: showsCursor ? PointerView.cursorSize : PointerView.effectSize)
        pointerView = PointerView(frame: frame, showsCursor: showsCursor)
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        contentView = pointerView
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        level = .normal
        collectionBehavior = [.ignoresCycle, .stationary, .fullScreenAuxiliary]
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    // The hotspot can be on the screen edge even when the arrow extends offscreen.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    func place(at point: CGPoint, height: CGFloat, ordering: NSWindow.OrderingMode, relativeTo neighbor: CGWindowID) {
        let origin = PointerMotion.windowOrigin(for: point, mainDisplayHeight: height,
                                                size: frame.size, hotspot: PointerView.hotspot)
        if frame.origin != origin { setFrameOrigin(origin) }
        guard windowID == nil else { return }
        guard let id = CGWindowID(exactly: windowNumber), id != 0 else { return }
        windowID = id
        order(ordering, relativeTo: Int(neighbor))
    }

    func dismiss() {
        orderOut(nil)
        close()
    }
}

final class PointerView: NSView {
    static let cursorSize = CGSize(width: 80, height: 80)
    static let effectSize = CGSize(width: 72, height: 72)
    static let hotspot = CGPoint(x: 34, y: 34)
    static let arrow: NSBezierPath = {
        let arrow = NSBezierPath()
        arrow.move(to: NSPoint(x: 4.8, y: 1.2))
        arrow.curve(to: NSPoint(x: 1.0, y: 4.6), controlPoint1: NSPoint(x: 2.0, y: -0.1), controlPoint2: NSPoint(x: 0.3, y: 1.4))
        arrow.line(to: NSPoint(x: 2.7, y: 12.1))
        arrow.curve(to: NSPoint(x: 7.1, y: 13.0), controlPoint1: NSPoint(x: 3.4, y: 15.3), controlPoint2: NSPoint(x: 5.6, y: 15.6))
        arrow.line(to: NSPoint(x: 8.4, y: 10.8))
        arrow.curve(to: NSPoint(x: 10.2, y: 9.2), controlPoint1: NSPoint(x: 8.9, y: 9.9), controlPoint2: NSPoint(x: 9.3, y: 9.5))
        arrow.line(to: NSPoint(x: 12.7, y: 8.3))
        arrow.curve(to: NSPoint(x: 13.0, y: 4.8), controlPoint1: NSPoint(x: 15.3, y: 7.4), controlPoint2: NSPoint(x: 15.5, y: 5.9))
        arrow.close()
        // Anchor the middle of the rounded tip to the hotspot in the flipped view.
        arrow.transform(using: AffineTransform(translationByX: -1.5875, byY: -1.2125))
        arrow.lineWidth = 1.4
        arrow.lineJoinStyle = .round
        return arrow
    }()
    static let arrowShadow: NSShadow = {
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.30)
        shadow.shadowBlurRadius = 5.5
        shadow.shadowOffset = NSSize(width: 0, height: -3.5)
        return shadow
    }()
    private static let arrowGradient = NSGradient(colors: [
        NSColor(calibratedRed: 0.55, green: 0.57, blue: 0.64, alpha: 1),
        NSColor(calibratedRed: 0.32, green: 0.33, blue: 0.38, alpha: 1),
    ])

    let showsCursor: Bool
    var cue: PointerAnimation.Cue? {
        didSet { if cue != oldValue { needsDisplay = true } }
    }
    var reduceMotion = false {
        didSet { if reduceMotion != oldValue { needsDisplay = true } }
    }
    override var isFlipped: Bool { true }

    init(frame: NSRect, showsCursor: Bool) {
        self.showsCursor = showsCursor
        super.init(frame: frame)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.clear(dirtyRect)
        context.saveGState()
        defer { context.restoreGState() }
        context.translateBy(x: Self.hotspot.x, y: Self.hotspot.y)
        context.setLineJoin(.round)
        context.setLineCap(.round)
        context.setLineWidth(2)

        let progress = cue?.progress ?? 0
        switch cue?.kind {
        case .press(let button, let count):
            context.setStrokeColor(NSColor.systemBlue.withAlphaComponent(0.85 * (1 - progress)).cgColor)
            let offset: CGFloat = button == .left ? -3 : button == .right ? 3 : 0
            for index in 0..<count {
                let radius = 7 + CGFloat(index * 4) + (reduceMotion ? 0 : 12 * progress)
                context.strokeEllipse(in: CGRect(x: offset - radius, y: -radius, width: 2 * radius, height: 2 * radius))
            }
        case .scroll(let direction):
            context.saveGState()
            context.rotate(by: atan2(direction.dy, direction.dx))
            context.setStrokeColor(NSColor.systemBlue.withAlphaComponent(0.85 * (1 - progress)).cgColor)
            let tip = 26 + (reduceMotion ? 0 : 5 * progress)
            context.move(to: CGPoint(x: tip - 9, y: 0))
            context.addLine(to: CGPoint(x: tip, y: 0))
            context.move(to: CGPoint(x: tip - 4, y: -4))
            context.addLine(to: CGPoint(x: tip, y: 0))
            context.addLine(to: CGPoint(x: tip - 4, y: 4))
            context.strokePath()
            context.restoreGState()
        case nil:
            break
        }

        guard showsCursor else { return }
        NSGraphicsContext.saveGraphicsState()
        Self.arrowShadow.set()
        NSColor(calibratedWhite: 0.42, alpha: 1).setFill()
        Self.arrow.fill()
        NSGraphicsContext.restoreGraphicsState()
        Self.arrowGradient?.draw(in: Self.arrow, angle: 75)
        NSColor(calibratedWhite: 0.98, alpha: 1).setStroke()
        Self.arrow.stroke()
    }
}

final class VirtualPointer: PointerOverlayControlling {
    struct Target: Equatable {
        let window: CGWindowID
        let pid: pid_t

        func isVisible(in rows: [[String: Any]]) -> Bool {
            rows.contains {
                ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == window &&
                    ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
            }
        }
    }

    @MainActor
    private final class Overlay {
        let target: Target
        let cursor: PointerPanel
        private var click: PointerPanel?
        private var scroll: PointerPanel?
        var animation: PointerAnimation
        var panels: [PointerPanel] { [cursor, click, scroll].compactMap { $0 } }

        init(target: Target, point: CGPoint, now: TimeInterval, bounds: CGRect, seed: UInt64) {
            self.target = target
            animation = PointerAnimation(point: point, now: now, bounds: bounds, seed: seed)
            cursor = PointerPanel(showsCursor: true)
        }

        func update(at now: TimeInterval, mainDisplayHeight: CGFloat, reduceMotion: Bool) -> Bool {
            animation.advance(to: now, reduceMotion: reduceMotion)
            if animation.shouldDismiss(at: now) { return false }
            cursor.pointerView.reduceMotion = reduceMotion
            cursor.pointerView.cue = animation.pressed.map { .init(kind: .press($0, 1), progress: 0) }
            cursor.alphaValue = animation.idleOpacity(at: now, reduceMotion: reduceMotion)
            cursor.place(at: animation.position(at: now), height: mainDisplayHeight, ordering: .above,
                         relativeTo: target.window)

            // Separate panels keep pulse bounds local even when the cursor is on another display.
            func updatePulse(_ pulse: PointerAnimation.Pulse?, panel: PointerPanel?) -> PointerPanel? {
                guard let cursorID = cursor.windowID, let pulse, let cue = pulse.visibleCue(at: now) else {
                    panel?.dismiss()
                    return nil
                }
                let panel = panel ?? PointerPanel(showsCursor: false)
                panel.pointerView.reduceMotion = reduceMotion
                panel.pointerView.cue = cue
                panel.place(at: pulse.point, height: mainDisplayHeight, ordering: .below, relativeTo: cursorID)
                return panel
            }
            click = updatePulse(animation.click, panel: click)
            scroll = updatePulse(animation.scroll, panel: scroll)
            return animation.needsHighFrequency(at: now, reduceMotion: reduceMotion)
        }

        func reorder() {
            cursor.order(.above, relativeTo: Int(target.window))
            if let cursorID = cursor.windowID {
                click?.order(.below, relativeTo: Int(cursorID))
                scroll?.order(.below, relativeTo: Int(cursorID))
            }
        }

        func dismiss() {
            for panel in panels { panel.dismiss() }
        }
    }

    struct IdleHistory {
        private struct Anchor {
            let target: Target
            let point: CGPoint
            let seed: UInt64
        }

        private var anchors: [String: Anchor] = [:]

        mutating func record(binding: String, target: Target, point: CGPoint, seed: UInt64) {
            anchors[binding] = Anchor(target: target, point: point, seed: seed)
        }

        mutating func takeStart(for binding: String, target: Target, bounds: CGRect, fallback: CGPoint)
            -> (point: CGPoint, seed: UInt64) {
            let baseSeed = binding.utf8.reduce(UInt64(0xcbf29ce484222325)) { ($0 ^ UInt64($1)) &* 0x100000001b3 }
            if let anchor = anchors.removeValue(forKey: binding), anchor.target == target, bounds.contains(anchor.point) {
                return (anchor.point, anchor.seed)
            }
            return (fallback, baseSeed)
        }

        mutating func clear(binding: String) { anchors.removeValue(forKey: binding) }
        mutating func clearAll() { anchors.removeAll() }
    }

    // The window worker submits feedback and teardown in order. Only the main queue owns AppKit state.
    @MainActor
    private final class Storage {
        var overlays: [String: Overlay] = [:]
        var idleHistory = IdleHistory()
        var timer: Timer?
        var frameInterval: TimeInterval = 0
        var nextVisibilityCheck: TimeInterval = 0

        nonisolated init() {}

        func stopTimer() {
            timer?.invalidate()
            timer = nil
            nextVisibilityCheck = 0
        }

        func tearDown() {
            stopTimer()
            idleHistory.clearAll()
            for overlay in overlays.values { overlay.dismiss() }
            overlays.removeAll()
        }
    }

    private let storage = Storage()

    deinit {
        let storage = storage
        DispatchQueue.main.async { storage.tearDown() }
    }

    func approach(_ point: CGPoint, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect) -> TimeInterval? {
        onMain {
            self.present(.move(point), binding: binding, target: Target(window: window, pid: pid),
                         bounds: bounds, approaching: true)
        }
    }

    func finishApproach(binding: String) {
        // Submit the final position before dispatch even if the frame timer has yet to tick.
        onMain {
            guard let overlay = self.storage.overlays[binding] else { return }
            _ = overlay.update(at: ProcessInfo.processInfo.systemUptime,
                               mainDisplayHeight: CGDisplayBounds(CGMainDisplayID()).height,
                               reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        }
    }

    private func onMain<T: Sendable>(_ body: @MainActor () -> T) -> T {
        if Thread.isMainThread { return MainActor.assumeIsolated(body) }
        return DispatchQueue.main.sync { body() }
    }

    func show(_ feedback: WindowInput.PointerFeedback, binding: String, window: CGWindowID, pid: pid_t, bounds: CGRect) {
        DispatchQueue.main.async {
            _ = self.present(feedback, binding: binding, target: Target(window: window, pid: pid), bounds: bounds)
        }
    }

    func hide(binding: String) {
        DispatchQueue.main.async { self.dismiss(binding) }
    }

    func hideAll() {
        DispatchQueue.main.async { self.storage.tearDown() }
    }

    @MainActor
    private func present(_ feedback: WindowInput.PointerFeedback, binding: String, target: Target,
                         bounds: CGRect, approaching: Bool = false) -> TimeInterval? {
        guard NSApp != nil else { return nil }
        let now = ProcessInfo.processInfo.systemUptime
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let overlay: Overlay
        if let existing = storage.overlays[binding], existing.target == target {
            if approaching, !target.isVisible(in: Windows.onScreen() ?? []) {
                dismiss(binding)
                return nil
            }
            overlay = existing
        } else {
            // Preserve any remembered idle anchor until the new target is verified visible.
            let wasReplaced = storage.overlays[binding] != nil
            if wasReplaced { dismiss(binding) }
            guard target.isVisible(in: Windows.onScreen() ?? []) else {
                storage.idleHistory.clear(binding: binding)
                return nil
            }
            let start = storage.idleHistory.takeStart(for: binding, target: target, bounds: bounds, fallback: feedback.point)
            overlay = Overlay(target: target, point: start.point, now: now, bounds: bounds, seed: start.seed)
            storage.overlays[binding] = overlay
        }
        overlay.animation.bounds = bounds
        let arrival: TimeInterval?
        if approaching {
            arrival = overlay.animation.approach(feedback.point, at: now, reduceMotion: reduceMotion)
        } else {
            overlay.animation.receive(feedback, at: now, reduceMotion: reduceMotion)
            arrival = nil
        }
        let animating = overlay.update(at: now, mainDisplayHeight: CGDisplayBounds(CGMainDisplayID()).height,
                                       reduceMotion: reduceMotion)
        if animating || storage.timer == nil { schedule(every: 1.0 / 60) }
        return overlay.cursor.isVisible ? arrival : nil
    }

    @MainActor
    private func schedule(every interval: TimeInterval) {
        guard storage.timer == nil || storage.frameInterval != interval else { return }
        storage.timer?.invalidate()
        storage.frameInterval = interval
        let tick = Timer(timeInterval: interval, repeats: true) { [weak self] timer in
            guard let self else {
                timer.invalidate()
                return
            }
            MainActor.assumeIsolated { self.update() }
        }
        RunLoop.main.add(tick, forMode: .common)
        storage.timer = tick
    }

    #if SELF_TEST_BUILD
    @MainActor
    func startTimerForSelfTest() -> Timer? {
        schedule(every: 60)
        return storage.timer
    }

    @MainActor
    static func panelConfigForSelfTest(showsCursor: Bool)
        -> (level: NSWindow.Level, ignoresMouseEvents: Bool, canBecomeKey: Bool, canBecomeMain: Bool) {
        let panel = PointerPanel(showsCursor: showsCursor)
        defer { panel.dismiss() }
        return (panel.level, panel.ignoresMouseEvents, panel.canBecomeKey, panel.canBecomeMain)
    }
    #endif

    @MainActor
    private func update() {
        let now = ProcessInfo.processInfo.systemUptime
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        // The 120 ms threshold is checked on frame ticks, so 100 ms idle frames poll target liveness about every 200 ms.
        if now >= storage.nextVisibilityCheck {
            storage.nextVisibilityCheck = now + 0.12
            let visible = Windows.onScreen() ?? []
            for (binding, overlay) in storage.overlays {
                if !overlay.target.isVisible(in: visible) || !overlay.cursor.isVisible {
                    dismiss(binding)
                } else {
                    overlay.reorder()
                }
            }
        }
        let height = CGDisplayBounds(CGMainDisplayID()).height
        var animating = false
        for (binding, overlay) in storage.overlays {
            let highFrequency = overlay.update(at: now, mainDisplayHeight: height, reduceMotion: reduceMotion)
            if overlay.animation.shouldDismiss(at: now) {
                storage.idleHistory.record(binding: binding, target: overlay.target,
                                           point: overlay.animation.position(at: now), seed: overlay.animation.nextSeed)
                dismiss(binding, clearHistory: false)
            } else if highFrequency {
                animating = true
            }
        }
        if !storage.overlays.isEmpty { schedule(every: animating ? 1.0 / 60 : 0.10) }
    }

    @MainActor
    private func dismiss(_ binding: String, clearHistory: Bool = true) {
        if clearHistory { storage.idleHistory.clear(binding: binding) }
        guard let overlay = storage.overlays.removeValue(forKey: binding) else { return }
        overlay.dismiss()
        if storage.overlays.isEmpty { storage.stopTimer() }
    }
}
