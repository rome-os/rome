import CoreGraphics
import Foundation

struct PointerMotion {
    let from: CGPoint
    let to: CGPoint
    let startedAt: TimeInterval
    let duration: TimeInterval

    init(from: CGPoint, to: CGPoint, at now: TimeInterval, reduceMotion: Bool, followingDrag: Bool = false) {
        self.from = from
        self.to = to
        startedAt = now
        let distance = hypot(to.x - from.x, to.y - from.y)
        if reduceMotion || distance == 0 {
            duration = 0
        } else if followingDrag {
            duration = 0.04
        } else {
            duration = min(0.32, max(0.08, distance / 1_600))
        }
    }

    var endsAt: TimeInterval { startedAt + duration }

    func position(at now: TimeInterval) -> CGPoint {
        if now >= endsAt { return to }
        let t = Self.progress(elapsed: now - startedAt, duration: duration)
        let eased = t * t * (3 - 2 * t)
        return CGPoint(x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased)
    }

    func retarget(to point: CGPoint, at now: TimeInterval, reduceMotion: Bool, followingDrag: Bool = false) -> Self {
        if Self.sameDestination(to, point), !reduceMotion || now >= endsAt { return self }
        return Self(from: position(at: now), to: point, at: now, reduceMotion: reduceMotion, followingDrag: followingDrag)
    }

    static func sameDestination(_ first: CGPoint, _ second: CGPoint) -> Bool {
        hypot(first.x - second.x, first.y - second.y) <= 0.5
    }

    static func progress(elapsed: TimeInterval, duration: TimeInterval) -> CGFloat {
        guard duration > 0 else { return 1 }
        return min(1, max(0, elapsed / duration))
    }

    static func pressProgress(elapsed: TimeInterval) -> CGFloat { progress(elapsed: elapsed, duration: 0.32) }
    static func scrollProgress(elapsed: TimeInterval) -> CGFloat { progress(elapsed: elapsed, duration: 0.40) }

    static func scrollDirection(x: Int32, y: Int32) -> CGVector {
        let dx = CGFloat(x), dy = CGFloat(y)
        let length = hypot(dx, dy)
        return length > 0 ? CGVector(dx: dx / length, dy: dy / length) : .zero
    }

    // The hotspot uses the flipped view's coordinates, so its Y offset is measured from the top.
    static func windowOrigin(for point: CGPoint, mainDisplayHeight: CGFloat, size: CGSize, hotspot: CGPoint) -> CGPoint {
        CGPoint(x: point.x - hotspot.x, y: mainDisplayHeight - point.y - size.height + hotspot.y)
    }
}

struct PointerAnimation {
    private static let minimumPressDuration: TimeInterval = 0.12

    struct Cue: Equatable {
        enum Kind: Equatable {
            case press(WindowInput.Button, Int)
            case scroll(CGVector)
        }

        let kind: Kind
        let progress: CGFloat
    }

    struct Pulse {
        let point: CGPoint
        let startedAt: TimeInterval
        let kind: Cue.Kind

        func progress(at now: TimeInterval) -> CGFloat {
            switch kind {
            case .press: PointerMotion.pressProgress(elapsed: now - startedAt)
            case .scroll: PointerMotion.scrollProgress(elapsed: now - startedAt)
            }
        }

        func hasEnded(at now: TimeInterval) -> Bool { progress(at: now) >= 1 }

        func visibleCue(at now: TimeInterval) -> Cue? {
            let progress = progress(at: now)
            guard now >= startedAt, progress < 1 else { return nil }
            return Cue(kind: kind, progress: progress)
        }
    }

    private struct Drag {
        let button: WindowInput.Button
        let start: CGPoint
        var destination: CGPoint
        var visibleSince: TimeInterval?
        var ended = false
        var nextDestination: CGPoint?
        var minimumPressEndsAt: TimeInterval {
            visibleSince.map { $0 + PointerAnimation.minimumPressDuration } ?? .infinity
        }

        init(button: WindowInput.Button, start: CGPoint) {
            self.button = button
            self.start = start
            destination = start
        }
    }

