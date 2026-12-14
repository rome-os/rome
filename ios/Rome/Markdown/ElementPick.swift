import SwiftUI

/// An element picked on the sender's screen with Point and Chat
/// (`docs/design/point-and-chat.md`), from an ```` ```element_pick ```` fence:
/// one `key: "value"` line per field, each value a JSON string. The chat shows
/// it as a chip naming the app and the element, as the web does.
struct ElementPick: Hashable {
    /// The fields the chat shows, in the order it shows them. `source` is left
    /// out: it tells the model the values are data, and says nothing to the
    /// person reading.
    enum Field: String, CaseIterable, Hashable {
        case app, window, page, url, element, label, value, text
        case selectedText = "selected_text"
        case area

        /// The field's name in the opened chip.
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

    /// "Safari · link · Compare plans". A dragged area has no element: its
    /// size names it, "Figma · Area 640x480".
    var name: String {
        var named = [value(.app), value(.element), value(.label)]
        if value(.element) == nil, value(.label) == nil, let area = value(.area) {
            named.append(String(localized: "Area \(area)"))
        }
        return named.compactMap { $0 }.joined(separator: " · ")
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

/// A picked element in a message: a chip naming the app and the element,
/// closed at first, which opens the fields under it. The values come from
/// another app, so they show as plain text, links included.
struct ElementPickChip: View {
    let pick: ElementPick
    /// `.sent` on the guardian's own bubble, `.received` in a reply.
    var tone: QuotedReply.Tone = .received
    #if DEBUG
    /// Snapshot runs only: chips open at first.
    static var startsOpen = false
    #else
    static let startsOpen = false
    #endif
    @State private var open = ElementPickChip.startsOpen
    @Environment(\.rowTopHold) private var rowTopHold
    @Environment(\.transcriptRowID) private var rowID
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var ink: Color { tone == .sent ? .white : Palette.fg }
    private var muted: Color { tone == .sent ? Color.white.opacity(0.75) : Palette.sub }
    private var fill: Color { tone == .sent ? Color.white.opacity(0.14) : Palette.taskChip }
    private var border: Color { tone == .sent ? Color.white.opacity(0.3) : Palette.hair }
    private static let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: toggle) {
                HStack(spacing: 8) {
                    Image(systemName: "cursorarrow.square")
                        .romeFont(14)
                        .foregroundStyle(muted)
                        .accessibilityHidden(true)
                    Text(verbatim: pick.name)
                        .romeFont(15)
                        .foregroundStyle(ink)
                        .lineLimit(1)
                    Image(systemName: "chevron.right")
                        .romeFont(11, .semibold)
                        .foregroundStyle(muted)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(fill, in: Self.shape)
                .overlay(Self.shape.strokeBorder(border, lineWidth: 1))
                .contentShape(Self.shape)
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? Text("Show less") : Text("Show more"))
            if open {
                let column = titleWidth
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(pick.entries, id: \.field) { entry in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(verbatim: entry.field.title)
                                .romeFont(15)
                                .foregroundStyle(muted)
                                .frame(width: column, alignment: .leading)
                            Text(verbatim: entry.value)
                                .romeFont(15)
                                .foregroundStyle(ink)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
        // Open, it takes the bubble's whole width, so the values wrap there
        // and the row is measured as tall as it is drawn.
        .frame(maxWidth: open ? .infinity : nil, alignment: .leading)
    }

    /// The widest name of the fields shown, as drawn: the names' column. A
    /// SwiftUI `Grid` here left the values a narrow column and the row a line
    /// shorter than drawn.
    private var titleWidth: CGFloat {
        let font = UIFont.systemFont(ofSize: ScaledFont.scaled(15, for: dynamicTypeSize))
        let widest = pick.entries.map { ($0.field.title as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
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
