// Point and Chat's picking: a clear panel over each display that dims it a
// little, follows the pointer with a highlight, and takes one click on an
// element or one drag over an area. The panels take the clicks, so the app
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

  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    // The helper is never the active app, so the area follows the pointer always.
    addTrackingArea(
      NSTrackingArea(
        rect: .zero, options: [.mouseMoved, .cursorUpdate, .activeAlways, .inVisibleRect],
        owner: self))
  }

  override func cursorUpdate(with event: NSEvent) { NSCursor.crosshair.set() }

  override func mouseMoved(with event: NSEvent) {
    NSCursor.crosshair.set()
    mode?.moved()
  }

  override func mouseDown(with event: NSEvent) { mode?.down() }
  override func mouseDragged(with event: NSEvent) { mode?.dragged() }
  override func mouseUp(with event: NSEvent) { mode?.up() }
  override func rightMouseDown(with event: NSEvent) { mode?.cancel() }

  override func keyDown(with event: NSEvent) {
    // Esc ends picking; other keys do nothing while it shows.
    if event.keyCode == 53 { mode?.cancel() }
  }

  override func draw(_ dirtyRect: NSRect) { mode?.draw(in: self) }
}

final class PickMode {
  /// Moving less than this between press and release is a click, not a drag.
  static let dragDistance: CGFloat = 4
  /// A drag smaller than this either way picks the element under it instead.
  static let smallestArea: CGFloat = 8

  var cantPick = "Can't pick from {app}"
  var areaLabel = "Area {size}"
  /// Called with what the user picked, once picking has ended.
  var onPicked: ((Pick) -> Void)?
  /// Called when the user ends picking with nothing picked.
  var onCancel: (() -> Void)?

  private(set) var active = false
  private var overlays: [(panel: OverlayPanel, view: OverlayView)] = []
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
      let view = OverlayView(frame: NSRect(origin: .zero, size: screen.frame.size))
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
    NSCursor.crosshair.set()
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
    guard active else { return }
    active = false
    hovered = nil
    pending = nil
    dragStart = nil
    dragRect = nil
    for overlay in overlays { overlay.panel.orderOut(nil) }
    overlays = []
    NSCursor.arrow.set()
    let manual = manual
    queue.async { manual.restore() }
  }

  private func redraw() {
    for overlay in overlays { overlay.view.needsDisplay = true }
  }

  // MARK: Following the pointer

  func moved() {
    guard active, !choosing, dragStart == nil else { return }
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
          self.redraw()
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
    redraw()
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
        self.end()
        self.onPicked?(pick)
      }
    }
  }

  // MARK: Drawing

  func draw(in view: NSView) {
    guard let window = view.window else { return }
    NSColor.black.withAlphaComponent(0.12).setFill()
    view.bounds.fill()
    let shown: (rect: CGRect, color: NSColor, caption: String)?
    if let area = dragRect {
      let size = "\(Int(area.width.rounded())) × \(Int(area.height.rounded()))"
      shown = (area, romeOrange, areaLabel.replacingOccurrences(of: "{size}", with: size))
    } else if let pick = hovered {
      shown =
        pick.blocked
        ? (pick.frame, NSColor.systemGray, cantPick.replacingOccurrences(of: "{app}", with: pick.appName))
        : (pick.frame, romeOrange, pick.summary)
    } else {
      shown = nil
    }
    guard let shown else { return }
    let local = bottomLeft(shown.rect).offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)
    guard local.intersects(view.bounds) else { return }
    let outline = NSBezierPath(roundedRect: local, xRadius: 4, yRadius: 4)
    // The pick shows through the dim, as if lifted.
    NSGraphicsContext.current?.compositingOperation = .copy
    NSColor.clear.setFill()
    outline.fill()
    NSGraphicsContext.current?.compositingOperation = .sourceOver
    shown.color.withAlphaComponent(0.1).setFill()
    outline.fill()
    shown.color.setStroke()
    outline.lineWidth = 2
    outline.stroke()
    drawCaption(shown.caption, beside: local, in: view.bounds)
  }

  /// The pick's name in a dark pill under it, or over it where there is no room below.
  private func drawCaption(_ caption: String, beside rect: NSRect, in bounds: NSRect) {
    guard !caption.isEmpty else { return }
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.white,
    ]
    let text = caption as NSString
    let size = text.size(withAttributes: attributes)
    let pill = NSSize(width: min(size.width + 16, bounds.width - 16), height: size.height + 8)
    var origin = NSPoint(x: rect.minX, y: rect.minY - pill.height - 6)
    if origin.y < bounds.minY + 4 { origin.y = rect.maxY + 6 }
    if origin.y + pill.height > bounds.maxY - 4 { origin.y = rect.minY + 6 }
    origin.x = min(max(origin.x, bounds.minX + 8), bounds.maxX - pill.width - 8)
    let frame = NSRect(origin: origin, size: pill)
    NSColor.black.withAlphaComponent(0.78).setFill()
    NSBezierPath(roundedRect: frame, xRadius: 6, yRadius: 6).fill()
    text.draw(
      with: frame.insetBy(dx: 8, dy: 4), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
      attributes: attributes)
  }
}
