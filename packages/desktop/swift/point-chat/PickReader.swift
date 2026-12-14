// Reads what is under the pointer for Point and Chat, through Accessibility.
// Rectangles are global screen points with the origin at the top left of the
// main display, as Accessibility and the window list give them.

import AppKit
import ApplicationServices

/// What the user picked: the fields the app writes into the message, the
/// rectangle the highlight draws and the picture crops, and the password
/// fields the picture blacks out.
struct Pick {
  var fields: [String: String] = [:]
  var frame: CGRect
  var secure: [CGRect] = []
  var appName: String
  var pid: pid_t
  /// An app Rome never reads, such as a password manager: it can't be picked.
  var blocked = false
  /// One line naming the pick, such as "Safari · link · Compare plans".
  var summary: String
}

/// A window under the pointer, from the Window Server's front-to-back list.
struct WindowHit {
  let pid: pid_t
  let bounds: CGRect
  let title: String?
  /// The window level; 0 for ordinary app windows.
  let layer: Int
}

enum PickReader {
  /// How long an app gets to answer, as the share shortcut allows.
  static let timeout: Float = 0.25
  /// Text read from one element and what it holds, in characters.
  static let textBudget = 4000
  static let ownPID = getpid()

  /// Roles that run inside a line of text, so their text joins it.
  static let inlineRoles: Set<String> = ["AXStaticText", "AXLink", "AXImage"]
  /// Controls: a pick inside one is the control, and a control counts whatever its size.
  static let controlRoles: Set<String> = [
    "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton",
    "AXMenuItem", "AXTab", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSlider",
    "AXSwitch", "AXIncrementor", "AXDisclosureTriangle", "AXSecureTextField",
  ]
  /// Items that stand for one thing in a list, table or outline.
  static let itemRoles: Set<String> = ["AXHeading", "AXCell", "AXRow", "AXListItem"]
  /// Where looking up stops: past these a pick would be a whole page or window.
  static let stopRoles: Set<String> = ["AXWebArea", "AXWindow", "AXApplication", "AXScrollArea", "AXSplitGroup"]
  /// How far up a hit looks for a control holding it.
  static let controlDepth = 8
  /// How far up a hit looks for a meaningful element.
  static let climbDepth = 12
  /// A side shorter than this, in points, is too small to pick, unless it is a control.
  static let smallestSide: CGFloat = 8

