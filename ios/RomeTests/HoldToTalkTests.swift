import SwiftUI
import Testing
import UIKit
@testable import Rome

@MainActor
@Suite struct HoldToTalkTests {
    // MARK: Where the finger is

    @Test func theFingerPicksATargetWellBeforeItsCircle() {
        #expect(ReleaseTarget.reached(by: .zero, from: .send) == .send)
        #expect(ReleaseTarget.reached(by: CGSize(width: -53, height: 0), from: .send) == .cancel)
        #expect(ReleaseTarget.reached(by: CGSize(width: 53, height: 0), from: .send) == .edit)
        #expect(ReleaseTarget.reached(by: CGSize(width: -90, height: -76), from: .send) == .cancel)
        // Straight up still sends.
        #expect(ReleaseTarget.reached(by: CGSize(width: 10, height: -150), from: .send) == .send)
    }

    /// Sliding onto a circle always picks it, however near the finger started.
    @Test func aFingerThatStartsBesideACirclePicksItOnReachingIt() {
        #expect(ReleaseTarget.reached(by: CGSize(width: -35, height: 0), from: .send, start: -85) == .cancel)
        #expect(ReleaseTarget.reached(by: CGSize(width: 35, height: 0), from: .send, start: 85) == .edit)
        #expect(ReleaseTarget.reached(by: CGSize(width: -20, height: 0), from: .send, start: -128) == .send)
        #expect(ReleaseTarget.reached(by: CGSize(width: -10, height: 0), from: .cancel, start: -128) == .cancel)
        // Up onto a circle from below it.
        #expect(ReleaseTarget.reached(by: CGSize(width: -10, height: -76), from: .send, start: -110) == .cancel)
        #expect(ReleaseTarget.reached(by: CGSize(width: 10, height: -76), from: .send, start: 110) == .edit)
        #expect(ReleaseTarget.reached(by: CGSize(width: -20, height: -76), from: .send, start: -100) == .cancel)
        // Away from the near circle, the other one takes the usual slide.
        #expect(ReleaseTarget.reached(by: CGSize(width: 50, height: 0), from: .send, start: -128) == .send)
        #expect(ReleaseTarget.reached(by: CGSize(width: 53, height: 0), from: .send, start: -128) == .edit)
    }

    @Test func cancelAndEditAreEquallyFar() {
        #expect(ReleaseTarget.cancelSpot.x == -ReleaseTarget.editSpot.x)
        #expect(ReleaseTarget.cancelSpot.y == ReleaseTarget.editSpot.y)
    }

