import SwiftUI
import Testing
import UIKit
@testable import Rome

@MainActor
@Suite struct HoldToTalkTests {
    // MARK: Where the finger is

    @Test func theFingerSendsUntilItLeavesTheHoldArea() {
        for (start, arc) in Self.starts {
            // A finger that trembles, any way it goes.
            for step in 0..<24 {
                let angle = Double(step) / 24 * 2 * .pi
                let travel = CGSize(width: 20 * cos(angle), height: 20 * sin(angle))
                #expect(arc.target(of: travel, from: .send) == .send, "from \(start)")
            }
            #expect(arc.left(at: .zero) == 0, "from \(start)")
        }
    }

    /// A finger that ends on Cancel or Edit gets the one it is on, wherever it
    /// went down.
    @Test func theHalfUnderTheFingerWins() {
        for (start, arc) in Self.starts {
            for across in stride(from: CGFloat(25), through: 165, by: 20) {
                for side in [CGFloat(-1), 1] {
                    let end = CGPoint(x: 195 + side * across, y: 844 - 157 + HoldArc.sag * across * across / 195 / 195)
                    let slide = CGSize(width: end.x - start.x, height: end.y - start.y)
                    // Closer, the finger went down on it over an attachment, and means to talk.
                    guard hypot(slide.width, slide.height) > 45 else { continue }
                    var target = ReleaseTarget.send
                    for step in 0...30 {
                        let part = CGFloat(step) / 30
                        target = arc.target(of: CGSize(width: slide.width * part, height: slide.height * part), from: target)
                    }
                    #expect(target == (side < 0 ? .cancel : .edit), "from \(start) to \(end)")
                    #expect(arc.target(of: .zero, from: target) == .send)
                }
            }
        }
    }

    @Test func aFingerRestingOnAnEdgeKeepsItsTarget() {
        let arc = HoldArc()
        let edge = CGSize(width: -110, height: -61)
        #expect(arc.target(of: edge, from: .send) == .send)
        #expect(arc.target(of: edge, from: .cancel) == .cancel)
        let between = CGSize(width: -110, height: -108)
        #expect(arc.target(of: between, from: .edit) == .edit)
        #expect(arc.target(of: between, from: .cancel) == .cancel)
    }

    /// Above the keyboard there is no room under the field to use.
    @Test func theHoldAreaStandsOnTheScreensEdgeOrTheKeyboard() {
        let field = Self.field(rows: 0)
        #expect(HoldArc(field: field, window: Self.window, safeBottom: 34, finger: field.origin).rest == 42)
        let open = field.offsetBy(dx: 0, dy: -300)
        #expect(HoldArc(field: open, window: Self.window, safeBottom: 34, finger: open.origin).rest == 8)
    }

    private static let window = CGSize(width: 390, height: 844)
    private static func field(rows: CGFloat, text: CGFloat = 50) -> CGRect {
        CGRect(x: 16, y: 802 - text - rows, width: 358, height: text + rows)
    }

    /// The microphone, and points all over the message field, with an
    /// attachment's row under its text and without, and with the largest text.
    private static var starts: [(CGPoint, HoldArc)] {
        [(CGFloat(0), CGFloat(50)), (44, 50), (44, 86)].flatMap { rows, text -> [(CGPoint, HoldArc)] in
            let field = field(rows: rows, text: text)
            var points = [CGPoint(x: field.maxX - 25, y: field.maxY - 25)]
            for x in stride(from: field.minX + 10, through: field.maxX - 10, by: 26) {
                for y in stride(from: field.minY + 4, through: field.maxY - rows - 4, by: 14) { points.append(CGPoint(x: x, y: y)) }
            }
            return points.map { ($0, HoldArc(field: field, window: window, safeBottom: 34, finger: $0)) }
        }
    }

    // MARK: A tap or a hold

    @Test func aTouchLiftedBeforeTheDelayIsATap() {
        let press = HoldPress(delay: .seconds(60))
        press.begin { true }
        press.move(to: CGSize(width: 5, height: -8))
        #expect(press.target == nil)
        #expect(press.end() == .tap)
        #expect(press.isUp)
    }

