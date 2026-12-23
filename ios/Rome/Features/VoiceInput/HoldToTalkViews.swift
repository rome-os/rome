import SwiftUI

/// The message field's row while it takes speech instead of typing: hold it to
/// talk, or tap it to talk hands-free. It hands on each touch as it happens,
/// because listening starts as the finger goes down.
struct HoldToTalkBar: View {
    enum Touch {
        /// The finger is down, this far from where it went down, which was
        /// this far right of the bar's middle.
        case at(CGSize, Date, CGFloat)
        /// The same at the last point, which `at` may not have reported.
        case lifted(CGSize, Date)
        /// The system took the touch. Also comes after `lifted`, when it says nothing new.
        case cancelled
    }

    /// False during a hold: the panel shows instead, and this only keeps the touch.
    let shown: Bool
    let onTouch: (Touch) -> Void
    /// VoiceOver's activation, which is always a tap.
    let onActivate: () -> Void

    @GestureState private var touching = false
    @State private var middle: CGFloat = 0

    var body: some View {
        Text("Hold to talk")
            .romeFont(16, .semibold)
            .foregroundStyle(Palette.fg)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            // Clear of a second control at the right.
            .padding(.horizontal, 44)
            .frame(maxWidth: .infinity)
            .frame(height: Self.height)
            .opacity(!shown ? 0 : touching ? 0.5 : 1)
            .contentShape(Rectangle())
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).midX } action: { middle = $0 }
            // Read in screen space: the field grows under the finger.
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($touching) { _, touching, _ in touching = true }
                    .onChanged { onTouch(.at($0.translation, $0.time, $0.startLocation.x - middle)) }
                    .onEnded { onTouch(.lifted($0.translation, $0.time)) }
            )
            // `onEnded` never runs for a touch the system takes; this does.
            .onChange(of: touching) { _, now in if !now { onTouch(.cancelled) } }
            .accessibilityElement()
            .accessibilityLabel("Start voice input")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction(.default, onActivate)
            .accessibilityIdentifier("voice-input")
            .accessibilityHidden(!shown)
    }

    static let height: CGFloat = 50
}

/// What letting go does now, between Cancel and Edit. It fades from one line
/// to the next in place.
struct HoldStatus: View {
    static let height: CGFloat = 60

    let target: ReleaseTarget

    var body: some View {
        ZStack {
            switch target {
            case .send: line("Release to send", Palette.primaryText)
            case .cancel: line("Release to cancel", Palette.destructive)
            case .edit: line("Release to edit", Palette.fg)
            }
        }
        .animation(.easeOut(duration: 0.15), value: target)
        .accessibilityIdentifier("hold-status")
    }

    private func line(_ text: LocalizedStringKey, _ color: Color) -> some View {
        Text(text)
            .romeFont(16, .semibold)
            .foregroundStyle(color)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .minimumScaleFactor(0.7)
            // Clear of a circle the drop has filled.
            .frame(width: 2 * (ReleaseTarget.editSpot.x - 40), height: Self.height)
            .transition(.opacity)
    }
}

/// The held bar as a drop of water. It grows from the field's middle wherever
/// the finger went down, so Cancel and Edit are equally far. It moves with the
/// finger, stays joined to its place by a thinning neck, and lets go once it
/// reaches Cancel or Edit. Colors never blend: the drop covers the gray
/// circles, and a target's color spreads over it from its middle. Decoration
/// only: `HoldStatus` says what letting go does.
struct HoldDrop: View {
    let motion: HoldMotion
    let target: ReleaseTarget

    static let size = CGSize(width: 336, height: 172)
    /// The drop's place: this far above the view's bottom, in its middle.
    static let inset: CGFloat = 48
    /// The same above the field's bottom.
    static let floor: CGFloat = 40
    private static let headRadius: CGFloat = 32
    private static let spotRadius: CGFloat = 22

