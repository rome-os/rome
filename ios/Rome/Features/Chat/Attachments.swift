import AVFoundation
import CoreTransferable
import Foundation
import ImageIO
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Photos go with a message as the files they are, without their GPS
/// position. JPEG, PNG, GIF and WebP go as they are; any other picture, such
/// as HEIC, goes as a JPEG of the same size. A file past `maxUploadBytes`
/// goes smaller, so four of them stay within what one message carries.
enum ImageCompressor {
    /// The long edge `jpeg(from:)` shrinks to by default: for a picture read
    /// back to send again, and one past `maxUploadBytes`.
    static let longEdge: CGFloat = 4096
    /// The most one photo of a message may be: four of them stay within
    /// `MAX_MESSAGE_UPLOAD_BYTES` (90 MB, packages/api-types/src/uploads.ts),
    /// and a resend can read it back within `APIClient.imageLimit`.
    static let maxUploadBytes = APIClient.imageLimit
    /// The JPEG quality a picture that is not sent as it is gets.
    static let quality: CGFloat = 0.9
    /// The types that go as they are, which the instance and the dashboard show.
    nonisolated static let passThrough: Set<UTType> = [.jpeg, .png, .gif, .webP]

    /// The file to send for a picture's bytes, and its type: the same file
    /// without its GPS position, or a JPEG of the same size for a type the
    /// instance does not show. Nil for bytes that are not a picture.
    nonisolated static func upload(from data: Data, maxBytes: Int = maxUploadBytes) -> (data: Data, type: UTType)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let identifier = CGImageSourceGetType(source),
              let type = UTType(identifier as String),
              CGImageSourceGetCount(source) > 0
        else { return nil }
        // A file whose location cannot be taken out as it is, such as a WebP
        // with GPS, goes as a JPEG: the position never leaves the phone.
        if passThrough.contains(type), let kept = withoutLocation(data, source: source, type: type), kept.count <= maxBytes {
            return (kept, type)
        }
        if let jpeg = sameSizeJPEG(source), jpeg.count <= maxBytes {
            return (jpeg, .jpeg)
        }
        // Too large as it is: smaller, halving the long edge until it fits.
        var edge = longEdge
        while edge >= 256 {
            if let jpeg = jpeg(from: data, longEdge: edge, maxBytes: maxBytes), jpeg.count <= maxBytes { return (jpeg, .jpeg) }
            edge /= 2
        }
        return nil
    }

    /// `data` with its GPS metadata left out, the pixels untouched: as it is
    /// when it has none, a JPEG rewritten without being encoded again, a PNG
    /// encoded again, which loses nothing. Nil when the location cannot be
    /// taken out that way, as from a WebP, which ImageIO does not write.
    nonisolated static func withoutLocation(_ data: Data, source: CGImageSource, type: UTType) -> Data? {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              properties[kCGImagePropertyGPSDictionary] != nil
        else { return data }
        guard type == .jpeg || type == .png else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else { return nil }
        if type == .jpeg, let metadata = CGImageSourceCopyMetadataAtIndex(source, 0, nil) {
            let options: [CFString: Any] = [
                kCGImageDestinationMetadata: metadata,
                kCGImageDestinationMergeMetadata: true,
                kCGImageMetadataShouldExcludeGPS: true,
            ]
            guard CGImageDestinationCopyImageSource(destination, source, options as CFDictionary, nil) else { return nil }
            return output as Data
        }
        CGImageDestinationAddImageFromSource(destination, source, 0, [kCGImagePropertyGPSDictionary: kCFNull as Any] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }

    /// The first picture of `source` as a JPEG of the same size, its
    /// metadata kept but for the GPS position.
    nonisolated static func sameSizeJPEG(_ source: CGImageSource) -> Data? {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        let properties: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
            kCGImagePropertyGPSDictionary: kCFNull as Any,
        ]
        CGImageDestinationAddImageFromSource(destination, source, 0, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }

    /// Any image file's bytes (HEIC, PNG, JPEG…), turned upright and scaled.
    nonisolated static func jpeg(from data: Data, longEdge: CGFloat = longEdge, maxBytes: Int = maxUploadBytes) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: longEdge,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return encode(image, maxBytes: maxBytes)
    }

    /// A camera image: drawn once, upright, straight at the target size.
    nonisolated static func jpeg(from image: UIImage, longEdge: CGFloat = longEdge, maxBytes: Int = maxUploadBytes) -> Data? {
        let pixels = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        guard pixels.width > 0, pixels.height > 0 else { return nil }
        let factor = min(1, longEdge / max(pixels.width, pixels.height))
        let target = CGSize(width: (pixels.width * factor).rounded(), height: (pixels.height * factor).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        format.opaque = true
        let drawn = UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        guard let cgImage = drawn.cgImage else { return nil }
        return encode(cgImage, maxBytes: maxBytes)
    }

    /// A small, upright decode of any image file, at most `maxPixel` on the
    /// long edge. It never decodes the whole picture.
    nonisolated static func thumbnail(from data: Data, maxPixel: CGFloat) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    nonisolated private static func encode(_ image: CGImage, maxBytes: Int) -> Data? {
        var quality = Self.quality
        while true {
            let output = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { return nil }
            if output.length <= maxBytes || quality <= 0.3 { return output as Data }
            quality -= 0.15
        }
    }
}

