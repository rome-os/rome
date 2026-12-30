import SwiftUI

/// The line above the field that says how to hold, with its ×.
struct HoldHintLine: View {
    let text: LocalizedStringKey
    let onClose: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Text(text)
                .romeFont(13)
                .foregroundStyle(Palette.sub)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .romeFont(11, .semibold)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 32, height: 32)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Close")
        }
        .accessibilityIdentifier("hold-hint")
    }
}

/// Lies over the text of an empty message field and takes its touches while
/// `holds`: a tap opens the keyboard, and a finger that stays talks. The text
/// view's own recognizers never see them. Beside those, a long press on it
/// starts late or not at all, and the keyboard or the edit menu may come up.
struct HoldField: UIViewRepresentable {
    let holds: Bool
    /// A finger went down, on what may become a tap or a hold.
    let onDown: () -> Void
    let onTap: () -> Void
    /// Gets the touch of a hold, from when it has stayed for `HoldPress.delay`.
    /// One that lifts or moves away sooner is a tap or a swipe.
    let onTouch: (VoiceInputTouch) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> Surface {
        let view = Surface()
        view.addGestureRecognizer(UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped)))
        let hold = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.held))
        hold.minimumPressDuration = Double(HoldPress.delay.components.attoseconds) / 1e18
        view.addGestureRecognizer(hold)
        return view
    }

    func updateUIView(_ view: Surface, context: Context) {
        context.coordinator.parent = self
        view.onDown = onDown
        view.holds = holds && context.environment.isEnabled
    }

    /// Asked only until a hold starts, so it goes on though listening makes
    /// the field one that starts none. With VoiceOver, touches stay the
    /// text view's.
    final class Surface: UIView {
        var holds = false
        var onDown: (() -> Void)?
        /// When the last finger went down.
        private(set) var downAt = Date.now

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesBegan(touches, with: event)
            if let finger = touches.first { downAt = finger.time }
            onDown?()
        }

        override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
            holds && !UIAccessibility.isVoiceOverRunning && super.point(inside: point, with: event)
        }

        /// Asked once more before a touch counts: a draft that came back under
        /// the finger would be sent with the words.
        override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool { holds }
    }

    @MainActor
    final class Coordinator: NSObject {
        var parent: HoldField
        private var start = CGPoint.zero

        init(parent: HoldField) { self.parent = parent }

        @objc func tapped() { parent.onTap() }

        @objc func held(_ hold: UILongPressGestureRecognizer) {
            let point = hold.location(in: nil)
            if hold.state == .began { start = point }
            let travel = CGSize(width: point.x - start.x, height: point.y - start.y)
            let downAt = (hold.view as? Surface)?.downAt ?? .now
            let finger = VoiceInputTouch.Finger(start: start, travel: travel, downAt: downAt, time: .now)
            switch hold.state {
            case .began, .changed: parent.onTouch(.at(finger))
            case .ended: parent.onTouch(.lifted(finger))
            default: parent.onTouch(.cancelled)
            }
        }
    }
}

/// Room under the message field for the arc. It grows frame by frame, so the
/// chat above moves with the field instead of jumping to the end.
struct HoldLift: ViewModifier, Animatable {
    var room: CGFloat

    nonisolated var animatableData: CGFloat {
        get { room }
        set { room = newValue }
    }

    func body(content: Content) -> some View {
        content.padding(.bottom, room)
    }
}

/// What the finger holds: the bottom of the screen under a wide arc, which says
/// what letting go does, and around it Cancel and Edit, which grow and brighten
/// as the finger comes near. Laid out by `HoldArc`, moved by `HoldMotion`.
struct HoldArcView: View {
    let motion: HoldMotion
    let target: ReleaseTarget?

    /// The drawing's reach above the hold area's bottom edge, with room for
    /// Cancel or Edit to grow, and below it, under the keyboard's round corners.
    static let above = HoldArc.lift + 24
    static let below: CGFloat = 60
    /// How much thicker the picked half of the ring is.
    private static let growth: CGFloat = 7
    /// The angle of a circle's top.
    private static let top = -Double.pi / 2

