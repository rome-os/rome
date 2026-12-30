import SwiftUI

/// What letting go of a held microphone does with the words.
enum ReleaseTarget: Equatable {
    case send, cancel, edit
}

/// Where the parts of a hold lie. The hold area is the bottom of the screen
/// under a wide arc, and Cancel and Edit are the two halves of a ring around
/// it. Both share one center, far below the screen. Points are from the middle
/// of the hold area's bottom edge: right is positive x, up is negative y.
struct HoldArc: Equatable {
    /// The hold area's height in the middle, and how much lower it is at the sides.
    static let height: CGFloat = 112
    static let sag: CGFloat = 32
    /// Between the hold area and the ring.
    static let gap: CGFloat = 14
    /// The ring's thickness, and the cut between Cancel and Edit.
    static let band: CGFloat = 62
    static let split: CGFloat = 20
    /// How far inside the hold area a finger counts as starting, at least.
    static let margin: CGFloat = 24
    /// The message field's bottom edge above the hold area's, during a hold.
    static let lift = height + gap + band + 16

    var width: CGFloat = 390
    /// Where the finger went down, or `margin` inside the hold area when that is
    /// higher, as it can be on the message field. The arc comes up under a finger
    /// that means to talk, so only a slide may pick anything else.
    var start = CGPoint(x: 110, y: -49)
    /// How much higher than `start` the finger really went down.
    private(set) var raised: CGFloat = 0
    /// The message field's bottom edge above the hold area's, without a hold.
    var rest: CGFloat = 42

    init() {}

    /// `field`, `window` and `finger` in window coordinates. The field sits
    /// 8 pt above the safe area. When more than that is below it, that is the
    /// keyboard, and the hold area ends on the keyboard's top edge.
    init(field: CGRect, window: CGSize, safeBottom: CGFloat, finger: CGPoint) {
        let below = window.height - field.maxY
        rest = below > safeBottom + 48 ? 8 : max(0, below)
        // The field is centered on a page that ends at the window's right edge.
        width = max(field.width, 2 * (window.width - field.midX))
        start = CGPoint(x: finger.x - field.midX, y: finger.y - field.maxY - rest)
        raised = max(0, above(start) + Self.margin)
        start.y += raised
    }

    /// How far the field moves up for a hold.
    var room: CGFloat { max(0, Self.lift - rest) }

    /// The hold area's radius.
    var radius: CGFloat { (width * width / 4 + Self.sag * Self.sag) / (2 * Self.sag) }

    /// How far `point` is above the hold area's edge; negative inside it.
    func above(_ point: CGPoint) -> CGFloat {
        let edge = Self.height - radius + max(0, radius * radius - point.x * point.x).squareRoot()
        return -point.y - edge
    }

    /// How far right of the line between Cancel and Edit `point` is. The line
    /// runs from where the finger went down to the middle of the ring, so a
    /// short slide to the left is Cancel though the microphone is on the right.
    /// On the ring itself it is the middle of the screen, so the half under the
    /// finger always wins.
    func rightOfLine(_ point: CGPoint) -> CGFloat {
        let ring = -(Self.height + Self.gap + Self.band / 2)
        let along = min(1, (start.y - point.y) / (start.y - ring))
        let onRing = Self.ramp(4, Self.gap + 4, above(point))
        return point.x - start.x * (1 - along) * (1 - onRing)
    }

    /// The target of a finger that has moved `travel` from where it went down.
    /// Each edge has some slack, so a finger resting on one does not flicker
    /// between two targets.
    func target(of travel: CGSize, from current: ReleaseTarget) -> ReleaseTarget {
        let point = finger(at: travel)
        guard above(point) >= (current == .send ? 2 : -6) else { return .send }
        let slack: CGFloat = current == .cancel ? 8 : current == .edit ? -8 : 0
        return rightOfLine(point) < slack ? .cancel : .edit
    }

    /// How far the finger has left the hold area, 0 to 1. It starts before the
    /// edge, so Cancel or Edit brightens as the finger comes near.
    func left(at travel: CGSize) -> CGFloat {
        Self.ramp(-Self.margin, 16, above(finger(at: travel)))
    }

