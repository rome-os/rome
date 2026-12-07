import CoreGraphics
import Darwin
import Foundation

struct WindowOccluder {
    let pid: pid_t
    let bundleId: String?
    let app: String
    let layer: Int32
    let window: CGWindowID
    let bounds: CGRect

    var metadata: [String: Any] {
        var fields: [String: Any] = [
            "pid": pid, "app": app, "layer": layer, "window": window,
            "bounds": [bounds.origin.x, bounds.origin.y, bounds.width, bounds.height],
        ]
        fields["bundleId"] = Self.normalizedBundleId(bundleId)
        return fields
    }

    private static func normalizedBundleId(_ bundleId: String?) -> String? {
        bundleId.flatMap { $0.isEmpty ? nil : $0 }
    }
}

let helperProtocol = 2

struct LeaseClaim: Decodable, Equatable, Sendable {
    let chat: String
    let turn: String
    let message: String
    let mark: String
    let origin: BlockedOrigin?

    init(chat: String, turn: String, message: String, mark: String, origin: BlockedOrigin? = nil) {
        self.chat = chat
        self.turn = turn
        self.message = message
        self.mark = mark
        self.origin = origin
    }

    private enum CodingKeys: String, CodingKey { case chat, turn, message, mark, origin }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        func field(_ key: CodingKeys) throws -> String {
            let value = try fields.decode(String.self, forKey: key)
            guard value.utf8.count <= 128, value.utf8.allSatisfy({ (0x20...0x7e).contains($0) }) else {
                throw Failure("invalid_request")
            }
            return value
        }
        chat = try field(.chat)
        turn = try field(.turn)
        message = try field(.message)
        mark = try field(.mark)
        origin = try fields.decodeIfPresent(String.self, forKey: .origin).map { text in
            guard let origin = BlockedOrigin(text) else { throw Failure("invalid_request") }
            return origin
        }
    }
}

struct Request {
    let id: String
    let method: String
    let params: Parameters?
    let includeOccluder: Bool

    struct Caller: Decodable {
        let kind: String
        let version: String
    }

    struct Parameters: Decodable {
        let protocolVersion: Int?
        let caller: Caller?
        let locale: String?
        let ask: Bool?
        let on: Bool?
        let lease: LeaseClaim?
        let application: String?
        let window: UInt32?
        let binding: String?
        let screenshot: Bool?
        let element: String?
        let action: String?
        let value: Value?
        let x: Double?
        let y: Double?
        let toX: Double?
        let toY: Double?
        let button: String?
        let clickCount: Int?
        let steps: Int?
        let deltaX: Double?
        let deltaY: Double?
        let modifiers: [String]?
        let key: String?
        let text: String?

        private enum CodingKeys: String, CodingKey {
            case protocolVersion = "protocol"
            case caller, locale, ask, on, lease, application, window, binding, screenshot, element, action, value
            case x, y, toX, toY, button, clickCount, steps, deltaX, deltaY, modifiers, key, text
        }
    }

    enum Value: Decodable {
        case text(String), checked(Bool), number(Double)

        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            if let text = try? value.decode(String.self), text.utf8.count <= 16_384 {
                self = .text(text)
            } else if let checked = try? value.decode(Bool.self) {
                self = .checked(checked)
            } else if let number = try? value.decode(Double.self), number.isFinite {
                self = .number(number)
            } else {
                throw Failure("invalid_request")
            }
        }
    }

    // A refusal before the request is known carries the ID only when the envelope named a usable one.
    struct Rejection: Error {
        let id: String?
        let failure: Failure
    }

    static func upgradeRequired(peer version: Int) -> Failure {
        Failure("upgrade_required", details: ["helperProtocol": .int(helperProtocol),
                                              "update": .string(version < helperProtocol ? "caller" : "helper")])
    }

    static func parse(_ json: Data) throws -> Self {
        guard let object = try? JSONSerialization.jsonObject(with: json) as? [String: Any] else {
            throw Rejection(id: nil, failure: Failure("invalid_request"))
        }
        let id = (object["id"] as? String).flatMap { (1...64).contains($0.utf8.count) ? $0 : nil }
        guard let version = object["v"] as? NSNumber, CFGetTypeID(version) == CFNumberGetTypeID(),
              let v = Int(exactly: version.doubleValue), let id else {
            throw Rejection(id: id, failure: Failure("invalid_request"))
        }
        guard v == helperProtocol else { throw Rejection(id: id, failure: upgradeRequired(peer: v)) }
        guard let method = object["method"] as? String, (1...32).contains(method.utf8.count) else {
            throw Rejection(id: id, failure: Failure("invalid_request"))
        }
        struct Envelope: Decodable { let params: Parameters? }
        let params: Parameters?
        do { params = try JSONDecoder().decode(Envelope.self, from: json).params }
        catch { throw Rejection(id: id, failure: Failure("invalid_request")) }
        return Self(id: id, method: method, params: params,
                    includeOccluder: method == "act" && object["includeOccluder"] as? Bool == true)
    }
}

