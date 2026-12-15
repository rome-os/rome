// Point and Chat's picking: a clear panel over each display that dims it a
// little, follows the pointer with an outline that glides between elements
// and a Rome mark beside the pointer, and takes one click on an element or one
// drag over an area. The panels take the clicks, so the app
// under them gets none, and the reader skips them by looking past this
// helper's windows.

import AppKit

/// The main display's height, which turns AppKit's bottom-left points into
/// Accessibility's top-left ones and back.
func primaryHeight() -> CGFloat { NSScreen.screens.first?.frame.height ?? 0 }

func topLeft(_ point: NSPoint) -> CGPoint { CGPoint(x: point.x, y: primaryHeight() - point.y) }

func bottomLeft(_ rect: CGRect) -> NSRect {
  NSRect(x: rect.minX, y: primaryHeight() - rect.maxY, width: rect.width, height: rect.height)
}

final class OverlayPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

final class OverlayView: NSView {
  weak var mode: PickMode?
  /// How long the outline takes to move to the next pick.
  static let glide: CFTimeInterval = 0.15
  /// How long the light runs around a picked element's outline.
  static let sweepTime: CFTimeInterval = 0.6
  /// Grok Bot's motion curve, also the system's ease-out feel.
  static let curve = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)

  private let dim = CAShapeLayer()
  private let box = CAShapeLayer()
  private let sweep = CAShapeLayer()
  private let caption = CALayer()
  private let captionText = CATextLayer()
  private let badge = CALayer()
  private let badgeMark = CALayer()
  /// The rectangle shown now, in this view's points; nil while nothing is.
  private var shown: NSRect?
  private static let captionFont = NSFont.systemFont(ofSize: 12, weight: .medium)

  init(frame: NSRect, mark: CGImage?, scale: CGFloat) {
    super.init(frame: frame)
    wantsLayer = true
    guard let root = layer else { return }
    dim.frame = bounds
    dim.fillRule = .evenOdd
    dim.fillColor = NSColor.black.withAlphaComponent(0.12).cgColor
    dim.path = CGPath(rect: bounds, transform: nil)
    box.lineWidth = 2
    box.isHidden = true
    sweep.fillColor = nil
    sweep.lineWidth = 2.5
    sweep.lineCap = .round
    sweep.strokeColor = NSColor.white.withAlphaComponent(0.95).cgColor
    sweep.strokeEnd = 0
    caption.backgroundColor = NSColor.black.withAlphaComponent(0.78).cgColor
    caption.cornerRadius = 6
    caption.isHidden = true
    captionText.font = OverlayView.captionFont
    captionText.fontSize = OverlayView.captionFont.pointSize
    captionText.foregroundColor = NSColor.white.cgColor
    captionText.truncationMode = .end
    captionText.contentsScale = scale
    caption.addSublayer(captionText)
    // Black with a white mark and a white rim, as the pointer itself is drawn,
    // so it reads on light and dark content alike.
    badge.bounds = CGRect(x: 0, y: 0, width: 22, height: 22)
    badge.anchorPoint = CGPoint(x: 0, y: 1)
    badge.cornerRadius = 6
    badge.backgroundColor = NSColor.black.withAlphaComponent(0.88).cgColor
    badge.borderColor = NSColor.white.withAlphaComponent(0.9).cgColor
    badge.borderWidth = 1
    badge.shadowOpacity = 0.3
    badge.shadowRadius = 2
    badge.shadowOffset = CGSize(width: 0, height: -1)
    badge.isHidden = true
    badgeMark.frame = badge.bounds.insetBy(dx: 4, dy: 4)
    badgeMark.contents = mark
    badgeMark.contentsGravity = .resizeAspect
    badgeMark.contentsScale = scale
    badge.addSublayer(badgeMark)
    for sub in [dim, box, sweep, caption, badge] { root.addSublayer(sub) }
  }

  required init?(coder: NSCoder) { fatalError() }

  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    // The helper is never the active app, so the area follows the pointer always.
    addTrackingArea(
      NSTrackingArea(rect: .zero, options: [.mouseMoved, .activeAlways, .inVisibleRect], owner: self))
  }

  override func mouseMoved(with event: NSEvent) { mode?.moved() }
  override func mouseDown(with event: NSEvent) { mode?.down() }
  override func mouseDragged(with event: NSEvent) { mode?.dragged() }
  override func mouseUp(with event: NSEvent) { mode?.up() }
  override func rightMouseDown(with event: NSEvent) { mode?.cancel() }

  override func keyDown(with event: NSEvent) {
    // Esc ends picking; other keys do nothing while it shows.
    if event.keyCode == 53 { mode?.cancel() }
  }

  static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  private func outline(_ rect: NSRect) -> CGPath {
    // The same number of path elements at every size, so the path can animate.
    let radius = max(0.5, min(4, rect.width / 2 - 0.01, rect.height / 2 - 0.01))
    return CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
  }

  private func hole(_ rect: NSRect) -> CGPath {
    let path = CGMutablePath()
    path.addRect(bounds)
    path.addPath(outline(rect))
    return path
  }

  /// Animates `key` of `target` from what shows now to `value`, then sets it.
  private func glide(_ target: CALayer, _ key: String, to value: Any) {
    let from = target.presentation()?.value(forKeyPath: key) ?? target.value(forKeyPath: key)
    target.setValue(value, forKeyPath: key)
    let animation = CABasicAnimation(keyPath: key)
    animation.fromValue = from
    animation.toValue = value
    animation.duration = OverlayView.glide
    animation.timingFunction = OverlayView.curve
    target.add(animation, forKey: key)
  }

  /// Shows `rect` (this view's points) outlined in `color` with `text` under
  /// it, or nothing. With `animated`, an outline already showing moves and
  /// resizes to it; one appearing shows at once.
  func show(_ rect: NSRect?, color: NSColor, text: String, animated: Bool) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    guard let rect, rect.intersects(bounds) else {
      shown = nil
      for sub in [box, caption] { sub.isHidden = true }
      dim.removeAllAnimations()
      dim.path = CGPath(rect: bounds, transform: nil)
      return
    }
    let moves = animated && shown != nil && !OverlayView.reduceMotion
    shown = rect
    box.strokeColor = color.cgColor
    box.fillColor = color.withAlphaComponent(0.1).cgColor
    box.isHidden = false
    let pill = captionFrame(text, beside: rect)
    captionText.string = text
    captionText.frame = CGRect(x: 8, y: 3, width: pill.width - 16, height: pill.height - 6)
    caption.isHidden = text.isEmpty
    if moves {
      glide(box, "path", to: outline(rect))
      glide(dim, "path", to: hole(rect))
      glide(caption, "position", to: NSValue(point: NSPoint(x: pill.midX, y: pill.midY)))
      caption.bounds = CGRect(origin: .zero, size: pill.size)
    } else {
      for sub in [box, dim, caption] { sub.removeAllAnimations() }
      box.path = outline(rect)
      dim.path = hole(rect)
      caption.frame = pill
    }
  }

  /// The caption's pill under `rect`, or over it where there is no room below.
  private func captionFrame(_ text: String, beside rect: NSRect) -> NSRect {
    let size = (text as NSString).size(withAttributes: [.font: OverlayView.captionFont])
    let pill = NSSize(width: min(ceil(size.width) + 16, bounds.width - 16), height: ceil(size.height) + 6)
    var origin = NSPoint(x: rect.minX, y: rect.minY - pill.height - 6)
    if origin.y < bounds.minY + 4 { origin.y = rect.maxY + 6 }
    if origin.y + pill.height > bounds.maxY - 4 { origin.y = rect.minY + 6 }
    origin.x = min(max(origin.x, bounds.minX + 8), bounds.maxX - pill.width - 8)
    return NSRect(origin: origin, size: pill)
  }

  /// Puts the Rome mark below and right of the pointer at `point` (this
  /// view's points), or hides it when the pointer is on another display.
  func placeBadge(at point: NSPoint?) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if let point {
      badge.position = NSPoint(x: point.x + 12, y: point.y - 16)
      badge.isHidden = false
    } else {
      badge.isHidden = true
    }
    CATransaction.commit()
  }

  /// The picked look: the dim and the pointer's mark go, and a light runs
  /// once around the outline at `rect`.
  func picked(_ rect: NSRect?) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    badge.isHidden = true
    caption.isHidden = true
    CATransaction.commit()
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 1
    fade.toValue = 0
    fade.duration = OverlayView.glide
    dim.opacity = 0
    dim.add(fade, forKey: "opacity")
    guard let rect, rect.intersects(bounds) else {
      show(nil, color: .clear, text: "", animated: false)
      return
    }
    show(rect, color: NSColor(cgColor: box.strokeColor ?? romeOrange.cgColor) ?? romeOrange, text: "", animated: true)
    sweep.path = outline(rect)
    let head = CAKeyframeAnimation(keyPath: "strokeEnd")
    head.values = [0, 1, 1]
    head.keyTimes = [0, 0.7, 1]
    let tail = CAKeyframeAnimation(keyPath: "strokeStart")
    tail.values = [0, 0, 1]
    tail.keyTimes = [0, 0.3, 1]
    let run = CAAnimationGroup()
    run.animations = [head, tail]
    run.duration = OverlayView.sweepTime
    run.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    sweep.add(run, forKey: "sweep")
  }
}