    /// Once the finger has slid, what it is really on counts.
    func finger(at travel: CGSize) -> CGPoint {
        let slid = Self.ramp(20, 44, hypot(travel.width, travel.height))
        return CGPoint(x: start.x + travel.width, y: start.y + travel.height - raised * slid)
    }

    /// 0 at `from`, 1 at `to`, and an even S-curve between them.
    static func ramp(_ from: CGFloat, _ to: CGFloat, _ value: CGFloat) -> CGFloat {
        let part = min(1, max(0, (value - from) / (to - from)))
        return part * part * (3 - 2 * part)
    }
}

/// One touch on the microphone, from the finger going down to it lifting: a
/// tap, or a hold once it has stayed for `delay`. A touch on the empty message
/// field comes here only once it has stayed, so it is always a hold.
@MainActor
@Observable
final class HoldPress {
    enum Release: Equatable {
        case tap
        case hold(ReleaseTarget)
    }

    static let delay: Duration = .milliseconds(250)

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

    /// The finger went down, on a hold laid out as `arc`. `hold` runs once it
    /// has stayed for the delay, at once when it already has (`stayed`), and
    /// answers whether a hold may start; without it, any length is a tap.
    func begin(at time: Date = .now, arc: HoldArc = HoldArc(), stayed: Bool = false, hold: (() -> Bool)? = nil) {
        guard phase == .up else { return }
        phase = .down
        downAt = stayed ? .distantPast : time
        motion.arc = arc
        motion.travel = .zero
        self.hold = hold
        guard hold != nil else { return }
        if stayed { return startHold() }
        // From the finger, not from when this task gets to run.
        let due = ContinuousClock.now + max(.zero, delay - .seconds(Date.now.timeIntervalSince(time)))
        timer = Task { [weak self] in
            try? await Task.sleep(until: due, clock: .continuous)
            guard !Task.isCancelled else { return }
            self?.startHold()
        }
    }

    private func startHold() {
        guard phase == .down, let hold else { return }
        guard hold() else { return drop() }
        phase = .held
        motion.rise()
        target = motion.arc.target(of: motion.travel, from: .send)
    }

    func move(to travel: CGSize) {
        motion.travel = travel
        guard phase == .held, let target else { return }
        let next = motion.arc.target(of: travel, from: target)
        // Assigning redraws the field, even when nothing changed.
        if next != target { self.target = next }
    }

