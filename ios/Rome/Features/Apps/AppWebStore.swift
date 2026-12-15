import Foundation
import WebKit

/// The WebKit store each instance's app pages share, kept on disk. The
/// instance marks the dashboard's scripts and every app's bundle immutable,
/// so a page opened again reads them from this store instead of the
/// network, and the pages of one launch share its connections.
///
/// A store holds one instance's cookies and data, for the account signed in
/// when it was made: sign-out and a new sign-in remove every store
/// (`removeAll`), and an instance the account no longer has loses its own
/// (`removeInstances`). WebKit bounds the cache in each store itself.
@MainActor
enum AppWebStore {
    /// The stores handed out since launch, by id: one per instance at most.
    /// Holding one keeps its network session, and its connections, between
    /// two pages. Let go when its instance's store is removed.
    private static var held: [UUID: WKWebsiteDataStore] = [:]

    /// The store of the instance at `host`, made the first time it is asked for.
    static func dataStore(host: String, defaults: UserDefaults = .standard) -> WKWebsiteDataStore {
        let id = AppWebStoreIDs(defaults: defaults).id(host: host)
        if let store = held[id] { return store }
        let store = WKWebsiteDataStore(forIdentifier: id)
        held[id] = store
        return store
    }

    /// Sign-out, or another account: every instance's store.
    static func removeAll(defaults: UserDefaults = .standard) {
        remove(AppWebStoreIDs(defaults: defaults).removeAll())
    }

    /// The stores of instances the account no longer has.
    static func removeInstances(keeping hosts: Set<String>, defaults: UserDefaults = .standard) {
        remove(AppWebStoreIDs(defaults: defaults).keep(only: hosts))
    }

    /// Removes the stores `ids` name, which the defaults no longer list, so
    /// no page asks for them again. Each is cleared first: a store an open
    /// page still uses cannot be removed, and then only its empty folder
    /// stays. WebKit's list of every store is never read: in a launch that
    /// has made no store yet, reading it crashed WebKit.
    private static func remove(_ ids: [UUID]) {
        guard !ids.isEmpty else { return }
        for id in ids { held[id] = nil }
        Task {
            for id in ids {
                await clear(id)
                try? await WKWebsiteDataStore.remove(forIdentifier: id)
            }
        }
    }

    /// Clears store `id`, and lets go of it before it is removed.
    private static func clear(_ id: UUID) async {
        let store = WKWebsiteDataStore(forIdentifier: id)
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }
}

/// The id of each instance's app page store, by host, in the defaults.
struct AppWebStoreIDs {
    static let key = "appWebStores"
    var defaults: UserDefaults = .standard

    func all() -> [String: UUID] {
        let kept = defaults.dictionary(forKey: Self.key) as? [String: String] ?? [:]
        return kept.compactMapValues(UUID.init(uuidString:))
    }

    /// The host's id, made and kept the first time.
    func id(host: String) -> UUID {
        var ids = all()
        if let id = ids[host] { return id }
        let id = UUID()
        ids[host] = id
        save(ids)
        return id
    }

    /// Forgets the ids of hosts not in `hosts`, and returns them.
    @discardableResult
    func keep(only hosts: Set<String>) -> [UUID] {
        let ids = all()
        let gone = ids.filter { !hosts.contains($0.key) }
        if !gone.isEmpty { save(ids.filter { hosts.contains($0.key) }) }
        return Array(gone.values)
    }

    /// Forgets every id, and returns them.
    @discardableResult
    func removeAll() -> [UUID] {
        let ids = all()
        defaults.removeObject(forKey: Self.key)
        return Array(ids.values)
    }

    private func save(_ ids: [String: UUID]) {
        defaults.set(ids.mapValues(\.uuidString), forKey: Self.key)
    }
}
