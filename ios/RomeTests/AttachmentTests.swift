import AVFoundation
import Foundation
import ImageIO
import PhotosUI
import SwiftUI
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Rome

private func photo(width: CGFloat, height: CGFloat) -> UIImage {
    let format = UIGraphicsImageRendererFormat.default()
    format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { context in
        // Noise-free gradients compress well; stripes keep some detail.
        for x in stride(from: 0, to: Int(width), by: 8) {
            UIColor(hue: CGFloat(x % 360) / 360, saturation: 0.6, brightness: 0.9, alpha: 1).setFill()
            context.fill(CGRect(x: CGFloat(x), y: 0, width: 8, height: height))
        }
    }
}

private func pixelSize(_ data: Data) -> CGSize? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? CGFloat,
          let height = properties[kCGImagePropertyPixelHeight] as? CGFloat
    else { return nil }
    return CGSize(width: width, height: height)
}

private func encoded(_ image: UIImage, as type: UTType, gps: Bool) -> Data {
    let output = NSMutableData()
    let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil)!
    var properties: [CFString: Any] = [
        kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "RomeCam"],
    ]
    if gps {
        properties[kCGImagePropertyGPSDictionary] = [
            kCGImagePropertyGPSLatitude: 37.7749, kCGImagePropertyGPSLatitudeRef: "N",
            kCGImagePropertyGPSLongitude: 122.4194, kCGImagePropertyGPSLongitudeRef: "W",
        ]
    }
    CGImageDestinationAddImage(destination, image.cgImage!, properties as CFDictionary)
    CGImageDestinationFinalize(destination)
    return output as Data
}

private func properties(_ data: Data) -> [CFString: Any] {
    let source = CGImageSourceCreateWithData(data as CFData, nil)!
    return CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
}

@Suite struct MovieExportTests {
    @Test func aFailedPresetStillTriesMediumQuality() async throws {
        var attempts: [String] = []
        let video = ComposerImage(data: Data([1]), fileExtension: "mov")
        let result = try await LibraryMovie.prepare(size: APIClient.imageLimit + 1) { preset in
            attempts.append(preset)
            if attempts.count == 1 { throw CocoaError(.fileWriteUnknown) }
            return video
        }
        #expect(attempts == [AVAssetExportPreset1280x720, AVAssetExportPresetMediumQuality])
        #expect(result == video)
    }

    @Test func cancellationDoesNotStartAnotherExport() async {
        var attempts = 0
        do {
            _ = try await LibraryMovie.prepare(size: 1) { _ in
                attempts += 1
                throw CancellationError()
            }
            Issue.record("Expected cancellation")
        } catch {
            #expect(error is CancellationError)
        }
        #expect(attempts == 1)
    }
}

@Suite struct ImageCompressorTests {
    @Test func aJPEGGoesAsItIsWithoutItsLocation() throws {
        let original = encoded(photo(width: 4032, height: 3024), as: .jpeg, gps: true)
        #expect(properties(original)[kCGImagePropertyGPSDictionary] != nil)
        let (file, type) = try #require(ImageCompressor.upload(from: original))
        #expect(type == .jpeg)
        #expect(pixelSize(file) == CGSize(width: 4032, height: 3024))
        #expect(properties(file)[kCGImagePropertyGPSDictionary] == nil)
        let tiff = properties(file)[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        #expect(tiff?[kCGImagePropertyTIFFMake] as? String == "RomeCam")
    }

    @Test func aPNGStaysAPNG() throws {
        let original = encoded(photo(width: 300, height: 200), as: .png, gps: true)
        let (file, type) = try #require(ImageCompressor.upload(from: original))
        #expect(type == .png)
        #expect(properties(file)[kCGImagePropertyGPSDictionary] == nil)
    }

    @Test func anotherTypeGoesAsAJPEGOfTheSameSize() throws {
        let original = encoded(photo(width: 1200, height: 900), as: .tiff, gps: true)
        let (file, type) = try #require(ImageCompressor.upload(from: original))
        #expect(type == .jpeg)
        #expect(file.prefix(2) == Data([0xFF, 0xD8]))
        #expect(pixelSize(file) == CGSize(width: 1200, height: 900))
        #expect(properties(file)[kCGImagePropertyGPSDictionary] == nil)
    }

    @Test func aFilePastTheLimitGoesSmaller() throws {
        let original = encoded(photo(width: 2000, height: 2000), as: .png, gps: false)
        let (file, type) = try #require(ImageCompressor.upload(from: original, maxBytes: original.count / 4))
        #expect(type == .jpeg)
        #expect(file.count <= original.count / 4)
    }

    @Test func bytesThatAreNotAPictureAreRefused() {
        #expect(ImageCompressor.upload(from: Data("hello".utf8)) == nil)
    }

    @Test func aTightBudgetLowersTheQuality() throws {
        let image = photo(width: 2000, height: 2000)
        let roomy = try #require(ImageCompressor.jpeg(from: image))
        let tight = try #require(ImageCompressor.jpeg(from: image, maxBytes: roomy.count / 3))
        #expect(tight.count < roomy.count)
    }
}

@MainActor
@Suite struct ComposerAttachmentTests {
    private func png() -> Data { photo(width: 300, height: 200).pngData()! }

