import CoreGraphics
import Foundation

struct PointerMotion {
    struct Sample {
        let position: CGPoint
        let velocity: CGVector
    }

    private struct Curve {
        let lower: CGFloat
        let upper: CGFloat
        let controls: [CGPoint]

        var range: CGFloat { upper - lower }

        func parameter(at s: CGFloat) -> CGFloat { min(1, max(0, (s - lower) / range)) }
    }

    private struct TimingTable {
        private static let intervals = 96
        private let progress: [CGFloat]
        private let weights: [CGFloat]
        let totalWeight: CGFloat
        let arcLength: CGFloat
        var densityAtStart: CGFloat { weights[0] * CGFloat(Self.intervals) }

        init?(curves: [Curve]) {
            let derivatives = curves.map { derivative($0.controls) }
            let accelerations = derivatives.map { derivative($0) }
            let count = Self.intervals
            let step = 1 / CGFloat(count)
            var lengths: [CGFloat] = []
            var factors: [CGFloat] = []
            var index = 0
            for i in 0...count {
                let s = CGFloat(i) * step
                while index + 1 < curves.count && s >= curves[index].upper { index += 1 }
                let curve = curves[index], u = curve.parameter(at: s)
                let tangent = scale(evaluate(derivatives[index], at: u), 1 / curve.range)
                let acceleration = scale(evaluate(accelerations[index], at: u), 1 / (curve.range * curve.range))
                let length = hypot(tangent.x, tangent.y)
                let denominator = max(length, 1e-6)
                let curvature = abs((tangent.x / denominator) * (acceleration.y / denominator) -
                                    (tangent.y / denominator) * (acceleration.x / denominator)) / denominator
                guard length.isFinite, curvature.isFinite else { return nil }
                lengths.append(length)
                factors.append(max(0.24, pow(1 + pow(180 * curvature, 1.6), -1.0 / 3.0)))
            }
            for _ in 0..<3 {
                let previous = factors
                for i in 1..<count {
                    factors[i] = 0.25 * previous[i - 1] + 0.5 * previous[i] + 0.25 * previous[i + 1]
                }
            }

            // Divide arc-length density by the speed factor to give sharp turns more clock time.
            let weights = zip(lengths, factors).map { max($0, 1e-4) * step / $1 }
            var cumulative: [CGFloat] = [0]
            var length: CGFloat = 0
            for i in 1...count {
                cumulative.append(cumulative[i - 1] + 0.5 * (weights[i - 1] + weights[i]))
                length += 0.5 * step * (lengths[i - 1] + lengths[i])
            }
            let total = cumulative[count]
            guard total.isFinite, length.isFinite else { return nil }
            progress = cumulative.map { $0 / total }
            self.weights = weights
            totalWeight = total
            arcLength = length
        }

        func parameter(at position: CGFloat) -> (s: CGFloat, density: CGFloat) {
            var lower = 0, upper = Self.intervals
            while upper - lower > 1 {
                let middle = (lower + upper) / 2
                if progress[middle] <= position { lower = middle } else { upper = middle }
            }
            let weight = weights[lower]
            let area = (position - progress[lower]) * totalWeight
            // Invert the integrated linear density and return its derivative with respect to s.
            let scale = max(weight, weights[upper])
            let left = weight / scale, right = weights[upper] / scale
            let normalizedArea = area / scale
            let discriminant = max(0, left * left + 2 * (right - left) * normalizedArea)
            let fraction = min(1, max(0, 2 * normalizedArea / (left + sqrt(discriminant))))
            let intervals = CGFloat(Self.intervals)
            let density = ((1 - fraction) * weight + fraction * weights[upper]) * intervals
            return ((CGFloat(lower) + fraction) / intervals, density)
        }
    }

    let startedAt: TimeInterval
    let duration: TimeInterval
    let from: CGPoint
    let to: CGPoint
    private let bounds: CGRect
    private let followingDrag: Bool
    let seed: UInt64
    private let curves: [Curve]
    private let timingTable: TimingTable?
    private let initialProgressSpeed: CGFloat

    static func glideDuration(distance: CGFloat) -> TimeInterval {
        min(0.40, max(0.12, 0.06 + 0.012 * sqrt(distance)))
    }

