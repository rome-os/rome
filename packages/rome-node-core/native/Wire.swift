import CoreGraphics
import CryptoKit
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
    let includeOccluder: Bool

    private enum CodingKeys: String, CodingKey {
        case v, id, method, params, includeOccluder
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        v = try fields.decode(Int.self, forKey: .v)
        id = try fields.decode(String.self, forKey: .id)
        method = try fields.decode(String.self, forKey: .method)
        includeOccluder = try method == "act" && fields.decodeIfPresent(Bool.self, forKey: .includeOccluder) == true
        if method == "authorize" {
            // Preserve the request ID so an invalid proof consumes the challenge and receives auth_failed.
            params = try? fields.decode(Parameters.self, forKey: .params)
        } else {
            params = try fields.decodeIfPresent(Parameters.self, forKey: .params)
        }
    }

    struct Parameters: Decodable {
        let afterRevision: Int?
        let nonce: String?
        let proof: String?
        let signature: String?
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

enum ConsentDecision: Int, Sendable {
    case deny = 1000, allowSession, allowPersistent
}

enum ConsentMode: String, Decodable, Sendable {
    case sessionOnly = "session_only"
    case persistentOnly = "persistent_only"
    case sessionOrPersistent = "session_or_persistent"

    var choices: [ConsentDecision] {
        switch self {
        case .sessionOnly: [.deny, .allowSession]
        case .persistentOnly: [.deny, .allowPersistent]
        case .sessionOrPersistent: [.deny, .allowSession, .allowPersistent]
        }
    }
}

struct CertifiedController: Sendable {
    let leaf: OriginCertificate
    let nodeId: String
    let peerId: String
}

struct ControllerClaim: Sendable {
    let key: ControllerKey
    let label: String
    let scope: ControllerScope
    var certified: CertifiedController? = nil
}

struct ConsentScope: Decodable, Sendable {
    let scopeId: String
    let chatName: String?
    let instanceId: String?
    let instanceName: String?

    init(from decoder: Decoder) throws {
        let fields = try decoder.singleValueContainer().decode([String: String].self)
        guard fields.keys.allSatisfy({ ["scopeId", "chatName", "instanceId", "instanceName"].contains($0) }),
              fields.values.allSatisfy({ $0.utf8.count <= 256 }),
              let id = fields["scopeId"], !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw Failure("invalid_request")
        }
        scopeId = id
        chatName = fields["chatName"]
        instanceId = fields["instanceId"]
        instanceName = fields["instanceName"]
    }

    private func shortID(_ id: String) -> String {
        SHA256.hash(data: Data(id.utf8)).prefix(4).map { String(format: "%02x", $0) }.joined()
    }

    func claimedRows(_ locale: HelperLocale) -> [String] {
        func row(_ title: HelperLocale.Text, _ name: String?, _ id: String?) -> String? {
            var parts: [String] = []
            if let name = name.flatMap(sanitizeClaim) { parts.append(locale.sourceLabel(name)) }
            if let id, !id.isEmpty { parts.append("#" + shortID(id)) }
            return parts.isEmpty ? nil : String(format: locale[title], parts.joined(separator: " · "))
        }
        return [row(.claimedChat, chatName, scopeId), row(.claimedInstance, instanceName, instanceId)].compactMap { $0 }
    }
}

struct Hello {
    let locale: HelperLocale
    let scope: ConsentScope?
    let mode: ConsentMode
    let consentTimeoutMs: Int
    let includeAccess: Bool
    let controller: ControllerClaim?
    let certificateChain: [String]?

    private struct Envelope: Decodable {
        let params: Options
    }

    private struct Options: Decodable {
        struct Controller: Decodable {
            let publicKey: String
            let label: String
            let scope: ControllerScope
            let certificateChain: [String]?
            let nodeId: String?
            let peerId: String?

            enum CodingKeys: CodingKey { case publicKey, label, scope, certificateChain, nodeId, peerId }

            init(from decoder: Decoder) throws {
                let fields = try decoder.container(keyedBy: CodingKeys.self)
                publicKey = try fields.decode(String.self, forKey: .publicKey)
                label = try fields.decode(String.self, forKey: .label)
                scope = try fields.decode(ControllerScope.self, forKey: .scope)
                if fields.contains(.certificateChain) {
                    guard let chain = try? fields.decode([String].self, forKey: .certificateChain) else {
                        throw Failure("invalid_certificate")
                    }
                    certificateChain = chain
                    nodeId = try fields.decode(String.self, forKey: .nodeId)
                    peerId = try fields.decode(String.self, forKey: .peerId)
                } else {
                    certificateChain = nil
                    nodeId = nil
                    peerId = nil
                }
            }
        }

        let locale: String?
        let scope: ConsentScope?
        let mode: ConsentMode
        let consentTimeoutMs: Int
        let includeAccess: Bool
        let controller: Controller?