    private enum Symbol: Hashable { case send, cancel, edit, cancelName, cancelPicked, editName, editPicked }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var status: LocalizedStringKey {
        switch target {
        case .cancel: "Release to cancel"
        case .edit: "Release to edit"
        case .send, nil: "Release to send"
        }
    }

    var body: some View {
        TimelineView(.animation) { timeline in
            Canvas { context, size in
                motion.advance(to: timeline.date, target: target, still: reduceMotion)
                context.translateBy(x: size.width / 2, y: Self.above)
                draw(in: context)
            } symbols: {
                line("Release to send", Palette.fg).tag(Symbol.send)
                line("Release to cancel", Palette.holdMuted).tag(Symbol.cancel)
                line("Release to edit", Palette.holdMuted).tag(Symbol.edit)
                line("Cancel", Palette.holdMuted).tag(Symbol.cancelName)
                line("Cancel", Palette.holdCancel).tag(Symbol.cancelPicked)
                line("Edit", Palette.holdMuted).tag(Symbol.editName)
                line("Edit", Palette.fg).tag(Symbol.editPicked)
            }
        }
        .frame(width: motion.arc.width, height: Self.above + Self.below)
        // The arc does not grow with the text size, so what is in it stops early.
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .allowsHitTesting(false)
        .accessibilityElement()
        .accessibilityLabel(status)
        .accessibilityIdentifier("hold-status")
    }

    private func line(_ text: LocalizedStringKey, _ color: Color) -> some View {
        Text(text).romeFont(17, .semibold).foregroundStyle(color).lineLimit(1)
    }

    /// Draws around the middle of the hold area's bottom edge at the origin.
    private func draw(in context: GraphicsContext) {
        var context = context
        let springs = motion.springs
        let area = reduceMotion ? 1 : springs.area.value
        if reduceMotion { context.opacity = Double(min(1, max(0, springs.area.value))) }
        let radius = motion.arc.radius
        // Down, the area and its shadow are clear of the screen.
        let center = CGPoint(x: 0, y: radius - HoldArc.height + (1 - area) * (HoldArc.height + 26))
        // The ring comes out from behind the hold area.
        drawHalf(-1, glow: motion.cancelGlow, name: .cancelName, picked: .cancelPicked, center: center, in: context)
        drawHalf(1, glow: motion.editGlow, name: .editName, picked: .editPicked, center: center, in: context)

        let reach = Self.angle(to: motion.arc.width / 2 + 40, radius: radius)
        var path = Path()
        path.addArc(center: center, radius: radius, startAngle: .radians(Self.top - reach), endAngle: .radians(Self.top + reach), clockwise: false)
        path.addLine(to: CGPoint(x: motion.arc.width / 2 + 40, y: Self.below + 40))
        path.addLine(to: CGPoint(x: -motion.arc.width / 2 - 40, y: Self.below + 40))
        path.closeSubpath()
        fill(path, glow: 1 - springs.out.value, center: center, from: radius - HoldArc.height, to: radius, in: context)

        let middle = CGPoint(x: 0, y: center.y - radius + HoldArc.height * 0.47)
        for (symbol, spring) in [(Symbol.send, springs.send), (.cancel, springs.cancel), (.edit, springs.edit)] {
            // One line is gone before the next shows, and none crosses the home indicator.
            stamp(symbol, at: middle, opacity: min(spring.value * 2 - 1, area * 2.6 - 1.6), in: context)
        }
    }

