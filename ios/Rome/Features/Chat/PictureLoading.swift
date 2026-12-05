import CryptoKit
import Foundation
import SwiftUI

/// The thumbnail widths this app asks the instance for, a copy of
/// `IMAGE_THUMBNAIL_WIDTHS` in packages/api-types/src/image-thumbnails.ts.
/// An instance before `UpdateGate.imageWidthsInstanceVersion` makes only 600
/// and 900 and sends the original for any other width, so the newer widths
/// are asked of it only once its release says it makes them.
@MainActor
enum ImageWidths {
    /// Every width the instance makes.
    nonisolated static let all = [160, 320, 900, 2048]
    /// A picture in a reply, a picture set's tile, and one photo of the guardian's own.
    nonisolated static let chat = 900
    /// What the viewer shows for a large still picture until its original is asked for.
    nonisolated static let viewer = 2048

    /// Whether the open instance makes 160, 320 and 2048. Set from its
    /// release, read on the current connection; false until then.
    static var newer = false

    /// One of several photos of the guardian's own, about 110 pt wide.
    static var smallTile: Int { newer ? 320 : 600 }

    /// A copy of `VIEWER_ORIGINAL_MAX_BYTES`: the viewer shows an original
    /// at most this large at once, and a larger still one at `viewer` first.
    nonisolated static let viewerOriginalMaxBytes = 5 * 1024 * 1024
}

/// The instance's pictures beyond the bytes `apiFileLoader` reads: their
/// ETags, their sizes, and their files downloaded. The shell puts the open
/// workspace's in the environment; a preview or a picture already in hand
/// has none, and loads as before.
struct InstancePictures: Sendable {
    /// Names the instance in the viewer's file cache.
    let instance: String
    let picture: @Sendable (String, String?, String?) async throws -> PictureResponse
    let head: @Sendable (String, String?) async throws -> FileHead
    let download: @Sendable (String, String?, Int) async throws -> URL

    init(instance: String, backend: any RomeBackend) {
        self.instance = instance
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
/// original, or for a large still picture its `ImageWidths.viewer` copy.
/// Files are kept under Caches by instance, file and ETag, so a picture
/// opened again shows from disk, and the folder is trimmed to `limit`.
@MainActor
final class ViewerFiles {
    static let shared = ViewerFiles(root: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "ViewerFiles", directoryHint: .isDirectory))

    /// The largest file the viewer downloads, as for any linked file.
    nonisolated static let maxBytes = APIClient.outputLimit
    /// Past this, the files used longest ago go first.
    nonisolated static let limit = 200 * 1024 * 1024

    private let root: URL
    private var heads: [String: FileHead] = [:]
    private var running: [String: Task<URL, Error>] = [:]
    /// Originals this phone sent, by their path: already here, never downloaded.
    private var sent: [String: URL] = [:]

    init(root: URL) {
        self.root = root
    }

    /// What the instance says of `source`'s original, asked once per launch.
    func head(_ source: ImageSource, pictures: InstancePictures) async -> FileHead? {
        guard let (path, query) = ImageFetch.request(source, width: nil) else { return nil }
        let key = "\(pictures.instance)|\(path)?\(query ?? "")"
        if let head = heads[key] { return head }
        guard let head = try? await pictures.head(path, query) else { return nil }
        heads[key] = head
        return head
    }

    /// Keeps the original of a photo this phone sent as `source`.
    func seed(_ source: ImageSource, data: Data) {
        guard let (path, query) = ImageFetch.request(source, width: nil) else { return }
        let file = FileManager.default.temporaryDirectory.appending(path: "sent-\(UUID().uuidString)")
        guard (try? data.write(to: file, options: [.atomic, .completeFileProtection])) != nil else { return }
        sent["\(path)?\(query ?? "")"] = file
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
        let folder = root.appending(path: DraftStore.safe(pictures.instance), directoryHint: .isDirectory)
        let file = folder.appending(path: name)
        // A file that can change at its path is reused only under its ETag.
        let reusable = source.isStoredAsset || etag != nil
        if reusable, FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path(percentEncoded: false))
            return file
        }
        if let task = running[name] { return try await task.value }
        let root = root
        let task = Task<URL, Error> {
            let downloaded = try await pictures.download(path, query, Self.maxBytes)
            try await Task.detached(priority: .utility) {
                let manager = FileManager.default
                try manager.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
                try? manager.removeItem(at: file)
                try manager.moveItem(at: downloaded, to: file)
                Self.trim(root, limit: Self.limit)
            }.value
            return file
        }
        running[name] = task
        defer { running[name] = nil }
        return try await task.value
    }

    /// Sign-out, or another account: every instance's files.
    nonisolated func removeAll() {
        try? FileManager.default.removeItem(at: root)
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
