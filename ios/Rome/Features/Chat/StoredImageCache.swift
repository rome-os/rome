import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Pictures already loaded, so scrolling back does not fetch them again. It
/// holds at most 64 MB of decoded pixels in memory, let go when the app goes
/// to the background (`leftForBackground`), and on disk
/// (`ImageDiskCache.thumbnails`) the pictures shown while an instance is
/// open, so they show offline, after a relaunch, and on return: an
/// `/api/assets/` file or a picture of the open web as it is, a project or
/// memory file with its ETag, asked about once each time the instance opens
/// (`Keeping`). The app uses `shared`; a test makes its own, so it never sees
/// another test's pictures or resets.
@MainActor
final class StoredImageCache {
    static let shared = StoredImageCache(disk: .thumbnails)

    private let cache: NSCache<NSString, CGImage> = {
        let cache = NSCache<NSString, CGImage>()
        cache.totalCostLimit = 64 * 1024 * 1024
        return cache
    }()

    /// Where fetched pictures are kept across launches; nil keeps them in memory only.
    private let disk: ImageDiskCache?
    /// The open instance, whose folder on disk is read and written; nil when none is open.
    private var instance: String?
    /// The largest fetched file kept on disk as it came, in bytes; the
    /// instance's thumbnails are 5–30 KB. A larger one, such as an original
    /// from the open web, is kept as the picture shown, encoded again.
    nonisolated static let diskLimit = 1024 * 1024
    /// Pictures written since the disk was last trimmed.
    private var writes = 0

    init(disk: ImageDiskCache? = nil) {
        self.disk = disk
    }

    /// The open workspace's: keys carry it, so a picture loaded for one
    /// instance or account never shows in another.
    private var scope = UUID()

    /// The key for a path in the open workspace. Taken before a load starts,
    /// so a load that ends after a switch lands under the old scope.
    func key(_ path: String) -> String { "\(scope.uuidString)|\(path)" }

    /// A workspace opened or closed: nothing in memory carries over. When an
    /// instance opens, only its pictures stay on disk; closing one, as a
    /// session renewal does before reopening it, keeps them. Sign-out removes
    /// them all (`AppModel.forgetAccountData`).
    /// `account`: whose pictures go to disk from now on; once it has ended,
    /// a load still under way writes nothing (`AccountStamp`).
    func reset(instance: String? = nil, account: AccountStamp = .unchecked) {
        scope = UUID()
        cache.removeAllObjects()
        revalidated.removeAll()
        self.instance = instance
        self.account = account
        if let disk, let instance {
            Task.detached(priority: .utility) {
                disk.removeAll(except: instance)
                disk.trim()
            }
        }
    }

    /// The app went to the background: decoded pixels are the largest thing
    /// it holds there, and the system kills a large app first. Pictures on
    /// screen keep their own; the rest come back from disk or the instance.
    func leftForBackground() {
        cache.removeAllObjects()
    }

    func image(_ path: String) -> CGImage? {
        cache.object(forKey: path as NSString)
    }

    func store(_ image: CGImage, for path: String) {
        cache.setObject(image, forKey: path as NSString, cost: image.bytesPerRow * image.height)
    }

    /// How a fetched picture is kept beyond memory.
    enum Keeping: Sendable {
        /// In memory only: a picture shown with no instance's loaders, such
        /// as in a preview.
        case memory
        /// On disk, used as it is: an `/api/assets/` file, which never
        /// changes at its name, and a picture of the open web, which seldom
        /// does: fetching it again each time a row is rebuilt costs more
        /// than a rare stale copy.
        case unchanging
        /// On disk with its ETag, and asked about once each time the
        /// instance opens: a project or memory file, which can be rewritten
        /// at its path. An unchanged one costs a 304; offline, the kept copy
        /// shows.
        case revalidated
    }

    /// The `.revalidated` pictures the instance answered for since it
    /// opened: their kept copies are used as they are until the next `reset`.
    private var revalidated: Set<String> = []

    /// The account the open workspace belongs to.
    private var account = AccountStamp.unchecked

    /// Loads under way, so a second view of the same picture waits on the first.
    private var loading: [String: Task<CGImage, Error>] = [:]

