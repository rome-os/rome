// The quick start box: a native panel the Mac app shows over any app for one
// message to the Concierge. The app starts this helper, talks to it in JSON
// lines on stdin and stdout, and does all the networking itself. The helper
// only draws the box and reports what the user typed.
//
// From the app:  {"type":"show","chats":[…],"strings":{…},"logo":"/path.png"}  {"type":"chats","chats":[…]}
//                {"type":"hide"}  {"type":"result","ok":true|false,"message":"…"}
// To the app:    {"type":"ready"}  {"type":"visible","visible":true|false,"key":true|false}
//                {"type":"send","chatId":"…","main":true|false,"text":"…"}

import AppKit

struct Chat {
  let id: String
  let name: String
  let main: Bool
}

/// Rome's brand orange, the Ember theme's primary (#D86F4C), kept for the send button.
let romeOrange = NSColor(srgbRed: 0xD8 / 255, green: 0x6F / 255, blue: 0x4C / 255, alpha: 1)

struct Strings {
  var placeholder = "Ask Rome anything"
  var placeholderIn = "Message in {name}"
  var mainChat = "Main chat"
  var findTopic = "Find a topic chat"
  var noTopic = "No topic chat matches"
  var send = "Send"

  init() {}

  init(_ json: [String: Any]) {
    placeholder = json["placeholder"] as? String ?? placeholder
    placeholderIn = json["placeholderIn"] as? String ?? placeholderIn
    mainChat = json["mainChat"] as? String ?? mainChat
    findTopic = json["findTopic"] as? String ?? findTopic
    noTopic = json["noTopic"] as? String ?? noTopic
    send = json["send"] as? String ?? send
  }
}

/// Writes one message to the app.
func emit(_ message: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
  FileHandle.standardOutput.write(data + Data([0x0A]))
}

/// A borderless panel that still takes the keyboard. Non-activating, so the
/// app the user is in stays in front and Rome's own windows stay where they are.
final class Panel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

/// The message field, with a placeholder, which NSTextView lacks.
final class MessageView: NSTextView {
  var placeholder = "" { didSet { needsDisplay = true } }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    guard string.isEmpty, let font else { return }
    let origin = NSPoint(
      x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0),
      y: textContainerInset.height)
    // Secondary, not the system's faint placeholder grey, so it reads on glass.
    (placeholder as NSString).draw(
      at: origin, withAttributes: [.font: font, .foregroundColor: NSColor.secondaryLabelColor])
  }
}

/// A chat row's selection: a neutral fill, as Spotlight and menus draw it.
final class ChatRowView: NSTableRowView {
  override func drawSelection(in dirtyRect: NSRect) {
    NSColor.labelColor.withAlphaComponent(0.09).setFill()
    NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 1), xRadius: 7, yRadius: 7).fill()
  }
}

/// The round send button, the one place the box uses Rome's orange.
final class SendButton: NSButton {
  static let diameter: CGFloat = 30
  private let arrow = NSImageView()

