import UIKit

/// Moves a pinned row of the drawer's list as the home screen moves an icon:
/// a press and hold opens the row's menu, and the same finger moving on closes
/// it and picks the row up. A finger that lifts in place leaves the menu open.
/// The row stays within the pinned ones, and the list's `onMove` gets the drop.
///
/// The list's own drag cannot do this: once the menu is up, a finger moving
/// toward it picks a menu item, so a slow drag down could end on Delete. It is
/// switched off, so one kind of drag runs.
final class PinDrag: UIGestureRecognizer, UIGestureRecognizerDelegate {
    /// The chats of the rows on top of the list that are pinned and can move.
    var pins: [String] = []
    /// Called with a row's chat as it is picked up, and nil as it is let go, dropped or not.
    var onDragging: (String?) -> Void = { _ in }

    /// The press that may pick a row up. UIKit cancels this recognizer's
    /// touches when it hands the finger to the open menu, and tells it no more
    /// of them, but goes on updating the touch, so each frame reads it.
    private var touch: UITouch?
    private var frames: CADisplayLink?
    private var row = IndexPath(item: 0, section: 0)
    private var chat = ""
    /// The pinned chats as the row was picked up.
    private var pinsAtPickUp: [String] = []
    private var start = CGPoint.zero
    /// Where the finger pressed in the list's content, which a scroll does not change.
    private var pressed: CGFloat = 0
    private var pressedAt: TimeInterval = 0
    /// When the finger first moved away from where it pressed.
    private var leftAt: TimeInterval?
    /// Where the finger was last. A touch that ended or left its window tells (0, 0).
    private var last = CGPoint.zero
    private var moving = false
    /// Until when a menu that opens after the drop is closed too.
    private var closesMenusUntil: TimeInterval = 0
    /// How far under the row's middle the finger took it.
    private var grip: CGFloat = 0
    /// Where the row's middle may go, in the list's content.
    private var range: ClosedRange<CGFloat> = 0...0

    private static let holdTime: TimeInterval = 0.5
    private static let slop: CGFloat = 10
    /// How near the list's edge a held row scrolls it, and by how much a second.
    private static let edge: CGFloat = 24
    private static let edgeSpeed: CGFloat = 400

    init() {
        super.init(target: nil, action: nil)
        delegate = self
        cancelsTouchesInView = false
        delaysTouchesEnded = false
    }

    private var list: UICollectionView? { view as? UICollectionView }

    func attach(to list: UICollectionView) {
        if view !== list { list.addGestureRecognizer(self) }
        list.dragInteractionEnabled = false
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        // One UIKit told no end of must not hold back the next.
        if let touch, event.allTouches?.contains(touch) != true { stop(dropped: false) }
        guard touch == nil else { return }
        // The last drop closes no menu of this press.
        stopFrames()
        guard pins.count > 1, let list, let first = touches.first,
              let row = list.indexPathForItem(at: first.location(in: list)), row.section == 0, pins.indices.contains(row.item) else { return }
        // SwiftUI may have switched it on again since it was attached.
        list.dragInteractionEnabled = false
        touch = first
        self.row = row
        chat = pins[row.item]
        start = first.location(in: nil)
        pressed = first.location(in: list).y
        pressedAt = first.timestamp
        leftAt = nil
        note(first)
        let link = CADisplayLink(target: self, selector: #selector(follow))
        link.add(to: .main, forMode: .common)
        frames = link
    }

    // Until the menu opens, for a drag that began and ended between two frames.
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        if let touch, touches.contains(touch) { note(touch) }
    }

