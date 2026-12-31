import QuartzCore
import UIKit

/// Which spoken characters show, and since when, while voice input listens.
/// Characters appear at `rate` a second whatever pace the text arrives at, and
/// never more than `maxLag` behind it. Each fades in over `fade`.
struct SpokenTextReveal {
    static let rate: Double = 20
    /// One second of characters at `rate`.
    static let maxLag = 20
    static let fade: TimeInterval = 0.28

    /// Every character heard so far.
    private(set) var target: [Character] = []
    /// The characters showing, each with the time it appeared.
    private(set) var shown: [(character: Character, at: TimeInterval)] = []
    private var credit: Double = 0
    private var tickedAt: TimeInterval?
    /// Shows each character at once, with no fade.
    let instant: Bool

    init(instant: Bool = false) {
        self.instant = instant
    }

    var shownText: String { String(shown.map(\.character)) }

    /// Takes the text heard so far. A correction takes back the shown
    /// characters past the first that no longer matches; those before it keep
    /// their place and their fade.
    mutating func setTarget(_ text: String, now: TimeInterval) {
        // Caught up: the display link has stopped, so the time since the last
        // frame was a pause and banks no characters for the next words.
        if shown.count == target.count {
            tickedAt = now
            credit = 0
        }
        target = Array(text)
        var same = 0
        while same < shown.count, same < target.count, shown[same].character == target[same] { same += 1 }
        shown.removeLast(shown.count - same)
        if instant { reveal(upTo: target.count, at: -.infinity) }
        if shown.count == target.count { credit = 0 }
        tickedAt = tickedAt ?? now
    }

    /// Shows the characters due by `now`.
    mutating func advance(to now: TimeInterval) {
        let elapsed = max(0, now - (tickedAt ?? now))
        tickedAt = now
        guard shown.count < target.count else {
            credit = 0
            return
        }
        credit += elapsed * Self.rate
        let due = min(target.count, shown.count + Int(credit))
        credit -= Double(due - shown.count)
        reveal(upTo: max(due, target.count - Self.maxLag), at: now)
    }

    /// How opaque the shown character at `index` is at `now`, eased out.
    func opacity(at index: Int, now: TimeInterval) -> CGFloat {
        let progress = min(1, max(0, (now - shown[index].at) / Self.fade))
        let rest = 1 - progress
        return CGFloat(1 - rest * rest * rest)
    }

    /// Every character heard shows, and none is still fading.
    func settled(at now: TimeInterval) -> Bool {
        shown.count == target.count && (shown.last.map { now - $0.at >= Self.fade } ?? true)
    }

    private mutating func reveal(upTo count: Int, at time: TimeInterval) {
        while shown.count < count { shown.append((target[shown.count], time)) }
    }
}

/// Draws a `SpokenTextReveal` into the message field's view, between the text
/// before and after the cursor, once a frame until it settles.
@MainActor
final class SpokenTextRevealer {
    private weak var view: PastingTextView?
    private let before: String
    private let after: String
    /// `before` and `after` as the field shows them.
    private let shownBefore: NSAttributedString
    private let shownAfter: NSAttributedString
    private var reveal: SpokenTextReveal
    private var link: CADisplayLink?
    private let onDraw: (String) -> Void
    /// The field's own, read before any character is faded: once text is
    /// attributed, the view reports the first character's.
    private let font: UIFont
    private let color: UIColor
    /// During a hold the text around the words is dimmer than they are, and
    /// the newest words stay in view when the field scrolls.
    var holding = false
    /// The finger is on Cancel: the words fade back. The text around them
    /// stays after a cancel, so it does not fade.
    var cancelling = false {
        didSet { if cancelling != oldValue { run() } }
    }
    /// How opaque the words are, on the way to `cancelling`'s value.
    private var strength: CGFloat = 1
    private var strengthAt: TimeInterval?
    /// What is left of the words on Cancel, and how long they take to get there.
    static let cancelled: CGFloat = 0.32
    static let cancelFade: TimeInterval = 0.2