    // A deadline replaces the distance-based duration so the cursor arrives when the caller dispatches.
    init(from: CGPoint, to: CGPoint, at now: TimeInterval, bounds: CGRect, reduceMotion: Bool,
         followingDrag: Bool = false, seed: UInt64 = 0, initialVelocity: CGVector = .zero, deadline: TimeInterval? = nil) {
        self.from = from
        self.to = to
        self.bounds = bounds
        self.followingDrag = followingDrag
        self.seed = seed
        startedAt = now
        let delta = CGPoint(x: to.x - from.x, y: to.y - from.y)
        let distance = hypot(delta.x, delta.y)
        let directDuration: TimeInterval
        if reduceMotion || distance == 0 {
            directDuration = 0
        } else if let deadline {
            directDuration = deadline.isFinite ? max(0, deadline - now) : 0
        } else if followingDrag {
            directDuration = min(0.45, max(0.04, 0.02 * sqrt(distance)))
        } else {
            directDuration = Self.glideDuration(distance: distance)
        }
        let span = hypot(bounds.width, bounds.height)
        guard directDuration > 0, !followingDrag, bounds.contains(from), bounds.contains(to),
              span.isFinite, span < CGFloat.greatestFiniteMagnitude / 1000 else {
            duration = directDuration
            curves = []
            timingTable = nil
            initialProgressSpeed = 0
            return
        }
        let plan = Self.planCurves(from: from, delta: delta, distance: distance, bounds: bounds, span: span,
                                   seed: seed, initialVelocity: initialVelocity, duration: directDuration)
        guard let table = TimingTable(curves: plan.curves) else {
            duration = directDuration
            curves = []
            timingTable = nil
            initialProgressSpeed = 0
            return
        }
        let effectiveDistance = max(distance, table.arcLength * 0.85)
        let curvedDuration = deadline == nil ? min(0.45, max(0.12, 0.06 + 0.012 * sqrt(effectiveDistance))) : directDuration
        let first = plan.curves[0]
        let tangent = Self.derivative(first.controls)[0]
        let tangentLength = hypot(tangent.x, tangent.y) / first.range
        let rawInitialSpeed = tangentLength > 0
            ? (plan.initialSpeed / tangentLength) * curvedDuration * (table.densityAtStart / table.totalWeight)
            : 0
        guard rawInitialSpeed.isFinite, rawInitialSpeed >= 0 else {
            duration = directDuration
            curves = []
            timingTable = nil
            initialProgressSpeed = 0
            return
        }
        duration = curvedDuration
        curves = plan.curves
        timingTable = table
        initialProgressSpeed = rawInitialSpeed
    }

