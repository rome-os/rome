import Foundation

/// The Home Screen widget and the Apps page earlier builds had kept the apps'
/// names, icons and the ones opened last on the phone. Nothing reads them now,
/// and sign-out no longer knows them, so they go as the app starts.
enum RetiredWidget {
    static func removeData(group: String? = appGroup, defaults: UserDefaults = .standard) {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("recentApps.") {
            defaults.removeObject(forKey: key)
        }
        guard let group, let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return }
        removeShelf(in: root)
        UserDefaults(suiteName: group)?.removePersistentDomain(forName: group)
    }

    /// The list and the icons; what waits in `Share` beside them stays.
    static func removeShelf(in root: URL) {
        try? FileManager.default.removeItem(at: root.appending(path: "Shelf", directoryHint: .isDirectory))
    }

    private static var appGroup: String? {
        (Bundle.main.object(forInfoDictionaryKey: "RomeAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 }
    }
}