    /// Left listening, a swipe that starts on the microphone would record on.
    @Test func slidingOffBeforeTheDelayTakesTheTouchBack() {
        let press = HoldPress(delay: .seconds(60))
        press.begin { true }
        press.move(to: CGSize(width: 0, height: -90))
        #expect(press.end() == .hold(.cancel))
        // The stop tap keeps its words wherever the finger goes.
        press.begin()
        press.move(to: CGSize(width: 0, height: -90))
        #expect(press.end() == .tap)
    }

    @Test func aTouchThatStaysIsAHoldAndEndsWhereTheFingerIs() async {
        let press = HoldPress(delay: .milliseconds(1))
        press.begin { true }
        await waitUntil { press.target != nil }
        #expect(press.target == .send)
        press.move(to: Self.onCancel)
        #expect(press.target == .cancel)
        press.move(to: Self.onEdit)
        #expect(press.end(at: .now + 1) == .hold(.edit))
        #expect(press.target == nil)
    }

    /// A stalled main thread runs the timer and the lift in either order.
    @Test func theTouchsOwnTimesDecideWhenTheTimerComesLate() async {
        let down = Date.now
        let long = HoldPress(delay: .seconds(60))
        long.begin(at: down) { true }
        #expect(long.end(at: down.addingTimeInterval(61)) == .hold(.send))
        let short = HoldPress(delay: .milliseconds(50))
        short.begin(at: down) { true }
        await waitUntil { short.target != nil }
        #expect(short.end(at: down.addingTimeInterval(0.01)) == .tap)
        let swiped = HoldPress(delay: .milliseconds(50))
        swiped.begin(at: down) { true }
        await waitUntil { swiped.target != nil }
        swiped.move(to: CGSize(width: 60, height: 10))
        #expect(swiped.end(at: down.addingTimeInterval(0.01)) == .hold(.cancel))
        // The stop tap has no hold, however long it stays.
        let stop = HoldPress(delay: .milliseconds(1))
        stop.begin(at: down)
        #expect(stop.end(at: down.addingTimeInterval(5)) == .tap)
    }

    /// On the field, the touch comes once it has stayed, so there is no tap left.
    @Test func aTouchThatHasStayedIsAHoldAtOnce() {
        let press = HoldPress(delay: .seconds(60))
        press.begin(stayed: true) { true }
        #expect(press.target == .send)
        #expect(press.end() == .hold(.send))
        press.begin(stayed: true) { false }
        #expect(press.target == nil)
        #expect(press.end() == nil)
    }

    /// The main thread may be busy as the finger goes down, and learn of it late.
    @Test func theDelayRunsFromTheFingerAndNotFromWhenTheAppLearnsOfIt() async {
        let press = HoldPress(delay: .seconds(60))
        press.begin(at: .now - 60) { true }
        await waitUntil(for: 5) { press.target != nil }
        #expect(press.target == .send)
    }

    // MARK: Holding the field

    /// Otherwise touches fall through to the text view: its tap, its long press.
    @Test func theFieldTakesTouchesOnlyWhileAHoldMayStart() {
        let surface = HoldField.Surface(frame: CGRect(x: 0, y: 0, width: 200, height: 50))
        #expect(surface.hitTest(CGPoint(x: 100, y: 25), with: nil) == nil)
        surface.holds = true
        #expect(surface.hitTest(CGPoint(x: 100, y: 25), with: nil) === surface)
        #expect(surface.hitTest(CGPoint(x: 100, y: 60), with: nil) == nil)
    }

    /// The Taptic Engine wakes while the finger waits out the delay.
    @Test func theFieldTellsOfAFingerBeforeItIsAHold() {
        let surface = HoldField.Surface(frame: CGRect(x: 0, y: 0, width: 200, height: 50))
        var downs = 0
        surface.onDown = { downs += 1 }
        surface.touchesBegan([], with: nil)
        #expect(downs == 1)
    }

    /// The first haptic of a hold waits for `capturing`.
    @Test func capturingLastsFromTheMicrophonesStartToTheStop() async {
        let field = Field("")
        let microphone = SlowSource()
        let voice = VoiceInputController(source: { microphone })
        voice.start(service: field.service, chat: "chat", field: .chat, text: field.binding, handle: field.handle)
        await waitUntil { microphone.asked != nil }
        #expect(voice.state == .listening)
        #expect(!voice.capturing)
        // Back as the microphone starts: the socket to nowhere soon fails, which ends `capturing`.
        await microphone.allowed()
        #expect(voice.capturing)
        voice.stop()
        #expect(!voice.capturing)
        voice.discard(service: field.service, chat: "chat", text: field.binding, handle: field.handle)
    }