final class PickMode {
  /// Moving less than this between press and release is a click, not a drag.
  static let dragDistance: CGFloat = 4
  /// A drag smaller than this either way picks the element under it instead.
  static let smallestArea: CGFloat = 8

  var cantPick = "Can't pick from {app}"
  var areaLabel = "Area {size}"
  /// The Rome mark in white, shown beside the pointer while picking.
  var mark: CGImage?
  /// Called with what the user picked, once picking has ended.
  var onPicked: ((Pick) -> Void)?
  /// Called when the user ends picking with nothing picked.
  var onCancel: (() -> Void)?

  private(set) var active = false
  private var overlays: [(panel: OverlayPanel, view: OverlayView)] = []
  /// Panels showing a pick's light after picking ended, until they go.
  private var leaving: [OverlayPanel] = []
  private var hovered: Pick?
  private var pending: CGPoint?
  private var hovering = false
  private var choosing = false
  private var dragStart: CGPoint?
  private var dragRect: CGRect?
  // Accessibility calls can wait on a slow app, so they run here, one at a
  // time, and the newest pointer position replaces any still waiting.
  private let queue = DispatchQueue(label: "rome.point-chat.reader")
  private let manual = ManualAccessibility()

  private var mouse: CGPoint { topLeft(NSEvent.mouseLocation) }

