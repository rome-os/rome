import SwiftUI

/// An element picked on the sender's screen with Point and Chat
/// (`docs/design/point-and-chat.md`), from an ```` ```element_pick ```` fence:
/// one `key: "value"` line per field, each value a JSON string. The chat shows
/// it as a card with its picture, as the web does.
struct ElementPick: Hashable {
    /// The fields the chat shows, in the order it shows them. `source` is left
    /// out: it tells the model the values are data, and says nothing to the
    /// person reading.
    enum Field: String, CaseIterable, Hashable {
        case app, window, page, url, element, label, value, text
        case selectedText = "selected_text"
        case area

        /// The field's name in the opened card.
        var title: String {
            switch self {
            case .app: String(localized: "App")
            case .window: String(localized: "Window")
            case .page: String(localized: "Page")
            case .url: String(localized: "Address")
            case .element: String(localized: "Element")
            case .label: String(localized: "Name")
            case .value: String(localized: "Value")
            case .text: String(localized: "Text")
            case .selectedText: String(localized: "Selected text")
            case .area: String(localized: "Area")
            }
        }
    }

    struct Entry: Hashable {
        let field: Field
        let value: String
    }

    /// The fields in `Field` order, with empty ones left out.
    let entries: [Entry]

    func value(_ field: Field) -> String? {
        entries.first { $0.field == field }?.value
    }