    private var motion: PointerMotion
    private var drag: Drag?
    private var queuedDrag: Drag?
    private(set) var click: Pulse?
    private(set) var scroll: Pulse?

    init(point: CGPoint, now: TimeInterval) {
        motion = PointerMotion(from: point, to: point, at: now, reduceMotion: true)
    }

    var pressed: WindowInput.Button? { drag?.visibleSince == nil ? nil : drag?.button }

    func position(at now: TimeInterval) -> CGPoint { motion.position(at: now) }

    func isAnimating(at now: TimeInterval) -> Bool {
        now < motion.endsAt || drag?.ended == true || click != nil || scroll != nil
    }

    mutating func receive(_ feedback: WindowInput.PointerFeedback, at now: TimeInterval, reduceMotion: Bool) {
        let point = feedback.point
        switch feedback {
        case .dragStart(_, let button):
            let next = Drag(button: button, start: point)
            if let drag, now < drag.minimumPressEndsAt {
                self.drag?.ended = true
                queuedDrag = next
            } else {
                queuedDrag = nil
                beginDrag(next, at: now, reduceMotion: reduceMotion)
            }
        case .dragMove, .dragEnd:
            let ended: Bool
            if case .dragEnd = feedback { ended = true } else { ended = false }
            if queuedDrag != nil {
                queuedDrag?.destination = point
                if ended { queuedDrag?.ended = true }
            } else {
                drag?.destination = point
                if ended { drag?.ended = true }
                if pressed != nil {
                    motion = motion.retarget(to: point, at: now, reduceMotion: reduceMotion, followingDrag: true)
                }
            }
        case .dragCancel:
            drag = nil
            queuedDrag = nil
            motion = motion.retarget(to: point, at: now, reduceMotion: reduceMotion)
        case .move, .click, .scroll:
            if queuedDrag != nil {
                queuedDrag?.nextDestination = point
            } else if drag != nil {
                drag?.nextDestination = point
            } else {
                motion = motion.retarget(to: point, at: now, reduceMotion: reduceMotion)
            }
            let arrival = drag == nil ? max(now, motion.endsAt) : now
            switch feedback {
            case .click(_, let button, let count):
                let startedAt = click?.hasEnded(at: now) == false ? now : arrival
                click = Pulse(point: point, startedAt: startedAt, kind: .press(button, count))
            case .scroll(_, let x, let y):
                let startedAt = scroll?.hasEnded(at: now) == false ? now : arrival
                scroll = Pulse(point: point, startedAt: startedAt, kind: .scroll(PointerMotion.scrollDirection(x: x, y: y)))
            default:
                break
            }
        }
    }

    mutating func advance(to now: TimeInterval, reduceMotion: Bool) {
        if reduceMotion, now < motion.endsAt {
            motion = motion.retarget(to: motion.to, at: now, reduceMotion: true)
        }
        if let drag, drag.ended, now >= max(drag.minimumPressEndsAt, motion.endsAt + 1.0 / 60) {
            if let queuedDrag {
                self.queuedDrag = nil
                beginDrag(queuedDrag, at: now, reduceMotion: reduceMotion)
            } else {
                self.drag = nil
                if let next = drag.nextDestination {
                    motion = motion.retarget(to: next, at: now, reduceMotion: reduceMotion)
                }
            }
        }
        if let drag, drag.visibleSince == nil, now >= motion.endsAt {
            // Keep the approach to the drag start even when the entire drag arrives before a frame.
            self.drag?.visibleSince = now
            motion = motion.retarget(to: drag.destination, at: now, reduceMotion: reduceMotion)
        }
        if click?.hasEnded(at: now) == true { click = nil }
        if scroll?.hasEnded(at: now) == true { scroll = nil }
    }

    private mutating func beginDrag(_ drag: Drag, at now: TimeInterval, reduceMotion: Bool) {
        self.drag = drag
        motion = motion.retarget(to: drag.start, at: now, reduceMotion: reduceMotion)
    }
}