    @Test func movieSelectionKeepsLivePhotosOnTheImagePath() {
        #expect(ComposerAttachments.isMovie([.quickTimeMovie]))
        #expect(ComposerAttachments.isMovie([.mpeg4Movie]))
        #expect(!ComposerAttachments.isMovie([.heic, .livePhoto, .quickTimeMovie]))
        #expect(!ComposerAttachments.isMovie([.png]))
    }

    @Test func addsUpToFourAndRemoves() async {
        let attachments = ComposerAttachments()
        let taken = await attachments.add(data: Array(repeating: png(), count: 6))
        #expect(taken == 4)
        #expect(attachments.images.count == 4)
        #expect(attachments.isFull)
        #expect(await attachments.add(images: [photo(width: 10, height: 10)]) == 0)
        attachments.remove(attachments.images[1].id)
        #expect(attachments.images.count == 3)
        #expect(attachments.remaining == 1)
    }

    @Test func takeHandsOverTheFilesAndEmpties() async {
        let attachments = ComposerAttachments()
        await attachments.add(data: [png(), png()])
        let photos = attachments.take()
        #expect(photos.count == 2)
        // A PNG goes as a PNG.
        #expect(photos.allSatisfy { $0.fileExtension == "png" && $0.data.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47]) })
        // The thumbnail is made once, small.
        #expect(photos.allSatisfy { ($0.thumbnail?.width ?? 0) <= Int(ComposerImage.thumbnailPixels) })
        #expect(attachments.images.isEmpty)
    }

    @Test func pastedImagesBecomeAttachments() async {
        let pasteboard = UIPasteboard(name: UIPasteboard.Name("rome-test-\(UUID())"), create: true)!
        let images = [photo(width: 120, height: 80), photo(width: 80, height: 120)]
        pasteboard.images = images
        let field = PastingTextView()
        field.pasteboard = pasteboard
        var pasted: [NSItemProvider] = []
        field.onPasteImages = { pasted = $0 }
        #expect(field.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil))
        field.paste(nil)
        #expect(pasted.count == 2)
        UIPasteboard.remove(withName: pasteboard.name)
        // Providers of the same images, not the pasteboard's: under a parallel
        // run the simulator's pasteboard server drops loads at random.
        let attachments = ComposerAttachments()
        #expect(await attachments.add(providers: images.map { NSItemProvider(object: $0) }) == 2)
        #expect(attachments.images.count == 2)
    }