  func start() {
    end()
    active = true
    choosing = false
    for screen in NSScreen.screens {
      let panel = OverlayPanel(
        contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered, defer: false)
      panel.setFrame(screen.frame, display: false)
      panel.level = .screenSaver
      panel.isOpaque = false
      panel.backgroundColor = .clear
      panel.hasShadow = false
      panel.hidesOnDeactivate = false
      panel.acceptsMouseMovedEvents = true
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
      let view = OverlayView(
        frame: NSRect(origin: .zero, size: screen.frame.size), mark: mark, scale: screen.backingScaleFactor)
      view.mode = self
      panel.contentView = view
      panel.orderFrontRegardless()
      overlays.append((panel, view))
    }
    let location = NSEvent.mouseLocation
    if let key = overlays.first(where: { NSMouseInRect(location, $0.panel.frame, false) }) ?? overlays.first {
      key.panel.makeKey()
      key.panel.makeFirstResponder(key.view)
    }
    moved()
  }

  /// Ends picking without a pick, as Esc does.
  func cancel() {
    guard active else { return }
    end()
    onCancel?()
  }

  /// Takes the panels down and gives back what picking turned on in other apps.
  func end() {
    for panel in leaving { panel.orderOut(nil) }
    leaving = []
    guard active else { return }
    stop()
    for overlay in overlays { overlay.panel.orderOut(nil) }
    overlays = []
  }

  private func stop() {
    active = false
    hovered = nil
    pending = nil
    dragStart = nil
    dragRect = nil
    let manual = manual
    queue.async { manual.restore() }
  }

  /// Ends picking with `pick`: the panels stop taking clicks and drop below
  /// the box, which opens beside the pick while a light runs once around it,
  /// then they go.
  private func finish(_ pick: Pick) {
    stop()
    let panels = overlays
    overlays = []
    let motion = !OverlayView.reduceMotion
    for overlay in panels {
      overlay.panel.ignoresMouseEvents = true
      overlay.panel.level = .floating
      if motion { overlay.view.picked(local(pick.frame, in: overlay.panel)) }
    }
    if motion {
      leaving += panels.map(\.panel)
      DispatchQueue.main.asyncAfter(deadline: .now() + OverlayView.sweepTime + 0.1) { [weak self] in
        for overlay in panels { overlay.panel.orderOut(nil) }
        self?.leaving.removeAll { panel in panels.contains { $0.panel === panel } }
      }
    } else {
      for overlay in panels { overlay.panel.orderOut(nil) }
    }
    onPicked?(pick)
  }

  /// `rect` (top-left screen points) in `panel`'s view.
  private func local(_ rect: CGRect, in panel: NSPanel) -> NSRect {
    bottomLeft(rect).offsetBy(dx: -panel.frame.minX, dy: -panel.frame.minY)
  }

