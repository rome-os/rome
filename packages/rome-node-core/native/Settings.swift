import Foundation
import LocalAuthentication
import Security
import os

// Allow any caller opens access, so only the helper's signature can store it.
struct HelperSettings: Codable, Equatable, Sendable {
    var allowAnyCaller = false
    var declined = false
}

protocol KeychainItems: Sendable {
    func copy(_ query: [String: Any]) -> (OSStatus, Any?)
    func add(_ item: [String: Any]) -> OSStatus
    func update(_ query: [String: Any], values: [String: Any]) -> OSStatus
    func delete(_ query: [String: Any]) -> OSStatus
}

struct SettingsStore: Sendable {
    static let service = "com.rome.computer-use.settings"
    static let account = "settings"
    static let accessGroup = "\(helperTeam).\(bundleIdentifier)"

    let accessGroup: String
    let items: any KeychainItems

    // Every query names the access group and the data-protection keychain. An item that another
    // program creates in the login keychain or another group is never the one read here.
    private var query: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
        #if !SELF_TEST_BUILD
        let context = LAContext()
        context.interactionNotAllowed = true
        query[kSecUseAuthenticationContext as String] = context
        #endif
        return query
    }

    // A missing or unreadable item reads as Allow any caller off.
    func read() -> HelperSettings {
        var query = query
        query[kSecReturnData as String] = true
        let (status, result) = items.copy(query)
        guard status == errSecSuccess, let data = result as? Data, data.count <= 4096,
              let settings = try? JSONDecoder().decode(HelperSettings.self, from: data) else { return HelperSettings() }
        return settings
    }

    func write(_ settings: HelperSettings) throws {
        let data = try JSONEncoder().encode(settings)
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = items.add(item)
        if status == errSecDuplicateItem {
            guard items.update(query, values: [kSecValueData as String: data]) == errSecSuccess else {
                throw Failure("key_store_unavailable")
            }
        } else if status != errSecSuccess {
            throw Failure("key_store_unavailable")
        }
    }

    // A missing item reads as off, so deleting it keeps a revoke even when the update failed.
    func remove() -> Bool {
        let status = items.delete(query)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}

#if !SELF_TEST_BUILD
struct SystemKeychainItems: KeychainItems {
    func copy(_ query: [String: Any]) -> (OSStatus, Any?) {
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, result)
    }

    func add(_ item: [String: Any]) -> OSStatus {
        SecItemAdd(item as CFDictionary, nil)
    }

    func update(_ query: [String: Any], values: [String: Any]) -> OSStatus {
        SecItemUpdate(query as CFDictionary, values as CFDictionary)
    }

    func delete(_ query: [String: Any]) -> OSStatus {
        SecItemDelete(query as CFDictionary)
    }
}
#endif

enum OwnerAnswer: Sendable {
    case confirmed, declined, unanswered
}

// Asks the person through macOS, which no other program of the same user can answer for them.
typealias OwnerAuthentication = @Sendable (_ reason: String) -> OwnerAnswer

enum SystemOwnerAuthentication {
    static let timeout: DispatchTimeInterval = .seconds(120)

    static func ask(_ reason: String) -> OwnerAnswer {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return .declined }
        let done = DispatchSemaphore(value: 0)
        let answer = OSAllocatedUnfairLock(initialState: OwnerAnswer.unanswered)
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { confirmed, failure in
            let code = (failure as? LAError)?.code
            // An unanswered question that the helper withdraws is not a decline.
            answer.withLock { $0 = confirmed ? .confirmed : code == .appCancel || code == .systemCancel ? .unanswered : .declined }
            done.signal()
        }
        if done.wait(timeout: .now() + timeout) == .timedOut {
            context.invalidate()
            done.wait()
        }
        return answer.withLock { $0 }
    }
}