    private static func planCurves(from: CGPoint, delta: CGPoint, distance: CGFloat, bounds: CGRect, span: CGFloat,
                                   seed: UInt64, initialVelocity: CGVector, duration: TimeInterval)
        -> (curves: [Curve], initialSpeed: CGFloat) {
        let moving = initialVelocity.dx != 0 || initialVelocity.dy != 0
        let localBounds = bounds.offsetBy(dx: -from.x, dy: -from.y)
        let mixed = Self.mixed(seed)
        func unit(_ shift: Int) -> CGFloat { CGFloat((mixed >> shift) & 0xffff) / 65535 }
        if !moving && distance >= 180 && (mixed >> 2) & 7 < 3 {
            let shortLeg = 0.18 + 0.14 * unit(16)
            let along = mixed & 2 == 0 ? shortLeg : 1 - shortLeg
            // A point on the circle with this chord as diameter gives a right angle at the elbow.
            let height = sqrt(along * (1 - along)) * (0.82 + 0.26 * unit(32))
            let side: CGFloat = mixed & 1 == 0 ? 1 : -1
            for offset in [side * height, -side * height] {
                let elbow = CGPoint(x: delta.x * along - delta.y * offset, y: delta.y * along + delta.x * offset)
                if localBounds.contains(elbow) {
                    return (Self.roundedElbow(at: elbow, to: delta, halfWidth: 0.075 + 0.035 * unit(48)), 0)
                }
            }
        }
        let knot: CGFloat? = distance > 90 && mixed & 2 != 0 ? 0.55 + 0.15 * unit(32) : nil
        let firstSpan = knot ?? 1
        let baselineMiddle = Self.scale(delta, knot ?? 0.5)
        let baselineLast = Self.scale(delta, 1 - (1 - (knot ?? 0)) / 3)
        let baselineFirst = Self.scale(delta, firstSpan / 3)
        func build(_ first: CGPoint, _ middle: CGPoint, _ last: CGPoint) -> [Curve] {
            Self.build(destination: delta, first: first, middle: middle, last: last, knot: knot)
        }
        var inherited = CGPoint(x: initialVelocity.dx, y: initialVelocity.dy)
        let largest = max(abs(inherited.x), abs(inherited.y))
        let limit = span * 3 / duration
        if largest > limit { inherited = Self.scale(inherited, limit / largest) }
        let direction = CGPoint(x: delta.x / distance, y: delta.y / distance)
        let requestedFirst = Self.scale(inherited, CGFloat(duration) * firstSpan / 3)
        let projectedFirst = requestedFirst.x * direction.x + requestedFirst.y * direction.y
        let foldsShortPath = distance < 80 && projectedFirst > 2 * distance / 3
        let safeFirst: CGPoint
        let initialSpeed: CGFloat
        if moving {
            // A short forward retarget can carry speed in the clock while keeping its controls in chord order.
            let first = foldsShortPath
                ? Self.scale(requestedFirst, (distance / 3) / hypot(requestedFirst.x, requestedFirst.y))
                : requestedFirst
            let zeroVelocityBase = build(.zero, baselineMiddle, baselineLast)
            let requestedBase = build(first, baselineMiddle, baselineLast)
            let retained = Self.fittingScale(from: zeroVelocityBase, to: requestedBase, bounds: localBounds)
            safeFirst = Self.scale(first, retained)
            initialSpeed = hypot(inherited.x, inherited.y) * retained
        } else {
            safeFirst = baselineFirst
            initialSpeed = 0
        }
        let baseline = build(safeFirst, baselineMiddle, baselineLast)
        if foldsShortPath { return (baseline, initialSpeed) }
        let normal = CGPoint(x: -direction.y, y: direction.x)
        let lateralVelocity = inherited.x * normal.x + inherited.y * normal.y
        let followVelocity = moving && abs(lateralVelocity) > max(1, hypot(inherited.x, inherited.y) * 0.08)
        let side: CGFloat = followVelocity ? (lateralVelocity > 0 ? 1 : -1) : (mixed & 1 == 0 ? 1 : -1)
        let shortScale = min(1, distance / 80)
        let height = (0.22 + 0.14 * unit(16)) * shortScale
        func point(_ along: CGFloat, _ lateral: CGFloat) -> CGPoint {
            CGPoint(x: delta.x * along + normal.x * distance * lateral,
                    y: delta.y * along + normal.y * distance * lateral)
        }
        func candidate(_ side: CGFloat, constrainTangents: Bool) -> [Curve] {
            let reversalScale = shortScale * (knot == nil ? 1 : 0.6)
            var first = moving ? safeFirst : point(-(0.12 + 0.23 * unit(0)) * reversalScale,
                                                   side * height * (1.1 + 0.6 * unit(48)))
            let middle = point((knot ?? 0.6) + 0.03 + 0.06 * unit(0), side * height)
            let exitHeight = knot == nil ? 1.1 + 0.6 * unit(32) : 0.8 - 1.2 * unit(48)
            var last = point(1 + (0.12 + 0.23 * unit(32)) * reversalScale, side * height * exitHeight)
            if constrainTangents {
                if !moving { first = Self.clamp(first, to: localBounds) }
                last = Self.clamp(last, to: localBounds)
            }
            let result = build(first, middle, last)
            guard !moving else { return result }
            let projected = result.map { curve in
                Curve(lower: curve.lower, upper: curve.upper, controls: curve.controls.map { p in
                    CGPoint(x: p.x * direction.x + p.y * direction.y, y: p.x * normal.x + p.y * normal.y)
                })
            }
            let peak = projected.flatMap { Self.extrema($0.controls) }.map { abs($0.y) }.max() ?? 0
            let targetHeight = distance * height
            guard peak > 0, targetHeight > 0 else { return result }
            // Normalize visible excursion, since handle offsets are not the cubic's actual peak.
            let lateral = projected.map { curve in
                Curve(lower: curve.lower, upper: curve.upper, controls: curve.controls.map { CGPoint(x: $0.x, y: $0.y * targetHeight / peak) })
            }
            return lateral.map { curve in
                Curve(lower: curve.lower, upper: curve.upper, controls: curve.controls.map { p in
                    CGPoint(x: p.x * direction.x + p.y * normal.x, y: p.x * direction.y + p.y * normal.y)
                })
            }
        }
        var desired = candidate(side, constrainTangents: false)
        var fitted = Self.fittingScale(from: baseline, to: desired, bounds: localBounds)
        let opposite = candidate(-side, constrainTangents: false)
        let oppositeFit = Self.fittingScale(from: baseline, to: opposite, bounds: localBounds)
        if (!followVelocity && fitted < 0.8 || fitted < 0.25) && oppositeFit > fitted + 0.15 {
            desired = opposite
            fitted = oppositeFit
        }
        // Adjust unavailable endpoint tangents before flattening the entire detour against an edge.
        if fitted < 0.5 {
            for direction in [side, -side] {
                let constrained = candidate(direction, constrainTangents: true)
                let scale = Self.fittingScale(from: baseline, to: constrained, bounds: localBounds)
                if scale > fitted + 0.05 { desired = constrained; fitted = scale }
            }
        }
        return (Self.blend(baseline, desired, fitted), initialSpeed)
    }