  /// Shows the drag area with its size, or the hovered element, on every
  /// display's panel. An element is outlined without a caption, unless Rome
  /// may not pick it, which the caption says. A new hover moves the outline
  /// there; a drag follows the pointer at once.
  private func redraw(animated: Bool) {
    let shown: (rect: CGRect, color: NSColor, text: String)?
    if let area = dragRect {
      let size = "\(Int(area.width.rounded())) × \(Int(area.height.rounded()))"
      shown = (area, romeOrange, areaLabel.replacingOccurrences(of: "{size}", with: size))
    } else if let pick = hovered {
      shown =
        pick.blocked
        ? (pick.frame, NSColor.systemGray, cantPick.replacingOccurrences(of: "{app}", with: pick.appName))
        : (pick.frame, romeOrange, "")
    } else {
      shown = nil
    }
    for overlay in overlays {
      overlay.view.show(
        shown.map { local($0.rect, in: overlay.panel) }, color: shown?.color ?? romeOrange,
        text: shown?.text ?? "", animated: animated && dragRect == nil)
    }
  }

  /// Keeps the Rome mark beside the pointer, on the display it is on.
  private func placeBadge() {
    let location = NSEvent.mouseLocation
    for overlay in overlays {
      let inside = NSMouseInRect(location, overlay.panel.frame, false)
      overlay.view.placeBadge(
        at: inside
          ? NSPoint(x: location.x - overlay.panel.frame.minX, y: location.y - overlay.panel.frame.minY) : nil)
    }
  }

  // MARK: Following the pointer

  func moved() {
    guard active else { return }
    placeBadge()
    guard !choosing, dragStart == nil else { return }
    pending = mouse
    if !hovering { hoverNext() }
  }

  private func hoverNext() {
    guard let point = pending else { return }
    pending = nil
    hovering = true
    let manual = manual
    queue.async { [weak self] in
      var changed = false
      let pick = PickReader.element(at: point, full: false) { pid in changed = manual.ensure(pid) }
      DispatchQueue.main.async {
        guard let self else { return }
        self.hovering = false
        guard self.active else { return }
        if self.dragStart == nil && !self.choosing {
          self.hovered = pick
          self.redraw(animated: true)
        }
        // Chromium builds its tree once asked, so the first hit may have
        // found only the page's frame. Ask again while the pointer rests.
        if changed {
          for delay in [0.25, 0.8, 1.6, 3.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.moved() }
          }
        }
        self.hoverNext()
      }
    }
  }

  // MARK: Clicking and dragging

  func down() {
    guard active, !choosing else { return }
    dragStart = mouse
    dragRect = nil
  }

  func dragged() {
    guard active, let start = dragStart else { return }
    placeBadge()
    let now = mouse
    guard hypot(now.x - start.x, now.y - start.y) >= PickMode.dragDistance || dragRect != nil else {
      return
    }
    // An area stays on the display the drag began on.
    let origin = NSPoint(x: start.x, y: primaryHeight() - start.y)
    let display = NSScreen.screens.first(where: { NSMouseInRect(origin, $0.frame, false) }).map {
      CGRect(x: $0.frame.minX, y: primaryHeight() - $0.frame.maxY, width: $0.frame.width, height: $0.frame.height)
    }
    var rect = CGRect(
      x: min(start.x, now.x), y: min(start.y, now.y), width: abs(now.x - start.x), height: abs(now.y - start.y))
    if let display { rect = rect.intersection(display) }
    dragRect = rect
    hovered = nil
    redraw(animated: false)
  }

  func up() {
    guard active, dragStart != nil else { return }
    dragStart = nil
    let area = dragRect
    dragRect = nil
    choosing = true
    let point = mouse
    let manual = manual
    let label = areaLabel
    queue.async { [weak self] in
      let pick: Pick?
      if let area, area.width >= PickMode.smallestArea, area.height >= PickMode.smallestArea {
        let size = "\(Int(area.width.rounded())) × \(Int(area.height.rounded()))"
        pick = PickReader.area(area, label: label.replacingOccurrences(of: "{size}", with: size))
      } else {
        pick = PickReader.element(at: point, full: true) { pid in _ = manual.ensure(pid) }
      }
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        self.choosing = false
        guard let pick, !pick.blocked else {
          // Nothing to pick there, or an app Rome never reads: picking goes on.
          NSSound.beep()
          self.moved()
          return
        }
        self.finish(pick)
      }
    }
  }
}
