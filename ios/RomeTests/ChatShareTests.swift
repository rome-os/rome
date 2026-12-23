import Foundation
import SwiftUI
import Testing
@testable import Rome

private func message(_ id: String, role: String = "assistant", _ text: String = "hi", turn: String?, at seconds: TimeInterval, session: String = "chat-1") -> ChatMessage {
    let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": text]]), encoding: .utf8)!
    return ChatMessage(id: id, sessionId: session, turnId: turn, role: role, content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + seconds)))
}

/// Two turns, each the guardian's message and the replies to it.
private let twoTurns = [
    message("u1", role: "user", "Plan the trip", turn: "t1", at: 0),
    message("a1", "Here is a plan", turn: "t1", at: 10),
    message("a2", "Shall I book it?", turn: "t1", at: 11),
    message("u2", role: "user", "Check the weather", turn: "t2", at: 60),
    message("a3", "Mild, bring a jacket", turn: "t2", at: 70),
]

/// Picking turns in share mode, and what the share sheet then offers.
@MainActor
@Suite struct ChatShareTests {
    private func chat(_ backend: FakeBackend, _ messages: [ChatMessage], session: String = "chat-1") async -> TranscriptStore {
        backend.stored = messages
        let store = TranscriptStore(sessionId: session, kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<50 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        return store
    }

    @Test func rowsGroupIntoTurnsByTheirMessages() {
        let rows = TranscriptBuilder.rows(messages: twoTurns, pending: [], answers: [:], options: .init())
        let turns = ShareTurns(messages: twoTurns, rows: rows)
        #expect(turns.order == ["t1", "t2"])
        // Every bubble belongs to its turn; the time line belongs to none.
        for row in rows {
            switch row {
            case .separator: #expect(turns.turnOfRow[row.id] == nil)
            default: #expect(turns.turnOfRow[row.id] != nil)
            }
        }
        #expect(turns.turnOfRow["a2:0"] == "t1" && turns.turnOfRow["a3:0"] == "t2")
        // The check circle sits on each turn's first row: the guardian's message.
        #expect(turns.leadRows == ["u1:0", "u2:0"])
    }

    @Test func rowsOfNoStoredTurnAreLeftOut() {
        let messages = [message("old", role: "user", "Before turns", turn: nil, at: 0)] + twoTurns
        let pending = [PendingSend(id: "p1", text: "Sending", createdAt: Date(timeIntervalSince1970: 1_800_000_200), state: .sending)]
        let rows = TranscriptBuilder.rows(messages: messages, pending: pending, answers: [:], options: .init())
        let turns = ShareTurns(messages: messages, rows: rows)
        #expect(turns.order == ["t1", "t2"])
        #expect(turns.turnOfRow["old:0"] == nil && turns.turnOfRow["p1"] == nil)
    }

    /// The circle takes no space from the row that starts a turn: beside the
    /// guardian's bubble, left of an Agent bubble that moves over, or on a
    /// card's corner.
    @Test func everyKindOfRowPlacesTheCircle() {
        let rows = TranscriptBuilder.rows(messages: twoTurns, pending: [], answers: [:], options: .init())
        #expect(rows.first { if case .userText = $0 { true } else { false } }.map(ShareCirclePlacement.of) == .gutter)
        #expect(rows.first { if case .agentText = $0 { true } else { false } }.map(ShareCirclePlacement.of) == .shift)
        #expect(ShareCirclePlacement.of(.taskCard(id: "m:0", chatId: "c", title: "T")) == .corner)
        #expect(ShareCirclePlacement.of(.error(id: "m:0", error: TurnError(text: "x"))) == .corner)
        #expect(ShareCirclePlacement.of(.tools(id: "tools-m", traceMessageId: "m", count: 2)) == .corner)
    }

    @Test func aRowIdNamesItsMessage() {
        #expect(ShareTurns.messageId(ofRow: "m1:2") == "m1")
        #expect(ShareTurns.messageId(ofRow: "tools-m1") == "m1")
        #expect(ShareTurns.messageId(ofRow: "replies-m1") == "m1")
        #expect(ShareTurns.messageId(ofRow: "sep-m1") == nil)
    }

    @Test func aMessagesShareOpensShareModeOnItsTurn() async {
        let store = await chat(FakeBackend(), twoTurns)
        let share = store.share
        #expect(!share.isSelecting)
        // Share on a reply picks the whole turn it answers.
        share.begin(fromRow: "a2:0")
        #expect(share.isSelecting && share.selection == ["t1"])
        share.toggle("t2")
        #expect(share.count == 2)
        share.toggle("t1")
        #expect(share.selection == ["t2"])
        share.toggle("t2")
        // Nothing picked still is share mode, with Create link off.
        #expect(share.isSelecting && share.count == 0)
        share.cancel()
        #expect(!share.isSelecting)
    }

    @Test func createSendsThePickedTurnsInOrderAndOffersTheLink() async {
        let backend = FakeBackend()
        let store = await chat(backend, twoTurns)
        let share = store.share
        share.begin(turn: "t2")
        share.toggle("t1")
        await share.create()
        #expect(backend.shareRequests.count == 1)
        #expect(backend.shareRequests.first?.sessionId == "chat-1")
        #expect(backend.shareRequests.first?.turnIds == ["t1", "t2"])
        // The share sheet gets the link on the instance, titled; share mode ends.
        #expect(share.outgoing?.url.absoluteString == "https://test/share/tok1")
        #expect(share.outgoing?.title == "Trip")
        #expect(!share.isSelecting && !share.creating && share.error == nil)
    }

    @Test func theMainChatSharesByItsServerID() async {
        let backend = FakeBackend()
        let messages = twoTurns.map { m -> ChatMessage in var m = m; m.sessionId = "server-main"; return m }
        let store = await chat(backend, messages, session: conciergeChatID)
        store.share.begin(turn: "t2")
        await store.share.create()
        #expect(backend.shareRequests.first?.sessionId == "server-main")
    }

    @Test func absoluteLinksStayAsTheyAre() {
        let origin = URL(string: "https://me.romeos.cc")
        #expect(ChatShareFlow.absoluteURL("/share/x", origin: origin)?.absoluteString == "https://me.romeos.cc/share/x")
        #expect(ChatShareFlow.absoluteURL("https://other.example/share/x", origin: origin)?.absoluteString == "https://other.example/share/x")
        #expect(ChatShareFlow.absoluteURL("/share/x", origin: nil) == nil)
    }

    /// Cancel once the link is being made: the link is revoked, unseen.
    @Test func cancelAfterTheLinkIsMadeRevokesIt() async {
        let backend = FakeBackend()
        let store = await chat(backend, twoTurns)
        let share = store.share
        backend.duringShare = { share.cancel() }
        share.begin(turn: "t1")
        await share.create()
        #expect(backend.shareRequests.count == 1)
        #expect(backend.revoked == ["s1"])
        #expect(share.outgoing == nil && !share.isSelecting && share.error == nil)
    }

    /// Picks changed while the link was made: that link is revoked, and share
    /// mode stays with the new picks.
    @Test func picksChangedDuringCreateRevokeTheLink() async {
        let backend = FakeBackend()
        let store = await chat(backend, twoTurns)
        let share = store.share
        backend.duringShare = { share.toggle("t2") }
        share.begin(turn: "t1")
        await share.create()
        #expect(backend.revoked == ["s1"])
        #expect(share.outgoing == nil && share.selection == ["t1", "t2"])
    }

    /// Share mode leaves a quoted reply, and what its draft is for, as it was.
    @Test func shareModeKeepsAQuotedReply() async throws {
        let store = await chat(FakeBackend(), twoTurns)
        store.reply(to: "a3")
        let quote = try #require(store.quote)
        #expect(store.composerReply == quote)
        store.share.begin(fromRow: "a1:0")
        #expect(store.quote == quote)
        store.share.cancel()
        #expect(store.quote == quote && store.composerReply == quote)
    }

    /// Every instance the app opens has share links: a share asks nothing
    /// of the instance's release first.
    @Test func aShareReadsNoRelease() async {
        let backend = FakeBackend()
        let store = await chat(backend, twoTurns)
        let reads = backend.buildInfoReads
        store.share.begin(turn: "t1")
        await store.share.create()
        #expect(backend.shareRequests.count == 1)
        #expect(backend.buildInfoReads == reads)
        #expect(store.share.error == nil)
    }

    /// The share sheet covers the chat: replies behind it are not marked read.
    @Test func theShareSheetCoversTheChat() async {
        let workspace = Workspace(backend: FakeBackend(), instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-share-cover-\(UUID().uuidString)/Drafts"), instance: "t"))
        defer { workspace.stop() }
        #expect(!workspace.sharingCoversChat)
        let topic = workspace.topicStore("topic-1")
        topic.share.outgoing = ShareOutgoing(url: URL(string: "https://test/share/x")!)
        #expect(workspace.sharingCoversChat)
        #expect(MainShell.visibleChat(section: .topic("topic-1"), path: [], covered: workspace.sharingCoversChat) == nil)
    }

    /// A linked file open over a chat covers it too: replies arriving behind
    /// Quick Look are not marked read, and its pushes show.
    @Test func aLinkedFileCoversTheChat() {
        let workspace = Workspace(backend: FakeBackend(), instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-file-cover-\(UUID().uuidString)/Drafts"), instance: "t"))
        defer { workspace.stop() }
        #expect(MainShell.visibleChat(section: .chat, path: [], covered: workspace.sheetCoversChat) == conciergeChatID)
        workspace.linkedFileShown = true
        #expect(MainShell.visibleChat(section: .chat, path: [], covered: workspace.sheetCoversChat) == nil)
        #expect(MainShell.visibleChat(pushed: [.taskChat(chatId: "t1", title: "T")], covered: workspace.sheetCoversChat) == nil)
        workspace.linkedFileShown = false
        #expect(MainShell.visibleChat(section: .topic("c1"), path: [], covered: workspace.sheetCoversChat) == "c1")
    }

    /// A refused share is an error, never a text share in its place.
    @Test func aRefusedShareIsAnError() async {
        let backend = FakeBackend()
        backend.shareAnswer = .failure(.notFound)
        let store = await chat(backend, twoTurns)
        store.share.begin(turn: "t1")
        await store.share.create()
        #expect(store.share.outgoing == nil)
        #expect(store.share.isSelecting && store.share.error != nil)
    }

    @Test func aFailedCreateStaysInShareModeWithALine() async {
        let backend = FakeBackend()
        backend.shareAnswer = .failure(.network)
        let store = await chat(backend, twoTurns)
        let share = store.share
        share.begin(turn: "t1")
        await share.create()
        #expect(share.outgoing == nil)
        #expect(share.isSelecting && share.selection == ["t1"])
        #expect(share.error != nil)
    }

    private static let threeFiles = [
        ChatShareFile(id: "f1", name: "plan.md", size: 10),
        ChatShareFile(id: "f2", name: "budget.csv", size: 20),
        ChatShareFile(id: "f3", name: "notes.md", reason: "memory"),
    ]

    @Test func theLinkCarriesEveryFileThatCanGoButTheOnesTakenOff() async {
        let backend = FakeBackend()
        backend.shareFilesAnswer = .success(Self.threeFiles)
        let store = await chat(backend, twoTurns)
        let share = store.share
        share.begin(turn: "t1")
        #expect(share.listingFiles)
        for _ in 0..<50 where share.listingFiles { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(share.includedFiles.map(\.id) == ["f1", "f2"] && share.refusedFiles == 1)
        share.toggle(Self.threeFiles[1])
        share.toggle(Self.threeFiles[2])
        #expect(share.includedFiles.map(\.id) == ["f1"])
        // Another turn picked lists again, and keeps what was taken off.
        share.toggle("t2")
        await share.create()
        #expect(backend.shareFilesListed == [["t1"], ["t1", "t2"]])
        #expect(backend.shareRequests.first?.files == ["f1"])
    }

    @Test func filesOfOneNameAreToldApartByFolderOrPlace() {
        let files = [
            ChatShareFile(id: "f1", name: "a.pdf", link: "/projects/kitchen/plans/a.pdf", size: 10),
            ChatShareFile(id: "f2", name: "a.pdf", link: "/api/assets/0.pdf", size: 10),
            ChatShareFile(id: "f3", name: "a.pdf", size: 10),
            ChatShareFile(id: "f4", name: "b.pdf", link: "/projects/kitchen/b.pdf", size: 10),
        ]
        #expect(files.map(files.sameNameHint) == [
            "kitchen/plans", String(localized: "No. \(2)"), String(localized: "No. \(3)"), nil,
        ])
    }

    @Test func anInstanceWithoutFilesStillShares() async {
        let backend = FakeBackend()
        let store = await chat(backend, twoTurns)
        store.share.begin(turn: "t1")
        await store.share.create()
        #expect(!store.share.filesFailed && store.share.outgoing != nil)
        #expect(backend.shareRequests.first?.files == [])
    }

    @Test func aFileThatChangedStaysInShareModeAndListsAgain() async {
        let backend = FakeBackend()
        backend.shareFilesAnswer = .success(Self.threeFiles)
        backend.shareAnswer = .failure(.server(status: 422, message: nil))
        let store = await chat(backend, twoTurns)
        store.share.begin(turn: "t1")
        await store.share.create()
        #expect(store.share.outgoing == nil && store.share.isSelecting && store.share.error != nil)
        for _ in 0..<50 where store.share.listingFiles { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(backend.shareFilesListed.count == 2)
    }

    @Test func filesHoldStillWhileTheLinkIsMade() async {
        let backend = FakeBackend()
        backend.shareFilesAnswer = .success(Self.threeFiles)
        let store = await chat(backend, twoTurns)
        let share = store.share
        backend.duringShare = { @MainActor in
            share.toggle(Self.threeFiles[0])
            #expect(share.isIncluded(Self.threeFiles[0]))
        }
        share.begin(turn: "t1")
        await share.create()
        #expect(backend.shareRequests.first?.files == ["f1", "f2"])
        #expect(share.outgoing != nil)
    }

    @Test func aFailedFileListSaysSoAndCancelClearsIt() async {
        let backend = FakeBackend()
        backend.shareFilesAnswer = .failure(.network)
        let store = await chat(backend, twoTurns)
        store.share.begin(turn: "t1")
        for _ in 0..<50 where store.share.listingFiles { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.share.filesFailed)
        store.share.cancel()
        #expect(!store.share.filesFailed && store.share.files.isEmpty)
    }

    /// Settings lists every link at once, whatever chat it came from, even
    /// before the instance has named the main chat.
    @Test func settingsListsEveryLink() async {
        let backend = FakeBackend()
        backend.shareLinks = [
            ChatShareLink(id: "a", url: "/share/a", title: "Trip", createdAt: "2026-11-01T10:00:00Z", chatId: "topic-1", chatName: "Kyoto"),
            ChatShareLink(id: "b", url: "/share/b", title: "Week", createdAt: "2026-11-02T10:00:00Z", chatId: "concierge", chatName: "Chat"),
        ]
        let workspace = Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-share-settings-\(UUID().uuidString)/Drafts"), instance: "t"))
        defer { workspace.stop() }
        await workspace.sharedLinks.load()
        #expect(backend.sharesListed == 1)
        #expect(workspace.sharedLinks.links?.map(\.id) == ["b", "a"])
        #expect(workspace.sharedLinks.links?.map(\.chatName) == ["Chat", "Kyoto"])
        // Nothing of it covers a chat.
        #expect(!workspace.sharingCoversChat)
    }

    @Test func aFailedLoadSaysSoUntilALoadWorks() async {
        let backend = FakeBackend()
        backend.sharesError = .network
        let links = SharedLinksStore(backend: backend)
        await links.load()
        #expect(links.failed && links.links == nil)
        backend.sharesError = nil
        await links.load()
        #expect(!links.failed && links.links?.isEmpty == true)
    }

    @Test func revokeRemovesTheLink() async {
        let backend = FakeBackend()
        backend.shareLinks = [
            ChatShareLink(id: "old", url: "/share/old", title: "Old", createdAt: "2026-11-01T10:00:00Z"),
            ChatShareLink(id: "new", url: "/share/new", title: "New", createdAt: "2026-11-09T10:00:00Z"),
        ]
        let links = SharedLinksStore(backend: backend)
        await links.load()
        // Newest first.
        #expect(links.links?.map(\.id) == ["new", "old"])
        await links.revoke(links.links![0])
        #expect(backend.revoked == ["new"])
        #expect(links.links?.map(\.id) == ["old"])
    }

    /// A refused revoke puts that link back into the list as it is by then,
    /// not the list from before: a link made meanwhile stays.
    @Test func aRefusedRevokePutsOnlyThatLinkBack() async {
        let backend = FakeBackend()
        let a = ChatShareLink(id: "a", url: "/share/a", createdAt: "2026-11-01T10:00:00Z")
        let b = ChatShareLink(id: "b", url: "/share/b", createdAt: "2026-11-05T10:00:00Z")
        let c = ChatShareLink(id: "c", url: "/share/c", createdAt: "2026-11-09T10:00:00Z")
        backend.shareLinks = [a, b]
        backend.revokeError = .network
        let links = SharedLinksStore(backend: backend)
        await links.load()
        backend.duringRevoke = {
            backend.shareLinks = [c, b]
            await links.load()
        }
        await links.revoke(a)
        #expect(links.links?.map(\.id) == ["c", "b", "a"])
        #expect(links.revokeFailed)
    }

    /// A link the instance no longer knows was revoked already.
    @Test func revokingAGoneLinkRemovesItQuietly() async {
        let backend = FakeBackend()
        backend.shareLinks = [ChatShareLink(id: "a", url: "/share/a")]
        backend.revokeError = .notFound
        let links = SharedLinksStore(backend: backend)
        await links.load()
        await links.revoke(links.links![0])
        #expect(links.links?.isEmpty == true)
        #expect(!links.revokeFailed)
    }

    @Test func aShareLinkDecodesWithOrWithoutItsDate() throws {
        let listed = try JSONDecoder().decode([ChatShareLink].self, from: Data(#"[{"id":"a","title":"T","url":"/share/a","createdAt":"2026-11-09T10:00:00.000Z","chatId":"topic-1","chatName":"Kyoto"}]"#.utf8))
        #expect(listed.first?.date != nil)
        #expect(listed.first?.chatId == "topic-1" && listed.first?.chatName == "Kyoto")
        let created = try JSONDecoder().decode(ChatShareLink.self, from: Data(#"{"id":"b","url":"/share/b","title":"T"}"#.utf8))
        #expect(created.date == nil && created.url == "/share/b")
    }
}

/// Where each row lies on screen, as the hosted transcript reports it.
@MainActor
private final class RowFrames {
    var frames: [String: CGRect] = [:]
}

/// A chat on a phone-sized screen with share mode's pieces: the rows and
/// a composer-sized bar under them.
private struct ShareModeHost: View {
    let store: TranscriptStore
    let log: RowFrames

    var body: some View {
        TranscriptList(store: store) { row, previous in
            bubble(row)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { log.frames[row.id] = $0 }
                .shareSelectable(row, share: store.share, top: TranscriptSpacing.top(row, after: previous))
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Color.gray.frame(height: 52)
                .shareModeComposer(store.share)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
        }
    }

    @ViewBuilder
    private func bubble(_ row: TranscriptRow) -> some View {
        switch row {
        case .userText(_, let text, _, let pending): UserBubble(text: text, pending: pending)
        case .agentText(_, let text, _, let forwarded, let position): AgentBubble(text: text, forwardedFrom: forwarded, position: position)
        case .separator(_, let date): TimeSeparator(date: date)
        default: EmptyView()
        }
    }
}

/// Entering and leaving share mode leaves every row where it was, the
/// tapped turn included: no row changes width or height, so text wraps
/// the same, and the space under the transcript stays the same.
@MainActor
@Suite struct ShareModeLayoutTests {
    /// Shows a chat of long turns on a phone-sized screen, and hands `check`
    /// its rows' frames and the screen.
    private func onPhone(files: [ChatShareFile]? = nil, _ check: @MainActor (TranscriptStore, RowFrames, CGRect) async throws -> Void) async throws {
        // Long lines, so a narrower row would wrap differently and grow.
        let line = "Sure — here is the plan for the whole week, with the times, the places and who to call first."
        var messages: [ChatMessage] = []
        for index in 0..<24 {
            let at = TimeInterval(index * 30)
            messages.append(message("u\(index)", role: "user", "\(index). \(line)", turn: "t\(index)", at: at))
            messages.append(message("a\(index)", "\(line) \(line)", turn: "t\(index)", at: at + 5))
        }
        let backend = FakeBackend()
        backend.stored = messages
        if let files { backend.shareFilesAnswer = .success(files) }
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<50 where !store.loaded { try await Task.sleep(for: .milliseconds(10)) }

        let log = RowFrames()
        let host = UIHostingController(rootView: ShareModeHost(store: store, log: log))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = host
        window.isHidden = false
        defer {
            window.isHidden = true
            window.rootViewController = nil
            window.windowScene = nil
            store.stop()
        }
        try await Task.sleep(for: .milliseconds(800))

        try await check(store, log, window.bounds)
    }

    @Test func rowsHoldStillAsShareModeComesAndGoes() async throws {
        try await onPhone { store, log, screen in
            @MainActor func onScreen() -> [String: CGRect] { log.frames.filter { $0.value.intersects(screen) } }
            let before = onScreen()
            // A turn in the middle of the screen, entered from its reply's Share.
            let middle = try #require(before.filter { $0.key.hasPrefix("a") }.min { abs($0.value.midY - screen.midY) < abs($1.value.midY - screen.midY) })
            #expect(before.count > 4)

            store.share.begin(fromRow: middle.key)
            #expect(store.share.isSelecting)
            try await Task.sleep(for: .milliseconds(600))
            let selecting = log.frames
            for (id, frame) in before {
                let now = try #require(selecting[id])
                #expect(abs(now.minY - frame.minY) < 0.5, "\(id) moved from \(frame.minY) to \(now.minY)")
                #expect(abs(now.height - frame.height) < 0.5, "\(id) changed height from \(frame.height) to \(now.height)")
                // The same width, so the same line breaks.
                #expect(abs(now.width - frame.width) < 0.5, "\(id) changed width from \(frame.width) to \(now.width)")
            }

            store.share.cancel()
            try await Task.sleep(for: .milliseconds(600))
            for (id, frame) in before {
                let now = try #require(log.frames[id])
                #expect(abs(now.minY - frame.minY) < 0.5 && abs(now.height - frame.height) < 0.5 && abs(now.width - frame.width) < 0.5, "\(id) did not come back")
            }
        }
    }

    /// The files row makes the bar taller; the chat's last row still scrolls clear of it.
    @Test func theLastRowClearsTheFilesRow() async throws {
        try await onPhone(files: [ChatShareFile(id: "f1", name: "plan.md", size: 10)]) { store, log, _ in
            @MainActor func lastRow() -> CGRect? { log.frames.first { $0.key.hasPrefix("a23") }?.value }
            let before = try #require(lastRow())
            store.share.begin(turn: "t23")
            // A busy machine lays the bar out late.
            for _ in 0..<100 where before.maxY - (lastRow()?.maxY ?? before.maxY) <= 55 {
                try await Task.sleep(for: .milliseconds(100))
            }
            let after = try #require(lastRow())
            // The button (54), the space (8) and a row of two lines (over 50) against a 52 pt composer.
            #expect(before.maxY - after.maxY > 55, "moved \(before.maxY - after.maxY)")
        }
    }
}

/// Records each request with its body, and answers a created share.
final class ShareRequestRecorder: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var recorded: [(URLRequest, Data)] = []
    static var requests: [(URLRequest, Data)] { lock.withLock { recorded } }
    static func reset() { lock.withLock { recorded = [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                body.append(buffer, count: read)
            }
            stream.close()
        }
        Self.lock.withLock { Self.recorded.append((request, body)) }
        let response = HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"id":"s1","url":"/share/tok1","title":"Plan the trip"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// What a share request tells the instance.
@MainActor
@Suite(.serialized) struct ShareRequestTests {
    private func backend() -> LiveBackend {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ShareRequestRecorder.self]
        return LiveBackend(client: APIClient(origin: URL(string: "http://127.0.0.1:4141")!, token: { "t" }, configuration: configuration))
    }

    private func lastBody() throws -> [String: Any] {
        let (request, body) = try #require(ShareRequestRecorder.requests.last)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/chat/sessions/chat-1/share")
        return try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    @Test func aShareSendsTheTurnsAndTheAgentsNameButNoTitle() async throws {
        ShareRequestRecorder.reset()
        let link = try await backend().shareChat(sessionId: "chat-1", turnIds: ["t1", "t2"], files: ["f1"], agentName: "Milo")
        #expect(link.url == "/share/tok1")
        let body = try lastBody()
        #expect(body["turnIds"] as? [String] == ["t1", "t2"])
        #expect(body["agentName"] as? String == "Milo")
        #expect(body["files"] as? [String] == ["f1"])
        // The instance names the share after the first turn.
        #expect(body["title"] == nil)
        // Turns only: never a chat's saved tiles, such as a project's files.
        #expect((body["layout"] as? [Any])?.isEmpty == true)
    }

    @Test func anUnknownAgentNameIsLeftOut() async throws {
        ShareRequestRecorder.reset()
        _ = try await backend().shareChat(sessionId: "chat-1", turnIds: ["t1"], files: [], agentName: nil)
        let body = try lastBody()
        #expect(body.keys.sorted() == ["layout", "turnIds"])
    }

    @Test func createLinkPassesTheAgentsName() async {
        let fake = FakeBackend()
        fake.stored = twoTurns
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: fake)
        store.start()
        for _ in 0..<50 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        store.share.begin(turn: "t1")
        await store.share.create(agentName: "Milo")
        #expect(fake.shareRequests.first?.agentName == "Milo")
        store.stop()
    }
}
