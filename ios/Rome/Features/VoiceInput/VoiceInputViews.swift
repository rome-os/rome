import SwiftUI
import UIKit

/// A touch that may be a hold, on the microphone or on the empty message field.
enum VoiceInputTouch {
    struct Finger {
        /// Where it went down, on the screen, and how far it is from there now.
        var start: CGPoint
        var travel: CGSize
        /// When it went down, and when this is from.
        var downAt: Date
        var time: Date
    }

    /// The finger is down.
    case at(Finger)
    /// The same at the last point, which `at` may not have reported.
    case lifted(Finger)
    /// The system took the touch.
    case cancelled
}

/// The microphone beside the message field: one tap starts listening, one
/// stops it, and a hold talks until the finger lifts. It hands on each touch
/// as it happens, because listening starts as the finger goes down.
/// `TouchSurface` reads it: SwiftUI reports a still finger about 80 ms late.
struct VoiceInputButton: View {
    let state: VoiceInputController.State
    /// A hold is on: `HoldArcView` takes the microphone's place.
    var held = false
    let onTouch: (VoiceInputTouch) -> Void
    /// VoiceOver's activation, which is always a tap.
    let onActivate: () -> Void

    @State private var touching = false

    private var label: LocalizedStringKey {
        switch state {
        case .idle: "Start voice input"
        case .listening: "Stop voice input"
        case .finishing: "Finishing voice input"
        }
    }

    var body: some View {
        Image(systemName: state == .listening ? "stop.circle.fill" : "mic")
            .romeFont(17, .medium)
            .foregroundStyle(Palette.sub)
            .opacity(held ? 0 : state == .finishing ? 0.5 : 1)
            .scaleEffect(touching ? 0.9 : 1)
            .animation(.spring(response: 0.25, dampingFraction: 0.8), value: touching)
            .frame(width: 36, height: 36)
            .overlay {
                TouchSurface { touch in
                    if case .at = touch { touching = true } else { touching = false }
                    onTouch(touch)
                }
            }
            .disabled(state == .finishing)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityAddTraits(state == .listening ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction(.default, onActivate)
            .accessibilityIdentifier("voice-input")
    }
}

extension UITouch {
    /// `timestamp` on the clock `Date` uses.
    var time: Date { Date(timeIntervalSinceNow: timestamp - ProcessInfo.processInfo.systemUptime) }
}

/// Hands on each touch on it as UIKit has it, from the finger going down.
/// Read in the window: the field grows under the finger.
struct TouchSurface: UIViewRepresentable {
    let onTouch: (VoiceInputTouch) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onTouch: onTouch) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.addGestureRecognizer(Recognizer(target: context.coordinator, action: #selector(Coordinator.touched)))
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.onTouch = onTouch
        view.gestureRecognizers?.first?.isEnabled = context.environment.isEnabled
    }

    /// Follows the first finger, from the moment it is down.
    final class Recognizer: UIGestureRecognizer {
        private(set) var start = CGPoint.zero
        private(set) var downAt = Date.now
        /// When the finger's last change happened.
        private(set) var time = Date.now
        private weak var finger: UITouch?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            guard finger == nil, let first = touches.first else { return touches.forEach { ignore($0, for: event) } }
            touches.subtracting([first]).forEach { ignore($0, for: event) }
            finger = first
            start = first.location(in: nil)
            downAt = first.time
            follow(first, .began)
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
            if let finger { follow(finger, .changed) }
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
            if let finger { follow(finger, .ended) }
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .cancelled }

        override func reset() {
            super.reset()
            finger = nil
        }

        private func follow(_ touch: UITouch, _ next: UIGestureRecognizer.State) {
            time = touch.time
            state = next
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        var onTouch: (VoiceInputTouch) -> Void

        init(onTouch: @escaping (VoiceInputTouch) -> Void) { self.onTouch = onTouch }

        @objc func touched(_ touch: Recognizer) {
            let point = touch.location(in: nil)
            let travel = CGSize(width: point.x - touch.start.x, height: point.y - touch.start.y)
            let finger = VoiceInputTouch.Finger(start: touch.start, travel: travel, downAt: touch.downAt, time: touch.time)
            switch touch.state {
            case .began, .changed: onTouch(.at(finger))
            case .ended: onTouch(.lifted(finger))
            default: onTouch(.cancelled)
            }
        }
    }
}

/// Why listening stopped on its own, above the field. A blocked microphone's
/// notice opens the app's page in Settings.
struct VoiceInputNotice: View {
    let stop: VoiceInputStop