    var endsAt: TimeInterval { startedAt + duration }

    func position(at now: TimeInterval) -> CGPoint { sample(at: now).position }

    func sample(at time: TimeInterval) -> Sample {
        guard time.isFinite, duration > 0, time < endsAt else {
            return Sample(position: to, velocity: .zero)
        }
        if time < startedAt { return Sample(position: from, velocity: .zero) }
        let t = Self.progress(elapsed: time - startedAt, duration: duration)
        guard let timingTable else {
            let timing = Self.progress(t, initialSpeed: 0)
            let progress = followingDrag ? t * t * (3 - 2 * t) : timing.position
            let speed = (followingDrag ? 6 * t * (1 - t) : timing.velocity) / duration
            let dx = to.x - from.x, dy = to.y - from.y
            return Sample(position: CGPoint(x: from.x + dx * progress, y: from.y + dy * progress),
                          velocity: CGVector(dx: dx * speed, dy: dy * speed))
        }

        let progress = Self.progress(t, initialSpeed: initialProgressSpeed)
        let (s, density) = timingTable.parameter(at: progress.position)
        let (position, tangent) = pathSample(at: s)
        let parameterSpeed = progress.velocity * (timingTable.totalWeight / density) / duration
        return Sample(position: position, velocity: CGVector(dx: tangent.x * parameterSpeed,
                                                            dy: tangent.y * parameterSpeed))
    }

    private func pathSample(at s: CGFloat) -> (position: CGPoint, tangent: CGPoint) {
        let curve = curves.first { s < $0.upper } ?? curves[curves.count - 1]
        let u = curve.parameter(at: s)
        let local = Self.evaluate(curve.controls, at: u)
        let tangent = Self.scale(Self.evaluate(Self.derivative(curve.controls), at: u), 1 / curve.range)
        // The extrema check bounds the path; clamp only floating-point residue from evaluation.
        let position = Self.clamp(CGPoint(x: from.x + local.x, y: from.y + local.y), to: bounds)
        return (position, tangent)
    }

    #if SELF_TEST_BUILD
    func uniformParameterSample(at s: CGFloat) -> Sample {
        let (position, tangent) = pathSample(at: s)
        return Sample(position: position, velocity: CGVector(dx: tangent.x / duration, dy: tangent.y / duration))
    }
    #endif

    // Starts from the current position and velocity, so a new destination bends the path mid-glide.
    func retarget(to point: CGPoint, at now: TimeInterval, bounds: CGRect? = nil,
                  reduceMotion: Bool, followingDrag: Bool = false, deadline: TimeInterval? = nil) -> Self {
        let bounds = bounds ?? self.bounds
        if Self.sameDestination(to, point),
           now >= endsAt || (bounds == self.bounds && !reduceMotion && deadline.map { $0 >= endsAt } != false) { return self }
        let current = sample(at: now)
        return Self(from: current.position, to: point, at: now, bounds: bounds, reduceMotion: reduceMotion,
                    followingDrag: followingDrag, seed: seed &+ 1, initialVelocity: current.velocity, deadline: deadline)
    }

