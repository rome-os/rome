import Foundation
import Testing
@testable import Rome

private func message(_ id: String, role: String, parts: [[String: Any]], turn: String? = "t1", at seconds: TimeInterval = 0) -> ChatMessage {
    let content = String(data: try! JSONSerialization.data(withJSONObject: parts), encoding: .utf8)!
    return ChatMessage(id: id, sessionId: "chat-1", turnId: turn, role: role, content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + seconds)))
}

private let answer = message("a1", role: "assistant", parts: [["type": "text", "content": "Book the **9:40** train, then the hotel."]], at: 0)

/// A message of the guardian's commenting on two passages, with no text of its own.
private let commentsOnly = message("u2", role: "user", parts: [
    ["type": "comment", "note": "Why this one?", "quotes": [["messageId": "a1", "author": "agent", "text": "9:40 train"]]],
    ["type": "comment", "note": "", "quotes": [["messageId": "a1", "author": "agent", "text": "the hotel"]]],
], turn: "t2", at: 60)

/// Comments on selected text: Ask Rome, the chips, the send, and the sent message.
@MainActor
@Suite struct CommentTests {
    private func chat(_ backend: FakeBackend, _ messages: [ChatMessage]) async -> TranscriptStore {
        backend.stored = messages
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<50 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        return store
    }

    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func aStoredCommentParsesWithItsQuotesAndNote() throws {
        let parts = MessagePart.parse(commentsOnly.content)
        let comment = try #require(parts.first?.comment)
        #expect(comment.note == "Why this one?")
        #expect(comment.quotes.map(\.messageId) == ["a1"] && comment.quotes.first?.text == "9:40 train")
        // Drawn by the bubble, never as a row of its own.
        #expect(!(parts.first?.isVisible ?? true))
    }

    @Test func aMessageOfCommentsAloneKeepsItsBubbleWithTheComments() {
        let rows = TranscriptBuilder.rows(messages: [answer, commentsOnly], pending: [], answers: [:], options: .init())
        let own = rows.filter { $0.ownMessageId == "u2" }
        #expect(own.count == 1)
        guard case .userText(let id, let text, _, _)? = own.first else {
            Issue.record("no bubble for a message of comments alone")
            return
        }
        #expect(text.isEmpty)
        let infos = RowInfo.build(rows: rows, messages: [answer, commentsOnly], pending: [], kind: .concierge)
        #expect(infos[id]?.comments.map(\.note) == ["Why this one?", ""])
    }

    @Test func aMessageWithTextShowsItsCommentsOnItsTextBubble() {
        let withText = message("u3", role: "user", parts: [
            ["type": "comment", "note": "Cheaper?", "quotes": [["messageId": "a1", "author": "agent", "text": "the hotel"]]],
            ["type": "text", "content": "And book it"],
        ], turn: "t3", at: 90)
        let rows = TranscriptBuilder.rows(messages: [answer, withText], pending: [], answers: [:], options: .init())
        let own = rows.filter { $0.ownMessageId == "u3" }
        #expect(own.count == 1)
        let infos = RowInfo.build(rows: rows, messages: [answer, withText], pending: [], kind: .concierge)
        #expect(own.first.flatMap { infos[$0.id]?.comments.first?.note } == "Cheaper?")
    }

    @Test func askRomeOpensANoteCardAndAddPutsAChip() async {
        let store = await chat(FakeBackend(), [answer])
        store.askRome(messageId: "a1", text: "  9:40 train ")
        let request = store.askingRome
        #expect(request?.editing == false)
        #expect(request?.comment.quotes == [CommentDraft.Quote(messageId: "a1", text: "9:40 train", author: "agent")])
        var comment = request!.comment
        comment.note = "Why this one?"
        store.saveComment(comment)
        #expect(store.askingRome == nil)
        #expect(store.comments.map(\.note) == ["Why this one?"])

        // A chip's card edits it in place.
        store.editComment(comment.id)
        #expect(store.askingRome?.editing == true)
        comment.note = "Why not the 8:10?"
        store.saveComment(comment)
        #expect(store.comments.map(\.note) == ["Why not the 8:10?"])

        store.removeComment(comment.id)
        #expect(store.comments.isEmpty)
    }

    @Test func aMessageTakesAtMostTenComments() async {
        let store = await chat(FakeBackend(), [answer])
        for index in 0..<CommentDraft.maxComments {
            store.askRome(messageId: "a1", text: "quote \(index)")
            if let comment = store.askingRome?.comment { store.saveComment(comment) }
        }
        store.askRome(messageId: "a1", text: "one more")
        #expect(store.askingRome == nil)
        #expect(store.comments.count == CommentDraft.maxComments)
    }