        private enum CodingKeys: String, CodingKey {
            case locale, consentMode, controller, consentTimeoutMs, includeAccess, scope
        }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            locale = try fields.decodeIfPresent(String.self, forKey: .locale)
            mode = try fields.contains(.consentMode) ? fields.decode(ConsentMode.self, forKey: .consentMode) : .sessionOnly
            scope = try fields.contains(.scope) ? fields.decode(ConsentScope.self, forKey: .scope) : nil
            guard scope == nil || mode == .sessionOnly else { throw Failure("invalid_request") }
            includeAccess = try fields.decodeIfPresent(Bool.self, forKey: .includeAccess) ?? false
            consentTimeoutMs = try fields.decodeIfPresent(Int.self, forKey: .consentTimeoutMs) ?? 180_000
            guard (1...180_000).contains(consentTimeoutMs) else { throw Failure("invalid_request") }
            controller = try fields.contains(.controller) ? fields.decode(Controller.self, forKey: .controller) : nil
        }
    }

    init(_ data: Data, preferred: [String], cloudTrust: RomeCloudTrust = .production) throws {
        let options: Options
        do { options = try JSONDecoder().decode(Envelope.self, from: data).params }
        catch let failure as Failure { throw failure }
        catch { throw Failure("invalid_request") }
        locale = resolveLocale(requested: options.locale, preferred: preferred)
        scope = options.scope
        includeAccess = options.includeAccess
        consentTimeoutMs = options.consentTimeoutMs
        mode = options.mode
        certificateChain = options.controller?.certificateChain
        if let claim = options.controller, let label = sanitizeLabel(claim.label) {
            let key = try ControllerKey(claim.publicKey)
            let certified = try claim.certificateChain.map { chain in
                guard claim.scope == .remote, let nodeId = claim.nodeId, let peerId = claim.peerId,
                      Self.validRecipientId(nodeId), Self.validRecipientId(peerId) else { throw Failure("invalid_request") }
                return CertifiedController(leaf: try cloudTrust.verify(chain, key: key), nodeId: nodeId, peerId: peerId)
            }
            controller = ControllerClaim(key: key, label: label, scope: claim.scope, certified: certified)
        } else {
            guard options.controller == nil, mode == .sessionOnly else { throw Failure("invalid_request") }
            controller = nil
        }
    }

    private static func validRecipientId(_ value: String) -> Bool {
        (1...128).contains(value.utf8.count) && value.utf8.allSatisfy { (0x21...0x7e).contains($0) }
    }
}

struct ControllerChallenge: Sendable {
    let base64: String
    let expires: DispatchTime
    private let key: ControllerKey
    private let payload: Data

    init(instance: String, helper: pid_t, host: pid_t, controller: ControllerClaim, mode: ConsentMode,
         now: DispatchTime = .now()) {
        base64 = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).base64EncodedString() }
        expires = now + .seconds(60)
        key = controller.key
        var fields = [
            controller.certified == nil ? "rome-computer-use-auth-v1" : "rome-computer-use-auth-v2", instance, String(helper), String(host),
            base64, controller.key.base64, controller.scope.rawValue, mode.rawValue,
        ]
        if let certified = controller.certified {
            fields += [certified.leaf.origin.rawValue, certified.leaf.digest, certified.nodeId, certified.peerId]
        }
        payload = Data(fields.joined(separator: "\n").utf8)
    }

    func verifies(_ signature: String?, now: DispatchTime = .now()) -> Bool {
        guard now < expires, let signature, let bytes = Data(base64Encoded: signature),
              bytes.count == 64, bytes.base64EncodedString() == signature else { return false }
        return key.signingKey.isValidSignature(bytes, for: payload)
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

    static func failure(_ id: String?, _ code: String, occluder: WindowOccluder? = nil) throws -> Data {
        var error: [String: Any] = ["code": code]
        error["occluder"] = occluder?.metadata
        return try frame(["v": 1, "id": id as Any? ?? NSNull(), "ok": false, "error": error])
    }

    static func failure(_ request: Request, _ failure: Failure) throws -> Data {
        // Legacy hosts reject error fields they did not request.
        try Wire.failure(request.id, failure.code, occluder: request.includeOccluder ? failure.occluder : nil)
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

struct Handshake {
    let key: SymmetricKey
    let host: pid_t

    private func message(_ fields: [String]) -> Data {
        Data((["rome-computer-use-v1"] + fields).joined(separator: "\n").utf8)
    }

    func verifyHost(_ proof: Data, nonce: Data) -> Bool {
        nonce.count == 32 && proof.count == 32 && HMAC<SHA256>.isValidAuthenticationCode(
            proof, authenticating: message(["host", String(host), nonce.base64EncodedString()]), using: key)
    }

    func helperProof(helper: pid_t, nonce: Data, instance: String) -> Data {
        let payload = message(["helper", String(host), String(helper), nonce.base64EncodedString(), instance])
        return Data(HMAC<SHA256>.authenticationCode(for: payload, using: key))
    }
}
