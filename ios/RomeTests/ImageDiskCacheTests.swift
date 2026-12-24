import Foundation
import Testing
import UIKit
@testable import Rome

@Suite @MainActor struct ImageDiskCacheTests {
    private func cache(limit: Int = 20 * 1024 * 1024) -> ImageDiskCache {
        var cache = ImageDiskCache(root: FileManager.default.temporaryDirectory.appending(path: "rome-images-\(UUID().uuidString)", directoryHint: .isDirectory))
        cache.limit = limit
        return cache
    }

    private func png(_ color: UIColor) -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).image { context in
            color.setFill(); context.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
        }.pngData()!
    }

    @Test func missThenHitPerInstance() {
        let cache = cache()
        defer { cache.removeAll() }
        #expect(cache.entry(instance: "me.romeos.cc", key: "app-icon-habits") == nil)
        let stamp = ImageDiskCache.Stamp(version: "1.0.0", hash: "abc")
        cache.store(png(.red), stamp: stamp, instance: "me.romeos.cc", key: "app-icon-habits")
        #expect(AppMark.cacheKey(InstalledApp(id: "habits")) == "app-mark-habits")
        #expect(cache.entry(instance: "me.romeos.cc", key: "app-icon-habits")?.stamp == stamp)
        // Another instance never sees it.
        #expect(cache.entry(instance: "team.romeos.cc", key: "app-icon-habits") == nil)
        #expect(CachedImage.cached(instance: "me.romeos.cc", key: "app-icon-habits", cache: cache) != nil)
    }

    /// The stored image is replaced only when the source's version or bytes changed.
    @Test func refreshSwapsOnlyOnChange() async {
        let cache = cache()
        defer { cache.removeAll() }
        var draws = 0
        let draw: (Data) async -> UIImage? = { _ in draws += 1; return UIImage(data: self.png(.blue)) }
        let source = Data("<svg>1</svg>".utf8)
        let first = await CachedImage.refresh(instance: "i", key: "k", version: "1", cache: cache, fetch: { source }, draw: draw)
        #expect(first != nil)
        let same = await CachedImage.refresh(instance: "i", key: "k", version: "1", cache: cache, fetch: { source }, draw: draw)
        #expect(same == nil)
        #expect(draws == 1)
        #expect(CachedImage.isStored(instance: "i", key: "k", version: "1", cache: cache))
        #expect(!CachedImage.isStored(instance: "i", key: "k", version: "2", cache: cache))
        let newVersion = await CachedImage.refresh(instance: "i", key: "k", version: "2", cache: cache, fetch: { source }, draw: draw)
        #expect(newVersion != nil)
        let newBytes = await CachedImage.refresh(instance: "i", key: "k", version: "2", cache: cache, fetch: { Data("<svg>2</svg>".utf8) }, draw: draw)
        #expect(newBytes != nil)
        // A failed fetch keeps what is shown.
        struct Offline: Error {}
        let failed = await CachedImage.refresh(instance: "i", key: "k", version: "2", cache: cache, fetch: { throw Offline() }, draw: draw)
        #expect(failed == nil)
        #expect(cache.entry(instance: "i", key: "k")?.stamp.hash == ImageDiskCache.hash(Data("<svg>2</svg>".utf8)))
    }

    /// The chat's pictures: one folder per instance, and only the open one's stays.
    @Test func picturesStayOnlyForTheOpenInstance() {
        let cache = cache()
        defer { cache.removeAll() }
        cache.store(Data("me".utf8), instance: "me.romeos.cc", key: "pic|a")
        #expect(cache.data(instance: "me.romeos.cc", key: "pic|a") == Data("me".utf8))
        #expect(cache.data(instance: "team.romeos.cc", key: "pic|a") == nil)
        cache.store(Data("team".utf8), instance: "team.romeos.cc", key: "pic|a")
        cache.removeAll(except: "team.romeos.cc")
        #expect(cache.data(instance: "me.romeos.cc", key: "pic|a") == nil)
        #expect(cache.data(instance: "team.romeos.cc", key: "pic|a") == Data("team".utf8))
        cache.removeAll(except: nil)
        #expect(cache.data(instance: "team.romeos.cc", key: "pic|a") == nil)
    }

    /// Past the limit the least recently read picture goes first; a key may be a long URL.
    @Test func picturesTrimLeastRecentlyReadFirst() {
        let cache = cache(limit: 25)
        defer { cache.removeAll() }
        let long = "pic|external(https://example.com/" + String(repeating: "a", count: 400) + ")"
        for key in ["pic|1", "pic|2", long] { cache.store(Data(repeating: 1, count: 10), instance: "i", key: key) }
        // Read: the newest now.
        #expect(cache.data(instance: "i", key: "pic|1") != nil)
        cache.trim()
        #expect(cache.data(instance: "i", key: "pic|2") == nil)
        #expect(cache.data(instance: "i", key: "pic|1") != nil)
        #expect(cache.data(instance: "i", key: long) != nil)
    }

    /// Memory, then disk, then the network: a picture is fetched once, and
    /// after a relaunch it shows offline. Another instance never reads it.
    @Test func aPictureIsFetchedOnceAndShowsOffline() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        var fetches = 0
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("pic|a", maxPixel: 600, onDisk: true) { fetches += 1; return png }
        _ = try await cache.load("pic|a", maxPixel: 600, onDisk: true) { fetches += 1; return png }
        #expect(fetches == 1)
        #expect(cache.image(cache.key("pic|a")) != nil)

        let relaunched = StoredImageCache(disk: disk)
        relaunched.reset(instance: "me.romeos.cc")
        _ = try await relaunched.load("pic|a", maxPixel: 600, onDisk: true) { throw APIError.network }

        let other = StoredImageCache(disk: disk)
        other.reset(instance: "team.romeos.cc")
        await #expect(throws: APIError.network) {
            try await other.load("pic|a", maxPixel: 600, onDisk: true) { throw APIError.network }
        }
        await #expect(throws: APIError.decoding) {
            try await other.load("pic|b", maxPixel: 600, onDisk: true) { Data("<html>".utf8) }
        }
    }

    /// Only asset-store files go to disk: a project file can change at its path.
    @Test func onlyAssetStorePicturesAreKeptOnDisk() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("pic|project", maxPixel: 600, onDisk: false) { png }
        _ = try await cache.load("pic|asset", maxPixel: 600, onDisk: true) { png }
        #expect(disk.data(instance: "me.romeos.cc", key: "pic|project") == nil)
        #expect(disk.data(instance: "me.romeos.cc", key: "pic|asset") != nil)
        #expect(ImageSource(src: "/api/assets/0123456789abcdef0123456789abcdef.png").isStoredAsset)
        #expect(!ImageSource(src: "/projects/default/shots/a.png").isStoredAsset)
        #expect(!ImageSource(src: "/api/projects/asset?path=projects%2Fa.png").isStoredAsset)
        #expect(!ImageSource(src: "https://example.com/a.png").isStoredAsset)
    }

    /// A picture of the open web is kept on disk like an asset file, its
    /// original over the size limit as the picture shown, so a row rebuilt
    /// later, after a relaunch too, shows it without fetching it again.
    @Test func aPictureOfTheOpenWebIsFetchedOnce() async throws {
        let web = ImageSource.external(URL(string: "https://example.com/shot.png")!)
        #expect(ImageFetch.keeping(web, pictures: nil) == .unchanging)
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let original = Self.noise(side: 800)
        #expect(original.count > StoredImageCache.diskLimit)
        let counter = FetchCounter()
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        let shown = try await cache.load("md|\(web)", maxPixel: 400, keeping: .unchanging) { _ in
            counter.count += 1
            return PictureResponse(data: original, etag: nil)
        }
        let kept = try #require(disk.data(instance: "me.romeos.cc", key: "md|\(web)"))
        #expect(kept.count < original.count)

        cache.leftForBackground()
        let relaunched = StoredImageCache(disk: disk)
        relaunched.reset(instance: "me.romeos.cc")
        for again in [cache, relaunched] {
            let image = try await again.load("md|\(web)", maxPixel: 400, keeping: .unchanging) { _ in
                counter.count += 1
                return PictureResponse(data: original, etag: nil)
            }
            #expect(image.width == shown.width && image.height == shown.height)
        }
        #expect(counter.count == 1)
    }

    /// A project picture is asked about once while the instance is open: a
    /// row rebuilt after the memory let it go uses the kept copy.
    @Test func aProjectPictureIsAskedAboutOncePerOpen() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        var asked: [String?] = []
        let fetch: (String?) async throws -> PictureResponse = { etag in
            asked.append(etag)
            return etag == nil ? PictureResponse(data: png, etag: "\"v1\"") : PictureResponse(data: nil, etag: etag)
        }
        _ = try await cache.load("md|project", maxPixel: 600, keeping: .revalidated, fetch: fetch)
        cache.leftForBackground()
        _ = try await cache.load("md|project", maxPixel: 600, keeping: .revalidated, fetch: fetch)
        #expect(asked == [nil])
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("md|project", maxPixel: 600, keeping: .revalidated, fetch: fetch)
        #expect(asked == [nil, "\"v1\""])
    }

    /// A PNG of random pixels, `side` wide and tall, so it compresses badly.
    private static func noise(side: Int) -> Data {
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        for index in pixels.indices { pixels[index] = index % 4 == 3 ? 255 : UInt8.random(in: 0...255) }
        let provider = CGDataProvider(data: Data(pixels) as CFData)!
        let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        return UIImage(cgImage: image).pngData()!
    }

    /// Closing the workspace, as a session renewal does before reopening the
    /// same instance, keeps its pictures on disk.
    @Test func closingTheWorkspaceKeepsThePicturesOnDisk() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("pic|a", maxPixel: 600, onDisk: true) { png }
        cache.reset(instance: nil)
        cache.reset(instance: "me.romeos.cc")
        try await Task.sleep(for: .milliseconds(200))
        #expect(disk.data(instance: "me.romeos.cc", key: "pic|a") != nil)
    }

    /// A load that ends after a switch or sign-out writes nothing to disk, even
    /// when the same instance is open again by then.
    @Test func aLoadThatEndsAfterASwitchIsNotKept() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("pic|a", maxPixel: 600, onDisk: true) {
            // Away and back to the same instance while it loads.
            cache.reset(instance: nil)
            cache.reset(instance: "me.romeos.cc")
            return png
        }
        #expect(disk.data(instance: "me.romeos.cc", key: "pic|a") == nil)
    }

    /// A project file is kept with its ETag and asked about on first use: an
    /// unchanged one costs a 304, and offline the kept copy shows.
    @Test func aProjectPictureIsAskedAboutWithItsETag() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc")
        _ = try await cache.load("md|project", maxPixel: 600, keeping: .revalidated) { etag in
            #expect(etag == nil)
            return PictureResponse(data: png, etag: "\"v1\"")
        }

        let relaunched = StoredImageCache(disk: disk)
        relaunched.reset(instance: "me.romeos.cc")
        var asked: String?
        _ = try await relaunched.load("md|project", maxPixel: 600, keeping: .revalidated) { etag in
            asked = etag
            return PictureResponse(data: nil, etag: etag)
        }
        #expect(asked == "\"v1\"")

        let offline = StoredImageCache(disk: disk)
        offline.reset(instance: "me.romeos.cc")
        _ = try await offline.load("md|project", maxPixel: 600, keeping: .revalidated) { _ in throw APIError.offline }
    }

    /// A load that ends after its account did writes nothing to disk.
    @Test func aLoadThatEndsAfterSignOutIsNotKept() async throws {
        let disk = ImageDiskCache(root: FileManager.default.temporaryDirectory
            .appending(path: "rome-pictures-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { disk.removeAll() }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let account = AccountGeneration()
        let cache = StoredImageCache(disk: disk)
        cache.reset(instance: "me.romeos.cc", account: account.stamp())
        _ = try await cache.load("pic|a", maxPixel: 600, onDisk: true) {
            account.end()
            return png
        }
        #expect(disk.data(instance: "me.romeos.cc", key: "pic|a") == nil)
    }

    /// Two views of one picture loading at once fetch it once.
    @Test func aPictureLoadingIsNotFetchedTwice() async throws {
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { _ in }
        let cache = StoredImageCache()
        let counter = FetchCounter()
        let first = Task {
            try await cache.load("pic|same", maxPixel: 600, keeping: .memory) { _ in
                counter.count += 1
                try await Task.sleep(for: .milliseconds(100))
                return PictureResponse(data: png, etag: nil)
            }
        }
        let second = Task {
            try await cache.load("pic|same", maxPixel: 600, keeping: .memory) { _ in
                counter.count += 1
                return PictureResponse(data: png, etag: nil)
            }
        }
        _ = try await (first.value, second.value)
        #expect(counter.count == 1)
    }

    @Test func keysAreStable() {
        #expect(AppIcon.cacheKey(InstalledApp(id: "habits")) == "app-icon-habits")
        let url = URL(string: "https://lh3.example.com/a.png")!
        #expect(InitialAvatar.cacheKey(url) == InitialAvatar.cacheKey(url))
        #expect(InitialAvatar.cacheKey(url) != InitialAvatar.cacheKey(URL(string: "https://lh3.example.com/b.png")!))
        #expect(ImageDiskCache.hash(Data("a".utf8)) != ImageDiskCache.hash(Data("b".utf8)))
    }

    /// Past the limit, the oldest images go first.
    @Test func trimsOldestFirst() throws {
        let image = png(.green)
        let cache = cache(limit: image.count * 2)
        defer { cache.removeAll() }
        let stamp = ImageDiskCache.Stamp(version: nil, hash: "h")
        cache.store(image, stamp: stamp, instance: "i", key: "a")
        let old = cache.root.appending(path: "i").appending(path: "a.png")
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -100)], ofItemAtPath: old.path(percentEncoded: false))
        cache.store(image, stamp: stamp, instance: "i", key: "b")
        cache.store(image, stamp: stamp, instance: "i", key: "c")
        #expect(cache.entry(instance: "i", key: "a") == nil)
        #expect(cache.entry(instance: "i", key: "c") != nil)
    }

    @Test func signOutClearsEverything() {
        let cache = cache()
        cache.store(png(.red), stamp: .init(version: nil, hash: "h"), instance: "i", key: "k")
        cache.removeAll()
        #expect(cache.entry(instance: "i", key: "k") == nil)
    }
}

@MainActor
private final class FetchCounter {
    var count = 0
}

