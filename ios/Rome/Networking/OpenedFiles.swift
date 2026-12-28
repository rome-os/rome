import CryptoKit
import Foundation

/// Files opened from a chat or the Outputs tab, kept on disk with their
/// ETag, so opening one again only asks the instance whether it changed and
/// downloads it only when it did. With the instance out of reach, the copy
/// kept opens as it is. A file the server sent no ETag for is
/// downloaded each time.
///
/// One folder per instance. Each file sits in a folder of its own under its
/// own name, so Quick Look and the share sheet see what it is, beside an
/// `.etag` file named after that folder. Readable only while the phone is
/// unlocked. Past `limit`, the least recently opened go first. Gone on
/// sign-out (`AppModel.forgetAccountData`) and on a switch to another instance.
struct OpenedFiles: Sendable {
    let root: URL
    var limit = 200 * 1024 * 1024

    static let shared = OpenedFiles(root: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "OpenedFiles", directoryHint: .isDirectory))

    struct Entry: Sendable {
        let url: URL
        let etag: String
    }

    /// The copy kept for `key` and its ETag; nil when none is kept, or it
    /// came without an ETag.
    func entry(instance: String, key: String) -> Entry? {
        let (folder, tag) = paths(instance: instance, key: key)
        let manager = FileManager.default
        guard let etag = try? String(contentsOf: tag, encoding: .utf8), !etag.isEmpty,
              let url = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first
        else { return nil }
        // Opened: it is the last to go when the cache trims.
        try? manager.setAttributes([.modificationDate: Date()], ofItemAtPath: tag.path(percentEncoded: false))
        return Entry(url: url, etag: etag)
    }

    /// Moves `downloaded` in as the copy for `key`, under `name`, in place of
    /// the one kept before, and answers where it now is. Nothing is kept once
    /// `account` has ended: the download is deleted and this throws.
    func store(_ downloaded: URL, etag: String?, name: String, instance: String, key: String, account: AccountStamp) throws -> URL {
        let (folder, tag) = paths(instance: instance, key: key)
        let url = folder.appending(path: Self.fileName(name))
        let manager = FileManager.default
        var moved = false
        let current = account.ifCurrent {
            try? manager.removeItem(at: tag)
            try? manager.removeItem(at: folder)
            do {
                try manager.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
                try manager.moveItem(at: downloaded, to: url)
                try? manager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path(percentEncoded: false))
                moved = true
            } catch {
                return
            }
            // Written without an ETag too, empty: `entry` never reuses that
            // copy, and the tag's date says when it was last opened.
            try? Data((etag ?? "").utf8).write(to: tag, options: [.atomic, .completeFileProtection])
        }
        guard current, moved else {
            try? manager.removeItem(at: downloaded)
            throw current ? APIError.network : CancellationError()
        }
        // Never the file about to be shown.
        trim(sparing: folder)
        return url
    }

    /// The instance no longer has the file: its copy goes.
    func remove(instance: String, key: String) {
        let (folder, tag) = paths(instance: instance, key: key)
        try? FileManager.default.removeItem(at: tag)
        try? FileManager.default.removeItem(at: folder)
    }

    /// Every instance's folder but `instance`'s.
    func removeAll(except instance: String) {
        let manager = FileManager.default
        let kept = DraftStore.safe(instance)
        for folder in (try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] where folder.lastPathComponent != kept {
            try? manager.removeItem(at: folder)
        }
    }

    /// Sign-out: every instance's files.
    func removeAll() {
        try? FileManager.default.removeItem(at: root)
    }

    /// The least recently opened first, until the files are under `limit`;
    /// never `sparing`, the copy being opened.
    func trim(sparing: URL? = nil) {
        let manager = FileManager.default
        var entries: [(folder: URL, tag: URL, size: Int, date: Date)] = []
        for instance in (try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] {
            for folder in (try? manager.contentsOfDirectory(at: instance, includingPropertiesForKeys: [.isDirectoryKey])) ?? []
            where (try? folder.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true
                && folder.standardizedFileURL.path != sparing?.standardizedFileURL.path {
                let size = Self.size(of: folder)
                let tag = instance.appending(path: folder.lastPathComponent + ".etag")
                let date = (try? tag.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
                entries.append((folder, tag, size, date))
            }
        }
        // The copy spared still counts toward the limit.
        var total = entries.reduce(0) { $0 + $1.size } + (sparing.map(Self.size(of:)) ?? 0)
        for entry in entries.sorted(by: { $0.date < $1.date }) where total > limit {
            try? manager.removeItem(at: entry.folder)
            try? manager.removeItem(at: entry.tag)
            total -= entry.size
        }
    }

    private static func size(of folder: URL) -> Int {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? []
        return files.reduce(0) { $0 + ((try? $1.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0) }
    }

    /// `key` may be a long URL, so its folder is named by its hash.
    private func paths(instance: String, key: String) -> (folder: URL, tag: URL) {
        let hash = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        let instance = root.appending(path: DraftStore.safe(instance), directoryHint: .isDirectory)
        return (instance.appending(path: hash, directoryHint: .isDirectory), instance.appending(path: hash + ".etag"))
    }

    /// The file's own name, made safe as a single path component.
    static func fileName(_ name: String) -> String {
        let safe = name.components(separatedBy: CharacterSet(charactersIn: "/\\:")).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return safe.isEmpty || safe == "." || safe == ".." ? "File" : String(safe.prefix(120))
    }
}
