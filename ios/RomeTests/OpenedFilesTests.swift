import Foundation
import Testing
import UIKit
@testable import Rome

/// Serves one file with an ETag: 304 to a request that names it, the body
/// to any other. Tests set what it holds and read what was asked.
final class FileServerProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var body = Data()
    nonisolated(unsafe) static var etag: String? = #"W/"1-5""#
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var offline = false
    /// The connection drops after the headers.
    nonisolated(unsafe) static var cutOff = false
    nonisolated(unsafe) static var asked: [(path: String, ifNoneMatch: String?)] = []

    static func reset(body: String, etag: String? = #"W/"1-5""#) {
        self.body = Data(body.utf8)
        self.etag = etag
        status = 200
        offline = false
        cutOff = false
        asked = []
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if Self.offline {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let ifNoneMatch = request.value(forHTTPHeaderField: "If-None-Match")
        Self.asked.append((request.url?.path() ?? "", ifNoneMatch))
        var headers = ["Content-Type": "application/octet-stream"]
        if let etag = Self.etag { headers["ETag"] = etag }
        let unchanged = Self.status == 200 && ifNoneMatch != nil && ifNoneMatch == Self.etag
        let status = unchanged ? 304 : Self.status
        let body = unchanged ? Data() : (Self.status == 200 ? Self.body : Data(#"{"error":"File not found"}"#.utf8))
        headers["Content-Length"] = String(body.count)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if Self.cutOff {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// Opening a file the chat links to: written to disk as it downloads, kept
/// with its ETag, and only checked again the next time.
@MainActor
@Suite(.serialized) struct OpenedFilesTests {
    private let root = FileManager.default.temporaryDirectory.appending(path: "rome-opened-files-\(UUID().uuidString)", directoryHint: .isDirectory)
    private let origin = URL(string: "https://me.romeos.cc")!
    private let report = LinkedFile(apiPath: "/projects/download", query: "path=projects%2Fdemo%2Freport.pdf", name: "report.pdf", logicalPath: "projects/demo/report.pdf")

    private func backend(account: AccountStamp = .unchecked) -> LiveBackend {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FileServerProtocol.self]
        return LiveBackend(client: APIClient(origin: origin, token: { "t" }, configuration: configuration), account: account, openedFiles: OpenedFiles(root: root))
    }

    private func text(_ url: URL) -> String? { (try? Data(contentsOf: url)).map { String(decoding: $0, as: UTF8.self) } }

    @Test func aSecondOpenOnlyAsksWhetherTheFileChanged() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        FileServerProtocol.reset(body: "first")
        let backend = backend()

        let first = try await backend.linkedFile(report)
        #expect(first.lastPathComponent == "report.pdf")
        #expect(text(first) == "first")
        // Read from the asset route, which answers an ETag.
        #expect(FileServerProtocol.asked.map(\.path) == ["/api/projects/asset"])
        #expect(FileServerProtocol.asked.map(\.ifNoneMatch) == [nil])

        let again = try await backend.linkedFile(report)
        // The same file: on a Mac the listing names it under /private/var.
        #expect(again.standardizedFileURL == first.standardizedFileURL)
        #expect(text(again) == "first")
        #expect(FileServerProtocol.asked.last?.ifNoneMatch == #"W/"1-5""#)

        // Rewritten on the instance: downloaded again, in place of the old copy.
        FileServerProtocol.body = Data("second".utf8)
        FileServerProtocol.etag = #"W/"2-6""#
        let changed = try await backend.linkedFile(report)
        #expect(text(changed) == "second")
        #expect(FileServerProtocol.asked.last?.ifNoneMatch == #"W/"1-5""#)
        _ = try await backend.linkedFile(report)
        #expect(FileServerProtocol.asked.last?.ifNoneMatch == #"W/"2-6""#)
    }

    /// Offline, the copy kept opens; a file never opened still says why.
    @Test func aKeptFileOpensOffline() async throws {
        defer {
            FileServerProtocol.offline = false
            try? FileManager.default.removeItem(at: root)
        }
        FileServerProtocol.reset(body: "first")
        let backend = backend()
        _ = try await backend.linkedFile(report)
        FileServerProtocol.offline = true
        #expect(text(try await backend.linkedFile(report)) == "first")
        FileServerProtocol.offline = false
        for status in [503, 530] {
            FileServerProtocol.status = status
            #expect(text(try await backend.linkedFile(report)) == "first")
        }
        FileServerProtocol.offline = true
        let other = LinkedFile(apiPath: "/projects/download", query: "path=projects%2Fdemo%2Fother.pdf", name: "other.pdf", logicalPath: "projects/demo/other.pdf")
        await #expect(throws: APIError.offline) { try await backend.linkedFile(other) }
    }

    /// Once the instance says the file is gone, its copy does not open offline.
    @Test func aFileGoneFromTheInstanceLeavesNoCopy() async throws {
        defer {
            FileServerProtocol.offline = false
            try? FileManager.default.removeItem(at: root)
        }
        FileServerProtocol.reset(body: "first")
        let backend = backend()
        _ = try await backend.linkedFile(report)
        FileServerProtocol.status = 404
        // Said in the headers: a body that is cut off changes nothing.
        FileServerProtocol.cutOff = true
        await #expect(throws: APIError.notFound) { try await backend.linkedFile(report) }
        FileServerProtocol.offline = true
        await #expect(throws: APIError.offline) { try await backend.linkedFile(report) }

        FileServerProtocol.reset(body: "again")
        _ = try await backend.linkedFile(report)
        FileServerProtocol.body = Data(#"{"type":"missing"}"#.utf8)
        #expect(try await backend.linkedFileKind(report) == .missing)
        FileServerProtocol.offline = true
        await #expect(throws: APIError.offline) { try await backend.linkedFile(report) }
    }

    /// Answers for an ended account neither drop nor open the next one's copy.
    @Test func anEndedAccountLeavesTheNextOnesCopy() async throws {
        defer {
            FileServerProtocol.offline = false
            try? FileManager.default.removeItem(at: root)
        }
        let generation = AccountGeneration()
        let ended = backend(account: generation.stamp())
        generation.end()
        let current = backend(account: generation.stamp())
        FileServerProtocol.reset(body: "second")
        _ = try await current.linkedFile(report)

        FileServerProtocol.status = 404
        await #expect(throws: APIError.notFound) { try await ended.linkedFile(report) }
        FileServerProtocol.offline = true
        await #expect(throws: APIError.offline) { try await ended.linkedFile(report) }
        #expect(text(try await current.linkedFile(report)) == "second")
    }

    /// Without an ETag nothing can be checked, so each open downloads.
    @Test func aFileWithoutAnETagIsDownloadedEachTime() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        FileServerProtocol.reset(body: "plain", etag: nil)
        let backend = backend()
        _ = try await backend.linkedFile(report)
        let again = try await backend.linkedFile(report)
        #expect(text(again) == "plain")
        #expect(FileServerProtocol.asked.map(\.ifNoneMatch) == [nil, nil])
    }

    @Test func aMissingFileSaysSo() async {
        defer { try? FileManager.default.removeItem(at: root) }
        FileServerProtocol.reset(body: "x")
        FileServerProtocol.status = 404
        await #expect(throws: APIError.notFound) { try await backend().linkedFile(report) }
    }

    /// A download that ends after its account did keeps nothing.
    @Test func aDownloadAfterSignOutKeepsNothing() async {
        defer { try? FileManager.default.removeItem(at: root) }
        FileServerProtocol.reset(body: "secret")
        let generation = AccountGeneration()
        let backend = backend(account: generation.stamp())
        generation.end()
        await #expect(throws: CancellationError.self) { try await backend.linkedFile(report) }
        #expect(OpenedFiles(root: root).entry(instance: APIClient.originString(origin), key: report.id) == nil)
    }

    @Test func aFilePastTheLimitIsRefusedByItsDeclaredLength() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HugeProtocol.self]
        let client = APIClient(origin: origin, token: { "t" }, configuration: configuration)
        await #expect(throws: APIError.tooLarge) {
            try await client.download(apiPath: "/projects/asset", percentEncodedQuery: "path=projects%2Fbig.jpg", limit: 1024)
        }
    }

    /// A file without an ETag, opened when the cache is full, is not trimmed
    /// before it is shown, and the copies with one go first.
    @Test func aFileWithoutAnETagSurvivesAFullCache() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var files = OpenedFiles(root: root)
        files.limit = 10
        for key in ["a", "b"] {
            let download = FileManager.default.temporaryDirectory.appending(path: "rome-download-\(UUID().uuidString)")
            try Data("12345".utf8).write(to: download)
            _ = try files.store(download, etag: "\"\(key)\"", name: "\(key).txt", instance: "i", key: key, account: .unchecked)
            Thread.sleep(forTimeInterval: 0.05)
        }
        let download = FileManager.default.temporaryDirectory.appending(path: "rome-download-\(UUID().uuidString)")
        try Data("678".utf8).write(to: download)
        let url = try files.store(download, etag: nil, name: "plain.txt", instance: "i", key: "plain", account: .unchecked)
        #expect((try? String(contentsOf: url, encoding: .utf8)) == "678")
        #expect(files.entry(instance: "i", key: "a") == nil)
        #expect(files.entry(instance: "i", key: "b") != nil)
    }

    /// The least recently opened go first; another instance's go on a switch.
    @Test func trimsAndClearsByInstance() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var files = OpenedFiles(root: root)
        files.limit = 10
        func keep(_ key: String, _ body: String, instance: String = "a") throws {
            let download = FileManager.default.temporaryDirectory.appending(path: "rome-download-\(UUID().uuidString)")
            try Data(body.utf8).write(to: download)
            _ = try files.store(download, etag: "\"\(key)\"", name: "\(key).txt", instance: instance, key: key, account: .unchecked)
        }
        try keep("old", "12345")
        Thread.sleep(forTimeInterval: 0.05)
        try keep("new", "67890")
        #expect(files.entry(instance: "a", key: "old") != nil)
        Thread.sleep(forTimeInterval: 0.05)
        // "old" was opened last: "new" goes when a third file passes the limit.
        try keep("third", "abc")
        #expect(files.entry(instance: "a", key: "old") != nil)
        #expect(files.entry(instance: "a", key: "new") == nil)
        #expect(files.entry(instance: "a", key: "third")?.url.lastPathComponent == "third.txt")

        // A copy past the limit on its own is still there to show.
        let big = FileManager.default.temporaryDirectory.appending(path: "rome-download-\(UUID().uuidString)")
        try Data("0123456789abcdef".utf8).write(to: big)
        let shown = try files.store(big, etag: nil, name: "big.txt", instance: "a", key: "big", account: .unchecked)
        #expect(FileManager.default.fileExists(atPath: shown.path(percentEncoded: false)))
        #expect(files.entry(instance: "a", key: "big") == nil)

        try keep("elsewhere", "x", instance: "b")
        files.removeAll(except: "b")
        #expect(!FileManager.default.fileExists(atPath: shown.path(percentEncoded: false)))
        #expect(files.entry(instance: "b", key: "elsewhere") != nil)
        files.removeAll()
        #expect(!FileManager.default.fileExists(atPath: root.path(percentEncoded: false)))
    }
}

@MainActor
@Suite struct StoredImageBackgroundTests {
    /// Decoded pictures are let go in the background; the disk keeps the bytes.
    @Test func theBackgroundEmptiesTheMemoryCache() {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).image { _ in }.cgImage!
        let cache = StoredImageCache()
        let key = cache.key("projects/a.png")
        cache.store(image, for: key)
        #expect(cache.image(key) != nil)
        cache.leftForBackground()
        #expect(cache.image(key) == nil)
    }
}