// Two big-endian UInt32 lengths precede the JSON and optional PNG. See README.md.
enum Wire {
    static let metadataLimit = 256 * 1024
    static let imageLimit = 8 * 1024 * 1024
    static let dimensionLimit = 2048
    static let pixelLimit = 2048 * 1536

    static func lengths(_ header: Data, request: Bool) throws -> (Int, Int) {
        guard header.count == 8 else { throw Failure("invalid_frame") }
        let metadata = integer(header.prefix(4))
        let binary = integer(header.suffix(4))
        guard metadata > 0, metadata <= metadataLimit, binary <= (request ? 0 : imageLimit) else {
            throw Failure("frame_limit")
        }
        return (metadata, binary)
    }

    static func integer(_ bytes: Data.SubSequence) -> Int {
        bytes.reduce(0) { ($0 << 8) | Int($1) }
    }

    static func frame(_ message: [String: Any], binary: Data = Data()) throws -> Data {
        let json = try JSONSerialization.data(withJSONObject: message)
        var header = Data()
        for size in [json.count, binary.count] {
            guard let count = UInt32(exactly: size) else { throw Failure("frame_limit") }
            var countBE = count.bigEndian
            withUnsafeBytes(of: &countBE) { header.append(contentsOf: $0) }
        }
        _ = try lengths(header, request: false)
        header.append(json)
        header.append(binary)
        return header
    }

    static func reply(_ id: String?, result: [String: Any], image: Image? = nil) throws -> Data {
        var result = result
        if let image {
            result["screenshot"] = ["mimeType": "image/png", "width": image.width, "height": image.height,
                                    "bytes": image.png.count] as [String: Any]
        }
        return try frame(["v": helperProtocol, "id": id as Any? ?? NSNull(), "ok": true, "result": result],
                         binary: image?.png ?? Data())
    }

    static func failure(_ id: String?, _ failure: Failure, includeOccluder: Bool = false) throws -> Data {
        var error: [String: Any] = failure.details.mapValues(\.json)
        error["code"] = failure.code
        // A caller receives occluder metadata only when it asked for it.
        if includeOccluder { error["occluder"] = failure.occluder?.metadata }
        return try frame(["v": helperProtocol, "id": id as Any? ?? NSNull(), "ok": false, "error": error])
    }

    static func failure(_ id: String?, _ code: String) throws -> Data { try failure(id, Failure(code)) }

    static func failure(_ request: Request, _ failure: Failure) throws -> Data {
        try Wire.failure(request.id, failure, includeOccluder: request.includeOccluder)
    }

    static func event(_ name: String, _ fields: [String: Any]) throws -> Data {
        var message = fields
        message["v"] = helperProtocol
        message["event"] = name
        return try frame(message)
    }

    struct Image {
        let png: Data
        let width: Int
        let height: Int

        static func checkSize(_ width: Int, _ height: Int) throws {
            guard (1...Wire.dimensionLimit).contains(width), (1...Wire.dimensionLimit).contains(height),
                  width * height <= Wire.pixelLimit else { throw Failure("capture_limit") }
        }

        init(png: Data, width: Int, height: Int) throws {
            try Self.checkSize(width, height)
            guard (33...Wire.imageLimit).contains(png.count),
                  png.prefix(16) == Data([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
                  Wire.integer(png[16..<20]) == width, Wire.integer(png[20..<24]) == height else {
                throw Failure("capture_limit")
            }
            self.png = png
            self.width = width
            self.height = height
        }
    }
}