  init() {
    super.init(frame: .zero)
    isBordered = false
    title = ""
    wantsLayer = true
    layer?.cornerRadius = SendButton.diameter / 2
    arrow.image = NSImage(systemSymbolName: "arrow.up", accessibilityDescription: nil)?
      .withSymbolConfiguration(.init(pointSize: 14, weight: .bold))
    arrow.translatesAutoresizingMaskIntoConstraints = false
    addSubview(arrow)
    NSLayoutConstraint.activate([
      widthAnchor.constraint(equalToConstant: SendButton.diameter),
      heightAnchor.constraint(equalToConstant: SendButton.diameter),
      arrow.centerXAnchor.constraint(equalTo: centerXAnchor),
      arrow.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
    refresh()
  }

  required init?(coder: NSCoder) { fatalError() }

  override var isEnabled: Bool { didSet { refresh() } }

  private func refresh() {
    // Resolved in this view's appearance, so it follows light and dark.
    effectiveAppearance.performAsCurrentDrawingAppearance {
      layer?.backgroundColor = (isEnabled ? romeOrange : NSColor.quaternaryLabelColor).cgColor
    }
    arrow.contentTintColor = isEnabled ? .white : .tertiaryLabelColor
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    refresh()
  }
}

/// The chip under the text naming the chat the message goes to; neutral, and a
/// click opens the list.
final class ChatChip: NSControl {
  let icon = NSImageView()
  let name = NSTextField(labelWithString: "")

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 11
    icon.contentTintColor = .secondaryLabelColor
    name.font = .systemFont(ofSize: 12.5, weight: .medium)
    name.textColor = .secondaryLabelColor
    name.lineBreakMode = .byTruncatingTail
    let chevron = NSImageView(
      image: NSImage(systemSymbolName: "chevron.down", accessibilityDescription: nil)!
        .withSymbolConfiguration(.init(pointSize: 9, weight: .semibold))!)
    chevron.contentTintColor = .tertiaryLabelColor
    let row = NSStackView(views: [icon, name, chevron])
    row.spacing = 5
    row.translatesAutoresizingMaskIntoConstraints = false
    addSubview(row)
    NSLayoutConstraint.activate([
      row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 9),
      row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -9),
      row.topAnchor.constraint(equalTo: topAnchor, constant: 4),
      row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -4),
      name.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
    ])
    setAccessibilityRole(.button)
    viewDidChangeEffectiveAppearance()
  }

  required init?(coder: NSCoder) { fatalError() }

  func show(name text: String, main: Bool) {
    name.stringValue = text
    setAccessibilityLabel(text)
    icon.image = NSImage(
      systemSymbolName: main ? "bubble.left" : "number", accessibilityDescription: nil)?
      .withSymbolConfiguration(.init(pointSize: 11, weight: .regular))
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    effectiveAppearance.performAsCurrentDrawingAppearance {
      layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.07).cgColor
    }
  }

  override func mouseDown(with event: NSEvent) {
    sendAction(action, to: target)
  }
}