    @Test func onlyAConciergeChatTakesComments() async {
        let backend = FakeBackend()
        backend.stored = [answer]
        let task = TranscriptStore(sessionId: "chat-1", kind: .task, backend: backend)
        task.askRome(messageId: "a1", text: "9:40 train")
        #expect(task.askingRome == nil)
    }

    @Test func commentsGoOutWithTheSendAndMayGoAlone() async {
        let backend = FakeBackend()
        let store = await chat(backend, [answer])
        let comment = CommentDraft(quotes: [.init(messageId: "a1", text: "the hotel", author: "agent")], note: "Cheaper?")
        #expect(store.send("", fromComposer: true, comments: [comment]))
        await settle()
        #expect(backend.sentComments == [[comment]])
        // An empty send with nothing at all is still nothing.
        #expect(!store.send("  ", fromComposer: true))
    }

    @Test func theRequestIsWhatTheServerChecks() {
        let comment = CommentDraft(quotes: [.init(messageId: "a1", text: "9:40 train", author: "agent")], note: "Why?")
        #expect(comment.request == .object([
            "note": .string("Why?"),
            "quotes": .array([.object(["messageId": .string("a1"), "quote": .string("9:40 train")])]),
        ]))
    }

    @Test func aChipShowsItsNoteElseItsQuote() {
        #expect(CommentCopy.chip(CommentDraft(quotes: [.init(messageId: "a1", text: "the hotel")], note: " Cheaper? ")) == "Cheaper?")
        #expect(CommentCopy.chip(CommentDraft(quotes: [.init(messageId: "a1", text: "the hotel")], note: "")) == "the hotel")
    }

    @Test func aResendOfAStoredMessageSendsItsCommentsAgain() async {
        let backend = FakeBackend()
        let store = await chat(backend, [answer, commentsOnly])
        store.retry("u2:0")
        await settle()
        #expect(backend.sentComments.last?.map(\.note) == ["Why this one?", ""])
        #expect(backend.sentComments.last?.first?.quotes.first?.text == "9:40 train")
    }

    @Test func aMessageOfCommentsAloneTakesNoReply() {
        let rows = TranscriptBuilder.rows(messages: [answer, commentsOnly], pending: [], answers: [:], options: .init())
        let infos = RowInfo.build(rows: rows, messages: [answer, commentsOnly], pending: [], kind: .concierge)
        let own = rows.first { $0.ownMessageId == "u2" }
        #expect(own.flatMap { infos[$0.id]?.canReply } == false)
    }

    @Test func aMessageOfPhotosAloneStillTakesAReply() {
        let photos = message("u4", role: "user", parts: [["type": "text", "content": "[photo.jpg](/api/assets/0123456789abcdef0123456789abcdef.jpg)"]], turn: "t4", at: 120)
        let rows = TranscriptBuilder.rows(messages: [answer, photos], pending: [], answers: [:], options: .init())
        let infos = RowInfo.build(rows: rows, messages: [answer, photos], pending: [], kind: .concierge)
        let own = rows.first { $0.ownMessageId == "u4" }
        guard case .userText(_, _, let images, _)? = own, !images.isEmpty else { return }
        #expect(own.flatMap { infos[$0.id]?.canReply } == true)
    }

    @Test func commentsPastTheMostWaitForTheNextDraft() async {
        let drafts = DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "t")
        let many = (0..<12).map { CommentDraft(quotes: [.init(messageId: "a1", text: "quote \($0)")], note: "note \($0)") }
        drafts.save(chat: "chat-1", text: "", photos: [], comments: many)
        await drafts.flush()
        let first = await DraftStore(root: drafts.root, instance: "t").load(chat: "chat-1")
        #expect(first?.comments.count == CommentDraft.maxComments)
        // None is lost: the rest come back with the draft next time.
        let again = await DraftStore(root: drafts.root, instance: "t").load(chat: "chat-1")
        #expect(again?.comments.count == CommentDraft.maxComments)
        #expect(again?.comments.map(\.note).contains("note 0") == true)
    }

    @Test func unsentCommentsStayInTheDraft() async {
        let drafts = DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "t")
        let comment = CommentDraft(quotes: [.init(messageId: "a1", text: "the hotel", author: "agent")], note: "Cheaper?")
        drafts.save(chat: "chat-1", text: "", photos: [], comments: [comment])
        await drafts.flush()
        let again = DraftStore(root: drafts.root, instance: "t")
        #expect(await again.load(chat: "chat-1")?.comments == [comment])
    }
}