  /// The windows under `point`, front first, leaving out this helper's and
  /// screen-wide shields. The helper's own panels cover the screen while
  /// picking, so asking Accessibility which element is at a point would
  /// answer with them.
  static func windows(at point: CGPoint) -> [WindowHit] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return []
    }
    let displays = displayBounds()
    return rows.compactMap { row in
      guard let pid = row[kCGWindowOwnerPID as String] as? pid_t, pid != ownPID else { return nil }
      if let alpha = row[kCGWindowAlpha as String] as? Double, alpha == 0 { return nil }
      guard let raw = row[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: raw), bounds.contains(point)
      else { return nil }
      let layer = row[kCGWindowLayer as String] as? Int ?? 0
      // A clear window above every app over a whole display, such as the one
      // a screen recording puts up, shows nothing to pick.
      if layer > 0, displays.contains(where: { bounds.contains($0) }) { return nil }
      // The title needs Screen Recording; without it the list leaves it out.
      return WindowHit(pid: pid, bounds: bounds, title: row[kCGWindowName as String] as? String, layer: layer)
    }
  }

  static func displayBounds() -> [CGRect] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
    return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
  }

  /// What is under `point`: the meaningful element Accessibility finds there,
  /// nil for blank space, or the whole window when an ordinary app window
  /// answers nothing, such as a game. A window above the ordinary level that answers nothing is passed
  /// over for the one under it, since such windows are often clear overlays.
  /// Without `full`, only what the highlight shows is read, which is fast
  /// enough to follow the pointer. `before` gets each app's pid before
  /// Accessibility is asked, unless the app is blocked.
  static func element(at point: CGPoint, full: Bool, before: (pid_t) -> Void = { _ in }) -> Pick? {
    for hit in windows(at: point) {
      let app = NSRunningApplication(processIdentifier: hit.pid)
      let appName = app?.localizedName ?? ""
      if BlockedApps.pickBlocked(bundleID: app?.bundleIdentifier) {
        return Pick(frame: hit.bounds, appName: appName, pid: hit.pid, blocked: true, summary: appName)
      }
      before(hit.pid)
      let appElement = AXUIElementCreateApplication(hit.pid)
      AXUIElementSetMessagingTimeout(appElement, timeout)
      var found: AXUIElement?
      var result = AXUIElementCopyElementAtPosition(appElement, Float(point.x), Float(point.y), &found)
      if result != .success {
        // WebKit can fail the first hit on a link and answer the next.
        usleep(50_000)
        result = AXUIElementCopyElementAtPosition(appElement, Float(point.x), Float(point.y), &found)
      }
      guard result == .success, let element = found else {
        if hit.layer != 0 { continue }
        var fields = ["app": appName]
        if let title = hit.title, !title.isEmpty { fields["window"] = title }
        return Pick(fields: fields, frame: hit.bounds, appName: appName, pid: hit.pid, summary: appName)
      }
      // Blank space: nothing there means anything, so nothing is picked.
      guard let picked = target(of: element, within: hit.bounds) else { return nil }
      return read(picked, appName: appName, pid: hit.pid, full: full)
    }
    return nil
  }

  /// A dragged area: its size, with the app and window under its middle when
  /// that app may be read.
  static func area(_ rect: CGRect, label: String) -> Pick {
    var fields = ["area": "\(Int(rect.width.rounded()))x\(Int(rect.height.rounded()))"]
    var appName = ""
    var pid: pid_t = 0
    if let hit = windows(at: CGPoint(x: rect.midX, y: rect.midY)).first {
      let app = NSRunningApplication(processIdentifier: hit.pid)
      if !BlockedApps.pickBlocked(bundleID: app?.bundleIdentifier) {
        appName = app?.localizedName ?? ""
        pid = hit.pid
        if !appName.isEmpty { fields["app"] = appName }
        if let title = windowTitle(pid: hit.pid, bounds: hit.bounds) ?? hit.title, !title.isEmpty {
          fields["window"] = title
        }
      }
    }
    let summary = appName.isEmpty ? label : "\(appName) · \(label)"
    return Pick(fields: fields, frame: rect, appName: appName, pid: pid, summary: summary)
  }

  // MARK: Reading an element

  static func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
  }

  static func string(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if CFGetTypeID(value) == CFStringGetTypeID() {
      let text = (value as! String).trimmingCharacters(in: .whitespacesAndNewlines)
      return text.isEmpty ? nil : text
    }
    if let url = value as? URL { return url.absoluteString }
    return nil
  }

  static func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute),
      let size = attribute(element, kAXSizeAttribute),
      CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
    else { return nil }
    var origin = CGPoint.zero
    var extent = CGSize.zero
    AXValueGetValue(position as! AXValue, .cgPoint, &origin)
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
    let rect = CGRect(origin: origin, size: extent)
    return rect.width > 0 && rect.height > 0 ? rect : nil
  }

  static func parent(_ element: AXUIElement) -> AXUIElement? {
    guard let value = attribute(element, kAXParentAttribute),
      CFGetTypeID(value) == AXUIElementGetTypeID()
    else { return nil }
    return (value as! AXUIElement)
  }

  static func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
  }

  static func isSecure(_ element: AXUIElement) -> Bool {
    string(element, kAXSubroleAttribute) == "AXSecureTextField"
      || string(element, kAXRoleAttribute) == "AXSecureTextField"
  }

  /// Whether `text` says something: more than spaces and punctuation.
  static func says(_ text: String?) -> Bool {
    text?.unicodeScalars.contains { CharacterSet.alphanumerics.contains($0) } ?? false
  }

  /// Whether `element` means something by itself: a control of any size; else,
  /// at least `smallestSide` on each side, a run of text, a named image, a list
  /// item, row, cell or heading, or an element with its own name or value, or
  /// a block whose own children are text. A container with none of these is
  /// layout, as browsers report every `div`.
  static func meaningful(_ element: AXUIElement) -> Bool {
    let role = string(element, kAXRoleAttribute) ?? ""
    guard let rect = frame(element) else { return false }
    if controlRoles.contains(role) { return true }
    if min(rect.width, rect.height) < smallestSide { return false }
    switch role {
    case "AXStaticText": return says(string(element, kAXValueAttribute))
    case "AXImage": return says(string(element, kAXTitleAttribute) ?? string(element, kAXDescriptionAttribute))
    default: break
    }
    if itemRoles.contains(role) { return true }
    if says(string(element, kAXTitleAttribute) ?? string(element, kAXDescriptionAttribute)) { return true }
    if says(string(element, kAXValueAttribute)) { return true }
    return children(element).prefix(30).contains {
      string($0, kAXRoleAttribute) == "AXStaticText" && says(string($0, kAXValueAttribute))
    }
  }

  /// The element a hit means, or nil for blank space. A hit inside a control
  /// is the control. A run of text is its block. Anything else climbs to the
  /// nearest meaningful element, no larger than half the window and never
  /// past a page, scroll area or window. These follow what DevTools and
  /// Playwright drop from the accessibility tree: unnamed generic containers
  /// and the parts inside a control.
  static func target(of element: AXUIElement, within window: CGRect) -> AXUIElement? {
    let limit = window.width * window.height / 2
    let fits = { (node: AXUIElement) -> Bool in
      guard let rect = frame(node) else { return false }
      return rect.width * rect.height <= limit
    }
    var node = element
    for _ in 0..<controlDepth {
      if controlRoles.contains(string(node, kAXRoleAttribute) ?? "") { return node }
      guard let up = parent(node), !stopRoles.contains(string(up, kAXRoleAttribute) ?? "") else { break }
      node = up
    }
    node = element
    if string(element, kAXRoleAttribute) == "AXStaticText", let up = parent(element),
      !stopRoles.contains(string(up, kAXRoleAttribute) ?? ""), fits(up)
    {
      node = up
    }
    for _ in 0..<climbDepth {
      if stopRoles.contains(string(node, kAXRoleAttribute) ?? "") || !fits(node) { return nil }
      if meaningful(node) { return node }
      guard let up = parent(node) else { return nil }
      node = up
    }
    return nil
  }

  static func read(_ element: AXUIElement, appName: String, pid: pid_t, full: Bool) -> Pick? {
    guard let rect = frame(element) else { return nil }
    let role = string(element, kAXRoleAttribute) ?? ""
    let secure = isSecure(element)
    var fields: [String: String] = ["app": appName]
    let kind = string(element, kAXRoleDescriptionAttribute) ?? role.replacingOccurrences(of: "AX", with: "")
    if !kind.isEmpty { fields["element"] = kind }
    let label = string(element, kAXTitleAttribute) ?? string(element, kAXDescriptionAttribute)
    if !full {
      // The first text in it names an element without a label, such as a paragraph.
      let text: String? = secure ? nil : role == "AXStaticText"
        ? string(element, kAXValueAttribute)
        : children(element).lazy.prefix(8).compactMap { string($0, kAXValueAttribute) }.first
      return Pick(
        frame: rect, secure: secure ? [rect] : [], appName: appName, pid: pid,
        summary: summary(appName, kind, label ?? text))
    }
    if let window = attribute(element, kAXWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID(),
      let title = string(window as! AXUIElement, kAXTitleAttribute)
    {
      fields["window"] = title
    }
    // The page the element is on, from the web area holding it.
    var node = element
    for _ in 0..<40 {
      if string(node, kAXRoleAttribute) == "AXWebArea" {
        if let page = string(node, kAXTitleAttribute) ?? string(node, kAXDescriptionAttribute) {
          fields["page"] = page
        }
        if let url = string(node, kAXURLAttribute), isWebURL(url) { fields["url"] = url }
        break
      }
      guard let up = parent(node) else { break }
      node = up
    }
    if let label { fields["label"] = label }
    if role == "AXLink", let link = string(element, kAXURLAttribute), isWebURL(link) {
      fields["link"] = link
    }
    var hidden: [CGRect] = secure ? [rect] : []
    if !secure && role != "AXStaticText", let value = string(element, kAXValueAttribute), value != label {
      fields["value"] = value
    }
    if !secure, let selected = string(element, kAXSelectedTextAttribute) {
      fields["selectedText"] = selected
    }
    if !secure {
      var text = ""
      var nodes = 0
      collect(element, depth: 0, into: &text, nodes: &nodes, secure: &hidden)
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty, trimmed != label, trimmed != fields["value"] { fields["text"] = trimmed }
    }
    return Pick(
      fields: fields, frame: rect, secure: hidden, appName: appName, pid: pid,
      summary: summary(appName, kind, label ?? fields["text"] ?? fields["value"]))
  }

  /// "Safari · link · Compare plans", the name cut to one short line.
  static func summary(_ app: String, _ kind: String, _ name: String?) -> String {
    let short = name.map { $0.count > 60 ? String($0.prefix(59)) + "…" : $0 }?
      .replacingOccurrences(of: "\n", with: " ")
    return [app, kind, short ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
  }

  /// The text of `element` and what it holds, a line for each block, up to
  /// `textBudget` characters and a few hundred elements. Password fields add
  /// their rectangle to `secure` and no text.
  static func collect(
    _ element: AXUIElement, depth: Int, into text: inout String, nodes: inout Int, secure: inout [CGRect]
  ) {
    nodes += 1
    guard nodes <= 400, depth <= 8, text.count < textBudget else { return }
    if isSecure(element) {
      if let rect = frame(element) { secure.append(rect) }
      return
    }
    let role = string(element, kAXRoleAttribute) ?? ""
    if role == "AXStaticText" {
      if let value = string(element, kAXValueAttribute) {
        if let last = text.last, !last.isWhitespace { text += " " }
        text += value
      }
      return
    }
    let block = !inlineRoles.contains(role)
    if block, let last = text.last, last != "\n" { text += "\n" }
    for child in children(element) {
      collect(child, depth: depth + 1, into: &text, nodes: &nodes, secure: &secure)
    }
  }

  /// The title of the app's window at `bounds`, through Accessibility, which
  /// needs no Screen Recording.
  static func windowTitle(pid: pid_t, bounds: CGRect) -> String? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, timeout)
    let windows = (attribute(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let match = windows.first { frame($0).map { abs($0.minX - bounds.minX) < 2 && abs($0.minY - bounds.minY) < 2 } ?? false }
    return match.flatMap { string($0, kAXTitleAttribute) }
  }

  static func isWebURL(_ value: String) -> Bool {
    value.hasPrefix("https://") || value.hasPrefix("http://")
  }
}

/// Chromium and Electron build their accessibility tree only for an assistive
/// app that asks. Point and Chat asks each app it hovers while picking, and
/// gives back what it turned on when picking ends. Chrome and Electron take
/// `AXManualAccessibility`. Edge refuses it, and builds its tree when asked for
/// `AXEnhancedUserInterface`, VoiceOver's switch, though it answers that with
/// an error. That switch can slow window animations in other apps, so only
/// Chromium-based apps get it. Used from one queue only.
final class ManualAccessibility {
  private var asked: Set<pid_t> = []
  private var manual: Set<pid_t> = []
  private var enhanced: Set<pid_t> = []

  /// Asks `pid` to build its tree; true when that may change what a hit
  /// finds, so a hit made before it is worth making again.
  func ensure(_ pid: pid_t) -> Bool {
    if asked.contains(pid) || pid == PickReader.ownPID { return false }
    asked.insert(pid)
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, PickReader.timeout)
    if let on = PickReader.attribute(app, "AXManualAccessibility") as? Bool, on { return false }
    if AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
      manual.insert(pid)
      return true
    }
    guard ManualAccessibility.isChromium(pid),
      (PickReader.attribute(app, "AXEnhancedUserInterface") as? Bool) != true
    else { return false }
    _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    enhanced.insert(pid)
    return true
  }

  func restore() {
    for (pids, key) in [(manual, "AXManualAccessibility"), (enhanced, "AXEnhancedUserInterface")] {
      for pid in pids {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, PickReader.timeout)
        AXUIElementSetAttributeValue(app, key as CFString, kCFBooleanFalse)
      }
    }
    asked.removeAll()
    manual.removeAll()
    enhanced.removeAll()
  }

  /// Whether the app at `pid` is built on Chromium: its bundle carries
  /// Chromium's framework, named "<App> Framework.framework".
  static func isChromium(_ pid: pid_t) -> Bool {
    guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL else { return false }
    let frameworks = bundle.appendingPathComponent("Contents/Frameworks")
    let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)) ?? []
    return names.contains { $0.hasSuffix(" Framework.framework") }
  }
}