    /// `before` and `after` are the draft around the words. `onDraw` gets the
    /// whole draft each time it changes.
    init(view: PastingTextView, before: String, after: String, onDraw: @escaping (String) -> Void) {
        self.view = view
        self.before = before
        self.after = after
        self.onDraw = onDraw
        font = view.font ?? .preferredFont(forTextStyle: .body)
        color = view.textColor ?? .label
        shownBefore = DeviceBlock.shown(before, font: font, color: color, traits: view.traitCollection)
        shownAfter = DeviceBlock.shown(after, font: font, color: color, traits: view.traitCollection)
        reveal = SpokenTextReveal(instant: UIAccessibility.isReduceMotionEnabled)
    }

    /// The text heard, as it goes in at the cursor.
    func show(_ insertion: String) {
        reveal.setTarget(insertion, now: CACurrentMediaTime())
        run()
    }

    /// Draws now, and once a frame until nothing is left to change.
    private func run() {
        draw()
        guard link == nil, !settled(at: CACurrentMediaTime()) else { return }
        let link = CADisplayLink(target: self, selector: #selector(frame))
        // A 280 ms fade reads smoothly at 60 Hz; ProMotion's 120 Hz only costs layout.
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    private func settled(at now: TimeInterval) -> Bool {
        reveal.settled(at: now) && strength == (cancelling ? Self.cancelled : 1)
    }

    private func fade(to now: TimeInterval) {
        let elapsed = now - (strengthAt ?? now)
        strengthAt = now
        let step = CGFloat(elapsed / Self.cancelFade) * (1 - Self.cancelled)
        strength = cancelling ? max(Self.cancelled, strength - step) : min(1, strength + step)
    }

    /// Stops drawing and shows every word heard, in plain text, so typing
    /// after it is not faded.
    func stop() {
        link?.invalidate()
        link = nil
        let words = before + String(reveal.target) + after
        // The draft keeps every word heard, even when the field is already gone.
        onDraw(words)
        guard let view else { return }
        view.draft = words
        view.font = font
        view.textColor = color
        view.typingAttributes = [.font: font, .foregroundColor: color]
    }

    @objc private func frame() {
        let now = CACurrentMediaTime()
        reveal.advance(to: now)
        fade(to: now)
        draw()
        if settled(at: now) {
            link?.invalidate()
            link = nil
            strengthAt = nil
        }
    }

    private func draw() {
        guard let view else { return }
        let now = CACurrentMediaTime()
        let shownText = reveal.shownText
        let text = NSMutableAttributedString(attributedString: shownBefore)
        text.append(NSAttributedString(string: shownText, attributes: [.font: font, .foregroundColor: color]))
        text.append(shownAfter)
        // Only the newest few characters are still fading: they appear in
        // order, so they are a run at the end of what shows, and each gets
        // its own shade while the rest keep the text color.
        let start = shownBefore.length
        let wordsEnd = start + (shownText as NSString).length
        if holding {
            let dim = UIColor(Palette.sub)
            text.addAttribute(.foregroundColor, value: dim, range: NSRange(location: 0, length: start))
            text.addAttribute(.foregroundColor, value: dim, range: NSRange(location: wordsEnd, length: text.length - wordsEnd))
        }
        let alpha = color.cgColor.alpha * strength
        if strength < 1 {
            text.addAttribute(.foregroundColor, value: color.withAlphaComponent(alpha), range: NSRange(location: start, length: wordsEnd - start))
        }
        var end = wordsEnd
        for index in reveal.shown.indices.reversed() {
            let opacity = reveal.opacity(at: index, now: now)
            guard opacity < 1 else { break }
            let length = (String(reveal.shown[index].character) as NSString).length
            end -= length
            text.addAttribute(.foregroundColor, value: color.withAlphaComponent(alpha * opacity), range: NSRange(location: end, length: length))
        }
        view.attributedText = text
        if holding, view.isScrollEnabled {
            UIView.performWithoutAnimation { view.scrollRangeToVisible(NSRange(location: wordsEnd, length: 0)) }
        }
        onDraw(before + shownText + after)
    }
}