    /// One half of the ring: `side` is -1 for Cancel on the left, 1 for Edit.
    private func drawHalf(_ side: CGFloat, glow: CGFloat, name: Symbol, picked: Symbol, center: CGPoint, in context: GraphicsContext) {
        var context = context
        let ring = reduceMotion ? 1 : motion.springs.ring.value
        context.opacity *= Double(min(1, max(0, ring * 1.25 - 0.1)))
        guard context.opacity > 0 else { return }
        let growth = reduceMotion ? 0 : glow
        let thickness = HoldArc.band + Self.growth * growth
        let inner = motion.arc.radius + HoldArc.gap - (1 - ring) * (HoldArc.band + HoldArc.gap + 10)
        let outer = inner + thickness
        let middle = (inner + outer) / 2
        // Drawn on the right and mirrored for Cancel.
        let cut = HoldArc.split / 2 + thickness / 2 - 3 * growth
        let start = Self.top + Double(cut / middle)
        let end = Self.top + Self.angle(to: motion.arc.width / 2 + 40, radius: middle)
        let cap = CGPoint(x: middle * CGFloat(cos(start)), y: center.y + middle * CGFloat(sin(start)))
        var path = Path()
        path.addArc(center: center, radius: outer, startAngle: .radians(start), endAngle: .radians(end), clockwise: false)
        path.addArc(center: center, radius: inner, startAngle: .radians(end), endAngle: .radians(start), clockwise: true)
        path.addArc(center: cap, radius: thickness / 2, startAngle: .radians(start + Double.pi), endAngle: .radians(start + 2 * Double.pi), clockwise: false)
        path.closeSubpath()
        if side < 0 { path = path.applying(CGAffineTransform(scaleX: -1, y: 1)) }
        fill(path, glow: glow, center: center, from: inner, to: outer, in: context)

        // The name leans with the arc, in the middle of the half's width.
        let lean = side * ((motion.arc.width + HoldArc.split) / 4 + 4) / middle
        context.translateBy(x: middle * sin(lean), y: center.y - middle * cos(lean))
        context.rotate(by: .radians(Double(lean)))
        context.scaleBy(x: 1 + 0.07 * growth, y: 1 + 0.07 * growth)
        if glow < 0.99 { stamp(name, at: .zero, opacity: 1, in: context) }
        stamp(picked, at: .zero, opacity: glow, in: context)
    }

    /// Fills one part, from its resting gray to bright at `glow` 1, with a thin
    /// light along its upper edge.
    private func fill(_ path: Path, glow: CGFloat, center: CGPoint, from inner: CGFloat, to outer: CGFloat, in context: GraphicsContext) {
        context.fill(path, with: .color(Palette.holdRest))
        light(path, Palette.holdRestEdge, center: center, outer: outer, in: context)
        guard glow > 0.01 else { return }
        var bright = context
        bright.opacity *= Double(min(1, glow))
        var raised = bright
        raised.addFilter(.shadow(color: Palette.cardShadow.opacity(0.5), radius: 9))
        raised.fill(path, with: .radialGradient(Gradient(colors: [Palette.holdLow, Palette.holdHigh]), center: center, startRadius: inner, endRadius: outer))
        light(path, Palette.holdEdge, center: center, outer: outer, in: bright)
    }

    private func light(_ path: Path, _ color: Color, center: CGPoint, outer: CGFloat, in context: GraphicsContext) {
        var context = context
        context.clip(to: path)
        let fade = Gradient(stops: [
            .init(color: color.opacity(0), location: 0),
            .init(color: color.opacity(0.28), location: 0.72),
            .init(color: color, location: 1),
        ])
        context.stroke(path, with: .radialGradient(fade, center: center, startRadius: outer - 5, endRadius: outer), lineWidth: 12)
    }

    private func stamp(_ symbol: Symbol, at point: CGPoint, opacity: CGFloat, in context: GraphicsContext) {
        guard opacity > 0, let resolved = context.resolveSymbol(id: symbol) else { return }
        var context = context
        context.opacity *= Double(min(1, opacity))
        context.draw(resolved, at: point)
    }

    /// How far round a circle of `radius` a point `across` from its top is.
    private static func angle(to across: CGFloat, radius: CGFloat) -> Double {
        asin(Double(min(1, across / radius)))
    }
}
