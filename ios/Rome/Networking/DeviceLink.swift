import Foundation

/// A device the guardian names in a message to the Concierge, a plain Markdown
/// link: `[@name](#rome-device=DEVICE_ID)` (docs/domains/chats.md#device-link).
enum DeviceLink {
    /// The start of the href of a link to a device, followed by its id.
    static let prefix = "#rome-device="
    /// The SF Symbol on a device's chip, whatever kind it is.
    static let symbol = "macbook.and.iphone"

    /// The device a link names, or nil for any other href.
    static func deviceId(ofHref href: String?) -> String? {
        guard let href, href.hasPrefix(prefix) else { return nil }
        guard let id = String(href.dropFirst(prefix.count)).removingPercentEncoding, !id.isEmpty else { return nil }
        return id
    }

    static func markdown(label: String, id: String) -> String {
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        return "[@\(label)](\(prefix)\(id.addingPercentEncoding(withAllowedCharacters: plain) ?? id))"
    }

    enum Piece: Equatable {
        case text(String)
        case device(id: String, label: String)
    }

    private static let pattern = try! NSRegularExpression(pattern: #"\[@([^\[\]\n]+)\]\((#rome-device=[^()\s]+)\)"#)

    /// A message's words, with each device link in them apart. The guardian's
    /// own words are not Markdown on this phone, so only these links are read.
    static func pieces(of text: String) -> [Piece] {
        guard text.contains(prefix) else { return [.text(text)] }
        let source = text as NSString
        var pieces: [Piece] = []
        var end = 0
        for match in pattern.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            guard let id = deviceId(ofHref: source.substring(with: match.range(at: 2))) else { continue }
            if match.range.location > end {
                pieces.append(.text(source.substring(with: NSRange(location: end, length: match.range.location - end))))
            }
            pieces.append(.device(id: id, label: source.substring(with: match.range(at: 1))))
            end = NSMaxRange(match.range)
        }
        if end < source.length { pieces.append(.text(source.substring(from: end))) }
        return pieces
    }

    /// The text with each device link as its name, `@name`.
    static func plain(_ text: String) -> String {
        pieces(of: text).map { piece in
            switch piece {
            case .text(let words): words
            case .device(_, let label): "@\(label)"
            }
        }.joined()
    }
}

/// A device picked in the message field, where it reads `@label`.
struct PickedDevice: Equatable, Sendable {
    var id: String
    var label: String
}

/// The message field's side of device links. The field shows `@label`, and the
/// draft behind it holds the link, so what is kept, sent or put back after a
/// failed send is one text. `tests/fixtures/device-mentions.json` holds cases
/// the dashboard reads too.
enum DeviceMentions {
    /// The label a device gets in a field that already names `picked`: its
    /// name, or with a number when another device there has that name.
    static func label(name: String, id: String, picked: [PickedDevice]) -> String {
        // A bracket or a line break would end the link's text early.
        let words = name.filter { $0 != "[" && $0 != "]" }.split(whereSeparator: \.isWhitespace)
        let base = words.isEmpty ? "Device" : words.joined(separator: " ")
        var label = base
        var number = 2
        while picked.contains(where: { $0.id != id && $0.label == label }) {
            label = "\(base) (\(number))"
            number += 1
        }
        return label
    }

    /// `text` with each `@label` of a picked device turned into its link. A
    /// label that runs on into another word, such as one edited since, stays
    /// as text, and so does an `@` inside a word, as in a mail address.
    static func linked(_ text: String, picked: [PickedDevice]) -> String {
        guard !picked.isEmpty, text.contains("@") else { return text }
        // The longest label first, so `iPhone 17` is not read as `iPhone`.
        let labels = picked.map(\.label).sorted { $0.count > $1.count }.map(NSRegularExpression.escapedPattern(for:))
        guard let pattern = try? NSRegularExpression(pattern: "(?<![A-Za-z0-9_])@(\(labels.joined(separator: "|")))(?![A-Za-z0-9_])") else { return text }
        let source = text as NSString
        var out = ""
        var end = 0
        for match in pattern.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            let label = source.substring(with: match.range(at: 1))
            guard let device = picked.last(where: { $0.label == label }) else { continue }
            out += source.substring(with: NSRange(location: end, length: match.range.location - end))
            out += DeviceLink.markdown(label: label, id: device.id)
            end = NSMaxRange(match.range)
        }
        return out + source.substring(from: end)
    }

    /// What the field shows for a draft: its links as `@label`, and their devices.
    static func shown(_ draft: String) -> (text: String, picked: [PickedDevice]) {
        guard draft.contains(DeviceLink.prefix) else { return (draft, []) }
        var text = ""
        var picked: [PickedDevice] = []
        for piece in DeviceLink.pieces(of: draft) {
            switch piece {
            case .text(let words): text += words
            case .device(let id, let name):
                // Two drafts put together can name two devices alike.
                let label = label(name: name, id: id, picked: picked)
                if !picked.contains(where: { $0.label == label }) { picked.append(PickedDevice(id: id, label: label)) }
                text += "@\(label)"
            }
        }
        return (text, picked)
    }

    /// An `@` being typed and what follows it, in UTF-16 units.
    struct Token: Equatable {
        var start: Int
        var query: String
    }

    /// The `@` the cursor is typing a device's name after: on the cursor's
    /// line, not inside a word, as in a mail address. A name can hold spaces,
    /// and text around it needs none, as in Chinese. Nil in and after a name
    /// already picked, so text typed on after `@Mac` never reads as the start
    /// of `Mac mini`.
    static func token(in text: String, cursor: Int, picked: [PickedDevice]) -> Token? {
        let source = text as NSString
        guard cursor > 0, cursor <= source.length else { return nil }
        let line = source.substring(to: cursor) as NSString
        let at = line.range(of: "@", options: .backwards)
        guard at.location != NSNotFound else { return nil }
        let query = line.substring(from: NSMaxRange(at))
        guard !query.contains(where: \.isNewline), query.first?.isWhitespace != true else { return nil }
        if at.location > 0, isWord(line.substring(with: NSRange(location: at.location - 1, length: 1)).first) { return nil }
        let named = picked.contains { query.hasPrefix($0.label) && !isWord(query.dropFirst($0.label.count).first) }
        return named ? nil : Token(start: at.location, query: query)
    }

    private static func isWord(_ character: Character?) -> Bool {
        guard let character, character.isASCII else { return false }
        return character.isLetter || character.isNumber || character == "_"
    }
}

/// One of the guardian's devices, as `GET /devices` lists it.
struct ChatDevice: Decodable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var platform: String?
    /// `connected`, `not_connected` or `unknown`.
    var status: String
    var lastSeenAt: String?

    var connected: Bool { status == "connected" }

    /// The SF Symbol for its kind.
    var symbol: String {
        switch platform {
        case "ios", "android": "iphone"
        case "macos": "laptopcomputer"
        case "linux": "server.rack"
        default: "desktopcomputer"
        }
    }

    /// The order a list opens with: this phone, the connected ones, then the
    /// rest, each by name.
    static func ordered(_ devices: [ChatDevice], thisDevice: String?) -> [ChatDevice] {
        let rank = { (device: ChatDevice) in device.isSelf(thisDevice) ? 0 : device.connected ? 1 : 2 }
        return devices.sorted {
            rank($0) != rank($1) ? rank($0) < rank($1) : $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }

    func isSelf(_ thisDevice: String?) -> Bool { id.lowercased() == thisDevice?.lowercased() }
}

struct ChatDevicesResponse: Decodable, Sendable {
    var devices: [ChatDevice]
}