    private static func roundedElbow(at elbow: CGPoint, to end: CGPoint, halfWidth: CGFloat) -> [Curve] {
        func lerp(_ a: CGPoint, _ b: CGPoint, _ t: CGFloat) -> CGPoint {
            CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
        }
        // Inset the tangent guides along the chord so the long legs ease into alignment with the turn.
        let lead = scale(end, 0.04), settle = scale(end, 0.98)
        let approach = hypot(elbow.x, elbow.y)
        let turn = approach / (approach + hypot(end.x - elbow.x, end.y - elbow.y))
        let entry = lerp(elbow, lead, halfWidth / turn)
        let exit = lerp(elbow, settle, halfWidth / (1 - turn))
        let incoming = lerp(elbow, entry, 1.0 / 3)
        let outgoing = lerp(elbow, exit, 1.0 / 3)
        // The midpoint bisects the two tangents. Thirds on each leg match acceleration at all three joins.
        let middle = lerp(incoming, outgoing, 0.5)
        return [Curve(lower: 0, upper: turn - halfWidth, controls: [.zero, lerp(lead, entry, 1.0 / 3), lerp(lead, entry, 2.0 / 3), entry]),
                Curve(lower: turn - halfWidth, upper: turn, controls: [entry, lerp(entry, incoming, 0.5), incoming, middle]),
                Curve(lower: turn, upper: turn + halfWidth, controls: [middle, outgoing, lerp(outgoing, exit, 0.5), exit]),
                Curve(lower: turn + halfWidth, upper: 1, controls: [exit, lerp(exit, settle, 1.0 / 3), lerp(exit, settle, 2.0 / 3), end])]
    }

    private static func build(destination: CGPoint, first: CGPoint, middle: CGPoint, last: CGPoint, knot: CGFloat?) -> [Curve] {
        guard let s = knot else { return [Curve(lower: 0, upper: 1, controls: [.zero, first, last, destination])] }
        let r = 1 - s
        // Shared derivative g solves C2 after dividing each cubic's derivatives by its parameter span.
        let g = CGPoint(x: (s * s * (last.x - middle.x) - r * r * (first.x - middle.x)) / (2 * s * r),
                        y: (s * s * (last.y - middle.y) - r * r * (first.y - middle.y)) / (2 * s * r))
        let before = CGPoint(x: middle.x - s * g.x, y: middle.y - s * g.y)
        let after = CGPoint(x: middle.x + r * g.x, y: middle.y + r * g.y)
        return [Curve(lower: 0, upper: s, controls: [.zero, first, before, middle]),
                Curve(lower: s, upper: 1, controls: [middle, after, last, destination])]
    }

    static func progress(_ t: CGFloat, initialSpeed a: CGFloat) -> (position: CGFloat, velocity: CGFloat) {
        if a > 1.8 {
            guard t < 1 else { return (1, 0) }
            // Evaluate 1 - (1 - t)^a * (1 - t^2) and its derivative via log1p so tiny t keeps full precision.
            let logRemaining = log1p(-t)
            let position = -expm1(a * logRemaining + log1p(-t * t))
            let velocity = exp(a * logRemaining) * (a + (a + 2) * t)
            return (position, velocity)
        }
        let position = a * t + (10 - 6 * a) * t * t * t + (8 * a - 15) * pow(t, 4) + (6 - 3 * a) * pow(t, 5)
        let h = a + 2 * a * t + (30 - 15 * a) * t * t
        let velocity = (1 - t) * (1 - t) * h
        return (min(1, max(0, position)), velocity)
    }

    private static func blend(_ first: [Curve], _ second: [Curve], _ amount: CGFloat) -> [Curve] {
        zip(first, second).map { a, b in
            Curve(lower: a.lower, upper: a.upper, controls: zip(a.controls, b.controls).map { p, q in
                CGPoint(x: p.x * (1 - amount) + q.x * amount, y: p.y * (1 - amount) + q.y * amount)
            })
        }
    }

    private static func fittingScale(from baseline: [Curve], to desired: [Curve], bounds: CGRect) -> CGFloat {
        if fits(desired, bounds: bounds) { return 1 }
        var lower: CGFloat = 0, upper: CGFloat = 1
        // A rectangle is convex, so feasibility stays monotone when blending from a bounded baseline.
        for _ in 0..<24 {
            let middle = (lower + upper) / 2
            if fits(blend(baseline, desired, middle), bounds: bounds) { lower = middle } else { upper = middle }
        }
        return lower
    }