    /// The finger lifted, or the system took the touch: what it came to, nil
    /// when it was dropped. A busy main thread runs the timer and the lift in
    /// either order, so the touch's own times decide. A finger that slides
    /// off before the delay takes the touch back, which drops the words.
    func end(at time: Date = .now) -> Release? {
        defer { finish(.up) }
        let stayed = Duration.seconds(time.timeIntervalSince(downAt)) >= delay
        if stayed { startHold() }
        switch phase {
        case .up, .dropped: return nil
        case .held where stayed: return .hold(target ?? .send)
        case .down, .held:
            let slidOff = hold != nil && hypot(motion.travel.width, motion.travel.height) > 52
            return slidOff ? .hold(.cancel) : .tap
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
        motion.fall()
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

/// A value on its way to `target`, as if on a spring that never passes it. It
/// keeps its speed when the target changes, so a change halfway never jumps.
struct HoldSpring {
    var value: CGFloat = 0
    var target: CGFloat = 0
    private var velocity: CGFloat = 0
    /// About how many seconds it takes to get there.
    var response: CGFloat

    init(_ value: CGFloat = 0, response: CGFloat) {
        self.value = value
        target = value
        self.response = response
    }

    /// Exact for any length of `seconds`, so a slow frame lands where many
    /// quick ones would.
    mutating func step(_ seconds: CGFloat) {
        let rate = 2 * .pi / response
        let offset = value - target
        let push = velocity + rate * offset
        let rest = exp(-rate * seconds)
        value = target + (offset + push * seconds) * rest
        velocity = (velocity - rate * push * seconds) * rest
    }

    mutating func jump() {
        value = target
        velocity = 0
    }
}

/// The movement of a hold, from the arc coming up to it being gone again. The
/// view that draws it advances it each frame; the finger only sets `travel`,
/// which redraws nothing by itself. A hold that starts while the last one is
/// still going down turns it around from where it is.
@MainActor
@Observable
final class HoldMotion {
    struct Springs {
        /// The hold area, then the ring, coming up from below the screen, 0 to 1.
        var area = HoldSpring(response: 0.48)
        var ring = HoldSpring(response: 0.56)
        /// How far the finger has left the hold area, 0 to 1, and which half of
        /// the ring it is nearer: 1 is Cancel, 0 is Edit.
        var out = HoldSpring(response: 0.2)
        var side = HoldSpring(0.5, response: 0.2)
        /// The three lines that say what letting go does.
        var send = HoldSpring(1, response: 0.24)
        var cancel = HoldSpring(response: 0.24)
        var edit = HoldSpring(response: 0.24)

        mutating func each(_ change: (inout HoldSpring) -> Void) {
            for spring in [\Springs.area, \.ring, \.out, \.side, \.send, \.cancel, \.edit] { change(&self[keyPath: spring]) }
        }
    }

    /// Something of the hold is still on screen.
    private(set) var shows = false
    /// The field is up, or has not come down far yet. It keeps its height that
    /// long: folding it as the finger lifts, it lost its height in one step.
    private(set) var aloft = false
    @ObservationIgnored var arc = HoldArc()
    /// How far the finger is from where it went down.
    @ObservationIgnored var travel: CGSize = .zero
    @ObservationIgnored private(set) var springs = Springs()
    @ObservationIgnored private var held = false
    @ObservationIgnored private var drawnAt: Date?

    /// How bright Cancel and Edit are, 0 to 1. They change with the finger, not
    /// in one step as a target is picked.
    var cancelGlow: CGFloat { springs.out.value * springs.side.value }
    var editGlow: CGFloat { springs.out.value * (1 - springs.side.value) }

    func rise() {
        held = true
        if !shows { shows = true }
        if !aloft { aloft = true }
    }

    func fall() { held = false }

    /// Moves everything on to `now`. With `still` (Reduce Motion) nothing
    /// travels: the view fades the arc in and out in its place instead.
    func advance(to now: Date, target: ReleaseTarget?, still: Bool) {
        // A stalled frame moves on by one short step instead of a leap.
        let elapsed = CGFloat(min(0.05, max(0, now.timeIntervalSince(drawnAt ?? now))))
        drawnAt = now
        aim(at: target, still: still)
        springs.each { $0.step(elapsed) }
        if still {
            for spring in [\Springs.out, \.side, \.send, \.cancel, \.edit] { springs[keyPath: spring].jump() }
        }
        guard !held else { return }
        // Off the view update that draws this frame.
        if aloft, springs.area.value < 0.5 { DispatchQueue.main.async { self.land() } }
        if springs.area.value < 0.002, springs.ring.value < 0.002 { DispatchQueue.main.async { self.rest() } }
    }

    private func land() {
        if aloft, !held { aloft = false }
    }

    private func rest() {
        guard shows, !held else { return }
        shows = false
        springs = Springs()
        drawnAt = nil
    }

    private func aim(at target: ReleaseTarget?, still: Bool) {
        springs.area.target = held ? 1 : 0
        springs.ring.target = held ? 1 : 0
        springs.area.response = still ? 0.2 : held ? 0.48 : 0.42
        springs.ring.response = still ? 0.2 : held ? 0.56 : 0.36
        // Going down, the ring keeps the look it had as the finger lifted.
        guard held, let target else { return }
        let finger = arc.finger(at: travel)
        springs.out.target = still ? (target == .send ? 0 : 1) : arc.left(at: travel)
        springs.side.target = still ? (target == .edit ? 0 : 1) : HoldArc.ramp(24, -24, arc.rightOfLine(finger))
        springs.send.target = target == .send ? 1 : 0
        springs.cancel.target = target == .cancel ? 1 : 0
        springs.edit.target = target == .edit ? 1 : 0
    }
}
