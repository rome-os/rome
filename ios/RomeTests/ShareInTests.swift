import Foundation
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Rome

private func inbox() -> ShareInbox {
    ShareInbox(root: FileManager.default.temporaryDirectory.appending(path: "inbox-\(UUID().uuidString)", directoryHint: .isDirectory))
}

private func file(_ name: String, _ bytes: Data = Data("%PDF".utf8)) throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appending(path: name)
    try bytes.write(to: url)
    return url
}

@Suite struct ShareContentTests {
    @Test func aFileIsTakenAsItselfWhateverItHolds() {
        #expect(ShareInbox.Content([.pdf, .fileURL]) == .file(.pdf))
        // A text file, and a note's text.
        #expect(ShareInbox.Content([.plainText, .fileURL]) == .file(.plainText))
        #expect(ShareInbox.Content([.plainText]) == .text)
        // A picture on a web page brings the page's address with it.
        #expect(ShareInbox.Content([.url, .jpeg]) == .file(.jpeg))
        // An app that shares a document with no address.
        #expect(ShareInbox.Content([.pdf]) == .file(.pdf))
    }

    @Test func linksAndFolders() {
        #expect(ShareInbox.Content([.url]) == .link)
        #expect(ShareInbox.Content([.url, .plainText]) == .link)
        #expect(ShareInbox.Content([.folder, .fileURL]) == nil)
    }
}

@MainActor
@Suite struct IncomingShareTests {
    @Test func aShareIsTakenOnceInOrderWithItsNames() throws {
        let inbox = inbox()
        for (index, name) in ["b.pdf", "a.pdf", "b.pdf"].enumerated() { try inbox.add(file(name), at: index) }
        try inbox.finish(.init(text: "https://example.com", missed: true))
        var share = IncomingShare(from: inbox)
        #expect(share?.files.map(\.lastPathComponent) == ["b.pdf", "a.pdf", "b.pdf"])
        #expect(share?.text == "https://example.com" && share?.missed == true)
        #expect(IncomingShare(from: inbox) == nil)
        // Closing the list drops the files.
        let kept = try #require(share?.files.first)
        share = nil
        #expect(!FileManager.default.fileExists(atPath: kept.path(percentEncoded: false)))
    }

    @Test func aShareCutOffBeforeItsEndIsNotTaken() throws {
        let inbox = inbox()
        try inbox.add(file("a.pdf"), at: 0)
        #expect(IncomingShare(from: inbox) == nil)
        #expect(!FileManager.default.fileExists(atPath: inbox.root.path(percentEncoded: false)))
    }

    @Test func theComposerTakesItAndSaysWhatIsMissing() async throws {
        let inbox = inbox()
        try inbox.add(file("a.pdf"), at: 0)
        try inbox.finish(.init(text: "", missed: true))
        let attachments = ComposerAttachments()
        await attachments.add(try #require(IncomingShare(from: inbox)))
        #expect(attachments.images.map { $0.file?.name } == ["a.pdf"])
        #expect(attachments.failed == .files)
        let copy = try #require(attachments.images.first?.file?.url)
        #expect(FileManager.default.fileExists(atPath: copy.path(percentEncoded: false)))
    }

    @Test func aLinkWithNothingSharedOpensNothing() async {
        let app = AppModel()
        await app.openShare(inbox: inbox())
        #expect(app.takeShare() == nil)
    }

    /// The app takes no other link: the ones of the widget it once had, on an
    /// old Home Screen, open it and nothing more.
    @Test func theLinkIsOnlyItself() throws {
        #expect(ShareInbox.isLink(try #require(URL(string: "rome://share"))))
        #expect(ShareInbox.isLink(try #require(URL(string: "rome-dev://share"))))
        for other in ["rome://share/x", "rome://apps", "rome://new-app", "rome://app/b/habits", "https://share"] {
            #expect(!ShareInbox.isLink(try #require(URL(string: other))), "\(other)")
        }
    }
}

@MainActor
@Suite struct SendToTests {
    private func chat(_ id: String, _ name: String, _ more: String = "") throws -> ConciergeChat {
        try JSONDecoder().decode(ConciergeChat.self, from: Data(#"{"id":"\#(id)","name":"\#(name)","main":false\#(more)}"#.utf8))
    }

    @Test func chatsThatOnlyReadAreLeftOutAndTheOrderStays() throws {
        let all = [try chat("1", "Trip plan"), try chat("2", "Team", #","connection":{"platform":"discord","reachable":true}"#), try chat("3", "Weekend camping"), try chat("4", "")]
        #expect(SendToScreen.chats(all, matching: "").map(\.id) == ["1", "3", "4"])
        #expect(SendToScreen.chats(all, matching: " CAMP ").map(\.id) == ["3"])
        #expect(SendToScreen.chats(all, matching: "new").map(\.id) == ["4"])
        #expect(SendToScreen.chats(all, matching: "zzz").isEmpty)
    }
}