    // The recognizer itself never recognizes: `follow` reads the touch on its own.
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }

    private func note(_ touch: UITouch) {
        guard touch.phase != .ended, touch.window != nil else { return }
        last = touch.location(in: nil)
        if leftAt == nil, hypot(last.x - start.x, last.y - start.y) > Self.slop { leftAt = touch.timestamp }
    }

    @objc private func follow(_ link: CADisplayLink) {
        guard let list, list.window != nil else { return stop(dropped: false) }
        guard let touch else {
            if menuShown(in: list) { list.contextMenuInteraction?.dismissMenu() }
            if CACurrentMediaTime() > closesMenusUntil { stopFrames() }
            return
        }
        if touch.phase == .cancelled { return stop(dropped: false) }
        note(touch)
        if !moving, let leftAt {
            // Moving before the hold is a scroll, or the drawer's drag. The
            // touch's own time counts: opening the menu can hold frames up past
            // the whole drag, so its first frame may be the one that ends it.
            // An open menu is a hold however short: Haptic Touch can be set to Fast.
            let shown = menuShown(in: list)
            guard leftAt - pressedAt >= Self.holdTime || shown else { return stop(dropped: false) }
            guard pickUp(in: list) else {
                // Else the finger would go on to pick a menu item.
                if shown { list.contextMenuInteraction?.dismissMenu() }
                return stop(dropped: false)
            }
        }
        guard moving else {
            if touch.phase == .ended { stop(dropped: false) }
            return
        }
        // A pin or unpin that landed meanwhile moved the rows this drag counts by.
        guard pins == pinsAtPickUp else { return stop(dropped: false) }
        // On every frame: a menu still opening shows after the row is up.
        if menuShown(in: list) { list.contextMenuInteraction?.dismissMenu() }
        // Without a menu the list's scroll takes the same finger: this ends it.
        if list.isDragging {
            list.panGestureRecognizer.isEnabled = false
            list.panGestureRecognizer.isEnabled = true
        }
        scroll(list, finger: last, elapsed: link.targetTimestamp - link.timestamp)
        let middle = list.convert(last, from: nil).y - grip
        list.updateInteractiveMovementTargetPosition(CGPoint(x: list.bounds.midX, y: min(max(middle, range.lowerBound), range.upperBound)))
        if touch.phase == .ended { stop(dropped: true) }
    }

    private func pickUp(in list: UICollectionView) -> Bool {
        // The list may have changed under the resting finger: the row must still be the chat it pressed.
        guard pins.indices.contains(row.item), pins[row.item] == chat,
              let own = list.layoutAttributesForItem(at: row)?.frame,
              let first = list.layoutAttributesForItem(at: IndexPath(item: 0, section: 0))?.frame,
              let last = list.layoutAttributesForItem(at: IndexPath(item: pins.count - 1, section: 0))?.frame,
              list.beginInteractiveMovementForItem(at: row) else { return false }
        grip = pressed - own.midY
        // A little past the outer rows' middles, where the list trades places.
        range = (first.midY - first.height / 4)...(last.midY + last.height / 4)
        pinsAtPickUp = pins
        moving = true
        onDragging(chat)
        return true
    }

    private func stop(dropped: Bool) {
        touch = nil
        guard moving else { return stopFrames() }
        moving = false
        closesMenusUntil = CACurrentMediaTime() + 1
        if dropped { list?.endInteractiveMovement() } else { list?.cancelInteractiveMovement() }
        onDragging(nil)
    }

    private func stopFrames() {
        frames?.invalidate()
        frames = nil
    }

    private func menuShown(in list: UICollectionView) -> Bool {
        var shown = false
        // Called only while a menu is up.
        list.contextMenuInteraction?.updateVisibleMenu { menu in
            shown = true
            return menu
        }
        return shown
    }

    /// Scrolls toward the pinned rows past the list's edge while the finger is there.
    private func scroll(_ list: UICollectionView, finger: CGPoint, elapsed: TimeInterval) {
        let visible = list.bounds.inset(by: list.adjustedContentInset)
        let y = list.convert(finger, from: nil).y
        let step = Self.edgeSpeed * elapsed
        if y < visible.minY + Self.edge, range.lowerBound < visible.minY + Self.edge {
            list.contentOffset.y = max(list.contentOffset.y - step, -list.adjustedContentInset.top)
        } else if y > visible.maxY - Self.edge, range.upperBound > visible.maxY - Self.edge {
            list.contentOffset.y = min(list.contentOffset.y + step, max(list.contentSize.height - list.bounds.height + list.adjustedContentInset.bottom, -list.adjustedContentInset.top))
        }
    }
}