    @Test func pastedTextStillLandsInTheField() {
        let pasteboard = UIPasteboard(name: UIPasteboard.Name("rome-test-\(UUID())"), create: true)!
        pasteboard.string = "hello"
        let field = PastingTextView()
        field.pasteboard = pasteboard
        var pasted = false
        field.onPasteImages = { _ in pasted = true }
        field.paste(nil)
        #expect(!pasted)
        UIPasteboard.remove(withName: pasteboard.name)
    }
}

@MainActor
@Suite struct PhotoSendTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func photosGoWithTheTextInOneTurn() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        let jpegs = [Data([0xFF, 0xD8, 1]), Data([0xFF, 0xD8, 2])]
        #expect(store.send("Look at these", images: jpegs.map { ComposerImage(data: $0) }))
        await settle()
        #expect(backend.calls == ["send concierge Look at these [2 files]"])
        #expect(backend.sentFiles == [
            OutgoingFile(name: "photo-1.jpg", mimeType: "image/jpeg", data: jpegs[0]),
            OutgoingFile(name: "photo-2.jpg", mimeType: "image/jpeg", data: jpegs[1]),
        ])
    }

    @Test func aVideoCanGoAloneOrBetweenPhotos() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        let frame = photo(width: 40, height: 30).cgImage
        let video = ComposerImage(data: Data([0, 1, 2]), fileExtension: "mov", frame: frame)
        #expect(store.send("", images: [video]))
        await settle()
        #expect(backend.sentFiles == [OutgoingFile(name: "video-1.mov", mimeType: "video/quicktime", data: video.data)])

        let picture = ComposerImage(data: Data([0xFF, 0xD8]))
        #expect(store.send("Compare", images: [picture, video, ComposerImage(data: Data([3]), fileExtension: "png")]))
        await settle()
        #expect(backend.sentFiles.map(\.name) == ["photo-1.jpg", "video-2.mov", "photo-3.png"])
        #expect(backend.sentFiles.map(\.mimeType) == ["image/jpeg", "video/quicktime", "image/png"])
        #expect(ViewerImage.gallery([.local(video)]).isEmpty)
    }

    @Test func photosAloneAreAMessage() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        #expect(store.send("   ", images: [ComposerImage(data: Data([0xFF, 0xD8]))]))
        await settle()
        #expect(backend.calls == ["send concierge  [1 files]"])
        // Nothing at all is not.
        #expect(!store.send("  ", images: []))
    }

    @Test func thePendingBubbleShowsThePhotos() {
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: FakeBackend())
        let photo = ComposerImage(data: Data([0xFF, 0xD8]))
        store.send("Hi", images: [photo])
        // The typing dots follow it, so look for the bubble itself.
        let bubble = store.rows.compactMap { row -> (String, [UserImage])? in
            if case .userText(_, let text, let images, .some(.sending)) = row { return (text, images) }
            return nil
        }.first
        #expect(bubble?.0 == "Hi")
        #expect(bubble?.1 == [.local(photo)])
    }
}

@MainActor
@Suite struct PhotoSlotTests {
    @Test func aDraftCanFillTheComposerWhileThePickerIsOpen() async {
        let attachments = ComposerAttachments()
        let picked = [PhotosPickerItem(itemIdentifier: "not-loaded")]
        attachments.restore((0..<4).map { ComposerImage(data: Data([UInt8($0)])) })
        let reserved = attachments.reserve(picked.count)
        #expect(reserved == 0)
        let complete = await attachments.fill(reserved: reserved, library: picked)
        #expect(!complete)
        #expect(!attachments.isPreparing)
        #expect(attachments.images.count == 4)
    }

    @Test func aDraftCanFillTheComposerDuringAnImport() {
        let attachments = ComposerAttachments()
        #expect(attachments.reserve(1) == 1)
        let saved = (0..<4).map { ComposerImage(data: Data([UInt8($0)])) }
        attachments.restore(saved)
        let video = ComposerImage(data: Data([1]), fileExtension: "mov")
        #expect(!attachments.finishLibraryItem(video))
        #expect(!attachments.isPreparing)
        #expect(attachments.images == saved)
    }

    @Test func reservedSlotsHoldSendAndThePlus() async {
        let attachments = ComposerAttachments()
        #expect(attachments.reserve(6) == 4)
        #expect(attachments.isPreparing && attachments.isFull)
        let png = photo(width: 50, height: 50).pngData()!
        await attachments.fill(reserved: 4, data: [png, png])
        // Two loaded, two failed: all slots are given back.
        #expect(!attachments.isPreparing)
        #expect(attachments.images.count == 2)
        #expect(attachments.remaining == 2)
    }

    @Test func aPhotoIsTheSameByIdNotByBytes() {
        let a = ComposerImage(data: Data([1]))
        #expect(a == ComposerImage(id: a.id, data: Data([2])))
        #expect(a != ComposerImage(data: Data([1])))
    }
}

@Suite struct AssetQueryTests {
    @Test func plusAmpersandAndEqualsAreEncoded() {
        #expect(APIClient.strictQueryValue("projects/a/C++ & x=1.png") == "projects/a/C%2B%2B%20%26%20x%3D1.png")
    }

    @Test func chineseNamesAreEncoded() {
        #expect(APIClient.strictQueryValue("projects/图.png") == "projects/%E5%9B%BE.png")
    }
}

@Suite struct UploadLineTests {
    @Test func onlyLinksUnderProjectsCount() {
        let message = "See\n\n- File 1: [x.png](</etc/x.png>)"
        #expect(UploadLines.split(message).uploads.isEmpty)
    }

    private static let storedId = "0123456789abcdef0123456789abcdef"

