import CoreGraphics
import Foundation
import SwiftUI
import Testing
@testable import Rome

private func message(_ id: String, role: String = "assistant", _ parts: [[String: Any]], turn: String, at seconds: TimeInterval) -> ChatMessage {
    let content = String(data: try! JSONSerialization.data(withJSONObject: parts), encoding: .utf8)!
    return ChatMessage(id: id, sessionId: "chat-1", turnId: turn, role: role, content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + seconds)))
}

private func text(_ text: String) -> [[String: Any]] { [["type": "text", "content": text]] }

/// The picked turns drawn as one image on this device.
@MainActor
@Suite struct ChatImageTests {
    private func chat(_ messages: [ChatMessage]) async -> TranscriptStore {
        let backend = FakeBackend()
        backend.stored = messages
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<50 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        return store
    }

    private let look = ChatImage.Look(dark: false)

    @Test func onlyThePickedTurnsWordsAreDrawn() async {
        let store = await chat([
            message("u1", role: "user", text("Plan the trip"), turn: "t1", at: 0),
            message("a1", text("Here is a plan"), turn: "t1", at: 10),
            message("u2", role: "user", text("Check the weather"), turn: "t2", at: 60),
            message("a2", text("Mild"), turn: "t2", at: 70),
        ])
        #expect(store.share.imageRows.isEmpty)
        store.share.begin(turn: "t2")
        #expect(store.share.imageRows.map(\.id) == ["u2:0", "a2:0"])
        store.share.toggle("t1")
        // In the chat's order, whichever turn was picked first.
        #expect(store.share.imageRows.map(\.id) == ["u1:0", "a1:0", "u2:0", "a2:0"])
        store.stop()
    }

    /// A comment's quote may come from a message that was not picked.
    @Test func aCommentKeepsItsNoteOnly() {
        let info = RowInfo(comments: [.init(quotes: [], note: "Shorter"), .init(quotes: [], note: "")])
        #expect(ChatImage.notes(info).map(\.note) == ["Shorter"])
    }

    @Test func aTallImageIsDrawnSmallerThenRefused() {
        #expect(ChatImage.scale(height: ChatImage.maxPixels / 3) == 3)
        #expect(ChatImage.scale(height: ChatImage.maxPixels / 3 + 1) == 2)
        #expect(ChatImage.scale(height: ChatImage.maxPixels / 2 + 1) == nil)
    }

    @Test func aTablesColumnsShareTheWidth() {
        func widths(_ ideal: [CGFloat], _ longestWords: [CGFloat], in room: CGFloat) -> [CGFloat] {
            WrappedTable.widths(ideal, longestWords: longestWords, in: room + WrappedTable.gap * CGFloat(ideal.count - 1)).map { $0.rounded() }
        }
        // All fit; narrow ones keep their own width; a long word gets its room; nothing fits.
        #expect(widths([40, 60], [40, 60], in: 300) == [40, 60])
        #expect(widths([40, 500, 500], [20, 20, 20], in: 240) == [40, 100, 100])
        #expect(widths([500, 500], [150, 20], in: 200) == [150, 50])
        #expect(widths([500, 500], [300, 100], in: 200) == [100, 100])
        #expect(widths([500, 500, 60], [300, 200, 30], in: 230) == [100, 100, 30])
    }

    /// Two columns of long names ask for all the width; the others still get some.
    @Test func aColumnWithoutLatinWordsKeepsAWidth() {
        let path = "packages/core/src/webchat/repository.ts", name = "recoverInterruptedInputs"
        let (_, words) = MarkdownTable.fitting(
            header: ["文件", "函数", "说明", "图"], rows: [[path, name, "重启后恢复没处理完的消息", "![a](a.png)"]], fontSize: 15)
        let widths = WrappedTable.widths([220, 200, 180, 120], longestWords: words, in: ChatImage.bubbleText)
        #expect(widths[2] >= 30 && widths[3] >= 59)
        #expect(widths.reduce(0, +) <= ChatImage.bubbleText - 3 * WrappedTable.gap)
    }

    /// At two pixels to a point a page's height is often not a whole number of them.
    @Test func noDarkRowAtTheEdges() throws {
        let page = Color.white.frame(width: ChatImage.width, height: ChatImage.maxPixels / 3 + 10 + 1.0 / 3)
        let image = try ChatImage.draw(page)
        #expect(image.width == 750)
        for y in [0, image.height - 1] {
            let row = try #require(image.cropping(to: CGRect(x: 0, y: y, width: 1, height: 1))?.dataProvider?.data as Data?)
            #expect(row.prefix(3).allSatisfy { $0 == 255 }, "row \(y)")
        }
    }

    @Test func theImageOpensOverShareMode() async throws {
        let store = await chat([
            message("u1", role: "user", text("Plan the trip"), turn: "t1", at: 0),
            message("a1", text("| A | B |\n| - | - |\n| one | two |\n\n```\nlet a = 1\n```"), turn: "t1", at: 10),
        ])
        store.share.begin(turn: "t1")
        await store.share.createImage(loaders: .init(), look: look)
        let image = try #require(store.share.image)
        #expect(image.picture.width == Int(ChatImage.width) * 3)
        #expect(FileManager.default.fileExists(atPath: image.file.url.path))
        image.discard()
        #expect(!FileManager.default.fileExists(atPath: image.file.url.path))
        store.share.image = nil
        #expect(store.share.isSelecting && store.share.count == 1)
        store.stop()
    }

    @Test func aPictureThatDoesNotLoadStopsTheImage() async {
        let store = await chat([message("a1", text("![Map](/api/projects/asset/gone.png?path=projects%2Fgone.png)"), turn: "t1", at: 0)])
        store.share.begin(turn: "t1")
        await store.share.createImage(loaders: .init(api: { _, _ in throw URLError(.timedOut) }), look: look)
        #expect(store.share.image == nil && store.share.isSelecting)
        #expect(store.share.error == ChatImage.Failure.picture.text)
        store.stop()
    }
}
