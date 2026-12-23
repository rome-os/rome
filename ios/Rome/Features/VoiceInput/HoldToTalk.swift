import SwiftUI

/// What letting go of a held microphone does with the words.
enum ReleaseTarget: Equatable {
    case send, cancel, edit

    /// Where Cancel and Edit sit from the microphone's center, in points.
    static let cancelSpot = CGPoint(x: -98, y: -78)
    static let editSpot = CGPoint(x: 0, y: -94)

    var spot: CGPoint {
        switch self {
        case .send: .zero
        case .cancel: Self.cancelSpot
        case .edit: Self.editSpot
        }
    }

    /// The target of a finger that has moved `travel` from where it went down.
    /// It leaves Send past 52 pt, well short of the circles: up is Edit, up and
    /// to the left is Cancel. It is back on Send within 36 pt, so a finger
    /// resting on an edge does not flicker between two targets.
    static func reached(by travel: CGSize, from current: ReleaseTarget) -> ReleaseTarget {
        let slack: CGFloat = 8
        let distance = max(-travel.height, -travel.width * 0.8)
        guard distance > 44 + (current == .send ? slack : -slack) else { return .send }
        return travel.width < -46 + (current == .cancel ? slack : -slack) ? .cancel : .edit
    }
}

/// One touch on the microphone, from the finger going down to it lifting: a
/// tap, or a hold once it has stayed for `delay`.
@MainActor
@Observable
final class HoldPress {
    enum Release: Equatable {
        case tap
        case hold(ReleaseTarget)
    }

    static let delay: Duration = .milliseconds(400)

    /// Where letting go now would take the words; nil unless a hold is on.
    private(set) var target: ReleaseTarget?
    @ObservationIgnored let motion = HoldMotion()
    @ObservationIgnored private let delay: Duration
    @ObservationIgnored private var phase = Phase.up
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var downAt = Date.distantPast
    @ObservationIgnored private var hold: (() -> Bool)?

    private enum Phase {
        case up, down, held
        /// Over before the finger lifted: the rest of the touch does nothing.
        case dropped
    }

    init(delay: Duration = HoldPress.delay) {
        self.delay = delay
    }

    /// Whether no touch is on, so the next movement is a new one.
    var isUp: Bool { phase == .up }

    /// The finger went down. `hold` runs once it has stayed for the delay,
    /// and answers whether a hold may start; without it, any length is a tap.
    func begin(at time: Date = .now, hold: (() -> Bool)? = nil) {
        guard phase == .up else { return }
        phase = .down
        downAt = time
        motion.reset()
        self.hold = hold
        guard hold != nil else { return }
        timer = Task { [weak self, delay] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.startHold()
        }
    }

    private func startHold() {
        guard phase == .down, let hold else { return }
        guard hold() else { return drop() }
        phase = .held
        target = ReleaseTarget.reached(by: motion.travel, from: .send)
    }

    func move(to travel: CGSize) {
        motion.travel = travel
        guard phase == .held, let target else { return }
        let next = ReleaseTarget.reached(by: travel, from: target)
        // Assigning redraws the field, even when nothing changed.
        if next != target { self.target = next }
    }

    /// The finger lifted, or the system took the touch: what it came to, nil
    /// when it was dropped. Starting the microphone can hold up the main
    /// thread for longer than the delay, and then the timer and the lift arrive
    /// in either order, so the touch's own times decide. A finger that slides
    /// off before the delay takes the touch back, which drops the words.
    func end(at time: Date = .now) -> Release? {
        defer { finish(.up) }
        let stayed = Duration.seconds(time.timeIntervalSince(downAt)) >= delay
        if stayed { startHold() }
        switch phase {
        case .up, .dropped: return nil
        case .down:
            let slidOff = hold != nil && ReleaseTarget.reached(by: motion.travel, from: .send) != .send
            return slidOff ? .hold(.cancel) : .tap
        case .held: return stayed ? .hold(target ?? .send) : .tap
        }
    }

    /// Ends the hold with the finger still down, as when listening stops by itself.
    func drop() {
        if phase != .up { finish(.dropped) }
    }

    private func finish(_ phase: Phase) {
        timer?.cancel()
        timer = nil
        hold = nil
        self.phase = phase
        if target != nil { target = nil }
    }
}

/// The hint that a hold sends by itself, shown after a tap's dictation was
/// sent. It shows three times at most, and never again after a hold or its ×.
struct HoldHint {
    static let key = "voiceInput.holdHints"
    static let limit = 3
    var defaults: UserDefaults = .standard

