import CryptoKit
import Foundation
import WebKit

/// Where an instance's pages, its apps among them, keep what they download:
/// one data store on disk per instance for the account signed in now, so an
/// app opened again loads the dashboard's scripts from the disk, not the
/// network. The session cookie is set on each open and has no expiry, so it
/// stays in memory and never reaches the disk.
///
/// An account's stores are its own: sign-out, and a new sign-in, which may be
/// another account's, remove them and change the salt their names come from
/// (`removeAll`), so no later page opens them even if a removal fails.
@MainActor
enum AppWebStore {
    static let saltKey = "appWebStore.salt"

    /// The stores opened since the salt changed, kept so that every page of
    /// an instance shares one store and its open connections.
    private static var opened: [UUID: WKWebsiteDataStore] = [:]

    /// The store for pages of the instance at `origin`. In memory only for
    /// demo data, which has no instance, and once `account` has ended.
    static func store(origin: URL?, account: AccountStamp, defaults: UserDefaults = .standard) -> WKWebsiteDataStore {
        guard let site = origin.map(APIClient.originString), account.isCurrent else { return .nonPersistent() }
        let id = identifier(origin: site, salt: salt(defaults))
        if let store = opened[id] { return store }
        let store = WKWebsiteDataStore(forIdentifier: id)
        opened[id] = store
        return store
    }

    /// The store's name: the same for the same instance and salt, another for
    /// any other.
    nonisolated static func identifier(origin: String, salt: String) -> UUID {
        var bytes = Array(SHA256.hash(data: Data("\(salt)\n\(origin)".utf8)).prefix(16))
        // A version 5 UUID's version and variant bits, as a name-based UUID has.
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        return UUID(uuid: (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                           bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]))
    }

    /// This account's salt, made on first use.
    static func salt(_ defaults: UserDefaults) -> String {
        if let salt = defaults.string(forKey: saltKey) { return salt }
        let salt = UUID().uuidString
        defaults.set(salt, forKey: saltKey)
        return salt
    }

    /// Sign-out, or another account: a new salt for the next pages, and every
    /// store on the disk removed. A store a page still shows is removed with
    /// the next account's change.
    static func removeAll(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: saltKey)
        opened = [:]
        // WebKit crashes listing its stores in a launch that has made none
        // yet, as a sign-in right after the app opens does: make one first.
        _ = WKWebsiteDataStore.nonPersistent()
        WKWebsiteDataStore.fetchAllDataStoreIdentifiers { ids in
            for id in ids {
                WKWebsiteDataStore.remove(forIdentifier: id) { _ in }
            }
        }
    }
}