/// The picker lends us the input URL only during the transfer. Export before
/// returning and read only a file small enough to fetch again for a retry.
struct LibraryMovie: Transferable {
    let video: ComposerImage?

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            try await LibraryMovie(from: received.file)
        }
    }

    init(from url: URL) async throws {
        let asset = AVURLAsset(url: url)
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard try await !asset.loadTracks(withMediaType: .video).isEmpty else { throw CocoaError(.fileReadCorruptFile) }

        video = try await Self.prepare(size: size) { preset in
            try await Self.export(asset, preset: preset)
        }
    }

    static func prepare(size: Int, export: (String) async throws -> ComposerImage?) async throws -> ComposerImage? {
        let presets = size <= APIClient.imageLimit
            ? [AVAssetExportPresetPassthrough, AVAssetExportPresetMediumQuality]
            : [AVAssetExportPreset1280x720, AVAssetExportPresetMediumQuality]
        for preset in presets {
            try Task.checkCancellation()
            do {
                let clip = try await export(preset)
                try Task.checkCancellation()
                if let clip { return clip }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // A preset can fail for this asset even when the next one works.
                try Task.checkCancellation()
            }
        }
        return nil
    }

    /// The file length limit is a target. Check the actual bytes before
    /// accepting the export, even when only the container changed.
    private static func export(_ asset: AVAsset, preset: String) async throws -> ComposerImage? {
        guard let session = AVAssetExportSession(asset: asset, presetName: preset) else { return nil }
        let output = FileManager.default.temporaryDirectory.appending(path: "\(UUID()).mov")
        defer { try? FileManager.default.removeItem(at: output) }
        session.fileLengthLimit = Int64(APIClient.imageLimit)
        session.metadataItemFilter = .forSharing()
        if #available(iOS 18, macOS 15, *) {
            try await session.export(to: output, as: .mov)
        } else {
            session.outputURL = output
            session.outputFileType = .mov
            await session.export()
            if session.status == .cancelled { throw CancellationError() }
            guard session.status == .completed else { throw CocoaError(.fileWriteUnknown) }
        }
        guard let bytes = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              bytes > 0, bytes <= APIClient.imageLimit else { return nil }
        let source = try await asset.load(.duration).seconds
        let exported = AVURLAsset(url: output)
        let duration = try await exported.load(.duration).seconds
        // Allow a frame of rounding, not a movie cut short at the byte limit.
        guard source.isFinite, source > 0, duration.isFinite, duration > 0,
              duration + 0.05 >= source else { return nil }
        let generator = AVAssetImageGenerator(asset: exported)
        generator.appliesPreferredTrackTransform = true
        let edge = ComposerImage.thumbnailPixels
        generator.maximumSize = CGSize(width: edge, height: edge)
        let frame = try? await generator.image(at: .zero).image
        return ComposerImage(data: try Data(contentsOf: output), fileExtension: "mov", frame: frame)
    }
}

/// A photo or video in the composer or going out with a message. Equality
/// compares ids, never the bytes.
struct ComposerImage: Identifiable, Hashable, Sendable {
    let id: UUID
    /// The file that is sent.
    let data: Data
    let fileExtension: String
    let isVideo: Bool
    /// A video sent from another client can have its own name on retry.
    var originalName: String? = nil
    /// Made once, for the composer and the bubble.
    let thumbnail: CGImage?

    /// Big enough for a 200 pt bubble tile at 3x.
    static let thumbnailPixels: CGFloat = 600

    /// Decodes the thumbnail: call it off the main actor.
    nonisolated init(id: UUID = UUID(), data: Data, fileExtension: String = "jpg", frame: CGImage? = nil) {
        self.id = id
        self.data = data
        self.fileExtension = fileExtension
        isVideo = FileKind(name: "file.\(fileExtension)") == .video
        thumbnail = isVideo ? frame : ImageCompressor.thumbnail(from: data, maxPixel: Self.thumbnailPixels)
    }