    @Test func linksToTheAssetStoreCount() {
        let message = "Look\n\n- File 1: [image.png](</api/assets/\(Self.storedId).png>)\n- File 2: [notes.pdf](</api/assets/\(Self.storedId).pdf>)"
        let (text, uploads) = UploadLines.split(message)
        #expect(text == "Look")
        #expect(uploads.map(\.name) == ["image.png", "notes.pdf"])
        #expect(uploads[0].isImage)
        #expect(uploads[0].source == .instance(path: "/assets/\(Self.storedId).png", query: nil))
    }

    @Test func bothRootsCanShareOneList() {
        let message = "- File 1: [a.png](</projects/a/a.png>)\n- File 2: [b.png](</api/assets/\(Self.storedId).png>)"
        let (_, uploads) = UploadLines.split(message)
        #expect(uploads.count == 2)
        #expect(uploads[0].source == .asset(path: "projects/a/a.png"))
        #expect(uploads[1].source == .instance(path: "/assets/\(Self.storedId).png", query: nil))
    }

    @Test(arguments: [
        "/api/assets/x.png",
        "/api/assets/../projects/asset",
        "/api/assets/0123456789ABCDEF0123456789ABCDEF.png",
        "/api/assets/0123456789abcdef0123456789abcdef",
        "/api/assets/0123456789abcdef0123456789abcdef.png?w=1",
        "/api/assets/",
        "/api/people",
    ])
    func onlyAStoredNameCounts(link: String) {
        #expect(UploadLines.split("- File 1: [x.png](<\(link)>)").uploads.isEmpty)
    }

    @Test func theListMustFollowABlankLine() {
        let message = "My notes\n- File 1: [x.png](</projects/a/x.png>)"
        #expect(UploadLines.split(message).uploads.isEmpty)
        #expect(UploadLines.split(message).text == message)
    }

    @Test func splitsTheServersFileLinesOffTheText() {
        let stored = "Look at this\n\n- File 1: [photo-1.jpg](</projects/chats/2026/11/07/photo-1.jpg>)\n- File 2: [photo-2.jpg](</projects/chats/2026/11/07/photo-2.jpg>)"
        let (text, uploads) = UploadLines.split(stored)
        #expect(text == "Look at this")
        #expect(uploads.map(\.name) == ["photo-1.jpg", "photo-2.jpg"])
        #expect(uploads[0].assetPath == "projects/chats/2026/11/07/photo-1.jpg")
        #expect(uploads[0].isImage)
    }

    @Test func photosAloneLeaveNoText() {
        let (text, uploads) = UploadLines.split("- File 1: [photo-1.jpg](</projects/a/photo-1.jpg>)")
        #expect(text.isEmpty)
        #expect(uploads.count == 1)
    }

    @Test func ordinaryTextIsLeftAlone() {
        let message = "Here is a list:\n- one\n- two"
        #expect(UploadLines.split(message).text == message)
        #expect(UploadLines.split(message).uploads.isEmpty)
    }

    @Test func aDocumentIsNotAPhoto() {
        let (_, uploads) = UploadLines.split("- File 1: [notes.pdf](</projects/a/notes.pdf>)")
        #expect(uploads.first?.isImage == false)
    }

    @Test func encodedPathsAreDecodedForTheAssetRoute() {
        let (_, uploads) = UploadLines.split("- File 1: [my photo.jpg](</projects/a/my%20photo.jpg>)")
        #expect(uploads.first?.assetPath == "projects/a/my photo.jpg")
    }
}

/// A file as another app keeps it, `size` bytes long.
private func picked(_ name: String, _ bytes: Data = Data("%PDF".utf8), size: Int? = nil) throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appending(path: "picked-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appending(path: name)
    try bytes.write(to: url)
    if let size {
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(size))
        try handle.close()
    }
    return url
}

@MainActor
@Suite struct PickedFileTests {
    private func png() -> Data { photo(width: 60, height: 40).pngData()! }

    @Test func picturesTakeTheFourSlotsAndOtherFilesNone() async throws {
        let attachments = ComposerAttachments()
        let pictures = try (1...5).map { try picked("shot \($0).png", png()) }
        #expect(await !attachments.add(files: pictures + [try picked("plan.pdf")]))
        #expect(attachments.images.map { $0.file?.name } == [nil, nil, nil, nil, "plan.pdf"])
        #expect(attachments.isFull && !attachments.isPreparing)
        #expect(await attachments.add(files: [try picked("notes.txt")]))
        #expect(attachments.images.count == 6)
    }

