import SwiftUI
import UIKit

/// The message field. A UIKit text view, because SwiftUI's field takes no
/// pasted image before iOS 27: here Paste (the edit menu or ⌘V) hands images
/// to `onPasteImages` and pastes text as usual. A device link in `text` shows as
/// one block (`DeviceBlock`).
struct ComposerTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    /// Set when `placeholder` names something: a long name is shortened to fit.
    var named: NamedPlaceholder? = nil
    /// Gets the pasteboard's image items; nil leaves images alone.
    var onPasteImages: (([NSItemProvider]) -> Void)?
    /// The text without what an input method is still composing.
    var committedText: Binding<String>? = nil
    /// Gets the UIKit view, for voice input to type into.
    var handle: ComposerTextHandle? = nil
    /// False while voice input listens: the field shows the words as they come.
    var editable = true
    /// Keeps the keyboard up while `editable` is false. Its keys do nothing.
    var keepsKeyboard = false
    /// The most lines shown before the text scrolls; nil for the usual limit.
    var lineCap: Int? = nil
    /// Set while voice input listens: Return on a hardware keyboard calls it,
    /// and the field holds keyboard focus so that Return reaches it.
    var onReturn: (() -> Void)? = nil
    /// Called on each change the guardian makes, typed, pasted or deleted. Text
    /// the app sets (a restored draft, a send clearing the field) is not one.
    var onEdit: () -> Void = {}
    /// Gets the place in the view of an `@` just typed that can start a device's
    /// name, and nil once the guardian edits on or moves the cursor.
    var onAt: (Int?) -> Void = { _ in }

    var expanded = false
    var compactWidth: CGFloat = 240
    var onMeasure: (Bool, CGFloat, Bool) -> Void = { _, _, _ in }

    static let maxLines = 6

    static func heightLimit(lineHeight: CGFloat, inset: CGFloat, expanded: Bool, lines: Int? = nil) -> CGFloat {
        // Leave room for the keyboard and conversation at large text sizes.
        max(lineHeight + inset * 2, min(expanded ? 280 : 160,
            lineHeight * CGFloat(lines ?? (expanded ? 12 : maxLines)) + inset * 2))
    }

    func makeUIView(context: Context) -> PastingTextView {
        let view = PastingTextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textContainer.lineFragmentPadding = 0
        let inset = Self.verticalInset(lineHeight: Self.font(for: context.environment.dynamicTypeSize).lineHeight)
        view.textContainerInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
        view.isScrollEnabled = false
        view.tintColor = UIColor(Palette.primary)
        view.textColor = UIColor(Palette.fg)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        // The placeholder is fitted to the width: draw it again when that changes.
        view.contentMode = .redraw
        view.accessibilityLabel = placeholder
        view.accessibilityIdentifier = "message-field"
        handle?.view = view
        return view
    }

    func updateUIView(_ view: PastingTextView, context: Context) {
        context.coordinator.parent = self
        let font = Self.font(for: context.environment.dynamicTypeSize)
        if view.font != font {
            view.font = font
            view.redrawBlocks()
        }
        let inset = Self.verticalInset(lineHeight: font.lineHeight)
        if view.textContainerInset.top != inset {
            view.textContainerInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
        }
        // While voice input listens, the view shows the words before the binding has them.
        if editable, view.draft != text {
            // Only the guardian's typing can put the field ahead of the binding.
            if view.isFirstResponder { context.coordinator.showBinding(in: view) } else { view.draft = text }
        }
        view.named = named
        if view.placeholder != placeholder {
            // A hold changes it in an open field.
            if onReturn != nil, view.text.isEmpty { view.crossfade() }
            view.placeholder = placeholder
        }
        view.accessibilityLabel = placeholder
        view.onPasteImages = onPasteImages
        view.onReturn = onReturn
        handle?.view = view
        if view.isEditable != (editable || keepsKeyboard) {
            view.isEditable = editable || keepsKeyboard
            // A field that already has focus brings its keyboard only when asked again.
            if keepsKeyboard, view.isFirstResponder { view.reloadInputViews() }
        }
        if let committedText, view.markedTextRange == nil, committedText.wrappedValue != text {
            // Read when it runs: the text here may be from before the latest keys.
            let coordinator = context.coordinator
            DispatchQueue.main.async {
                if view.markedTextRange == nil, committedText.wrappedValue != coordinator.parent.text {
                    committedText.wrappedValue = coordinator.parent.text
                }
            }
        }
        // Disabled (a blank chat while it is being created): focus goes now,
        // through UIKit. A disabled field loses focus silently otherwise and
        // leaves its keyboard up with no owner, which nothing can put away.
        guard context.environment.isEnabled else {
            if view.isFirstResponder { view.resignFirstResponder() }
            if focused { DispatchQueue.main.async { focused = false } }
            return
        }
        // A read-only field shows no keyboard, so focus here costs nothing on screen.
        if onReturn != nil {
            if !view.isFirstResponder { DispatchQueue.main.async { view.becomeFirstResponder() } }
            return
        }
        // Focus follows the binding both ways; the change waits a turn so it
        // never happens while SwiftUI is updating.
        if focused != view.isFirstResponder {
            DispatchQueue.main.async {
                if focused { view.becomeFirstResponder() } else { view.resignFirstResponder() }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: PastingTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 240
        let fitting = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let lineHeight = (view.font ?? Self.font(for: context.environment.dynamicTypeSize)).lineHeight
        let cap = Self.heightLimit(lineHeight: lineHeight, inset: view.textContainerInset.top, expanded: expanded, lines: lineCap)
        let compact = width == compactWidth ? fitting
            : view.sizeThatFits(CGSize(width: max(1, compactWidth), height: .greatestFiniteMagnitude))
        let multiline = compact.height > lineHeight + view.textContainerInset.top * 2 + lineHeight / 2
        let height = min(fitting.height, cap)
        let foldedCap = Self.heightLimit(lineHeight: lineHeight, inset: view.textContainerInset.top, expanded: false)
        DispatchQueue.main.async { onMeasure(multiline, height, fitting.height > foldedCap + 0.5) }
        let scrolls = fitting.height > cap
        if view.isScrollEnabled != scrolls {
            DispatchQueue.main.async {
                view.isScrollEnabled = scrolls
                if scrolls { view.scrollRangeToVisible(view.selectedRange) }
                else { view.setContentOffset(.zero, animated: false) }
            }
        }
        return CGSize(width: width, height: min(fitting.height, cap))
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    /// 16 pt at the default text size, scaled the way `romeFont` scales.
    static func font(for size: DynamicTypeSize) -> UIFont {
        .systemFont(ofSize: ScaledFont.scaled(16, for: size))
    }

    /// The composer's height with one line of text, at the default text size.
    static let minHeight: CGFloat = 50

    /// Space above and below the text: one line fills `minHeight` exactly,
    /// centered, and a larger text size keeps at least 14 pt.
    static func verticalInset(lineHeight: CGFloat) -> CGFloat {
        max(14, (minHeight - lineHeight) / 2)
    }

    /// The gap under a control of `height` beside the field, so it is
    /// centered on the field's last line: on the only line it is centered in
    /// the composer, at every text size.
    static func controlBottomPadding(height: CGFloat, size: DynamicTypeSize) -> CGFloat {
        let lineHeight = font(for: size).lineHeight
        return verticalInset(lineHeight: lineHeight) + lineHeight / 2 - height / 2
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView

        private var showing = false
        /// Where the edit under way types an `@`.
        private var typedAt: Int?
        /// The `@` `onAt` last told of.
        private var offered: Int?

        init(parent: ComposerTextView) { self.parent = parent }

        /// Puts the binding's text in the field a turn later. While the guardian
        /// types, a redraw of the composer alone (its measure changed on a key)
        /// hands the field the binding from before the latest keys; written then,
        /// it dropped them and sent the caret to the end. Once the update is over
        /// the binding reads as it is now: still different only when the app set
        /// the text.
        func showBinding(in view: PastingTextView) {
            guard !showing else { return }
            showing = true
            DispatchQueue.main.async { [weak view] in
                self.showing = false
                guard let view, self.parent.editable, view.draft != self.parent.text else { return }
                view.draft = self.parent.text
                view.invalidateIntrinsicContentSize()
            }
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            let typing = parent.handle?.typing == true
            guard parent.editable || typing else { return false }
            // Only picking puts a device in: a link that is pasted or dropped in is its text.
            let plain = DeviceLink.plain(text)
            if !typing, plain != text {
                textView.selectedRange = range
                textView.insertText(plain)
                return false
            }
            typedAt = !typing && text == "@" ? range.location : nil
            return true
        }

        func textViewDidChange(_ textView: UITextView) {
            guard let textView = textView as? PastingTextView else { return }
            parent.text = textView.draft
            parent.committedText?.wrappedValue = Self.committed(in: textView)
            parent.onEdit()
            let at = typedAt.flatMap { textView.markedTextRange == nil && textView.selectedRange == NSRange(location: $0 + 1, length: 0) && DeviceLink.starts(in: textView.text, at: $0) ? $0 : nil }
            typedAt = nil
            offer(at)
            textView.setNeedsDisplay()
            if textView.isScrollEnabled { textView.scrollRangeToVisible(textView.selectedRange) }
        }

        /// The text minus the marked (uncommitted) range.
        static func committed(in textView: PastingTextView) -> String {
            guard let marked = textView.markedTextRange else { return textView.draft }
            let start = textView.offset(from: textView.beginningOfDocument, to: marked.start)
            let length = textView.offset(from: marked.start, to: marked.end)
            let text = NSMutableAttributedString(attributedString: textView.textStorage)
            text.deleteCharacters(in: NSRange(location: start, length: length))
            return DeviceBlock.draft(of: text)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            // Only the guardian's own: text the app sets moves the selection too.
            guard textView.isFirstResponder else { return }
            parent.handle?.caret = textView.selectedRange
            if let offered, textView.selectedRange != NSRange(location: offered + 1, length: 0) { offer(nil) }
        }

        private func offer(_ at: Int?) {
            guard at != offered else { return }
            offered = at
            parent.onAt(at)
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.focused { parent.focused = true }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if parent.focused { parent.focused = false }
        }
    }
}

/// A placeholder that names something, such as a topic chat. A long name is
/// shortened with "…" until the whole sentence fits on one line, so the words
/// around it stay, as on the web.
struct NamedPlaceholder {
    let name: String
    /// The sentence with `name` in it.
    let text: (String) -> String
}

/// A text view that pastes images out of the field and shows a placeholder.
final class PastingTextView: UITextView {
    var onPasteImages: (([NSItemProvider]) -> Void)?
    /// Takes Return from a hardware keyboard instead of a new line; nil types it.
    var onReturn: (() -> Void)?
    var placeholder = "" { didSet { setNeedsDisplay() } }
    /// Set with `placeholder` when it names something; its name is shortened to fit.
    var named: NamedPlaceholder?
    /// The general pasteboard; tests give it their own.
    var pasteboard: UIPasteboard = .general
    private var laidOutSize: CGSize = .zero

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        textDragDelegate = self
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: PastingTextView, _) in view.redrawBlocks() }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The view's text, with the link of each device it shows as a block.
    var draft: String {
        get { DeviceBlock.draft(of: textStorage) }
        set {
            guard newValue.contains(DeviceLink.prefix) || text.contains("\u{FFFC}") else {
                text = newValue
                return
            }
            let font = font ?? .systemFont(ofSize: 16), color = textColor ?? UIColor(Palette.fg)
            attributedText = DeviceBlock.shown(newValue, font: font, color: color, traits: traitCollection)
            // Of the whole view: an attributed text brings its own, and an empty one none.
            self.font = font
            textColor = color
            typingAttributes = [.font: font, .foregroundColor: color]
        }
    }

    /// Draws the blocks anew, for another text size or appearance.
    func redrawBlocks() {
        guard text.contains("\u{FFFC}"), let font else { return }
        textStorage.beginEditing()
        textStorage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: textStorage.length)) { value, range, _ in
            guard let block = value as? DeviceBlock else { return }
            textStorage.addAttribute(.attachment, value: DeviceBlock(link: block.link, name: block.name, font: font, traits: traitCollection), range: range)
        }
        textStorage.endEditing()
    }

    /// The selection as other apps get it, a device as `@name`; nil without a device in it.
    private var plainSelection: String? {
        let selected = textStorage.attributedSubstring(from: selectedRange)
        guard selected.string.contains("\u{FFFC}") else { return nil }
        return DeviceLink.plain(DeviceBlock.draft(of: selected))
    }

    override func copy(_ sender: Any?) {
        guard let plain = plainSelection else { return super.copy(sender) }
        pasteboard.string = plain
    }

    override func cut(_ sender: Any?) {
        guard let plain = plainSelection else { return super.cut(sender) }
        pasteboard.string = plain
        deleteBackward()
    }

    /// VoiceOver reads a device by its name.
    override var accessibilityValue: String? {
        get { text.contains("\u{FFFC}") ? DeviceLink.plain(draft) : super.accessibilityValue }
        set { super.accessibilityValue = newValue }
    }

    override var text: String! { didSet { setNeedsDisplay() } }
    override var font: UIFont? { didSet { setNeedsDisplay() } }
    /// Spoken text is drawn as attributed text once a frame, so the
    /// placeholder redraws only when the field turns empty or stops being so.
    override var attributedText: NSAttributedString! {
        didSet { if (oldValue?.length ?? 0 == 0) != (attributedText?.length ?? 0 == 0) { setNeedsDisplay() } }
    }

    /// Fades what the field shows now into what it is about to show.
    func crossfade() {
        let fade = CATransition()
        fade.type = .fade
        fade.duration = 0.18
        layer.add(fade, forKey: "crossfade")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != laidOutSize else { return }
        laidOutSize = bounds.size
        // Reveal the caret after a resize, even if scrolling stays enabled.
        if isScrollEnabled { scrollRangeToVisible(selectedRange) }
    }

    override var keyCommands: [UIKeyCommand]? {
        guard onReturn != nil else { return super.keyCommands }
        let command = UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(returnPressed))
        command.wantsPriorityOverSystemBehavior = true
        return (super.keyCommands ?? []) + [command]
    }

    @objc func returnPressed() { onReturn?() }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), onPasteImages != nil, pasteboard.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        if let onPasteImages, pasteboard.hasImages {
            // Providers, not `images`: those would decode every picture here.
            onPasteImages(pasteboard.itemProviders)
            // Text copied along with the images still lands in the field.
            if pasteboard.hasStrings, let string = pasteboard.string, !string.isEmpty { insertText(string) }
            return
        }
        super.paste(sender)
    }

    /// The placeholder on one line: a named one shortens its name to fit, and
    /// any other long one ends in "…" instead of running past the field.
    override func draw(_ rect: CGRect) {
        super.draw(rect)
        guard text.isEmpty, !placeholder.isEmpty else { return }
        let font = self.font ?? .systemFont(ofSize: 16)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let attributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: UIColor.placeholderText,
            .paragraphStyle: paragraph,
        ]
        let left = textContainerInset.left + textContainer.lineFragmentPadding
        let right = textContainerInset.right + textContainer.lineFragmentPadding
        // The tail truncation keeps it to one line; the height only has to hold it.
        let line = CGRect(x: left, y: textContainerInset.top, width: max(0, bounds.width - left - right), height: max(font.lineHeight, bounds.height - textContainerInset.top))
        let shown = named.map { Self.fitted($0, width: line.width, attributes: attributes) } ?? placeholder
        (shown as NSString).draw(with: line, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attributes, context: nil)
    }

    /// The named sentence with the longest start of the name, plus "…", that
    /// fits `width`. Swift's characters are whole graphemes, so an emoji is
    /// never split.
    static func fitted(_ named: NamedPlaceholder, width: CGFloat, attributes: [NSAttributedString.Key: Any]) -> String {
        let fits = { (text: String) in (text as NSString).size(withAttributes: attributes).width <= width }
        let full = named.text(named.name)
        if fits(full) { return full }
        let characters = Array(named.name)
        let cut = { (count: Int) in named.text(String(characters.prefix(count)).trimmingCharacters(in: .whitespaces) + "…") }
        var low = 0
        var high = characters.count
        while low < high {
            let mid = (low + high + 1) / 2
            if fits(cut(mid)) { low = mid } else { high = mid - 1 }
        }
        return cut(low)
    }
}

extension PastingTextView: UITextDragDelegate {
    func textDraggableView(_ textDraggableView: any UIView & UITextDraggable, itemsForDrag dragRequest: any UITextDragRequest) -> [UIDragItem] {
        let range = NSRange(location: offset(from: beginningOfDocument, to: dragRequest.dragRange.start), length: offset(from: dragRequest.dragRange.start, to: dragRequest.dragRange.end))
        let dragged = textStorage.attributedSubstring(from: range)
        guard dragged.string.contains("\u{FFFC}") else { return dragRequest.suggestedItems }
        return [UIDragItem(itemProvider: NSItemProvider(object: DeviceLink.plain(DeviceBlock.draft(of: dragged)) as NSString))]
    }
}