    /// Whether to show it now, which counts as one showing.
    func take() -> Bool {
        let shown = defaults.integer(forKey: Self.key)
        guard shown < Self.limit else { return false }
        defaults.set(shown + 1, forKey: Self.key)
        return true
    }

    func learned() { defaults.set(Self.limit, forKey: Self.key) }
}

/// A value on its way to `target` like a weight on a spring. It keeps its
/// speed when the target changes, so a change halfway never jumps.
struct HoldSpring {
    var value: CGFloat = 0
    var target: CGFloat = 0
    private var velocity: CGFloat = 0
    /// Seconds one swing takes, and how fast it dies down: 1 never passes the target.
    var response: CGFloat
    var damping: CGFloat

    init(response: CGFloat, damping: CGFloat) {
        self.response = response
        self.damping = damping
    }

    mutating func step(_ seconds: CGFloat) {
        let stiffness = pow(2 * .pi / response, 2)
        let friction = 4 * .pi * damping / response
        velocity += (stiffness * (target - value) - friction * velocity) * seconds
        value += velocity * seconds
    }

    mutating func jump() {
        value = target
        velocity = 0
    }
}

/// The drop's movement during one hold. The view that draws it advances it
/// each frame; the finger only sets `travel`, which redraws nothing by itself.
@MainActor
final class HoldMotion {
    struct Springs {
        var size = HoldSpring(response: 0.34, damping: 0.8)
        /// How far Edit and Cancel have come out of the microphone, 0 to 1.
        var edit = HoldSpring(response: 0.44, damping: 0.8)
        var cancel = HoldSpring(response: 0.5, damping: 0.8)
        var headX = HoldSpring(response: 0.16, damping: 0.9)
        var headY = HoldSpring(response: 0.16, damping: 0.9)
        var tailX = HoldSpring(response: 0.4, damping: 0.9)
        var tailY = HoldSpring(response: 0.4, damping: 0.9)
        /// How far each target's color has spread over the drop, 0 to 1.
        var cancelColor = HoldSpring(response: 0.2, damping: 1)
        var editColor = HoldSpring(response: 0.2, damping: 1)

        mutating func each(_ change: (inout HoldSpring) -> Void) {
            for spring in [\Springs.size, \.edit, \.cancel, \.headX, \.headY, \.tailX, \.tailY, \.cancelColor, \.editColor] {
                change(&self[keyPath: spring])
            }
        }
    }

    /// How far the finger is from where it went down.
    var travel: CGSize = .zero
    private(set) var springs = Springs()
    private var drawnAt: Date?

    var head: CGPoint { CGPoint(x: springs.headX.value, y: springs.headY.value) }
    var tail: CGPoint { CGPoint(x: springs.tailX.value, y: springs.tailY.value) }

    func reset() {
        travel = .zero
        springs = Springs()
        drawnAt = nil
    }

    /// Moves everything on to `now`. `still` (Reduce Motion) puts each thing
    /// where it belongs at once and never stretches the drop.
    func advance(to now: Date, target: ReleaseTarget, still: Bool) {
        // A stalled frame moves on by one short step instead of a leap.
        let elapsed = CGFloat(min(0.05, max(0, now.timeIntervalSince(drawnAt ?? now))))
        drawnAt = now
        aim(at: target, still: still)
        if still { return springs.each { $0.jump() } }
        // Short steps keep the stiffest spring stable at any frame rate.
        let steps = max(1, Int((elapsed / 0.004).rounded(.up)))
        for _ in 0..<steps { springs.each { $0.step(elapsed / CGFloat(steps)) } }
    }

    private func aim(at target: ReleaseTarget, still: Bool) {
        springs.size.target = 1
        springs.edit.target = 1
        springs.cancel.target = 1
        springs.cancelColor.target = target == .cancel ? 1 : 0
        springs.editColor.target = target == .edit ? 1 : 0
        let free = target == .send
        // Free, the head stays under the finger; on a target it is drawn to its circle.
        let spot = free ? CGPoint(x: min(8, max(-60, travel.width)), y: min(8, max(-60, travel.height))) : target.spot
        springs.headX.target = spot.x
        springs.headY.target = spot.y
        springs.headX.response = free ? 0.16 : 0.26
        springs.headY.response = springs.headX.response
        // The tail holds on to the microphone's place until a target is picked.
        springs.tailX.target = free && !still ? 0 : spot.x
        springs.tailY.target = free && !still ? 0 : spot.y
    }
}