    private static func fits(_ curves: [Curve], bounds: CGRect) -> Bool {
        let tolerance = hypot(bounds.width, bounds.height) * 1e-11
        for curve in curves {
            guard curve.controls.allSatisfy(finite) else { return false }
            for point in extrema(curve.controls) {
                if !finite(point) || point.x < bounds.minX - tolerance || point.x > bounds.maxX + tolerance ||
                    point.y < bounds.minY - tolerance || point.y > bounds.maxY + tolerance { return false }
            }
        }
        return true
    }

    private static func extrema(_ controls: [CGPoint]) -> [CGPoint] {
        var parameters: [CGFloat] = [0, 1]
        for axis in 0...1 {
            let p = controls.map { axis == 0 ? $0.x : $0.y }
            let d = zip(p, p.dropFirst()).map { $1 - $0 }
            let scale = d.map { abs($0) }.max() ?? 0
            if scale == 0 { continue }
            let x = d[0] / scale, y = d[1] / scale, z = d[2] / scale
            let a = x - 2 * y + z, b = 2 * (y - x), c = x
            if abs(a) < 1e-14 {
                if abs(b) > 1e-14 { parameters.append(-c / b) }
            } else {
                let discriminant = b * b - 4 * a * c
                if discriminant >= 0 {
                    let q = -0.5 * (b + (b >= 0 ? 1 : -1) * sqrt(discriminant))
                    parameters.append(q / a)
                    if q != 0 { parameters.append(c / q) }
                }
            }
        }
        return parameters.filter { $0 >= 0 && $0 <= 1 }.map { evaluate(controls, at: $0) }
    }

    private static func finite(_ point: CGPoint) -> Bool { point.x.isFinite && point.y.isFinite }
    private static func scale(_ point: CGPoint, _ scale: CGFloat) -> CGPoint { CGPoint(x: point.x * scale, y: point.y * scale) }
    private static func clamp(_ point: CGPoint, to bounds: CGRect) -> CGPoint {
        CGPoint(x: min(bounds.maxX, max(bounds.minX, point.x)), y: min(bounds.maxY, max(bounds.minY, point.y)))
    }
    private static func mixed(_ seed: UInt64) -> UInt64 {
        var value = seed &+ 0x9e3779b97f4a7c15
        value = (value ^ (value >> 30)) &* 0xbf58476d1ce4e5b9
        value = (value ^ (value >> 27)) &* 0x94d049bb133111eb
        return value ^ (value >> 31)
    }
    private static func derivative(_ points: [CGPoint]) -> [CGPoint] {
        let degree = CGFloat(points.count - 1)
        return zip(points, points.dropFirst()).map { first, second in
            CGPoint(x: (second.x - first.x) * degree, y: (second.y - first.y) * degree)
        }
    }
    private static func evaluate(_ controls: [CGPoint], at t: CGFloat) -> CGPoint {
        var points = controls
        for count in stride(from: points.count - 1, through: 1, by: -1) {
            for index in 0..<count {
                points[index] = CGPoint(x: points[index].x * (1 - t) + points[index + 1].x * t,
                                        y: points[index].y * (1 - t) + points[index + 1].y * t)
            }
        }
        return points[0]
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
    private static let maximumQueuedDrags = 8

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
        var nextFeedback: WindowInput.PointerFeedback?
        var minimumPressEndsAt: TimeInterval {
            visibleSince.map { $0 + PointerAnimation.minimumPressDuration } ?? .infinity
        }

        init(button: WindowInput.Button, start: CGPoint) {
            self.button = button
            self.start = start
            destination = start
        }
    }

    static let idleDuration: TimeInterval = 2.8
    static let fadeDuration: TimeInterval = 0.2

    private var motion: PointerMotion
    private var drag: Drag?
    private var queuedDrags: [Drag] = []
    private var idleSince: TimeInterval?
    private(set) var click: Pulse?
    private(set) var scroll: Pulse?

    var bounds: CGRect

    init(point: CGPoint, now: TimeInterval, bounds: CGRect, seed: UInt64 = 0) {
        self.bounds = bounds
        motion = PointerMotion(from: point, to: point, at: now, bounds: bounds, reduceMotion: true, seed: seed)
    }

    var pressed: WindowInput.Button? { drag?.visibleSince == nil ? nil : drag?.button }
    var nextSeed: UInt64 { motion.seed &+ 1 }

    func position(at now: TimeInterval) -> CGPoint { motion.position(at: now) }

    func isAnimating(at now: TimeInterval) -> Bool {
        now < motion.endsAt || drag != nil || !queuedDrags.isEmpty || click != nil || scroll != nil
    }