final class QuickStart: NSObject, NSTextViewDelegate, NSTextFieldDelegate, NSWindowDelegate,
  NSTableViewDataSource, NSTableViewDelegate
{
  static let width: CGFloat = 640
  static let rowHeight: CGFloat = 30
  static let visibleRows = 7
  static let maxTextHeight: CGFloat = 150
  /// Clear space around the glass inside the window, for its shadow.
  static let margin: CGFloat = 24

  let panel: Panel
  let message = MessageView()
  let logo = NSImageView()
  let messageScroll = NSScrollView()
  let target = ChatChip()
  let sendButton = SendButton()
  let errorLabel = NSTextField(labelWithString: "")
  let picker = NSStackView()
  let filter = NSTextField()
  let table = NSTableView()
  let tableScroll = NSScrollView()
  var textHeight: NSLayoutConstraint!
  var tableHeight: NSLayoutConstraint!

  var strings = Strings()
  var chats: [Chat] = []
  var shown: [Chat] = []
  /// The chat the message goes to; nil is the main chat.
  var chosen: Chat?
  var sending = false

  override init() {
    panel = Panel(
      contentRect: NSRect(x: 0, y: 0, width: QuickStart.width, height: 100),
      styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
      backing: .buffered, defer: true)
    super.init()
    panel.isFloatingPanel = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.hidesOnDeactivate = false
    panel.isMovableByWindowBackground = true
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.delegate = self
    build()
  }

  // MARK: Layout

  /// Plain Liquid Glass on macOS 26 and later, as Spotlight uses, so the box
  /// reads as the system's own black or white; the translucent material
  /// before it. Returns the view and where content goes.
  func makeBackground() -> (root: NSView, content: NSView) {
    #if compiler(>=6.2)
      if #available(macOS 26.0, *) {
        let glass = NSGlassEffectView()
        glass.cornerRadius = 26
        let content = NSView()
        glass.contentView = content
        // Glass draws its own edge and depth. A window shadow around it
        // follows the window's rectangle, a grey frame around the box, and
        // a window the glass's size clips its soft shadow square. So the
        // window has no shadow and a clear margin the glass shadow fits in.
        panel.hasShadow = false
        let margin = NSView()
        glass.translatesAutoresizingMaskIntoConstraints = false
        margin.addSubview(glass)
        NSLayoutConstraint.activate([
          glass.leadingAnchor.constraint(equalTo: margin.leadingAnchor, constant: QuickStart.margin),
          glass.trailingAnchor.constraint(equalTo: margin.trailingAnchor, constant: -QuickStart.margin),
          glass.topAnchor.constraint(equalTo: margin.topAnchor, constant: QuickStart.margin),
          glass.bottomAnchor.constraint(equalTo: margin.bottomAnchor, constant: -QuickStart.margin),
        ])
        return (margin, content)
      }
    #endif
    let blur = NSVisualEffectView()
    blur.material = .popover
    blur.blendingMode = .behindWindow
    blur.state = .active
    blur.wantsLayer = true
    blur.layer?.cornerRadius = 18
    blur.layer?.masksToBounds = true
    panel.hasShadow = true
    return (blur, blur)
  }

  func build() {
    let (root, glass) = makeBackground()
    panel.contentView = root

    logo.imageScaling = .scaleProportionallyUpOrDown
    logo.contentTintColor = .secondaryLabelColor
    logo.translatesAutoresizingMaskIntoConstraints = false

    message.delegate = self
    message.font = .systemFont(ofSize: 24)
    message.textColor = .labelColor
    message.drawsBackground = false
    message.isRichText = false
    message.allowsUndo = true
    message.textContainerInset = NSSize(width: 2, height: 4)
    message.isVerticallyResizable = true
    message.autoresizingMask = [.width]
    message.textContainer?.widthTracksTextView = true
    messageScroll.documentView = message
    messageScroll.drawsBackground = false
    messageScroll.hasVerticalScroller = true
    messageScroll.autohidesScrollers = true
    messageScroll.borderType = .noBorder

    target.target = self
    target.action = #selector(togglePicker)

    sendButton.target = self
    sendButton.action = #selector(send)

    errorLabel.textColor = .systemRed
    errorLabel.font = .systemFont(ofSize: 12)
    errorLabel.isHidden = true


    filter.isBordered = false
    filter.drawsBackground = false
    filter.focusRingType = .none
    filter.font = .systemFont(ofSize: 13)
    filter.delegate = self

    let column = NSTableColumn(identifier: .init("chat"))
    table.addTableColumn(column)
    table.headerView = nil
    table.rowHeight = QuickStart.rowHeight
    table.backgroundColor = .clear
    table.style = .plain
    table.selectionHighlightStyle = .regular
    table.dataSource = self
    table.delegate = self
    table.target = self
    table.action = #selector(pickClicked)
    tableScroll.documentView = table
    tableScroll.drawsBackground = false
    tableScroll.hasVerticalScroller = true
    tableScroll.autohidesScrollers = true

    let line = NSBox()
    line.boxType = .separator
    picker.orientation = .vertical
    picker.alignment = .leading
    picker.spacing = 6
    picker.addArrangedSubview(line)
    picker.addArrangedSubview(filter)
    picker.addArrangedSubview(tableScroll)
    picker.isHidden = true

    // The mark, the text and the send button on one line, as Spotlight lays out
    // its field; the chat's chip under it.
    let input = NSStackView(views: [logo, messageScroll, sendButton])
    input.orientation = .horizontal
    input.alignment = .top
    input.spacing = 14

    let stack = NSStackView(views: [input, target, errorLabel, picker])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 12
    stack.edgeInsets = NSEdgeInsets(top: 18, left: 18, bottom: 16, right: 18)
    stack.translatesAutoresizingMaskIntoConstraints = false
    glass.addSubview(stack)

    textHeight = messageScroll.heightAnchor.constraint(equalToConstant: 34)
    tableHeight = tableScroll.heightAnchor.constraint(equalToConstant: QuickStart.rowHeight)
    for view in [input, messageScroll, sendButton, target, picker, line, filter, tableScroll] as [NSView] {
      view.translatesAutoresizingMaskIntoConstraints = false
    }
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: glass.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: glass.trailingAnchor),
      stack.topAnchor.constraint(equalTo: glass.topAnchor),
      stack.bottomAnchor.constraint(equalTo: glass.bottomAnchor),
      glass.widthAnchor.constraint(equalToConstant: QuickStart.width),
      input.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -36),
      // Centred on the first line of text, which is 34 points tall.
      logo.widthAnchor.constraint(equalToConstant: 24),
      logo.heightAnchor.constraint(equalToConstant: 34),
      picker.widthAnchor.constraint(equalTo: input.widthAnchor),
      line.widthAnchor.constraint(equalTo: picker.widthAnchor),
      filter.widthAnchor.constraint(equalTo: picker.widthAnchor),
      tableScroll.widthAnchor.constraint(equalTo: picker.widthAnchor),
      textHeight, tableHeight,
    ])
  }

  /// Fits the panel to its content, keeping its top edge where it is.
  func fit() {
    if let layout = message.layoutManager, let container = message.textContainer {
      layout.ensureLayout(for: container)
      let used = layout.usedRect(for: container).height + message.textContainerInset.height * 2
      textHeight.constant = min(max(used, 34), QuickStart.maxTextHeight)
    }
    tableHeight.constant =
      CGFloat(max(1, min(shown.count, QuickStart.visibleRows))) * (QuickStart.rowHeight + 2)
    panel.contentView?.layoutSubtreeIfNeeded()
    let size = panel.contentView?.fittingSize ?? panel.frame.size
    var frame = panel.frame
    let top = frame.maxY
    frame.size = size
    frame.origin.y = top - size.height
    panel.setFrame(frame, display: true)
    if panel.hasShadow { panel.invalidateShadow() }
  }

  func refreshLabels() {
    let name = chosen?.name ?? strings.mainChat
    target.show(name: name, main: chosen == nil)
    message.placeholder =
      chosen == nil
      ? strings.placeholder : strings.placeholderIn.replacingOccurrences(of: "{name}", with: name)
    filter.placeholderString = strings.findTopic
    sendButton.toolTip = strings.send
    sendButton.isEnabled =
      !sending && !message.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  // MARK: Showing

  func show() {
    // Each opening starts on the main chat; the unsent text stays.
    chosen = nil
    closePicker(focus: false)
    errorLabel.isHidden = true
    refreshLabels()
    let mouse = NSEvent.mouseLocation
    let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
    fit()
    if let area = screen?.visibleFrame {
      let top = area.maxY - area.height / 5
      let size = panel.frame.size
      panel.setFrameOrigin(NSPoint(x: area.midX - size.width / 2, y: top - size.height))
    }
    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(message)
    emit(["type": "visible", "visible": true, "key": panel.isKeyWindow])
  }

  func hide() {
    guard panel.isVisible else { return }
    panel.orderOut(nil)
    emit(["type": "visible", "visible": false, "key": false])
  }

  func windowDidResignKey(_ notification: Notification) {
    // A click into another app is the user moving on.
    hide()
  }

  // MARK: Sending

  @objc func send() {
    let text = message.string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !sending, !text.isEmpty else { return }
    // The text stays as it was until the app answers, so nothing typed now is lost.
    sending = true
    message.isEditable = false
    errorLabel.isHidden = true
    refreshLabels()
    // No chat picked is the main chat, which the app resolves.
    emit(["type": "send", "chatId": chosen?.id ?? "", "main": chosen == nil, "text": text])
  }

  func result(ok: Bool, message failure: String?) {
    sending = false
    message.isEditable = true
    if ok {
      message.string = ""
      hide()
    } else {
      errorLabel.stringValue = failure ?? ""
      errorLabel.isHidden = (failure ?? "").isEmpty
      panel.makeFirstResponder(message)
    }
    refreshLabels()
    fit()
  }

  func textDidChange(_ notification: Notification) {
    message.needsDisplay = true
    refreshLabels()
    fit()
  }

  func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
    switch selector {
    case #selector(NSResponder.insertNewline(_:)):
      // Shift-Return keeps writing on a new line; Return sends. An input
      // method's own Return never gets here while it composes.
      if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
        textView.insertNewlineIgnoringFieldEditor(nil)
      } else {
        send()
      }
      return true
    case #selector(NSResponder.insertTab(_:)):
      openPicker()
      return true
    case #selector(NSResponder.cancelOperation(_:)):
      hide()
      return true
    default:
      return false
    }
  }

  // MARK: Picking a chat

  /// The main chat, then the topic chats in the order the app sent them; a
  /// filter shows only the topic chats it matches.
  func refilter() {
    let query = filter.stringValue.trimmingCharacters(in: .whitespaces).lowercased()
    let topics = chats.filter { !$0.main }
    shown =
      query.isEmpty
      ? chats.filter { $0.main } + topics
      : topics.filter { $0.name.lowercased().contains(query) }
    table.reloadData()
    if !shown.isEmpty { table.selectRowIndexes([0], byExtendingSelection: false) }
    fit()
  }

  @objc func togglePicker() {
    picker.isHidden ? openPicker() : closePicker(focus: true)
  }

  func openPicker() {
    filter.stringValue = ""
    picker.isHidden = false
    refilter()
    panel.makeFirstResponder(filter)
  }

  func closePicker(focus: Bool) {
    picker.isHidden = true
    fit()
    if focus { panel.makeFirstResponder(message) }
  }

  func pick(_ row: Int) {
    guard shown.indices.contains(row) else { return }
    chosen = shown[row].main ? nil : shown[row]
    refreshLabels()
    closePicker(focus: true)
  }

  @objc func pickClicked() {
    pick(table.clickedRow)
  }

  func controlTextDidChange(_ notification: Notification) {
    refilter()
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool
  {
    let row = table.selectedRow
    let arrow =
      selector == #selector(NSResponder.moveDown(_:)) || selector == #selector(NSResponder.moveUp(_:))
    // Nothing matches the filter: there is no row to move to.
    if arrow && shown.isEmpty { return true }
    switch selector {
    case #selector(NSResponder.moveDown(_:)):
      let next = min(row + 1, shown.count - 1)
      table.selectRowIndexes([next], byExtendingSelection: false)
      table.scrollRowToVisible(next)
      return true
    case #selector(NSResponder.moveUp(_:)):
      let next = max(row - 1, 0)
      table.selectRowIndexes([next], byExtendingSelection: false)
      table.scrollRowToVisible(next)
      return true
    case #selector(NSResponder.insertNewline(_:)):
      pick(row)
      return true
    case #selector(NSResponder.cancelOperation(_:)), #selector(NSResponder.insertTab(_:)):
      closePicker(focus: true)
      return true
    default:
      return false
    }
  }

  func numberOfRows(in tableView: NSTableView) -> Int {
    max(shown.count, 1)
  }

  func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView?
  {
    let cell = NSTableCellView()
    let label = NSTextField(labelWithString: "")
    label.font = .systemFont(ofSize: 14)
    label.lineBreakMode = .byTruncatingTail
    let icon = NSImageView()
    icon.contentTintColor = .secondaryLabelColor
    if shown.indices.contains(row) {
      let chat = shown[row]
      label.stringValue = chat.main ? strings.mainChat : chat.name
      icon.image = NSImage(
        systemSymbolName: chat.main ? "bubble.left" : "number", accessibilityDescription: nil)
    } else {
      label.stringValue = strings.noTopic
      label.textColor = .secondaryLabelColor
    }
    let line = NSStackView(views: [icon, label])
    line.orientation = .horizontal
    line.spacing = 8
    line.translatesAutoresizingMaskIntoConstraints = false
    cell.addSubview(line)
    NSLayoutConstraint.activate([
      line.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
      line.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
      line.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
      icon.widthAnchor.constraint(equalToConstant: 16),
    ])
    return cell
  }

  func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
    ChatRowView()
  }

  func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool {
    shown.indices.contains(row)
  }

  // MARK: Messages from the app

  func handle(_ json: [String: Any]) {
    switch json["type"] as? String {
    case "show":
      if let raw = json["strings"] as? [String: Any] { strings = Strings(raw) }
      // The Rome mark, a template image drawn in Rome's orange.
      if logo.image == nil, let path = json["logo"] as? String, let image = NSImage(contentsOfFile: path) {
        image.isTemplate = true
        logo.image = image
      }
      setChats(json["chats"])
      show()
    case "chats":
      setChats(json["chats"])
      if !picker.isHidden { refilter() }
    case "hide":
      hide()
    case "result":
      result(ok: json["ok"] as? Bool ?? false, message: json["message"] as? String)
    default:
      break
    }
  }

  func setChats(_ raw: Any?) {
    guard let list = raw as? [[String: Any]] else { return }
    chats = list.compactMap { item in
      guard let id = item["id"] as? String, let name = item["name"] as? String else { return nil }
      return Chat(id: id, name: name, main: item["main"] as? Bool ?? false)
    }
    // A topic chat deleted since it was picked falls back to the main chat.
    if let picked = chosen, !chats.contains(where: { $0.id == picked.id }) { chosen = nil }
    refreshLabels()
  }
}

// MARK: Main

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let quickStart = QuickStart()

var buffer = Data()
FileHandle.standardInput.readabilityHandler = { handle in
  let chunk = handle.availableData
  // The app closed the pipe: it quit, so this helper goes too.
  if chunk.isEmpty { exit(0) }
  buffer.append(chunk)
  while let newline = buffer.firstIndex(of: 0x0A) {
    let line = buffer.subdata(in: buffer.startIndex..<newline)
    buffer.removeSubrange(buffer.startIndex...newline)
    guard let json = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
      continue
    }
    DispatchQueue.main.async { quickStart.handle(json) }
  }
}

emit(["type": "ready"])
app.run()