    /// A picture's bytes made ready to send (`ImageCompressor.upload`); nil
    /// for bytes that are not a picture. Call it off the main actor.
    nonisolated static func prepared(from data: Data, id: UUID = UUID()) -> ComposerImage? {
        guard let (file, type) = ImageCompressor.upload(from: data) else { return nil }
        return ComposerImage(id: id, data: file, fileExtension: type.preferredFilenameExtension ?? "jpg")
    }

    /// The MIME type its file is sent as.
    var mimeType: String {
        UTType(filenameExtension: fileExtension)?.preferredMIMEType ?? (isVideo ? "application/octet-stream" : "image/jpeg")
    }

    static func == (a: ComposerImage, b: ComposerImage) -> Bool { a.id == b.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// The photos and videos in the composer: up to four per message.
@MainActor
@Observable
final class ComposerAttachments {
    static let limit = 4
    private(set) var images: [ComposerImage] = []
    /// Slots held by items still loading or being made small: Send and the
    /// + wait for them.
    private(set) var preparing = 0
    /// False while the chat's saved draft may still come back into the composer.
    @ObservationIgnored var draftSettled = true

    var remaining: Int { max(0, Self.limit - images.count - preparing) }
    var isFull: Bool { remaining == 0 }
    var isPreparing: Bool { preparing > 0 }

    /// Holds up to `count` slots before the items load. Returns how many.
    func reserve(_ count: Int) -> Int {
        let taken = min(count, remaining)
        preparing += taken
        return taken
    }

    /// A Live Photo offers both types. Keep its still image as before.
    static func isMovie(_ types: [UTType]) -> Bool {
        types.contains { $0.conforms(to: .movie) } && !types.contains { $0.conforms(to: .image) || $0 == .livePhoto }
    }

    /// A saved draft can fill the composer while a reserved item loads.
    @discardableResult
    private func appendIfRoom(_ item: ComposerImage?) -> Bool {
        guard let item, images.count < Self.limit else { return false }
        images.append(item)
        return true
    }

    func finishLibraryItem(_ item: ComposerImage?) -> Bool {
        preparing -= 1
        return appendIfRoom(item)
    }

    func fill(reserved: Int, library: [PhotosPickerItem]) async -> Bool {
        var complete = reserved == library.count
        for item in library.prefix(reserved) {
            let media: ComposerImage?
            if Self.isMovie(item.supportedContentTypes) {
                media = try? await item.loadTransferable(type: LibraryMovie.self)?.video
            } else if let data = try? await item.loadTransferable(type: Data.self) {
                media = await Task.detached(priority: .userInitiated) { ComposerImage.prepared(from: data) }.value
            } else {
                media = nil
            }
            if !finishLibraryItem(media) { complete = false }
        }
        return complete
    }

    /// Fills `reserved` slots with image files' bytes and gives back the rest.
    func fill(reserved: Int, data items: [Data]) async {
        defer { preparing -= reserved }
        for item in items.prefix(reserved) {
            let photo = await Task.detached(priority: .userInitiated) { () -> ComposerImage? in
                ComposerImage.prepared(from: item)
            }.value
            appendIfRoom(photo)
        }
    }

    /// Adds image files' bytes, as many as fit. Returns how many were taken.
    @discardableResult
    func add(data items: [Data]) async -> Int {
        let taken = reserve(items.count)
        guard taken > 0 else { return 0 }
        await fill(reserved: taken, data: items)
        return taken
    }

    /// Adds pasted images, as many as fit. The slots are held while the
    /// pasteboard's data loads, off the main actor.
    @discardableResult
    func add(providers: [NSItemProvider]) async -> Int {
        let images = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        let taken = reserve(images.count)
        guard taken > 0 else { return 0 }
        var files: [Data] = []
        for provider in images.prefix(taken) {
            if let data = await Self.load(provider) { files.append(data) }
        }
        await fill(reserved: taken, data: files)
        return taken
    }

    private static func load(_ provider: NSItemProvider) async -> Data? {
        await withCheckedContinuation { continuation in
            _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                continuation.resume(returning: data)
            }
        }
    }

    /// Adds camera images, as many as fit.
    @discardableResult
    func add(images items: [UIImage]) async -> Int {
        let taken = reserve(items.count)
        guard taken > 0 else { return 0 }
        defer { preparing -= taken }
        for item in items.prefix(taken) {
            // A camera image has no file yet: a JPEG of its full size.
            let photo = await Task.detached(priority: .userInitiated) { () -> ComposerImage? in
                ImageCompressor.jpeg(from: item, longEdge: .greatestFiniteMagnitude).map { ComposerImage(data: $0) }
            }.value
            appendIfRoom(photo)
        }
        return taken
    }

    /// Puts back photos from a saved draft.
    func restore(_ photos: [ComposerImage]) {
        images = Array(photos.prefix(Self.limit))
    }

    func remove(_ id: UUID) {
        images.removeAll { $0.id == id }
    }

    /// Hands the photos to a send and empties the composer.
    func take() -> [ComposerImage] {
        defer { images = [] }
        return images
    }
}

/// A file in a turn's `files`: `POST /chat/sessions/:id/turns`.
struct OutgoingFile: Hashable, Sendable {
    var name: String
    var mimeType: String
    var data: Data