    func idleOpacity(at now: TimeInterval, reduceMotion: Bool) -> CGFloat {
        guard !reduceMotion, !isAnimating(at: now), let idleSince else { return 1 }
        let remaining = Self.idleDuration - (now - idleSince)
        return min(1, max(0, remaining / Self.fadeDuration))
    }

    func shouldDismiss(at now: TimeInterval) -> Bool {
        guard !isAnimating(at: now), let idleSince else { return false }
        return now - idleSince >= Self.idleDuration
    }

    func needsHighFrequency(at now: TimeInterval, reduceMotion: Bool) -> Bool {
        if isAnimating(at: now) { return true }
        guard !reduceMotion, let idleSince else { return false }
        return now - idleSince >= Self.idleDuration - Self.fadeDuration
    }

    mutating func receive(_ feedback: WindowInput.PointerFeedback, at now: TimeInterval, reduceMotion: Bool) {
        idleSince = nil
        let point = feedback.point
        switch feedback {
        case .approach(_, let deadline):
            // Input on a binding is serialized, so any drag still animating has already been dispatched.
            drag = nil
            queuedDrags.removeAll()
            motion = motion.retarget(to: point, at: now, bounds: bounds, reduceMotion: reduceMotion, deadline: deadline)
        case .dragStart(_, let button):
            let next = Drag(button: button, start: point)
            if drag != nil {
                if let tail = queuedDrags.indices.last {
                    queuedDrags[tail].ended = true
                } else {
                    drag?.ended = true
                }
                if queuedDrags.count == Self.maximumQueuedDrags { queuedDrags.removeFirst() }
                queuedDrags.append(next)
            } else {
                beginDrag(next, at: now, reduceMotion: reduceMotion)
            }
        case .dragMove, .dragEnd:
            let ended: Bool
            if case .dragEnd = feedback { ended = true } else { ended = false }
            if let tail = queuedDrags.indices.last {
                queuedDrags[tail].destination = point
                if ended { queuedDrags[tail].ended = true }
            } else {
                drag?.destination = point
                if ended { drag?.ended = true }
                if pressed != nil {
                    motion = motion.retarget(to: point, at: now, bounds: bounds, reduceMotion: reduceMotion, followingDrag: true)
                }
            }
        case .dragCancel:
            drag = nil
            queuedDrags.removeAll()
            motion = motion.retarget(to: point, at: now, bounds: bounds, reduceMotion: reduceMotion)
        case .move, .click, .scroll:
            if let tail = queuedDrags.indices.last {
                queuedDrags[tail].nextFeedback = feedback
                return
            }
            if drag != nil {
                drag?.nextFeedback = feedback
                return
            }
            motion = motion.retarget(to: point, at: now, bounds: bounds, reduceMotion: reduceMotion)
            let arrival = max(now, motion.endsAt)
            switch feedback {
            case .click(_, let button, let count):
                let continuingMultiClick = count > 1 && click.map {
                    $0.startedAt > now && PointerMotion.sameDestination($0.point, point)
                } == true
                let startedAt = continuingMultiClick ? arrival : (click?.hasEnded(at: now) == false ? now : arrival)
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
            if !queuedDrags.isEmpty {
                let next = queuedDrags.removeFirst()
                beginDrag(next, at: now, reduceMotion: reduceMotion)
            } else {
                self.drag = nil
                if let next = drag.nextFeedback {
                    receive(next, at: now, reduceMotion: reduceMotion)
                }
            }
        }
        if let drag, drag.visibleSince == nil, now >= motion.endsAt {
            // Keep the approach to the drag start even when the entire drag arrives before a frame.
            self.drag?.visibleSince = now
            motion = motion.retarget(to: drag.destination, at: now, bounds: bounds, reduceMotion: reduceMotion, followingDrag: true)
        }
        if click?.hasEnded(at: now) == true { click = nil }
        if scroll?.hasEnded(at: now) == true { scroll = nil }
        if isAnimating(at: now) {
            idleSince = nil
        } else if idleSince == nil {
            idleSince = now
        }
    }

    private mutating func beginDrag(_ drag: Drag, at now: TimeInterval, reduceMotion: Bool) {
        self.drag = drag
        motion = motion.retarget(to: drag.start, at: now, bounds: bounds, reduceMotion: reduceMotion)
    }
}
