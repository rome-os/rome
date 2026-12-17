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

struct Request: Decodable {
    let v: Int
    let id: String
    let method: String
    let params: Parameters?
    let queueWaitMs: Int?
    let budgetMs: Int?
    /// Set by the serving helper: the connection-scoped owner.
    let owner: String?
    /// The serving helper copies these flags from the connection's hello.
    let promptCode: Bool
    let coverCode: Bool
    let capturePromptCode: Bool
    let includeOccluder: Bool

    private enum CodingKeys: String, CodingKey {
        case v, id, method, params, includeOccluder, owner, promptCode, coverCode, capturePromptCode, budgetMs, queueWaitMs
    }

    struct Field: CodingKey {
        var stringValue: String
        init?(stringValue: String) { self.stringValue = stringValue }
        var intValue: Int? { nil }
        init?(intValue: Int) { return nil }
    }
    let parameterKeys: Set<String>

    var windowBudgetMs: Int? {
        guard let budget = budgetMs ?? (method == "act" ? 9_500 : nil),
              (1...60_000).contains(budget) else { return nil }
        return budget
    }

    func validateWindowFields() throws {
        var fields: Set<String>
        switch method {
        case "windows": fields = ["application"]
        case "bind":
            fields = ["bundleId", "instanceId", "windows"]
            guard let bundle = params?.bundleId, !bundle.isEmpty, bundle.utf8.count <= 256,
                  !bundle.utf8.contains(0), bundle.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { throw Failure("invalid_request") }
            if let instance = params?.instanceId, instance.isEmpty || instance.utf8.count > 64 { throw Failure("invalid_request") }
        case "readWindows":
            fields = ["binding", "windows", "requireAll"]
            guard params?.binding != nil, params?.windows != nil, params?.requireAll != nil else {
                throw Failure("invalid_request")
            }
        case "unbind": fields = ["binding"]
        case "get", "act":
            fields = ["binding", "window", "element", "screenshot"]
            guard let window = params?.window, window != 0 else { throw Failure("invalid_request") }
            if let element = params?.element, element <= 0 { throw Failure("invalid_request") }
            if method == "act" {
                fields.insert("steps")
                guard let steps = params?.steps, (1...32).contains(steps.count) else { throw Failure("invalid_request") }
            }
        default: return
        }
        if let windows = params?.windows, windows.count > 64 || windows.contains(0) || Set(windows).count != windows.count {
            throw Failure("invalid_request")
        }
        if budgetMs != nil, windowBudgetMs == nil { throw Failure("invalid_request") }
        guard parameterKeys.isSubset(of: fields) else { throw Failure("invalid_request") }
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        queueWaitMs = try fields.decodeIfPresent(Int.self, forKey: .queueWaitMs)
        if let queueWaitMs, !(1...60_000).contains(queueWaitMs) { throw Failure("invalid_request") }
        budgetMs = try fields.decodeIfPresent(Int.self, forKey: .budgetMs)
        owner = try fields.decodeIfPresent(String.self, forKey: .owner)
        promptCode = try fields.decodeIfPresent(Bool.self, forKey: .promptCode) ?? false
        coverCode = try fields.decodeIfPresent(Bool.self, forKey: .coverCode) ?? false
        capturePromptCode = try fields.decodeIfPresent(Bool.self, forKey: .capturePromptCode) ?? false
        v = try fields.decode(Int.self, forKey: .v)
        id = try fields.decode(String.self, forKey: .id)
        method = try fields.decode(String.self, forKey: .method)
        includeOccluder = try method == "act" && fields.decodeIfPresent(Bool.self, forKey: .includeOccluder) == true
        params = try fields.decodeIfPresent(Parameters.self, forKey: .params)
        if params != nil {
            let keys = try fields.nestedContainer(keyedBy: Field.self, forKey: .params)
            guard try !keys.allKeys.contains(where: { try keys.decodeNil(forKey: $0) }) else { throw Failure("invalid_request") }
            parameterKeys = Set(keys.allKeys.map(\.stringValue))
        } else { parameterKeys = [] }
    }