    @Test func aMicrophoneThatCannotStartNeverCaptures() async {
        let field = Field("")
        let microphone = SlowSource(fails: true)
        let voice = VoiceInputController(source: { microphone })
        voice.start(service: field.service, chat: "chat", field: .chat, text: field.binding, handle: field.handle)
        await waitUntil { microphone.asked != nil }
        await microphone.allowed()
        await waitUntil { !voice.active }
        #expect(voice.state == .idle)
        #expect(!voice.capturing)
    }

    /// On a phone the microphone may start after the finger has lifted.
    @Test func aStopWhileTheMicrophoneStartsReleasesItOnceItRuns() async {
        let field = Field("")
        let microphone = StartingSource()
        let voice = VoiceInputController(source: { microphone })
        voice.start(service: field.service, chat: "chat", field: .chat, text: field.binding, handle: field.handle)
        await waitUntil { microphone.starting != nil }
        #expect(!voice.capturing)
        voice.stop()
        #expect(voice.state == .finishing)
        microphone.starting?.resume()
        await waitUntil { microphone.ran }
        await nextTurn()
        #expect(!voice.capturing)
        #expect(microphone.finished)
        voice.discard(service: field.service, chat: "chat", text: field.binding, handle: field.handle)
    }

    /// The header's phone waits for a hold to end, its pending send included,
    /// and works again after it.
    @Test func aHoldEndsWithItsListening() {
        let field = Field("")
        let voice = field.listening()
        voice.holding = true
        voice.stopAndSend {}
        if voice.active { #expect(voice.holding) }
        voice.discard(service: field.service, chat: "chat", text: field.binding, handle: field.handle)
        #expect(!voice.active)
        #expect(!voice.holding)
    }

    /// The system says that the finger stayed only later, on a busy main thread much later.
    @Test func aHoldOnTheFieldTellsWhenItsFingerWentDown() throws {
        var fingers: [VoiceInputTouch.Finger] = []
        let field = HoldField(holds: true, onDown: {}, onTap: {}) { if case .at(let finger) = $0 { fingers.append(finger) } }
        let coordinator = field.makeCoordinator()
        let surface = HoldField.Surface(frame: CGRect(x: 0, y: 0, width: 200, height: 50))
        let hold = BegunHold()
        surface.addGestureRecognizer(hold)
        surface.touchesBegan([EarlierTouch()], with: nil)
        coordinator.held(hold)
        let finger = try #require(fingers.first)
        #expect(abs(Date.now.timeIntervalSince(finger.downAt) - 10) < 5)
        #expect(finger.time.timeIntervalSince(finger.downAt) > 5)
    }

    /// It would be sent with the words.
    @Test func aDraftThatComesBackUnderTheFingerStartsNoHold() {
        let surface = HoldField.Surface(frame: CGRect(x: 0, y: 0, width: 200, height: 50))
        surface.holds = true
        let finger = surface.hitTest(CGPoint(x: 100, y: 25), with: nil)
        #expect(finger?.gestureRecognizerShouldBegin(UILongPressGestureRecognizer()) == true)
        surface.holds = false
        #expect(finger?.gestureRecognizerShouldBegin(UILongPressGestureRecognizer()) == false)
    }

    /// Listening that stops by itself under the finger leaves nothing to send.
    @Test func aDroppedHoldEndsInNothing() async {
        let press = HoldPress(delay: .milliseconds(1))
        press.begin { true }
        await waitUntil { press.target != nil }
        press.drop()
        press.move(to: Self.onEdit)
        #expect(press.target == nil)
        #expect(!press.isUp)
        #expect(press.end() == nil)
        #expect(press.isUp)
    }

    @Test func aHoldThatMayNotStartIsNoTapEither() async {
        var asked = false
        let press = HoldPress(delay: .milliseconds(1))
        press.begin {
            asked = true
            return false
        }
        await waitUntil { asked }
        #expect(press.target == nil)
        #expect(press.end() == nil)
    }

    // MARK: What happens to the words

    @Test func aHoldWithNothingHeardSendsNothingAndKeepsTheDraft() async {
        let field = Field("Draft")
        let voice = field.listening()
        var sent = false
        voice.stopAndSend(needsWords: true) { sent = true }
        voice.finished(heard: " ", stop: nil, service: field.service, chat: "chat", text: field.binding, handle: field.handle)
        await nextTurn()
        #expect(!sent)
        #expect(field.text == "Draft")
    }

    @Test func aHoldSendsTheDraftAndTheWordsOnceTheLastOnesAreIn() async {
        let field = Field("Draft")
        let voice = field.listening()
        var sent: String?
        voice.stopAndSend(needsWords: true) { sent = field.text }
        #expect(sent == nil)
        voice.finished(heard: "call mom", stop: nil, service: field.service, chat: "chat", text: field.binding, handle: field.handle)
        await nextTurn()
        #expect(sent == "Draft call mom")
    }

    @Test func aHoldCutOffByAFaultSendsNothingAndKeepsTheWords() async {
        let field = Field("")
        let voice = field.listening()
        var sent = false
        voice.stopAndSend(needsWords: true) { sent = true }
        voice.finished(heard: "call mom", stop: VoiceInputStop(reason: .connectionLost), service: field.service, chat: "chat", text: field.binding, handle: field.handle)
        await nextTurn()
        #expect(!sent)
        #expect(field.text == "call mom")
        #expect(voice.notice?.reason == .connectionLost)
    }

    @Test func cancelPutsTheDraftAndTheCursorBack() {
        let field = Field("Buy milk")
        let view = PastingTextView()
        field.handle.view = view
        field.handle.caret = NSRange(location: 4, length: 4)
        let voice = field.listening()
        view.text = "Buy some words"
        field.text = "Buy some words"
        field.handle.caret = NSRange(location: 14, length: 0)
        voice.discard(service: field.service, chat: "chat", text: field.binding, handle: field.handle)
        #expect(field.text == "Buy milk")
        #expect(view.text == "Buy milk")
        #expect(field.handle.caret == NSRange(location: 4, length: 4))
        #expect(view.selectedRange == NSRange(location: 4, length: 4))
        #expect(voice.state == .idle)
        #expect(voice.notice == nil)
    }

    /// On Cancel the new words fade back; the draft around them, which stays, does not.
    @Test func cancelFadesOnlyTheNewWords() async {
        let view = PastingTextView()
        view.textColor = .black
        let revealer = SpokenTextRevealer(view: view, before: "Draft ", after: "", onDraw: { _ in })
        revealer.holding = true
        revealer.show("words")
        let color = { (at: Int) -> UIColor? in
            guard let text = view.attributedText, text.length > at else { return nil }
            return text.attribute(.foregroundColor, at: at, effectiveRange: nil) as? UIColor
        }
        let strength = { (at: Int) in color(at)?.cgColor.alpha ?? -1 }
        // The last letter has faded in.
        await waitUntil { strength(10) == 1 }
        let draft = color(0)
        revealer.cancelling = true
        await waitUntil { abs(strength(6) - SpokenTextRevealer.cancelled) < 0.01 }
        #expect(abs(strength(6) - SpokenTextRevealer.cancelled) < 0.01)
        #expect(color(0) == draft)
        revealer.cancelling = false
        await waitUntil { strength(6) == 1 }
        #expect(strength(6) == 1)
        revealer.stop()
    }

    // MARK: The hint

    @Test func theHintShowsThreeTimesAtMost() {
        let hint = HoldHint(defaults: UserDefaults(suiteName: "hold-hint-\(UUID())")!)
        #expect((0..<5).map { _ in hint.take() } == [true, true, true, false, false])
    }

    @Test func theHintNeverShowsAfterAHoldOrItsClose() {
        let hint = HoldHint(defaults: UserDefaults(suiteName: "hold-hint-\(UUID())")!)
        #expect(hint.take())
        hint.learned()
        #expect(!hint.take())
    }

    // MARK: The movement

    /// Up, turned around halfway and turned around again: no step of it jumps,
    /// and nothing goes past its end.
    @Test func aHoldChangedHalfwayNeverJumps() {
        let motion = HoldMotion()
        let frames = Frames(motion)
        motion.rise()
        var area = CGFloat.zero, ring = CGFloat.zero
        for frame in 0..<240 {
            if frame == 10 || frame == 50 { motion.fall() }
            if frame == 16 { motion.rise() }
            frames.advance(1, frame < 50 ? .send : nil)
            #expect(abs(motion.springs.area.value - area) < 0.12 && abs(motion.springs.ring.value - ring) < 0.12, "frame \(frame)")
            (area, ring) = (motion.springs.area.value, motion.springs.ring.value)
            #expect((0...1).contains(area) && (0...1).contains(ring), "frame \(frame)")
        }
        #expect(area < 0.002 && ring < 0.002)
    }

    /// The same way at 60 and 120 frames a second.
    @Test func theFrameRateDoesNotChangeTheMovement() {
        var slow = HoldSpring(response: 0.48), quick = HoldSpring(response: 0.48)
        slow.target = 1
        quick.target = 1
        for _ in 0..<12 { slow.step(1 / 60) }
        for _ in 0..<24 { quick.step(1 / 120) }
        #expect(abs(slow.value - quick.value) < 0.0001)
        #expect(slow.value > 0.5)
    }

    @Test func theHalfUnderTheFingerBrightensAndGoesQuietAgain() {
        let motion = HoldMotion()
        let frames = Frames(motion)
        motion.rise()
        frames.advance(60, .send)
        #expect(motion.cancelGlow < 0.01 && motion.editGlow < 0.01)
        motion.travel = Self.onCancel
        frames.advance(60, .cancel)
        #expect(motion.cancelGlow > 0.95 && motion.editGlow < 0.05)
        motion.travel = Self.onEdit
        frames.advance(60, .edit)
        #expect(motion.cancelGlow < 0.05 && motion.editGlow > 0.95)
        motion.travel = .zero
        frames.advance(60, .send)
        #expect(motion.cancelGlow < 0.01 && motion.editGlow < 0.01)
    }

    @Test func theArcIsDrawnUntilItIsGone() async {
        let motion = HoldMotion()
        let frames = Frames(motion)
        motion.rise()
        #expect(motion.shows)
        frames.advance(60, .send)
        motion.fall()
        frames.advance(5, nil)
        await nextTurn()
        #expect(motion.shows && motion.aloft)
        frames.advance(15, nil)
        await nextTurn()
        // The field folds while the arc is still on its way down.
        #expect(motion.shows && !motion.aloft)
        frames.advance(90, nil)
        await nextTurn()
        #expect(!motion.shows)
    }

    /// With Reduce Motion a target lights up at once, however far the finger is.
    @Test func reduceMotionFollowsTheTargetAndNotTheFinger() {
        let motion = HoldMotion()
        motion.rise()
        motion.travel = CGSize(width: 0, height: -60)
        motion.advance(to: .now, target: .send, still: true)
        #expect(motion.cancelGlow == 0 && motion.editGlow == 0)
        motion.advance(to: .now, target: .cancel, still: true)
        #expect(motion.cancelGlow == 1 && motion.editGlow == 0)
    }

    /// What letting go does is the bright part, and the only one.
    @Test func onlyWhatLettingGoPicksIsBright() throws {
        let area = CGPoint(x: 90, y: -20), cancel = CGPoint(x: -40, y: -155), edit = CGPoint(x: 40, y: -155)
        for (target, bright) in [(ReleaseTarget.send, area), (.cancel, cancel), (.edit, edit)] {
            let motion = HoldMotion()
            motion.rise()
            motion.travel = target == .send ? .zero : target == .cancel ? Self.onCancel : Self.onEdit
            Frames(motion).advance(180, target)
            let renderer = ImageRenderer(content: HoldArcView(motion: motion, target: target).environment(\.colorScheme, .dark))
            let image = try #require(renderer.cgImage)
            for spot in [area, cancel, edit] {
                let color = try pixel(of: image, width: motion.arc.width, at: spot)
                #expect(color.allSatisfy { spot == bright ? $0 > 50 : $0 < 40 }, "\(target) at \(spot): \(color)")
            }
        }
    }

    /// From where the default arc's finger goes down, onto Cancel and onto Edit.
    private static let onCancel = CGSize(width: -190, height: -95)
    private static let onEdit = CGSize(width: -40, height: -105)

    /// Sixty frames a second, one after the other.
    @MainActor
    private final class Frames {
        private let motion: HoldMotion
        private var now = Date.now

        init(_ motion: HoldMotion) { self.motion = motion }

        func advance(_ count: Int, _ target: ReleaseTarget?) {
            for _ in 0..<count {
                now += 1 / 60
                motion.advance(to: now, target: target, still: false)
            }
        }
    }

    /// The color at `point`, from the middle of the hold area's bottom edge.
    private func pixel(of image: CGImage, width: CGFloat, at point: CGPoint) throws -> [Int] {
        var bytes = [UInt8](repeating: 0, count: 4)
        let context = try #require(CGContext(data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let size = CGSize(width: width, height: HoldArcView.above + HoldArcView.below)
        context.draw(image, in: CGRect(x: -(size.width / 2 + point.x), y: HoldArcView.above + point.y - size.height, width: size.width, height: size.height))
        return bytes.prefix(3).map(Int.init)
    }

    /// Waits up to a minute, since a busy CI machine stalls the main actor.
    private func waitUntil(for seconds: Int = 60, _ condition: () -> Bool) async {
        for _ in 0..<(seconds * 50) where !condition() { try? await Task.sleep(for: .milliseconds(20)) }
    }

    /// A send waits one turn of the main queue for the field's text.
    private func nextTurn() async {
        await withCheckedContinuation { turn in DispatchQueue.main.async { turn.resume() } }
    }
}

/// A message field that listens on a microphone nobody has allowed yet.
@MainActor
private final class Field {
    var text: String
    let handle = ComposerTextHandle()
    let service = VoiceInputService(
        backend: LiveBackend(client: APIClient(origin: URL(string: "http://127.0.0.1:1")!, token: { "t" })),
        instance: "a", defaults: UserDefaults(suiteName: "hold-\(UUID())")!)