    /// The type a stored file's name says, for sending it again.
    static func mimeType(of name: String) -> String {
        UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    }

    /// Files named in the order they were attached.
    static func media(_ items: [ComposerImage]) -> [OutgoingFile] {
        items.enumerated().map { index, item in
            let prefix = item.isVideo ? "video" : "photo"
            return OutgoingFile(name: item.originalName ?? "\(prefix)-\(index + 1).\(item.fileExtension)", mimeType: item.mimeType, data: item.data)
        }
    }
}

/// The server stores no attachment part: it appends one Markdown line per
/// file to the guardian's text, `- File 1: [photo-1.jpg](</api/assets/…>)`, and
/// keeps the file in its asset store. Older messages link under `/projects/…`.
/// This splits those lines off.
enum UploadLines {
    struct Upload: Hashable, Sendable {
        let name: String
        /// `/api/assets/<id>.<ext>`, or `/projects/…` for an older message.
        let linkPath: String

        var isVideo: Bool { FileKind(name: name) == .video }

        var isImage: Bool {
            ["jpg", "jpeg", "png", "heic", "gif", "webp"].contains((name as NSString).pathExtension.lowercased())
        }

        /// The asset route's `path`: the link without its leading slash.
        var assetPath: String {
            let path = linkPath.hasPrefix("/") ? String(linkPath.dropFirst()) : linkPath
            return path.removingPercentEncoding ?? path
        }

        /// Where the bytes come from: the instance's own `/api/assets/…` route as
        /// written, or the projects asset route for an older `/projects/…` link.
        var source: ImageSource {
            linkPath.hasPrefix(UploadLines.assetsPrefix)
                ? .instance(path: String(linkPath.dropFirst(4)), query: nil)
                : .asset(path: assetPath)
        }
    }

    nonisolated static let assetsPrefix = "/api/assets/"

    /// What the server stores a file as: 32 hex digits, a dot, a short extension.
    nonisolated(unsafe) private static let assetName = try! NSRegularExpression(pattern: #"^[0-9a-f]{32}\.[a-z0-9]{1,8}$"#)

    nonisolated private static func isUploadLink(_ link: Substring) -> Bool {
        if link.hasPrefix("/projects/") { return true }
        guard link.hasPrefix(assetsPrefix) else { return false }
        let name = String(link.dropFirst(assetsPrefix.count))
        return assetName.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)) != nil
    }

    nonisolated(unsafe) private static let line = try! NSRegularExpression(pattern: #"^- File \d+: \[(.*)\]\(<(.+)>\)$"#)

    /// The text the guardian wrote, and the files listed after it.
    /// Only the server's own list counts: lines linking under /api/assets/ or
    /// /projects/, at the very end, with a blank line (or nothing) before them.
    nonisolated static func split(_ text: String) -> (text: String, uploads: [Upload]) {
        var lines = text.components(separatedBy: "\n")
        var uploads: [Upload] = []
        while let last = lines.last {
            let range = NSRange(last.startIndex..., in: last)
            guard let match = line.firstMatch(in: last, range: range),
                  let name = Range(match.range(at: 1), in: last),
                  let link = Range(match.range(at: 2), in: last),
                  isUploadLink(last[link])
            else { break }
            uploads.insert(Upload(name: String(last[name]).replacingOccurrences(of: "\\", with: ""), linkPath: String(last[link])), at: 0)
            lines.removeLast()
        }
        guard !uploads.isEmpty else { return (text, []) }
        if let before = lines.last, !before.trimmingCharacters(in: .whitespaces).isEmpty { return (text, []) }
        return (lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), uploads)
    }
}