    struct Parameters: Decodable {
        let afterRevision: Int?
        let application: String?
        let bundleId: String?
        let instanceId: String?
        let windows: [CGWindowID]?
        let requireAll: Bool?
        let window: UInt32?
        let binding: String?
        let screenshot: Bool?
        let element: Int?
        let steps: [ActionStep]?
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
}

struct Hello {
    let locale: HelperLocale
    let includeAccess: Bool
    let promptCode: Bool
    /// The host understands `screen_covered` and its occluder.
    let coverCode: Bool
    /// The host understands `screen_capture_prompt_active`.
    let capturePromptCode: Bool

    private struct Envelope: Decodable {
        let params: Options
    }

    private struct Options: Decodable {
        let sessionApi: Int?
        let locale: String?
        let includeAccess: Bool?
        let promptCode: Bool?
        let coverCode: Bool?
        let capturePromptCode: Bool?
    }

    init(_ data: Data, preferred: [String]) throws {
        let options: Options
        do { options = try JSONDecoder().decode(Envelope.self, from: data).params }
        catch { throw Failure("invalid_request") }
        guard options.sessionApi == 8 else { throw Failure("unsupported_version") }
        locale = resolveLocale(requested: options.locale, preferred: preferred)
        includeAccess = options.includeAccess ?? false
        promptCode = options.promptCode ?? false
        coverCode = options.coverCode ?? false
        capturePromptCode = options.capturePromptCode ?? false
    }
}

// Two big-endian UInt32 lengths precede the JSON and optional PNG. See README.md.
enum Wire {
    static let metadataLimit = 256 * 1024
    static let imageLimit = 8 * 1024 * 1024
    // The longest edge fits a model's inline image limit, so the agent reads a screenshot as is.
    static let dimensionLimit = 1568
    static let pixelLimit = 1568 * 1568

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

    static func request(_ json: Data) throws -> Request {
        guard let request = try? JSONDecoder().decode(Request.self, from: json),
              !request.id.isEmpty, request.id.utf8.count <= 64,
              !request.method.isEmpty, request.method.utf8.count <= 32 else { throw Failure("invalid_request") }
        return request
    }

    static func reply(_ id: String?, result: [String: Any], image: Image? = nil) throws -> Data {
        var result = result
        if let image {
            result["screenshot"] = ["mimeType": "image/png", "width": image.width, "height": image.height,
                                    "bytes": image.png.count] as [String: Any]
        }
        return try frame(["v": 1, "id": id as Any? ?? NSNull(), "ok": true, "result": result],
                         binary: image?.png ?? Data())
    }

    static func failure(_ id: String?, _ code: String, promptCode: Bool = false, coverCode: Bool = false,
                        capturePromptCode: Bool = false,
                        occluder: WindowOccluder? = nil, completedSteps: Int? = nil) throws -> Data {
        let legacyPrompt = code == "security_prompt_active" && !promptCode
        let legacyCover = code == "screen_covered" && !coverCode
        let legacyCapture = code == "screen_capture_prompt_active" && !capturePromptCode
        var error: [String: Any] = [
            "code": legacyCapture ? "capture_failed" : legacyPrompt || legacyCover ? "console_unavailable" : code,
        ]
        error["completedSteps"] = completedSteps
        error["occluder"] = legacyCover ? nil : occluder?.metadata
        return try frame(["v": 1, "id": id as Any? ?? NSNull(), "ok": false, "error": error])
    }

    static func failure(_ request: Request, _ failure: Failure) throws -> Data {
        // Legacy hosts reject error fields they did not request.
        let occluder = request.includeOccluder || failure.code == "screen_covered" ? failure.occluder : nil
        return try Wire.failure(request.id, failure.code, promptCode: request.promptCode, coverCode: request.coverCode,
                                capturePromptCode: request.capturePromptCode, occluder: occluder, completedSteps: failure.completedSteps)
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