    @Test func aFingerRestingOnAnEdgeKeepsItsTarget() {
        let edge = CGSize(width: 44, height: 0)
        #expect(ReleaseTarget.reached(by: edge, from: .send) == .send)
        #expect(ReleaseTarget.reached(by: edge, from: .edit) == .edit)
        #expect(ReleaseTarget.reached(by: edge, from: .cancel) == .send)
        // Back to where it went down sends again.
        #expect(ReleaseTarget.reached(by: CGSize(width: -10, height: -10), from: .cancel) == .send)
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

    /// Left listening, a swipe that starts on the bar would record on.
    @Test func slidingOffBeforeTheDelayTakesTheTouchBack() {
        let press = HoldPress(delay: .seconds(60))
        press.begin { true }
        press.move(to: CGSize(width: 0, height: -90))
        #expect(press.end() == .hold(.cancel))
    }

    @Test func aTouchThatStaysIsAHoldAndEndsWhereTheFingerIs() async {
        let press = HoldPress(delay: .milliseconds(1))
        press.begin { true }
        await waitUntil { press.target != nil }
        #expect(press.target == .send)
        press.move(to: CGSize(width: -98, height: -78))
        #expect(press.target == .cancel)
        press.move(to: CGSize(width: 98, height: -78))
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
    }

    /// Listening that stops by itself under the finger leaves nothing to send.
    @Test func aDroppedHoldEndsInNothing() async {
        let press = HoldPress(delay: .milliseconds(1))
        press.begin { true }
        await waitUntil { press.target != nil }
        press.drop()
        press.move(to: CGSize(width: 0, height: -94))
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

    /// On Cancel the new words fade back and the draft, which stays, does not.
    @Test func cancelFadesOnlyTheNewWords() async throws {
        let view = PastingTextView()
        view.textColor = .black
        let revealer = SpokenTextRevealer(view: view, before: "Draft ", after: "", onDraw: { _ in })
        revealer.holding = true
        revealer.show("words")
        let color = { (at: Int) -> UIColor? in
            guard let text = view.attributedText, text.length > at else { return nil }
            return text.attribute(.foregroundColor, at: at, effectiveRange: nil) as? UIColor
        }
        // The last letter has faded in.
        await waitUntil { color(10)?.cgColor.alpha == 1 }
        #expect(color(0) != UIColor.black)
        revealer.cancelling = true
        #expect(color(0) == UIColor.black)
        let word = try #require(color(6)?.cgColor.alpha)
        #expect(abs(word - 0.35) < 0.01)
        revealer.stop()
    }

    // MARK: The drop

    @Test func theDropStretchesFromItsPlaceAndLetsGoOnATarget() {
        let motion = HoldMotion()
        motion.travel = CGSize(width: 40, height: 0)
        settle(motion, .send)
        #expect(abs(motion.head.x - 40) < 0.5)
        #expect(HoldDrop.distance(motion.tail, .zero) < 0.5)
        settle(motion, .edit)
        #expect(HoldDrop.distance(motion.head, ReleaseTarget.editSpot) < 0.5)
        #expect(HoldDrop.distance(motion.tail, ReleaseTarget.editSpot) < 0.5)
        motion.travel = .zero
        settle(motion, .send)
        #expect(HoldDrop.distance(motion.head, .zero) < 0.5)
    }

    @Test func reduceMotionMovesAtOnceAndNeverStretches() {
        let motion = HoldMotion()
        motion.travel = CGSize(width: 40, height: 0)
        motion.advance(to: .now, target: .send, still: true)
        #expect(motion.head == CGPoint(x: 40, y: 0))
        #expect(motion.tail == motion.head)
        motion.advance(to: .now, target: .cancel, still: true)
        #expect(motion.head == ReleaseTarget.cancelSpot)
    }

    @Test func theNeckJoinsTheCirclesUntilTheyAreTooFarApart() throws {
        func disc(_ x: CGFloat, _ radius: CGFloat) -> HoldDrop.Disc { .init(center: CGPoint(x: x, y: 0), radius: radius) }
        let neck = try #require(HoldDrop.neck(disc(0, 32), disc(70, 16), reach: 96, pull: 0.8))
        // Between the two circles, which neither covers.
        #expect(neck.contains(CGPoint(x: 43, y: 0)))
        #expect(HoldDrop.neck(disc(0, 32), disc(150, 16), reach: 96, pull: 0.8) == nil)
        #expect(HoldDrop.neck(disc(0, 32), disc(4, 16), reach: 96, pull: 0.8) == nil)
    }

    /// The colors are flat: on Cancel the drop is the one red, with no ember mixed in.
    @Test func aTargetsColorCoversTheWholeDrop() throws {
        let motion = HoldMotion()
        motion.advance(to: .now, target: .cancel, still: true)
        let renderer = ImageRenderer(content: HoldDrop(motion: motion, target: .cancel).environment(\.colorScheme, .light))
        let image = try #require(renderer.cgImage)
        let center = CGPoint(x: HoldDrop.size.width / 2 + ReleaseTarget.cancelSpot.x, y: HoldDrop.size.height - HoldDrop.inset + ReleaseTarget.cancelSpot.y)
        for offset in [CGPoint(x: -22, y: 0), CGPoint(x: 22, y: 0), CGPoint(x: 0, y: 22)] {
            let color = try pixel(of: image, at: CGPoint(x: center.x + offset.x, y: center.y + offset.y))
            #expect(zip(color, [0xCD, 0x48, 0x42]).allSatisfy { abs($0 - $1) < 8 }, "\(color)")
        }
    }

    private func settle(_ motion: HoldMotion, _ target: ReleaseTarget) {
        let start = Date.now
        for frame in 0..<180 { motion.advance(to: start.addingTimeInterval(Double(frame) / 60), target: target, still: false) }
    }

    private func pixel(of image: CGImage, at point: CGPoint) throws -> [Int] {
        var bytes = [UInt8](repeating: 0, count: 4)
        let context = try #require(CGContext(data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let size = HoldDrop.size
        context.draw(image, in: CGRect(x: -point.x, y: point.y - size.height, width: size.width, height: size.height))
        return bytes.prefix(3).map(Int.init)
    }

    /// Waits up to a minute, since a busy CI machine stalls the main actor.
    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<3000 where !condition() { try? await Task.sleep(for: .milliseconds(20)) }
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
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) throws {}
    func finish() {}
    func close() {}
}
