import CryptoKit
import Foundation
import SwiftUI

/// The instance's pictures beyond the bytes `apiFileLoader` reads: their
/// ETags, their sizes, and their files downloaded. The shell puts the open
/// workspace's in the environment; a preview or a picture already in hand
/// has none, and loads as before.
struct InstancePictures: Sendable {
    /// Names the instance in the viewer's file cache.
    let instance: String
    /// Whether the instance makes thumbnails at 160, 320 and 2048: an older
    /// one makes only 600 and 900, sends the original for any other width,
    /// and holds a file open for each HEAD, so it is asked neither.
    var makesNewerWidths: Bool
    let picture: @Sendable (String, String?, String?) async throws -> PictureResponse
    let head: @Sendable (String, String?) async throws -> FileHead
    let download: @Sendable (String, String?, Int) async throws -> URL

    init(instance: String, backend: any RomeBackend, makesNewerWidths: Bool) {
        self.instance = instance
        self.makesNewerWidths = makesNewerWidths
        picture = { path, query, etag in try await backend.picture(path: path, query: query, etag: etag) }
        head = { path, query in try await backend.fileHead(path: path, query: query) }
        download = { path, query, limit in try await backend.downloadFile(path: path, query: query, limit: limit) }
    }
}

extension EnvironmentValues {
    @Entry var instancePictures: InstancePictures? = nil
}

extension ImageFetch {
    /// The `/api/…` path and percent-encoded query that serve `source` at
    /// `width`, or the original for nil; nil for a picture of the open web.
    static func request(_ source: ImageSource, width: Int?) -> (path: String, query: String?)? {
        switch source {
        case .asset(let path):
            let route = path.hasPrefix("memory/") ? "/memory/asset" : "/projects/asset"
            var query = "path=\(APIClient.strictQueryValue(path))"
            if let width { query += "&w=\(width)" }
            return (route, query)
        case .instance(let path, let query):
            return (path, assetQuery(query, path: path, width: width))
        case .external, .rejected:
            return nil
        }
    }

    /// How a thumbnail of `source` is kept: an asset file as it is, any other
    /// file of the instance with its ETag, when the instance says it.
    static func keeping(_ source: ImageSource, pictures: InstancePictures?) -> StoredImageCache.Keeping {
        if source.isStoredAsset { return .unchanging }
        guard pictures != nil, request(source, width: nil) != nil else { return .memory }
        return .revalidated
    }

    /// `source` at `width`, through `pictures` when the shell gave them, so
    /// `etag` can save the bytes; else through the loaders, with no ETag.
    @MainActor
    static func picture(
        _ source: ImageSource, width: Int?, etag: String?, pictures: InstancePictures?,
        assetLoader: (@MainActor (String, Int?) async throws -> Data)?,
        apiLoader: (@MainActor (String, String?) async throws -> Data)?
    ) async throws -> PictureResponse {
        if let pictures, let (path, query) = request(source, width: width) {
            return try await pictures.picture(path, query, etag)
        }
        return PictureResponse(data: try await data(source, assetLoader: assetLoader, apiLoader: apiLoader, width: width), etag: nil)
    }
}