    private enum Symbol: Hashable { case microphone, cancel, edit, cancelGray, editGray, cancelName, editName }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation) { timeline in
            Canvas { context, size in
                motion.advance(to: timeline.date, target: target, still: reduceMotion)
                context.translateBy(x: size.width / 2, y: size.height - Self.inset)
                draw(in: &context)
            } symbols: {
                Image(systemName: "mic").romeFont(24, .medium).foregroundStyle(.white).tag(Symbol.microphone)
                Image(systemName: "xmark").romeFont(20, .semibold).foregroundStyle(.white).tag(Symbol.cancel)
                Image(systemName: "pencil").romeFont(22, .semibold).foregroundStyle(Palette.bg).tag(Symbol.edit)
                Image(systemName: "xmark").romeFont(16, .medium).foregroundStyle(Palette.sub).tag(Symbol.cancelGray)
                Image(systemName: "pencil").romeFont(18, .medium).foregroundStyle(Palette.sub).tag(Symbol.editGray)
                Text("Cancel").romeFont(13).foregroundStyle(Palette.sub).tag(Symbol.cancelName)
                Text("Edit").romeFont(13).foregroundStyle(Palette.sub).tag(Symbol.editName)
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        // The circles do not grow with the text size, so what is in them stops early.
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Draws around the drop's place at the origin.
    private func draw(in context: inout GraphicsContext) {
        let scale = max(0, motion.springs.size.value)
        let head = Disc(center: motion.head, radius: Self.headRadius * scale)
        let far = Self.distance(motion.head, motion.tail)
        let tail = Disc(center: motion.tail, radius: max(13, 25 - far * 0.13) * scale)
        for (spot, out, icon, name) in [
            (ReleaseTarget.editSpot, motion.springs.edit.value, Symbol.editGray, Symbol.editName),
            (ReleaseTarget.cancelSpot, motion.springs.cancel.value, Symbol.cancelGray, Symbol.cancelName),
        ] {
            let circle = Disc(center: CGPoint(x: spot.x * out, y: spot.y * out), radius: Self.spotRadius * min(1.1, max(0, out)))
            context.fill(circle.path, with: .color(Palette.holdSpot))
            if let neck = Self.neck(head, circle, reach: 16, pull: 0.5) { context.fill(neck, with: .color(Palette.holdSpot)) }
            // The drop is about to cover them: the icon and the name go first.
            let near = Self.distance(head.center, circle.center)
            stamp(icon, at: circle.center, opacity: (near - 42) / 16, in: context)
            let below = CGPoint(x: circle.center.x, y: circle.center.y + 33)
            stamp(name, at: below, opacity: min(out * 2 - 1, (Self.distance(head.center, below) - 45) / 13), in: context)
        }
        context.drawLayer { layer in
            layer.fill(head.path, with: .color(Palette.primary))
            layer.fill(tail.path, with: .color(Palette.primary))
            if let neck = Self.neck(head, tail, reach: 96, pull: 0.8) { layer.fill(neck, with: .color(Palette.primary)) }
            layer.blendMode = .sourceAtop
            for (spread, color) in [(motion.springs.cancelColor.value, Palette.holdCancel), (motion.springs.editColor.value, Palette.holdEdit)] where spread > 0.01 {
                let whole = head.radius + far + 16
                layer.fill(Disc(center: head.center, radius: whole * min(1, spread)).path, with: .color(color))
            }
        }
        let cancel = motion.springs.cancelColor.value
        let edit = motion.springs.editColor.value
        stamp(.microphone, at: head.center, opacity: min(scale, 1 - 1.6 * max(cancel, edit)), in: context)
        stamp(.cancel, at: head.center, opacity: cancel * 1.6 - 0.6, in: context)
        stamp(.edit, at: head.center, opacity: edit * 1.6 - 0.6, in: context)
    }

    private func stamp(_ symbol: Symbol, at point: CGPoint, opacity: CGFloat, in context: GraphicsContext) {
        guard opacity > 0, let resolved = context.resolveSymbol(id: symbol) else { return }
        var context = context
        context.opacity = Double(min(1, opacity))
        context.draw(resolved, at: point)
    }

    struct Disc {
        var center: CGPoint
        var radius: CGFloat

        var path: Path {
            Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
        }
    }

    static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }

    /// The neck that joins two circles as water does, nil when one lies inside
    /// the other or the gap between them is over `reach`. It is a four-cornered
    /// shape with two corners on each circle. `pull`, 0 to 1, is how far round
    /// each circle the corners start, and they close in as the gap grows.
    static func neck(_ a: Disc, _ b: Disc, reach: CGFloat, pull: CGFloat) -> Path? {
        let gap = distance(a.center, b.center)
        let radii = a.radius + b.radius
        guard a.radius > 0, b.radius > 0, gap > abs(a.radius - b.radius), gap < radii + reach else { return nil }
        // Half the angle each circle has inside the other.
        var insideA: CGFloat = 0
        var insideB: CGFloat = 0
        if gap < radii {
            insideA = acos((a.radius * a.radius + gap * gap - b.radius * b.radius) / (2 * a.radius * gap))
            insideB = acos((b.radius * b.radius + gap * gap - a.radius * a.radius) / (2 * b.radius * gap))
        }
        let width = pull * min(1, (radii + reach - gap) / reach)
        let toward = atan2(b.center.y - a.center.y, b.center.x - a.center.x)
        // Where a straight line touches both circles.
        let tangent = acos((a.radius - b.radius) / gap)
        let angleA = insideA + (tangent - insideA) * width
        let angleB = .pi - insideB - (.pi - insideB - tangent) * width

        func point(_ center: CGPoint, _ angle: CGFloat, _ length: CGFloat) -> CGPoint {
            CGPoint(x: center.x + length * cos(angle), y: center.y + length * sin(angle))
        }
        let a1 = point(a.center, toward + angleA, a.radius)
        let a2 = point(a.center, toward - angleA, a.radius)
        let b1 = point(b.center, toward + angleB, b.radius)
        let b2 = point(b.center, toward - angleB, b.radius)
        // Each side leaves its circles along their edges, so the outline has no corner.
        let bend = min(width * 2.4, distance(a1, b1) / radii) * min(1, gap * 2 / radii)
        let quarter = CGFloat.pi / 2
        var path = Path()
        path.move(to: a1)
        path.addCurve(to: b1, control1: point(a1, toward + angleA - quarter, a.radius * bend),
                      control2: point(b1, toward + angleB + quarter, b.radius * bend))
        path.addLine(to: b2)
        path.addCurve(to: a2, control1: point(b2, toward - angleB - quarter, b.radius * bend),
                      control2: point(a2, toward - angleA + quarter, a.radius * bend))
        path.closeSubpath()
        return path
    }
}
