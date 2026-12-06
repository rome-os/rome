import Foundation
import SwiftUI

/// The instance's pictures beyond the bytes `apiFileLoader` reads: their
/// ETags, their sizes, and their files downloaded. The shell puts the open
/// workspace's in the environment; a preview or a picture already in hand
/// has none, and loads as before.
struct InstancePictures: Sendable {
    /// Whether the instance makes thumbnails at 160, 320 and 2048: an older
    /// one makes only 600 and 900, sends the original for any other width,
    /// and holds a file open for each HEAD, so it is asked neither.
    var makesNewerWidths: Bool
    let picture: @Sendable (String, String?, String?) async throws -> PictureResponse
    let head: @Sendable (String, String?) async throws -> FileHead
    let download: @Sendable (String, String?, Int) async throws -> URL

    init(backend: any RomeBackend, makesNewerWidths: Bool) {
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
/// copy. Each is a file in the app's temporary folder that the viewer
/// deletes when it closes; none is kept past it. A download belongs to the
/// page that asked for it, and stops when the page goes away.
enum ViewerFiles {
    /// The largest file the viewer downloads, as for any linked file.
    static let maxBytes = APIClient.outputLimit

    /// What the instance says of `source`'s original.
    static func head(_ source: ImageSource, pictures: InstancePictures) async -> FileHead? {
        guard let (path, query) = ImageFetch.request(source, width: nil) else { return nil }
        return try? await pictures.head(path, query)
    }

    /// `source` at `width`, or its original for nil, in a temporary file the caller owns.
    static func file(_ source: ImageSource, width: Int?, pictures: InstancePictures) async throws -> URL {
        guard let (path, query) = ImageFetch.request(source, width: width) else { throw APIError.notFound }
        return try await pictures.download(path, query, maxBytes)
    }
}
