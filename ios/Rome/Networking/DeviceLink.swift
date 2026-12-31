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

    /// The link to a device. A bracket or a line break in its name would end
    /// the link's text early.
    static func markdown(name: String, id: String) -> String {
        let words = name.filter { $0 != "[" && $0 != "]" }.split(whereSeparator: \.isWhitespace)
        let label = words.isEmpty ? "Device" : words.joined(separator: " ")
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        return "[@\(label)](\(prefix)\(id.addingPercentEncoding(withAllowedCharacters: plain) ?? id))"
    }

    enum Piece: Equatable {
        case text(String)
        /// `link` is the link as written.
        case device(id: String, name: String, link: String)
    }

    private static let pattern = try! NSRegularExpression(pattern: #"\[@([^\[\]\n]+)\]\((#rome-device=[^()\s]+)\)"#)

    /// A message's words, with each device link in them apart. The guardian's
    /// own words are not Markdown on this phone, so only these links are read.
    /// `tests/fixtures/device-mentions.json` holds cases the dashboard reads too.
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
            pieces.append(.device(id: id, name: source.substring(with: match.range(at: 1)), link: source.substring(with: match.range)))
            end = NSMaxRange(match.range)
        }
        if end < source.length { pieces.append(.text(source.substring(from: end))) }
        return pieces
    }

    /// The text as it is sent. Markdown reads a `!` right before a link as an
    /// image, so a space parts them.
    static func sent(_ text: String) -> String {
        guard text.contains(prefix) else { return text }
        return text.replacingOccurrences(of: "!(?=\(pattern.pattern))", with: "! ", options: .regularExpression)
    }

    /// The text with each device link as `@name`: what a copy holds, and what a
    /// text from outside the message field becomes.
    static func plain(_ text: String) -> String {
        pieces(of: text).map { piece in
            switch piece {
            case .text(let words): words
            case .device(_, let name, _): "@\(name)"
            }
        }.joined()
    }

    /// Whether the `@` at `at` (UTF-16) starts a device's name: not inside a
    /// word, as in a mail address, nor after a slash, as in a web address. Text
    /// around it needs no space, as in Chinese.
    static func starts(in text: String, at: Int) -> Bool {
        let source = text as NSString
        guard at >= 0, at < source.length, source.character(at: at) == 0x40 else { return false }
        guard at > 0, let before = Unicode.Scalar(source.character(at: at - 1)) else { return true }
        return !(before.isASCII && (before.properties.isAlphabetic || ("0"..."9").contains(before) || before == "_" || before == "/"))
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