    init(_ text: String) { self.text = text }

    var binding: Binding<String> { Binding(get: { self.text }, set: { self.text = $0 }) }

    func listening() -> VoiceInputController {
        let voice = VoiceInputController(source: { UnansweredSource() })
        voice.start(service: service, chat: "chat", field: .chat, text: binding, handle: handle)
        return voice
    }
}

/// The microphone, which Rome doesn't own, while the system's question about it is open.
@MainActor
private final class UnansweredSource: VoiceAudioSource {
    func requestAccess() async -> Bool {
        try? await Task.sleep(for: .seconds(30))
        return false
    }
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) async throws -> MicrophoneStart? { nil }
    func finish(released: @escaping @MainActor () -> Void) { released() }
    func close(released: @escaping @MainActor () -> Void) { released() }
}

/// The microphone, which starts, or fails to, once the test calls `allowed`.
@MainActor
private final class SlowSource: VoiceAudioSource {
    private let fails: Bool
    private(set) var asked: CheckedContinuation<Bool, Never>?
    private var starts: CheckedContinuation<Void, Never>?
    init(fails: Bool = false) { self.fails = fails }
    /// Answers the system's question, and returns once `start` has run.
    func allowed() async {
        await withCheckedContinuation {
            starts = $0
            asked?.resume(returning: true)
        }
    }
    func requestAccess() async -> Bool { await withCheckedContinuation { asked = $0 } }
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) async throws -> MicrophoneStart? {
        starts?.resume()
        if fails { throw VoiceAudioError.noInput }
        return nil
    }
    func finish(released: @escaping @MainActor () -> Void) { released() }
    func close(released: @escaping @MainActor () -> Void) { released() }
}

/// The microphone, whose start takes until the test ends it.
@MainActor
private final class StartingSource: VoiceAudioSource {
    private(set) var starting: CheckedContinuation<Void, Never>?
    private(set) var ran = false
    private(set) var finished = false
    func requestAccess() async -> Bool { true }
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) async throws -> MicrophoneStart? {
        await withCheckedContinuation { starting = $0 }
        ran = true
        return nil
    }
    func finish(released: @escaping @MainActor () -> Void) {
        finished = true
        released()
    }
    func close(released: @escaping @MainActor () -> Void) { released() }
}

/// A finger that went down 10 s ago.
private final class EarlierTouch: UITouch {
    private let began = ProcessInfo.processInfo.systemUptime - 10
    override var timestamp: TimeInterval { began }
}

/// The system saying that the finger stayed.
private final class BegunHold: UILongPressGestureRecognizer {
    override var state: UIGestureRecognizer.State { get { .began } set {} }
}
