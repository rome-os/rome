import AppKit
import CoreGraphics
import Foundation
import os

protocol PointerOverlayControlling: AnyObject, Sendable {
    func show(_ feedback: WindowInput.PointerFeedback, binding: String, window: CGWindowID, pid: pid_t)
    func activeOverlayWindowIDs() -> Set<CGWindowID>
    func hide(binding: String)
    func hideAll()
}

private final class PointerPanel: NSPanel {
    let pointerView: PointerView
    private let ids: OSAllocatedUnfairLock<Set<CGWindowID>>
    private(set) var registeredID: CGWindowID?

    init(showsCursor: Bool, ids: OSAllocatedUnfairLock<Set<CGWindowID>>) {
        self.ids = ids
        let frame = CGRect(origin: .zero, size: PointerView.size)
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
                                                size: PointerView.size, hotspot: PointerView.hotspot)
        if frame.origin != origin { setFrameOrigin(origin) }
        guard registeredID == nil else { return }
        // Register before ordering so a window scan can identify the panel as soon as it appears.
        guard let id = CGWindowID(exactly: windowNumber), id != 0 else { return }
        registeredID = id
        _ = ids.withLock { $0.insert(id) }
        order(ordering, relativeTo: Int(neighbor))
    }

    func dismiss() {
        orderOut(nil)
        close()
        // AppKit can invalidate windowNumber on teardown. Keep the registered ID until the panel is offscreen.
        if let registeredID { _ = ids.withLock { $0.remove(registeredID) } }
    }
}

private final class PointerView: NSView {
    static let size = CGSize(width: 72, height: 72)
    static let hotspot = CGPoint(x: 34, y: 34)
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
        context.addLines(between: [
            .zero, CGPoint(x: 16, y: 12), CGPoint(x: 9, y: 13), CGPoint(x: 12, y: 19),
            CGPoint(x: 8, y: 21), CGPoint(x: 5, y: 15), CGPoint(x: 0, y: 19),
        ])
        context.closePath()
        context.setFillColor(NSColor.black.cgColor)
        context.setStrokeColor(NSColor.white.cgColor)
        context.drawPath(using: .fillStroke)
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
        let ids: OSAllocatedUnfairLock<Set<CGWindowID>>
        private var click: PointerPanel?
        private var scroll: PointerPanel?
        var animation: PointerAnimation
        var lastFeedback: TimeInterval
        var panels: [PointerPanel] { [cursor, click, scroll].compactMap { $0 } }

        init(target: Target, point: CGPoint, now: TimeInterval, ids: OSAllocatedUnfairLock<Set<CGWindowID>>) {
            self.target = target
            self.ids = ids
            lastFeedback = now
            animation = PointerAnimation(point: point, now: now)
            cursor = PointerPanel(showsCursor: true, ids: ids)
        }

        func update(at now: TimeInterval, mainDisplayHeight: CGFloat, reduceMotion: Bool) -> Bool {
            animation.advance(to: now, reduceMotion: reduceMotion)
            cursor.pointerView.reduceMotion = reduceMotion
            cursor.pointerView.cue = animation.pressed.map { .init(kind: .press($0, 1), progress: 0) }
            let remaining = 2.8 - (now - lastFeedback)
            cursor.alphaValue = reduceMotion || animation.pressed != nil ? 1 : min(1, max(0, remaining / 0.2))
            cursor.place(at: animation.position(at: now), height: mainDisplayHeight, ordering: .above,
                         relativeTo: target.window)

            // Separate panels keep pulse bounds local even when the cursor is on another display.
            func updatePulse(_ pulse: PointerAnimation.Pulse?, panel: PointerPanel?) -> PointerPanel? {
                guard let cursorID = cursor.registeredID, let pulse, let cue = pulse.visibleCue(at: now) else {
                    panel?.dismiss()
                    return nil
                }
                let panel = panel ?? PointerPanel(showsCursor: false, ids: ids)
                panel.pointerView.reduceMotion = reduceMotion
                panel.pointerView.cue = cue
                panel.place(at: pulse.point, height: mainDisplayHeight, ordering: .below, relativeTo: cursorID)
                return panel
            }
            click = updatePulse(animation.click, panel: click)
            scroll = updatePulse(animation.scroll, panel: scroll)
            return animation.isAnimating(at: now) || cursor.alphaValue < 1
        }

        func reorder() {
            cursor.order(.above, relativeTo: Int(target.window))
            if let cursorID = cursor.registeredID {
                click?.order(.below, relativeTo: Int(cursorID))
                scroll?.order(.below, relativeTo: Int(cursorID))
            }
        }

        func dismiss() {
            for panel in panels { panel.dismiss() }
        }
    }

    // The window worker submits feedback and teardown in order. Only the main queue owns AppKit state.
    @MainActor
    private final class Storage {
        var overlays: [String: Overlay] = [:]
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
            for overlay in overlays.values { overlay.dismiss() }
            overlays.removeAll()
        }
    }

    private let storage = Storage()
    private let ids = OSAllocatedUnfairLock(initialState: Set<CGWindowID>())

    deinit {
        let storage = storage
        DispatchQueue.main.async { storage.tearDown() }
    }

    func activeOverlayWindowIDs() -> Set<CGWindowID> { ids.withLock { $0 } }

    func show(_ feedback: WindowInput.PointerFeedback, binding: String, window: CGWindowID, pid: pid_t) {
        DispatchQueue.main.async { self.present(feedback, binding: binding, target: Target(window: window, pid: pid)) }
    }

    func hide(binding: String) {
        DispatchQueue.main.async { self.dismiss(binding) }
    }

    func hideAll() {
        DispatchQueue.main.async { self.storage.tearDown() }
    }

    @MainActor
    private func present(_ feedback: WindowInput.PointerFeedback, binding: String, target: Target) {
        guard NSApp != nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let overlay: Overlay
        if let existing = storage.overlays[binding], existing.target == target {
            overlay = existing
        } else {
            dismiss(binding)
            guard target.isVisible(in: Windows.onScreen() ?? []) else { return }
            overlay = Overlay(target: target, point: feedback.point, now: now, ids: ids)
            storage.overlays[binding] = overlay
        }
        overlay.lastFeedback = now
        overlay.animation.receive(feedback, at: now, reduceMotion: reduceMotion)
        let animating = overlay.update(at: now, mainDisplayHeight: CGDisplayBounds(CGMainDisplayID()).height,
                                       reduceMotion: reduceMotion)
        if animating || storage.timer == nil { schedule(every: 1.0 / 60) }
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
            if now - overlay.lastFeedback >= 2.8 {
                dismiss(binding)
            } else if overlay.update(at: now, mainDisplayHeight: height, reduceMotion: reduceMotion) {
                animating = true
            }
        }
        if !storage.overlays.isEmpty { schedule(every: animating ? 1.0 / 60 : 0.10) }
    }

    @MainActor
    private func dismiss(_ binding: String) {
        guard let overlay = storage.overlays.removeValue(forKey: binding) else { return }
        overlay.dismiss()
        if storage.overlays.isEmpty { storage.stopTimer() }
    }
}