    @Test func aPictureOrMovieThatCannotGoAsOneGoesAsAFile() async throws {
        let attachments = ComposerAttachments()
        #expect(await attachments.add(files: [try picked("logo.svg", Data("<svg/>".utf8)), try picked("clip.mov", Data([1, 2, 3]))]))
        #expect(attachments.images.map { $0.file?.name } == ["logo.svg", "clip.mov"])
        #expect(attachments.remaining == 4)
    }

    @Test func aFileOverItsLimitOrTheMessagesIsLeftOut() async throws {
        let attachments = ComposerAttachments()
        #expect(await !attachments.add(files: [try picked("big.zip", size: AttachedFile.maxBytes + 1)]))
        #expect(attachments.images.isEmpty)
        #expect(await attachments.add(files: [try picked("fits.zip", size: AttachedFile.maxBytes)]))
        #expect(await !attachments.add(files: [try picked("more.zip", size: 11 * 1024 * 1024)]))
        #expect(attachments.images.map { $0.file?.name } == ["fits.zip"])
    }

    @Test func theCopyOutlivesThePickedFileAndGoesWithItsLastUse() async throws {
        let attachments = ComposerAttachments()
        let source = try picked("plan.pdf")
        #expect(await attachments.add(files: [source]))
        try FileManager.default.removeItem(at: source)
        var taken = attachments.take()
        let copy = try #require(taken.first?.file?.url)
        #expect(try Data(contentsOf: copy) == Data("%PDF".utf8))
        taken = []
        #expect(!FileManager.default.fileExists(atPath: copy.path(percentEncoded: false)))
    }

    @Test func filesGoInTheirPlaceAmongThePhotosUnderTheirOwnNames() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        let file = try AttachedFile(picked("旅行 plan.pdf"), name: "旅行 plan.pdf")
        #expect(store.send("", images: [ComposerImage(file: file), ComposerImage(data: Data([0xFF, 0xD8]))]))
        for _ in 0..<20 where backend.sentFiles.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(backend.sentFiles.map(\.name) == ["旅行 plan.pdf", "photo-2.jpg"])
        #expect(backend.sentFiles.map(\.mimeType) == ["application/pdf", "image/jpeg"])
        #expect(backend.sentFiles.first?.file == file)
    }

    @Test func onlyAFileThatIsNoPictureOrVideoShowsByItsName() throws {
        func local(_ name: String) throws -> UserImage { .local(ComposerImage(file: try AttachedFile(picked(name), name: name))) }
        #expect(try local("plan.pdf").fileName == "plan.pdf")
        #expect(try local("clip.mov").fileName == nil)
        #expect(UserImage.local(ComposerImage(data: Data([1]))).fileName == nil)
        let stored = UploadLines.split("- File 1: [plan.pdf](</projects/a/plan.pdf>)\n- File 2: [a.png](</projects/a/a.png>)").uploads
        #expect(stored.map { UserImage.stored($0).fileName } == ["plan.pdf", nil])
    }
}

@Suite struct MultipartTests {
    @Test func aFileOnDiskGoesWhole() throws {
        // Longer than one piece of the copy.
        let bytes = Data((0..<(3 << 19)).map { UInt8(truncatingIfNeeded: $0) })
        let file = try AttachedFile(picked("a.bin", bytes), name: "a.bin")
        let body = try written([OutgoingFile(name: "a.bin", mimeType: "application/octet-stream", data: Data(), file: file)])
        #expect(body.range(of: bytes) != nil)
        #expect(body.suffix(9) == Data("\r\n--b--\r\n".utf8))
    }

    private func written(_ files: [OutgoingFile]) throws -> Data {
        let url = FileManager.default.temporaryDirectory.appending(path: "body-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: url) }
        try APIClient.writeMultipartBody(to: url, boundary: "b", fields: [("text", "hi")], files: files)
        return try Data(contentsOf: url)
    }

    @Test func fieldsAndFilesGoAsFormParts() throws {
        let body = try written([OutgoingFile(name: "photo-1.png", mimeType: "image/png", data: Data([1, 2]))])
        let text = String(decoding: body, as: UTF8.self)
        #expect(text.hasPrefix("--b\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\nhi\r\n"))
        #expect(text.contains("--b\r\nContent-Disposition: form-data; name=\"files\"; filename=\"photo-1.png\"\r\nContent-Type: image/png\r\n\r\n\u{1}\u{2}\r\n"))
        #expect(text.hasSuffix("--b--\r\n"))
    }
}