    /// `load(_:maxPixel:keeping:fetch:)` for a fetch that knows no ETag:
    /// kept on disk when `onDisk`, as an unchanging file.
    func load(_ name: String, maxPixel: CGFloat, onDisk: Bool, fetch: @escaping () async throws -> Data) async throws -> CGImage {
        try await load(name, maxPixel: maxPixel, keeping: onDisk ? .unchanging : .memory) { _ in
            PictureResponse(data: try await fetch(), etag: nil)
        }
    }

    /// The picture `name` names, at most `maxPixel` on its longer side: from
    /// memory, else from disk, else fetched. `fetch` is given the ETag of a
    /// copy kept on disk, and answers no bytes when it still holds.
    /// Disk reads and writes run off the main actor, and a picture already
    /// loading is not fetched twice.
    /// Throws `APIError.decoding` for bytes that are not a picture.
    func load(_ name: String, maxPixel: CGFloat, keeping: Keeping, fetch: @escaping (String?) async throws -> PictureResponse) async throws -> CGImage {
        let key = key(name)
        if let image = image(key) { return image }
        if let running = loading[key] { return try await running.value }
        let task = Task { try await fetchAndKeep(name, key: key, maxPixel: maxPixel, keeping: keeping, fetch: fetch) }
        loading[key] = task
        defer { loading[key] = nil }
        return try await task.value
    }

    private func fetchAndKeep(_ name: String, key: String, maxPixel: CGFloat, keeping: Keeping, fetch: (String?) async throws -> PictureResponse) async throws -> CGImage {
        let instance = keeping == .memory ? nil : instance
        let (scope, account) = (scope, account)
        var kept: (data: Data, etag: String?)?
        if let disk, let instance {
            kept = await Task.detached(priority: .userInitiated) { disk.dataAndTag(instance: instance, key: name) }.value
        }
        if let kept, keeping == .unchanging || revalidated.contains(name), let image = await Self.decode(kept.data, maxPixel: maxPixel) {
            store(image, for: key)
            return image
        }
        let response: PictureResponse
        do {
            response = try await fetch(kept?.etag)
        } catch {
            // Offline, a kept copy beats an error tile.
            guard let kept, let image = await Self.decode(kept.data, maxPixel: maxPixel) else { throw error }
            store(image, for: key)
            return image
        }
        let data = response.data ?? kept?.data
        guard let data, let image = await Self.decode(data, maxPixel: maxPixel) else { throw APIError.decoding }
        store(image, for: key)
        if keeping == .revalidated, scope == self.scope { revalidated.insert(name) }
        // Only while the same workspace is open: after a switch or sign-out,
        // even back to the same instance, nothing writes the old load back.
        if let disk, let instance, scope == self.scope, response.data != nil {
            let etag = keeping == .revalidated ? response.etag : nil
            writes += 1
            let trims = writes >= 20
            if trims { writes = 0 }
            // Written before the load returns, off the main actor, and only
            // while the account is in use: a sign-out waits for a write that
            // passed the check, and wipes after it.
            await Task.detached(priority: .utility) {
                guard let kept = data.count <= Self.diskLimit ? data : Self.encoded(image) else { return }
                account.ifCurrent { disk.store(kept, etag: etag, instance: instance, key: name) }
            }.value
            if trims { Task.detached(priority: .utility) { disk.trim() } }
        }
        return image
    }

    /// Puts a picture this app already has, such as a photo it just sent,
    /// in memory where `name` will look for it.
    func seed(_ name: String, image: CGImage) {
        store(image, for: key(name))
    }

    /// `image` as a file: a PNG when it has transparency, else a JPEG.
    nonisolated static func encoded(_ image: CGImage) -> Data? {
        let opaque = [.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
        let type = opaque ? UTType.jpeg : UTType.png
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }

    /// Decoded small and off the main actor: a picture from the web may be huge.
    private nonisolated static func decode(_ data: Data, maxPixel: CGFloat) async -> CGImage? {
        await Task.detached(priority: .userInitiated) {
            ImageCompressor.thumbnail(from: data, maxPixel: maxPixel)
        }.value
    }
}
