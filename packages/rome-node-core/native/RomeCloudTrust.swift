import CryptoKit
import Foundation
import Security

enum VerifiedOrigin: String, Sendable {
    case romeCloud = "rome_cloud"

    var name: String { "Rome Cloud" }
}

struct OriginCertificate: Sendable {
    let origin: VerifiedOrigin
    let digest: String
}

struct RomeCloudTrust: Sendable {
    // Add amantru/rome-cloud's public root DER as Base64 here. Ship both roots before switching issuers.
    static let productionRoots: [String] = []
    static let production = RomeCloudTrust(roots: productionRoots)
    let roots: [String]
    private static let invalid = Failure("invalid_certificate")
    private static let maxBytes = 16 * 1024
    private static let uriPrefix = "urn:rome:computer-use:origin:rome-cloud:ed25519:"

    #if SELF_TEST_BUILD
    var verifyDate: Date?
    static let fixtures: [String: String] = {
        guard let url = Bundle.main.url(forResource: "cloud-certificates", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let certificates = try? JSONDecoder().decode([String: String].self, from: data) else { return [:] }
        return certificates
    }()
    #endif

    func verify(_ chain: [String], key: ControllerKey) throws -> OriginCertificate {
        guard !roots.isEmpty, (1...4).contains(chain.count) else { throw Self.invalid }
        let anchors = try roots.map(Self.certificate)
        let certificates = try chain.map(Self.certificate)
        // The wire format orders issuers leaf first. SecTrust can ignore an unrelated supplied certificate.
        for (child, parent) in zip(certificates, certificates.dropFirst()) {
            guard let issuer = SecCertificateCopyNormalizedIssuerSequence(child),
                  let subject = SecCertificateCopyNormalizedSubjectSequence(parent), CFEqual(issuer, subject) else { throw Self.invalid }
        }
        var result: SecTrust?
        guard SecTrustCreateWithCertificates(certificates as CFArray, SecPolicyCreateBasicX509(), &result) == errSecSuccess,
              let trust = result,
              SecTrustSetAnchorCertificates(trust, anchors as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess else { throw Self.invalid }
        #if SELF_TEST_BUILD
        if let verifyDate, SecTrustSetVerifyDate(trust, verifyDate as CFDate) != errSecSuccess { throw Self.invalid }
        #endif
        guard SecTrustEvaluateWithError(trust, nil),
              let path = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              Self.accepts(path: path, supplied: certificates, anchors: anchors) else { throw Self.invalid }
        let leaf = SecCertificateCopyData(certificates[0]) as Data
        try Self.checkLeaf(leaf, key: key)
        return OriginCertificate(origin: .romeCloud, digest: SHA256.hash(data: leaf).map { String(format: "%02x", $0) }.joined())
    }

    // SecTrust can stop at a newer pin or find an intermediate in the Keychain.
    static func accepts(path: [SecCertificate], supplied: [SecCertificate], anchors: [SecCertificate]) -> Bool {
        guard path.count >= 2, let leaf = supplied.first, CFEqual(path[0], leaf),
              let root = path.last, anchors.contains(where: { CFEqual(root, $0) }) else { return false }
        return path.dropLast().allSatisfy { cert in supplied.contains(where: { CFEqual(cert, $0) }) }
    }

    private static func certificate(_ base64: String) throws -> SecCertificate {
        guard base64.utf8.count <= ((maxBytes + 2) / 3) * 4,
              let der = Data(base64Encoded: base64), (1...maxBytes).contains(der.count),
              der.base64EncodedString() == base64 else { throw invalid }
        _ = try DER.sequence(der)
        guard let cert = SecCertificateCreateWithData(nil, der as CFData) else { throw invalid }
        return cert
    }

    // RFC 5280 puts Extensions at [3] after the required TBSCertificate fields and optional unique IDs.
    private static func checkLeaf(_ der: Data, key: ControllerKey) throws {
        var cert = try DER.sequence(der)
        var tbs = DER(try cert.read(0x30))
        if tbs.bytes.first == 0xa0 { _ = try tbs.read(0xa0) }
        for tag: UInt8 in [0x02, 0x30, 0x30] { _ = try tbs.read(tag) }
        try checkValidity(tbs.read(0x30))
        _ = try tbs.read(0x30) // subject
        _ = try tbs.read(0x30) // subjectPublicKeyInfo
        for tag: UInt8 in [0x81, 0x82] where tbs.bytes.first == tag { _ = try tbs.read(tag) }
        var extensions = try DER.sequence(tbs.read(0xa3))
        guard tbs.bytes.isEmpty else { throw invalid }
        var seen = Set<Data>()
        var bound = false
        while !extensions.bytes.isEmpty {
            var ext = DER(try extensions.read(0x30))
            let oid = try ext.read(0x06)
            guard seen.insert(oid).inserted else { throw invalid }
            if ext.bytes.first == 0x01 { _ = try ext.read(0x01) }
            let value = try ext.read(0x04)
            guard ext.bytes.isEmpty else { throw invalid }
            switch Array(oid) {
            case [0x55, 0x1d, 0x13]: // basicConstraints
                var constraints = try DER.sequence(value)
                if !constraints.bytes.isEmpty {
                    guard try constraints.read(0x01) == Data([0]), constraints.bytes.isEmpty else { throw invalid }
                }
            case [0x55, 0x1d, 0x11]: // subjectAltName
                var names = try DER.sequence(value)
                while let tag = names.bytes.first {
                    let raw = try names.read(tag)
                    if tag == 0x86, let uri = String(data: raw, encoding: .ascii), uri.hasPrefix(uriPrefix) {
                        let encoded = String(uri.dropFirst(uriPrefix.count))
                        let base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
                        guard encoded.utf8.count == 43, !encoded.contains("+"), !encoded.contains("/"),
                              let bytes = Data(base64Encoded: base64), bytes.count == 32,
                              bytes.base64EncodedString() == base64, bytes == key.signingKey.rawRepresentation else { throw invalid }
                        bound = true
                    }
                }
            default: break
            }
        }
        guard bound else { throw invalid }
    }

    static func checkValidity(_ contents: Data) throws {
        var validity = DER(contents)
        let notBefore = try validity.readTime()
        let lifetime = try validity.readTime().timeIntervalSince(notBefore)
        guard validity.bytes.isEmpty, lifetime > 0, lifetime <= 7 * 24 * 60 * 60 else { throw invalid }
    }

    private struct DER {
        var bytes: Data
        init(_ bytes: Data) { self.bytes = bytes }

        static func sequence(_ data: Data) throws -> DER {
            var outer = DER(data)
            let contents = try outer.read(0x30)
            guard outer.bytes.isEmpty else { throw invalid }
            return DER(contents)
        }

        mutating func readTime() throws -> Date {
            guard let tag = bytes.first, tag == 0x17 || tag == 0x18 else { throw invalid }
            let raw = try read(tag)
            guard raw.count == (tag == 0x17 ? 13 : 15), raw.last == 0x5a,
                  raw.dropLast().allSatisfy({ (48...57).contains($0) }) else { throw invalid }
            var digits = String(decoding: raw.dropLast(), as: UTF8.self)
            // RFC 5280 maps UTCTime years 50–99 to 1950–1999.
            if tag == 0x17 { digits = (digits.prefix(2) < "50" ? "20" : "19") + digits }
            let format = DateFormatter()
            format.locale = Locale(identifier: "en_US_POSIX")
            format.timeZone = TimeZone(secondsFromGMT: 0)
            format.dateFormat = "yyyyMMddHHmmss"
            guard let date = format.date(from: digits), format.string(from: date) == digits else { throw invalid }
            return date
        }

        mutating func read(_ tag: UInt8) throws -> Data {
            guard bytes.popFirst() == tag, let first = bytes.popFirst() else { throw invalid }
            var size = Int(first)
            if size >= 128 {
                let count = size - 128
                // A 16 KiB certificate needs at most two length octets.
                guard (1...2).contains(count), bytes.count >= count, bytes.first != 0 else { throw invalid }
                size = bytes.prefix(count).reduce(0) { ($0 << 8) | Int($1) }
                bytes = bytes.dropFirst(count)
                guard size >= 128 else { throw invalid }
            }
            guard size <= bytes.count else { throw invalid }
            let value = bytes.prefix(size)
            bytes = bytes.dropFirst(size)
            return value
        }
    }
}