    var body: some View {
        Group {
            if stop.reason == .microphoneBlocked, let settings = URL(string: UIApplication.openSettingsURLString) {
                Link(destination: settings) { line }
            } else {
                line
            }
        }
        .accessibilityIdentifier("voice-input-notice")
    }

    private var line: some View {
        Text(verbatim: stop.notice)
            .romeFont(13)
            .foregroundStyle(Palette.sub)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The microphone's recent sound as bars scrolling in from the right, across
/// the message field's bottom row, so the guardian sees voice input hears them. It scrolls while audio comes in, and
/// silence draws only flat dots, so a bar that rises means sound. Decoration
/// only: the voice control says whether it listens.
///
/// During a hold the sound starts in the middle and runs out to both sides
/// instead. `held` goes from 0 to 1 as one fades into the other.
struct VoiceInputWaveform: View, Animatable {
    let meter: VoiceLevelMeter
    var held: CGFloat = 0

    nonisolated var animatableData: CGFloat {
        get { held }
        set { held = newValue }
    }

    static let height: CGFloat = 28
    static let barWidth: CGFloat = 3
    static let gap: CGFloat = 3
    /// A quiet step is a dot this wide.
    static let dot: CGFloat = 2
    /// Loudness below this is a quiet room, not speech.
    static let silence: Float = 0.02
    /// Bars on each side of the middle one during a hold.
    static let side = 17

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var bars = Bars()

    var body: some View {
        // Fewer, slower steps that jump rather than slide when the guardian
        // asks for less motion.
        let steps = reduceMotion ? 4 : 1
        TimelineView(.animation(minimumInterval: reduceMotion ? 0.2 : nil)) { timeline in
            Canvas { context, size in
                let now = timeline.date
                bars.advance(to: now, meter: meter, steps: steps, keeping: max(Self.capacity(width: size.width), Self.side + 1) + 1)
                let slide = reduceMotion ? 0 : bars.slide(at: now)
                if held < 0.5 {
                    context.opacity = Double(1 - held * 2)
                    Self.draw(bars.values, in: &context, size: size, slide: slide)
                } else {
                    context.opacity = Double(min(1, held * 2 - 1))
                    Self.drawHeld(bars.values, in: context, size: size, slide: slide)
                }
            }
        }
        .frame(height: Self.height)
        // The oldest steps fade out at the left edge; a hold's fade by themselves.
        .mask {
            LinearGradient(stops: [.init(color: .black.opacity(held < 0.5 ? 0 : 1), location: 0), .init(color: .black, location: 0.12)],
                           startPoint: .leading, endPoint: .trailing)
        }
        .accessibilityHidden(true)
        .accessibilityIdentifier("voice-input-waveform")
    }

    /// The newest step at the right edge, each older one a step to the left.
    /// Sound is a bar in the text color; a quiet step is a dimmer dot.
    /// `slide`, 0 to 1, is how much of a step the newest still has to travel
    /// in from the right, so the row moves smoothly between steps.
    static func draw(_ values: [Float], in context: inout GraphicsContext, size: CGSize, slide: CGFloat = 0) {
        let pitch = barWidth + gap
        let capacity = capacity(width: size.width)
        // A row of dots shifted by a whole step looks the same, so silence
        // holds one steady image instead of sliding.
        let slide = values.suffix(capacity + 1).allSatisfy { $0 == 0 } ? 0 : slide
        for index in 0..<capacity {
            let x = size.width - CGFloat(index + 1) * pitch + gap + slide * pitch
            guard x + barWidth > 0 else { break }
            let value = index < values.count ? values[values.count - 1 - index] : 0
            if value > 0 {
                let barHeight = max(barWidth, CGFloat(value) * size.height)
                let rect = CGRect(x: x, y: (size.height - barHeight) / 2, width: barWidth, height: barHeight)
                context.fill(Path(roundedRect: rect, cornerRadius: barWidth / 2), with: .color(Palette.fg))
            } else {
                let rect = CGRect(x: x + (barWidth - dot) / 2, y: (size.height - dot) / 2, width: dot, height: dot)
                context.fill(Path(ellipseIn: rect), with: .color(Palette.sub))
            }
        }
    }

    /// The newest step in the middle, each older one a step further out on both
    /// sides, lower and fainter. The bars stay where they are and the sound
    /// passes through them; `slide` is how much of a step it still has to go.
    static func drawHeld(_ values: [Float], in context: GraphicsContext, size: CGSize, slide: CGFloat) {
        var context = context
        let faint = context.opacity
        for index in -side...side {
            let age = abs(index)
            let far = CGFloat(age) / CGFloat(side + 1)
            let barHeight = max(barWidth, heldHeight(values, age: age, index: index, slide: slide) * size.height * (1 - far * far))
            let rect = CGRect(x: size.width / 2 + CGFloat(index) * (barWidth + gap) - barWidth / 2, y: (size.height - barHeight) / 2, width: barWidth, height: barHeight)
            context.opacity = faint * Double((barHeight > barWidth ? 1 : 0.35) * (1 - far * far * far))
            context.fill(Path(roundedRect: rect, cornerRadius: barWidth / 2), with: .color(Palette.primary))
        }
    }

    /// How high the bar at `index` is, 0 to 1: the sound of its step, on its
    /// way from the one before, and uneven from bar to bar as a voice looks.
    private static func heldHeight(_ values: [Float], age: Int, index: Int, slide: CGFloat) -> CGFloat {
        func sound(_ age: Int) -> CGFloat { age < values.count ? CGFloat(values[values.count - 1 - age]) : 0 }
        let now = sound(age)
        let level = now + (sound(age + 1) - now) * slide
        let uneven = 0.62 + 0.38 * sin(Double(index) * 1.9 + 0.6) * cos(Double(index) * 0.7)
        return level * CGFloat(uneven)
    }

    /// How many steps fit across a row this wide.
    static func capacity(width: CGFloat) -> Int {
        max(1, Int((width / (barWidth + gap)).rounded(.up)))
    }

    /// The bars drawn so far, oldest first. A reference type, so that stepping
    /// while drawing does not redraw the view.
    final class Bars {
        private(set) var values: [Float] = []
        private var steppedAt: Date?

        /// How much of a step the newest bar still has to slide in, 1 just
        /// after it is added and 0 once 50 ms have passed.
        func slide(at now: Date) -> CGFloat {
            guard let steppedAt else { return 0 }
            return CGFloat(max(0, 1 - now.timeIntervalSince(steppedAt) / 0.05))
        }

        /// When the next step is due. Steps keep their own 50 ms beat, so a
        /// slower or uneven frame rate takes every due step and none is lost.
        private var nextDue: Date?

        /// Takes each step of the meter due by `now`, `steps` readings a bar,
        /// and adds a bar for the loudest of each. Silence adds a dot. Keeps
        /// the newest `keeping` bars, enough to fill the row.
        func advance(to now: Date, meter: VoiceLevelMeter, steps: Int, keeping: Int) {
            let period = 0.05 * Double(steps)
            var due = nextDue ?? now
            // A millisecond's slack for timestamps that land a hair early.
            while now.timeIntervalSince(due) >= -0.001 {
                var peak: Float?
                for _ in 0..<steps {
                    guard let step = meter.next() else { break }
                    peak = max(peak ?? 0, step)
                }
                // No audio yet: wait for it without owing steps.
                guard let peak else {
                    nextDue = now
                    return
                }
                add(peak, keeping: keeping)
                steppedAt = due
                due += period
            }
            nextDue = due
        }

        private func add(_ peak: Float, keeping: Int) {
            values.append(peak > VoiceInputWaveform.silence ? peak : 0)
            if values.count > keeping { values.removeFirst(values.count - keeping) }
        }
    }
}