/// The files the viewer shows, downloaded rather than held in memory: an
/// original, or for a large still picture its `ImageThumbnailWidths.viewer`
/// copy, and the originals of photos this phone sent. They are kept under
/// Caches by instance, file and ETag, readable only while the phone is
/// unlocked, so a picture opened again shows from disk. The folder is
/// trimmed to `limit`, holds only the open instance's files, and is emptied
/// on sign-out; a download that ends after that keeps nothing.
@MainActor
final class ViewerFiles {
    static let shared = ViewerFiles(root: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "ViewerFiles", directoryHint: .isDirectory))

    /// The largest file the viewer downloads, as for any linked file.
    nonisolated static let maxBytes = APIClient.outputLimit
    /// Past this, the files used longest ago go first.
    nonisolated static let limit = 200 * 1024 * 1024

    private let root: URL
    /// What an asset file says of itself; a file that can change is asked again each time.
    private var heads: [String: FileHead] = [:]
    private var running: [String: Task<URL, Error>] = [:]
    /// Originals this phone sent, by their path: never downloaded.
    private var sent: [String: URL] = [:]
    /// Goes up when the files are emptied, so a write begun before is dropped.
    private var generation = 0
    /// The open instance, whose folder is read and written.
    private var instance: String?

    init(root: URL) {
        self.root = root
    }

    /// What the instance says of `source`'s original.
    func head(_ source: ImageSource, pictures: InstancePictures) async -> FileHead? {
        guard let (path, query) = ImageFetch.request(source, width: nil) else { return nil }
        let key = "\(pictures.instance)|\(path)?\(query ?? "")"
        if let head = heads[key] { return head }
        guard let head = try? await pictures.head(path, query) else { return nil }
        // An asset file never changes at its name; a project file can.
        if source.isStoredAsset { heads[key] = head }
        return head
    }

    /// Keeps the original of a photo this phone sent as `source`, written off the main actor.
    func seed(_ source: ImageSource, data: Data) {
        guard let instance, let (path, query) = ImageFetch.request(source, width: nil) else { return }
        let file = folder(instance).appending(path: "sent-\(Self.hash("\(path)?\(query ?? "")"))")
        let generation = generation
        let root = root
        Task {
            let written = await Task.detached(priority: .utility) { () -> Bool in
                Self.prepare(file.deletingLastPathComponent())
                let written = (try? data.write(to: file, options: [.atomic, .completeFileProtection])) != nil
                Self.trim(root, limit: Self.limit)
                return written
            }.value
            guard written else { return }
            guard generation == self.generation else {
                try? FileManager.default.removeItem(at: file)
                return
            }
            sent["\(path)?\(query ?? "")"] = file
        }
    }

    /// The original of a photo this phone sent as `source`, while it is here.
    func sentOriginal(_ source: ImageSource) -> URL? {
        guard let (path, query) = ImageFetch.request(source, width: nil),
              let file = sent["\(path)?\(query ?? "")"],
              FileManager.default.fileExists(atPath: file.path(percentEncoded: false))
        else { return nil }
        return file
    }

    /// `source` at `width`, or its original for nil, as a file on disk.
    func file(_ source: ImageSource, width: Int?, etag: String?, pictures: InstancePictures) async throws -> URL {
        guard let (path, query) = ImageFetch.request(source, width: width) else { throw APIError.notFound }
        if width == nil, let file = sentOriginal(source) { return file }
        let name = Self.hash("\(path)?\(query ?? "")|\(etag ?? "")")
        let file = folder(instance ?? pictures.instance).appending(path: name)
        // A file that can change at its path is reused only under its ETag.
        let reusable = source.isStoredAsset || etag != nil
        if reusable, FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path(percentEncoded: false))
            return file
        }
        if let task = running[name] { return try await task.value }
        let (root, generation) = (root, generation)
        let task = Task<URL, Error> {
            let downloaded = try await pictures.download(path, query, Self.maxBytes)
            guard generation == self.generation else {
                try? FileManager.default.removeItem(at: downloaded)
                throw CancellationError()
            }
            try await Task.detached(priority: .utility) {
                Self.prepare(file.deletingLastPathComponent())
                try? FileManager.default.removeItem(at: file)
                try FileManager.default.moveItem(at: downloaded, to: file)
                Self.trim(root, limit: Self.limit)
            }.value
            // Emptied while the file was moved in: it goes too.
            guard generation == self.generation else {
                try? FileManager.default.removeItem(at: file)
                throw CancellationError()
            }
            return file
        }
        running[name] = task
        defer { running[name] = nil }
        return try await task.value
    }

    /// A workspace opened: only its instance's files stay on disk. Closed,
    /// with nil, as a session renewal does before reopening it: they stay.
    func reset(instance: String?) {
        forget()
        self.instance = instance
        guard let instance else { return }
        let (root, kept) = (root, DraftStore.safe(instance))
        Task.detached(priority: .utility) {
            let manager = FileManager.default
            guard let folders = try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else { return }
            for folder in folders {
                if folder.lastPathComponent != kept {
                    try? manager.removeItem(at: folder)
                    continue
                }
                // A sent photo's original is found only through this run's
                // memory of it, which is gone now.
                for file in (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
                    where file.lastPathComponent.hasPrefix("sent-") {
                    try? manager.removeItem(at: file)
                }
            }
        }
    }

    /// Sign-out, or another account: every instance's files, and what is
    /// remembered of them.
    func removeAll() {
        forget()
        instance = nil
        try? FileManager.default.removeItem(at: root)
    }

    private func forget() {
        generation += 1
        heads = [:]
        running = [:]
        sent = [:]
    }

    private func folder(_ instance: String) -> URL {
        root.appending(path: DraftStore.safe(instance), directoryHint: .isDirectory)
    }

    nonisolated private static func prepare(_ folder: URL) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    }

    nonisolated private static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    nonisolated private static func trim(_ root: URL, limit: Int) {
        let manager = FileManager.default
        guard let enumerator = manager.enumerator(at: root, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]) else { return }
        var files: [(url: URL, size: Int, date: Date)] = []
        for case let url as URL in enumerator {
            let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
            guard values?.isRegularFile == true else { continue }
            files.append((url, values?.fileSize ?? 0, values?.contentModificationDate ?? .distantPast))
        }
        var total = files.reduce(0) { $0 + $1.size }
        for file in files.sorted(by: { $0.date < $1.date }) where total > limit {
            try? manager.removeItem(at: file.url)
            total -= file.size
        }
    }
}