    /// What was picked: the selected text, else the first line of the text,
    /// else the label. A label is what the app tells Accessibility, and for a
    /// post or a card it strings every line together, so the words on screen
    /// come first. A dragged area has none of them: its size names it, "Area
    /// 640 × 480". The web's card names it the same way.
    var title: String {
        let firstLine = value(.text)?
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty }
        if let words = value(.selectedText) ?? firstLine ?? value(.label) { return words }
        if let area = value(.area) {
            return String(localized: "Area \(area.replacingOccurrences(of: "x", with: " × "))")
        }
        return value(.element) ?? value(.app) ?? ""
    }

    /// Where it was picked: the app, and the site for a web page,
    /// "Safari · acme.com".
    var source: String {
        let site = value(.url).flatMap { URL(string: $0)?.host() }.map { host in
            host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return [value(.app), site].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// The fields a reader opens. The element's kind is left out: it names
    /// how the app built the element, not what the user pointed at. When the
    /// label and the text say the same, one holding the other, only the
    /// longer one stays.
    var shownEntries: [Entry] {
        var dropped: Field?
        if let label = value(.label), let text = value(.text) {
            let (a, b) = (Self.collapsed(label), Self.collapsed(text))
            if b.contains(a) { dropped = .label } else if a.contains(b) { dropped = .text }
        }
        return entries.filter { $0.field != .element && $0.field != dropped }
    }

    private static func collapsed(_ value: String) -> String {
        value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Whether a fence's info string makes it a pick block.
    static func isFence(language: String?) -> Bool {
        (language ?? "").split(whereSeparator: \.isWhitespace).first == "element_pick"
    }

    // Every line is `key: "value"`, the value a JSON string.
    private static let fieldLine = try! NSRegularExpression(pattern: #"^([a-z_]+):\s*(".*")\s*$"#)

    /// The element in the body of an `element_pick` fence, or nil when the
    /// body does not read as one (the fence then stays code): a line that is
    /// not a `key: "value"` field, or no app, element, label or area to name
    /// it by. A key the chat does not know is skipped, and so is a repeat of
    /// one already read. The last line of a fence still open may be half
    /// written, so it waits. The web's `parseElementPick` reads it the same way.
    static func parse(lines: [String], closed: Bool) -> ElementPick? {
        let complete = closed ? lines : Array(lines.dropLast())
        var read: [Field: String] = [:]
        for line in complete {
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let text = line as NSString
            guard let match = fieldLine.firstMatch(in: line, range: NSRange(location: 0, length: text.length)),
                  let value = jsonString(text.substring(with: match.range(at: 2)))
            else { return nil }
            guard let field = Field(rawValue: text.substring(with: match.range(at: 1))) else { continue }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if read[field] != nil || trimmed.isEmpty { continue }
            read[field] = trimmed
        }
        guard [.app, .element, .label, .area].contains(where: { read[$0] != nil }) else { return nil }
        return ElementPick(entries: Field.allCases.compactMap { field in
            read[field].map { Entry(field: field, value: $0) }
        })
    }

    private static func jsonString(_ raw: String) -> String? {
        guard let data = raw.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) as? String
    }

    /// A part of a message the guardian sent: their words, or a pick.
    enum Piece: Hashable {
        case text(String)
        case pick(ElementPick)
    }

    /// The text of a message the guardian sent, with each pick block that
    /// reads as one taken out as a pick. The words stay plain text, other
    /// fences included, and a pick block that does not read stays in them.
    static func pieces(of text: String) -> [Piece] {
        guard text.contains("element_pick") else { return [.text(text)] }
        var pieces: [Piece] = []
        var words: [String] = []
        func flushWords() {
            let joined = words.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joined.trimmingCharacters(in: .whitespaces).isEmpty { pieces.append(.text(joined)) }
            words = []
        }
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var next = 0
        while next < lines.count {
            let line = lines[next]
            next += 1
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard isFenceLine(trimmed) else {
                words.append(line)
                continue
            }
            // A fence runs to its closing line, or to the end of the text.
            var body: [String] = []
            var closing: String?
            while next < lines.count {
                let inner = lines[next]
                next += 1
                if isFenceLine(inner.trimmingCharacters(in: .whitespaces)) {
                    closing = inner
                    break
                }
                body.append(inner)
            }
            let language = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
            if isFence(language: language), let pick = parse(lines: body, closed: closing != nil) {
                flushWords()
                pieces.append(.pick(pick))
            } else {
                words += [line] + body + (closing.map { [$0] } ?? [])
            }
        }
        guard pieces.contains(where: { if case .pick = $0 { true } else { false } }) else { return [.text(text)] }
        flushWords()
        return pieces
    }

    private static func isFenceLine(_ trimmed: String) -> Bool {
        trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~")
    }
}

/// A picked element in a message, as one card: its picture when the message
/// carries one, then what was picked and where. A tap on the picture opens it
/// full screen, and a tap on the line under it opens the fields. The values
/// come from another app, so they show as plain text, links included.
struct ElementPickCard: View {
    let pick: ElementPick
    /// The pick's picture, `pick.png` among the message's files.
    var picture: UserImage? = nil
    #if DEBUG
    /// Snapshot runs only: cards open at first.
    static var startsOpen = false
    #else
    static let startsOpen = false
    #endif
    @RowOpen private var open: Bool
    @State private var viewer: PhotoViewerStart?
    @Environment(\.rowTopHold) private var rowTopHold
    @Environment(\.transcriptRowID) private var rowID
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(pick: ElementPick, picture: UserImage? = nil) {
        self.pick = pick
        self.picture = picture
        _open = RowOpen("pick \(pick.title) \(pick.source)", at: Self.startsOpen)
    }

    /// As wide as the web's card, at phone scale.
    static let width: CGFloat = 260
    private static let shape = RoundedRectangle(cornerRadius: Metrics.bubbleRadius, style: .continuous)

    private var gallery: [ViewerImage] { ViewerImage.gallery(picture.map { [$0] } ?? []) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let picture {
                UserImageTile(image: picture, width: ImageThumbnailWidths.chat, shape: .banner(width: Self.width, maxHeight: 320))
                    .contentShape(Rectangle())
                    .onTapGesture { viewer = PhotoViewerStart(id: picture.viewerID, in: gallery) }
                    .accessibilityAddTraits(.isButton)
                    .accessibilityHint("Opens the photo full screen")
                Rectangle().fill(Palette.hair).frame(height: 0.5)
            }
            Button(action: toggle) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: pick.title)
                        .romeFont(15, .semibold)
                        .foregroundStyle(Palette.fg)
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Image(systemName: "cursorarrow.square")
                            .romeFont(12)
                            .accessibilityHidden(true)
                        Text(verbatim: pick.source)
                            .romeFont(13)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right")
                            .romeFont(11, .semibold)
                            .rotationEffect(.degrees(open ? 90 : 0))
                            .accessibilityHidden(true)
                    }
                    .foregroundStyle(Palette.sub)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? Text("Show less") : Text("Show more"))
            if open {
                let column = titleWidth
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(pick.shownEntries, id: \.field) { entry in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(verbatim: entry.field.title)
                                .romeFont(14)
                                .foregroundStyle(Palette.sub)
                                .frame(width: column, alignment: .leading)
                            Text(verbatim: entry.value)
                                .romeFont(14)
                                .foregroundStyle(Palette.fg)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
            }
        }
        .frame(width: Self.width, alignment: .leading)
        .background(Palette.elevated)
        .clipShape(Self.shape)
        .overlay(Self.shape.strokeBorder(Palette.hair, lineWidth: 0.5))
        .fullScreenCover(item: $viewer) { start in
            PhotoViewer(images: gallery, start: start.index)
        }
    }

    /// The widest name of the fields shown, as drawn: the names' column. A
    /// SwiftUI `Grid` here left the values a narrow column and the row a line
    /// shorter than drawn.
    private var titleWidth: CGFloat {
        let font = UIFont.systemFont(ofSize: ScaledFont.scaled(14, for: dynamicTypeSize))
        let widest = pick.shownEntries.map { ($0.field.title as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        return widest.rounded(.up) + 1
    }

    private func toggle() {
        // The row opens downward and closes upward, as a long reply unfolds.
        if let rowID { rowTopHold?.hold(rowID) }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { open.toggle() }
    }
}
