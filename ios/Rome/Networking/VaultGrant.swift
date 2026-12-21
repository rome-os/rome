import Foundation

/// The exact scope displayed before granting access. A partial preview stays on the web.
struct VaultGrant: Hashable, Sendable {
    let approvalId: String
    let names: [String]
    let ttlMinutes: Int

    init?(id: String, preview: JSONValue?) {
        guard !id.isEmpty, let preview, preview["kind"]?.string == "secret_access",
              let minutes = preview["ttlMinutes"]?.number.flatMap(Int.init(exactly:)),
              (1...180).contains(minutes) else { return nil }
        let names: [String]
        if let list = preview["names"] {
            guard let items = list.array, (1...10).contains(items.count) else { return nil }
            names = items.compactMap(\.string)
            guard names.count == items.count, Set(names).count == items.count else { return nil }
        } else if let name = preview["name"]?.string {
            names = [name]
        } else { return nil }
        guard names.allSatisfy({ $0.wholeMatch(of: /[A-Z_][A-Z0-9_]{0,63}/) != nil }) else { return nil }
        approvalId = id
        self.names = names
        ttlMinutes = minutes
    }

    static func accepts(_ pin: String) -> Bool {
        pin.utf8.count == 6 && pin.utf8.allSatisfy { (48...57).contains($0) }
    }

    func body(pin: String) throws -> Data {
        guard Self.accepts(pin) else { throw VaultFailure.invalid }
        return try JSONEncoder().encode(JSONValue.object([
            "approvalId": .string(approvalId), "names": .array(names.map(JSONValue.string)),
            "ttlMinutes": .number(Double(ttlMinutes)), "pin": .string(pin),
        ]))
    }
}

/// Only the signer's known error codes reach the view. Its raw reply never enters chat state.
enum VaultFailure: Error, Equatable {
    case wrong(Int?), locked(Date?), notSet, invalid, stale, forbidden, unconfirmed, unavailable

    init(status: Int, data: Data) {
        let body = try? JSONDecoder().decode(JSONValue.self, from: data)
        switch body?["code"]?.string ?? body?["error"]?.string {
        case "wrong_pin": self = .wrong(body?["attemptsLeft"]?.number.flatMap(Int.init(exactly:)))
        case "locked": self = .locked(body?["lockedUntil"]?.string.flatMap(RomeDate.parse))
        case "pin_not_set": self = .notSet
        case "invalid_pin": self = .invalid
        case "stale_request": self = .stale
        default:
            switch status {
            case 408, 502, 504: self = .unconfirmed
            case 409: self = .stale
            case 403: self = .forbidden
            default: self = .unavailable
            }
        }
    }
}
