import Foundation
import Testing
@testable import Rome

private let outputsJSON = #"""
{"outputs":[
 {"id":"o1","kind":"written","name":"kyoto-trip_plan.md","path":"/data/projects/p/kyoto-trip_plan.md","link":"/projects/p/kyoto-trip_plan.md","links":["/projects/p/kyoto-trip_plan.md"],"mimeType":"text/markdown","at":"2026-11-17T09:00:00.000Z","turnId":"t1","messageId":null,"missing":false,"from":null,"contentUrl":"/api/chat/sessions/c1/outputs/o1/content"},
 {"id":"o2","kind":"shown","name":"hotel.jpg","path":"/api/assets/abc.jpg","link":"/api/assets/abc.jpg","mimeType":"image/jpeg","at":"2026-11-16T09:00:00.000Z","turnId":null,"messageId":"m1","missing":false,"from":{"chatId":"task-1","name":"Book a hotel"},"contentUrl":"/api/chat/sessions/c1/outputs/o2/content"},
 {"id":"o3","kind":"written","name":"gone.py","path":"/x/gone.py","link":null,"mimeType":null,"at":"2026-11-15T09:00:00.000Z","turnId":null,"messageId":null,"missing":true,"from":null,"contentUrl":null},
 {"id":"broken"}
],"indexing":true}
"""#

/// The Agent page's Outputs tab (docs/domains/chats.md#outputs).
@MainActor
@Suite struct ChatOutputsTests {
    private func decoded() throws -> ChatOutputsResponse {
        try JSONDecoder().decode(ChatOutputsResponse.self, from: Data(outputsJSON.utf8))
    }

    @Test func theListDecodesAndDropsARowItCannotRead() throws {
        let response = try decoded()
        #expect(response.outputs.map(\.id) == ["o1", "o2", "o3"])
        #expect(response.indexing)
        #expect(response.outputs[1].from == ChatOutput.Source(chatId: "task-1", name: "Book a hotel"))
        #expect(response.outputs[2].contentUrl == nil)
    }

    @Test func aServerWithoutIndexingReadsAsDone() throws {
        let response = try JSONDecoder().decode(ChatOutputsResponse.self, from: Data(#"{"outputs":[]}"#.utf8))
        #expect(!response.indexing)
    }

    @Test func aRowNamesTheFileAsTheWebDoes() throws {
        let outputs = try decoded().outputs
        #expect(outputs[0].title == "Kyoto trip plan.md")
        #expect(outputs[1].title == "Hotel.jpg")
        #expect(ChatOutput.title(of: "sunset.mp4") == "Sunset.mp4")
        #expect(ChatOutput.title(of: "Rome 发布摘要.md") == "Rome 发布摘要.md")
        #expect(ChatOutput.title(of: "README") == "README")
        #expect(ChatOutput.title(of: ".env") == ".env")
        #expect(outputs[0].type == .document)
        #expect(outputs[1].type == .picture)
        #expect(outputs[2].type == .code)
        #expect(ChatOutputType(name: "prices.csv", kind: .text) == .spreadsheet)
        #expect(ChatOutputType(name: "index.html", kind: .text) == .page)
        #expect(ChatOutputType(name: "archive.zip", kind: .binary) == .file)
        #expect(ChatOutputType(name: "voice-note.wav", kind: .audio) == .audio)
        #expect(ChatOutputType(name: "clip.mp4", kind: .video) == .video)
        #expect(ChatOutputType(name: "slides.pptx", kind: .binary) == .document)
        #expect(ChatOutputType(name: "fix.diff", kind: .text) == .code)
        #expect(ChatOutputType(name: "build.cjs", kind: .text) == .code)
    }

    /// All, Files and Media, as the web filters: only past ten outputs, and
    /// Media holds pictures, videos and audio.
    @Test func theFiltersSplitFilesFromMedia() throws {
        let three = try decoded().outputs
        #expect(OutputsFilter.of(three[0]) == .files)
        #expect(OutputsFilter.of(three[1]) == .media)
        #expect(OutputsFilter.of(three[2]) == .files)
        // Ten or fewer: the whole list, whatever is picked.
        #expect(OutputsFilter.media.apply(to: three).count == 3)
        let many = Array(repeating: three, count: 4).flatMap { $0 }
        #expect(many.count == 12)
        #expect(OutputsFilter.all.apply(to: many).count == 12)
        #expect(OutputsFilter.media.apply(to: many).map(\.name) == Array(repeating: "hotel.jpg", count: 4))
        #expect(OutputsFilter.files.apply(to: many).count == 8)
        #expect(OutputsFilter.allCases.map(\.label) == ["All", "Files", "Media"])
        #expect(OutputsFilter.media.emptyText == "No pictures, videos or audio yet.")
    }

    @Test func aRowSaysWhereTheFileCameFrom() throws {
        let outputs = try decoded().outputs
        #expect(outputs[0].sourceLine == String(localized: "Written"))
        #expect(outputs[1].sourceLine == String(localized: "from \("Book a hotel")"))
        #expect(outputs[2].sourceLine == String(localized: "Moved or deleted"))
    }

    @Test func anOutputOpensAsAChatLinkToItDoes() {
        func output(_ name: String, _ mime: String?, kind: String? = nil) -> ChatOutput {
            ChatOutput(id: name, kind: "written", name: name, link: nil, mimeType: mime, fileKind: kind, at: "", missing: false, from: nil, contentUrl: "/api/chat/sessions/c1/outputs/\(name)/content")
        }
        #expect(output("page.html", "text/html", kind: "text").linkedFile?.opening == .share)
        #expect(output("logo.svg", "image/svg+xml", kind: "image").linkedFile?.opening == .share)
        #expect(!output("logo.svg", "image/svg+xml").isPicture)
        #expect(output("report.pdf", "application/pdf", kind: "pdf").linkedFile?.opening == .preview)
        #expect(output("photo.png", "image/png").isPicture)
        #expect(output("clip.mp4", "video/mp4", kind: "video").linkedFile?.opening == .media)
        #expect(output("song.mp3", "audio/mpeg").linkedFile?.opening == .media)
        // The server's kind wins over a MIME type that says nothing.
        #expect(output("clip", nil, kind: "video").type == .video)
        #expect(output("clip.mp4", "video/mp4").linkedFile?.apiPath == "/chat/sessions/c1/outputs/clip.mp4/content")
        var gone = output("gone.mp4", "video/mp4")
        gone.missing = true
        #expect(gone.linkedFile == nil)
    }

    /// A picture opens among the pictures the list shows, in its order, at
    /// the one tapped; a file that is not a picture the viewer shows (a
    /// document, an SVG, one that went) is no page.
    @Test func aPictureOpensAmongTheListsPictures() {
        func output(_ id: String, _ name: String, _ mime: String, missing: Bool = false) -> ChatOutput {
            ChatOutput(id: id, kind: "shown", name: name, link: nil, mimeType: mime, at: "", missing: missing, from: nil, contentUrl: missing ? nil : "/api/chat/sessions/c1/outputs/\(id)/content")
        }
        let rows = [
            output("a", "plan.md", "text/markdown"),
            output("b", "hotel.jpg", "image/jpeg"),
            output("c", "logo.svg", "image/svg+xml"),
            output("d", "gone.png", "image/png", missing: true),
            output("e", "map.png", "image/png"),
            output("f", "kitchen.webp", "image/webp"),
        ]
        let gallery = OutputsGallery(opening: rows[4], in: rows)
        #expect(gallery?.start == 1)
        #expect(gallery?.images.map(\.fileName) == ["hotel.jpg", "map.png", "kitchen.webp"])
        // Each page has an id of its own.
        #expect(Set(gallery?.images.map(\.id) ?? []).count == 3)
        #expect(gallery?.images[0].instanceSource == .instance(path: "/chat/sessions/c1/outputs/b/content", query: nil))
        #expect(OutputsGallery(opening: rows[0], in: rows) == nil)
        #expect(OutputsGallery(opening: rows[2], in: rows) == nil)
        #expect(OutputsGallery(opening: rows[3], in: rows) == nil)
        // A picture alone is a gallery of one.
        #expect(OutputsGallery(opening: rows[1], in: [rows[1]])?.images.count == 1)
    }

    /// The viewer shows a smaller copy of a large picture only where the
    /// instance makes one: its asset routes, not an output's own content.
    @Test func onlyAnAssetRouteMakesTheViewerACopy() {
        #expect(ViewerFiles.makesCopies(of: .asset(path: "projects/demo/hotel.jpg")))
        #expect(ViewerFiles.makesCopies(of: .instance(path: "/assets/abc.jpg", query: nil)))
        #expect(ViewerFiles.makesCopies(of: .instance(path: "/projects/asset", query: "path=projects%2Fa.jpg")))
        #expect(!ViewerFiles.makesCopies(of: .instance(path: "/chat/sessions/c1/outputs/o2/content", query: nil)))
        #expect(!ViewerFiles.makesCopies(of: .external(URL(string: "https://example.com/a.jpg")!)))
    }

    @Test func aChatLinkOpensByItsName() {
        #expect(LinkedFile(apiPath: "/assets/a.mp4", query: nil, name: "a.mp4").opening == .media)
        #expect(LinkedFile(apiPath: "/assets/a.m4a", query: nil, name: "a.m4a").opening == .media)
        #expect(LinkedFile(apiPath: "/assets/a.png", query: nil, name: "a.png").opening == .picture)
        #expect(LinkedFile(apiPath: "/assets/a.docx", query: nil, name: "a.docx").opening == .preview)
        #expect(LinkedFile(apiPath: "/assets/a.html", query: nil, name: "a.html").opening == .share)
        #expect(LinkedFile(apiPath: "/projects/download", query: "path=projects/a.mp4", name: "a.mp4").readPath == "/projects/asset")
        #expect(LinkedFile(apiPath: "/assets/a.mp4", query: nil, name: "a.mp4").readPath == "/assets/a.mp4")
        #expect(FileKind(name: "a.docx") == .docx)
        #expect(FileKind(name: "Makefile") == .text)
    }

    @Test func todayIsTheDeviceCalendarsDay() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = try #require(RomeDate.parse("2026-11-17T20:00:00.000Z"))
        let outputs = try decoded().outputs
        #expect(AgentOutputsView.isToday(outputs[0], now: now, calendar: calendar))
        #expect(!AgentOutputsView.isToday(outputs[1], now: now, calendar: calendar))
    }

    @Test func theStoreReadsTheChatsOutputs() async {
        let store = ChatOutputsStore(chatId: conciergeChatID, backend: DemoBackend())
        await store.load()
        #expect(store.loaded)
        #expect(!store.outputs.isEmpty)
        #expect(store.outputs.contains { $0.from != nil })
    }

    @Test func theThumbnailURLDecodes() throws {
        let json = #"{"outputs":[{"id":"o1","kind":"shown","name":"a.png","link":"/api/assets/a.png","mimeType":"image/png","at":"2026-12-05T09:00:00.000Z","missing":false,"from":null,"contentUrl":"/api/chat/sessions/c1/outputs/o1/content","thumbnailUrl":"/api/chat/sessions/c1/outputs/o1/thumbnail"}],"pushesChanges":true}"#
        let response = try JSONDecoder().decode(ChatOutputsResponse.self, from: Data(json.utf8))
        #expect(response.outputs[0].thumbnailUrl == "/api/chat/sessions/c1/outputs/o1/thumbnail")
    }

    @Test func outputsChangedIsALiveEvent() {
        guard case .outputsChanged(let chat) = LiveEventsSocket.decode(name: "outputs_changed", data: .object(["chatId": .string("c1")])) else {
            Issue.record("not decoded")
            return
        }
        #expect(chat == "c1")
    }

    /// The thumbnail widths are the instance's, as the server lists them.
    @Test func theThumbnailWidthsMatchTheServers() throws {
        let source = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "packages/api-types/src/image-thumbnails.ts")
        let text = try String(contentsOf: source, encoding: .utf8)
        let match = try #require(text.firstMatch(of: /IMAGE_THUMBNAIL_WIDTHS = \[([0-9, ]+)\]/))
        let theirs = match.1.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        #expect(ImageThumbnailWidths.all == theirs)
        #expect(theirs.contains(ImageThumbnailWidths.row))
    }

    /// A picture loads the instance's small thumbnail; only a shown copy,
    /// which never changes at its link, is kept on disk. Anything else loads
    /// nothing.
    @Test func aRowAsksForTheSmallThumbnail() throws {
        var output = try decoded().outputs[1]
        output.thumbnailUrl = "/api/chat/sessions/c1/outputs/o2/thumbnail"
        let request = try #require(output.thumbnailRequest(origin: nil))
        #expect(request.source == .instance(path: "/chat/sessions/c1/outputs/o2/thumbnail", query: "w=160"))
        #expect(request.onDisk)
        #expect(request.key.contains(output.id) && request.key.contains(output.at))
        // A written file can be rewritten in place: memory only.
        var written = output
        written.link = "/projects/demo/hotel.jpg"
        let first = try #require(written.thumbnailRequest(origin: nil))
        #expect(!first.onDisk)
        // Written again at the same link: a new record, a new key.
        var again = written
        again.at = "2026-11-18T09:00:00.000Z"
        #expect(again.thumbnailRequest(origin: nil)?.key != first.key)
        // The instance gave no thumbnail: it cannot shrink the picture, so the
        // row shows the icon, never the whole file.
        written.thumbnailUrl = nil
        #expect(written.thumbnailRequest(origin: nil) == nil)
        var gone = output
        gone.missing = true
        #expect(gone.thumbnailRequest(origin: nil) == nil)
        #expect(try decoded().outputs[0].thumbnailRequest(origin: nil) == nil)
    }

    /// Rows come one per line, so a lazy list makes only those on screen;
    /// each knows its place in its group's card.
    @Test func theListIsOneLinePerRow() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let outputs = try decoded().outputs
        let now = try #require(outputs[0].date)
        let lines = AgentOutputsView.lines(outputs, filtered: false, indexing: true, now: now)
        let ids = lines.map(\.id)
        #expect(ids == ["indexing", "heading-today", "o1", "heading-earlier", "o2", "o3"])
        let places = lines.compactMap { line -> GroupPlace? in
            if case .row(_, let place) = line { return place }
            return nil
        }
        #expect(places == [GroupPlace(index: 0, count: 1), GroupPlace(index: 0, count: 2), GroupPlace(index: 1, count: 2)])
        #expect(places[0].first && places[0].last)
        #expect(AgentOutputsView.lines([], filtered: true, indexing: false, now: now).map(\.id) == ["filters", "filter-empty"])
    }

    /// The list is never read on a timer, even while earlier files are still
    /// being found: only on the instance's word, and for this chat only.
    @Test func theStoreReadsAgainWhenTheInstanceSaysSo() async throws {
        let backend = FakeBackend()
        backend.outputReplies = [ChatOutputsResponse(outputs: [], indexing: true)]
        let store = ChatOutputsStore(chatId: "c1", backend: backend)
        let open = Task { await store.open() }
        try await waitFor { backend.outputReads == 1 }
        try await Task.sleep(for: .milliseconds(80))
        #expect(backend.outputReads == 1)
        backend.bus.emit(LiveTopic.chat("c1"), .outputsChanged(chatId: "c1"))
        try await waitFor { backend.outputReads == 2 }
        backend.bus.emit(LiveTopic.chat("c2"), .outputsChanged(chatId: "c2"))
        backend.bus.emit(LiveTopic.chat("c1"), .reconnected)
        try await waitFor { backend.outputReads == 3 }
        // The server first holding the topic: a change before it never came.
        backend.bus.emit(LiveTopic.chat("c1"), .subscribed)
        try await waitFor { backend.outputReads == 4 }
        open.cancel()
        await open.value
        backend.bus.emit(LiveTopic.chat("c1"), .outputsChanged(chatId: "c1"))
        try await Task.sleep(for: .milliseconds(50))
        #expect(backend.outputReads == 4)
    }

    private func waitFor(_ condition: @MainActor () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("timed out")
    }

    @Test func aBlankTopicChatHasNoOutputsList() {
        let drafts = DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-outputs-\(UUID().uuidString)/Drafts"), instance: "t")
        let workspace = Workspace(backend: FakeBackend(), instanceName: "T", host: "t", accountLabel: "t", drafts: drafts)
        #expect(workspace.outputs(forChat: "") == nil)
    }

    // MARK: Share links (docs/domains/chats.md#share-link)

    @Test func anOutputsShareLinkDecodes() throws {
        let json = #"{"outputs":[{"id":"o1","kind":"written","name":"a.md","at":"2026-12-05T09:00:00.000Z","missing":false,"contentUrl":"/api/chat/sessions/c1/outputs/o1/content","shareable":true,"share":{"id":"tok","url":"/share/tok","stale":true}},{"id":"o2","kind":"written","name":"b.md","at":"2026-12-05T09:00:00.000Z","missing":false,"shareable":false,"share":null}]}"#
        let outputs = try JSONDecoder().decode(ChatOutputsResponse.self, from: Data(json.utf8)).outputs
        #expect(outputs[0].shareable == true)
        #expect(outputs[0].share == ChatOutput.ShareLink(id: "tok", url: "/share/tok", stale: true))
        #expect(outputs[1].shareable == false)
        #expect(outputs[1].share == nil)
        // A server that shares no files says neither, and the rows get no "…".
        let older = try decoded().outputs[0]
        #expect(older.shareable == nil && older.share == nil)
        #expect(!older.sharesFiles && older.shareActions.isEmpty)
    }

    /// The menu offers what the web's does: Share with no link; Copy share
    /// link and Stop sharing once it has one, with Share latest version between
    /// them while the file changed since its copy. A file that went keeps
    /// Copy and Stop only.
    @Test func theMenuOffersTheLinksEntriesAsTheWebDoes() throws {
        var output = try decoded().outputs[0]
        output.shareable = true
        #expect(output.shareActions == [.share])
        output.share = .init(id: "tok", url: "/share/tok", stale: false)
        #expect(output.shareActions == [.copyLink, .stop])
        output.share?.stale = true
        #expect(output.shareActions == [.copyLink, .update, .stop])
        output.missing = true
        #expect(output.shareActions == [.copyLink, .stop])
        output.share = nil
        #expect(output.shareActions.isEmpty)
        output.missing = false
        output.shareable = false
        #expect(output.shareActions.isEmpty)
        #expect(output.sharesFiles)
        #expect(OutputShareAction.update.label == "Share latest version")
    }

    @Test func sharingAFileMakesItsLinkAndCopiesItWhole() async throws {
        let store = ChatOutputsStore(chatId: conciergeChatID, backend: DemoBackend())
        await store.load()
        let notes = try #require(store.outputs.first { $0.id == "out-notes" })
        #expect(notes.shareActions == [.share])
        guard case .link(let url) = await store.share(notes, update: false) else {
            Issue.record("not shared")
            return
        }
        #expect(url.absoluteString.hasPrefix("https://me.romeos.cc/share/"))
        let shared = try #require(store.outputs.first { $0.id == "out-notes" }?.share)
        #expect(url.path == shared.url)
        // Shared meanwhile from elsewhere: the link it has comes back as it is.
        #expect(await store.share(notes, update: false) == .link(url))
    }

    @Test func updatingAStaleLinkKeepsItsAddress() async throws {
        let store = ChatOutputsStore(chatId: conciergeChatID, backend: DemoBackend())
        await store.load()
        let plan = try #require(store.outputs.first { $0.id == "out-plan" })
        #expect(plan.shareActions == [.copyLink, .update, .stop])
        let before = try #require(plan.share)
        #expect(await store.share(plan, update: true) == store.url(of: before.url).map { ChatOutputsStore.ShareOutcome.link($0) })
        let after = try #require(store.outputs.first { $0.id == "out-plan" })
        #expect(after.share?.url == before.url)
        #expect(after.shareActions == [.copyLink, .stop])
    }

    @Test func stopSharingRevokesTheLink() async throws {
        let store = ChatOutputsStore(chatId: conciergeChatID, backend: DemoBackend())
        await store.load()
        let report = try #require(store.outputs.first { $0.id == "out-report" })
        #expect(await store.stopSharing(report))
        #expect(store.outputs.first { $0.id == "out-report" }?.shareActions == [.share])
    }

    /// A plain Share of a file that has a link gets a 409 carrying that
    /// link, which is copied as it is; a 409 without one, or to Update, fails.
    @Test func a409CarriesTheLinkTheFileHas() throws {
        func reply(_ status: Int, _ json: String) -> APIClient.RawReply {
            APIClient.RawReply(status: status, data: Data(json.utf8), retryAfter: nil)
        }
        let made = #"{"id":"a","url":"/share/a","title":"plan.md","updated":false}"#
        #expect(try OutputShareResult.of(reply(201, made), update: false) == OutputShareResult(id: "a", url: "/share/a"))
        let conflict = #"{"error":"This file already has a share link","link":{"id":"b","url":"/share/b"}}"#
        #expect(try OutputShareResult.of(reply(409, conflict), update: false) == OutputShareResult(id: "b", url: "/share/b"))
        #expect(throws: APIError.self) { try OutputShareResult.of(reply(409, conflict), update: true) }
        #expect(throws: APIError.self) { try OutputShareResult.of(reply(409, #"{"error":"Try again"}"#), update: false) }
        #expect(throws: APIError.notFound) { try OutputShareResult.of(reply(404, "{}"), update: false) }
    }

    /// A share still on its way when anything else is copied, in this list
    /// or anywhere, copies nothing, so what was copied last stays.
    @Test func aLaterCopySupersedesAShareOnItsWay() async throws {
        let backend = FakeBackend()
        var a = try decoded().outputs[0]
        a.shareable = true
        var changes = 0
        let store = ChatOutputsStore(chatId: "c1", backend: backend, pasteboardChanges: { changes })
        backend.duringShareOutput = {
            #expect(store.sharing == ["o1"])
            changes += 1
        }
        #expect(await store.share(a, update: false) == .superseded)
        #expect(store.sharing.isEmpty)
        // Alone, it copies its link.
        backend.duringShareOutput = nil
        #expect(await store.share(a, update: false) == .link(URL(string: "https://test/share/tok")!))
    }

    /// A share or stop the instance took shows on its row at once, so a
    /// list read that fails after it keeps it.
    @Test func aDoneChangeStaysWhenTheReadAfterItFails() async throws {
        var output = try decoded().outputs[0]
        output.shareable = true
        let backend = FakeBackend()
        backend.outputReplies = [ChatOutputsResponse(outputs: [output])]
        let store = ChatOutputsStore(chatId: "c1", backend: backend)
        await store.load()
        backend.outputsError = .network
        #expect(await store.share(output, update: false) == .link(URL(string: "https://test/share/tok")!))
        let shared = try #require(store.outputs.first)
        #expect(shared.share == ChatOutput.ShareLink(id: "tok", url: "/share/tok", stale: false))
        #expect(await store.stopSharing(shared))
        #expect(store.outputs.first?.share == nil)
        #expect(backend.revoked == ["tok"])
    }

    /// Only the newest read's answer is kept: an older read that ends last
    /// never brings back a link stopped since.
    @Test func anOlderReadEndingLastIsDropped() async throws {
        var linked = try decoded().outputs[0]
        linked.share = .init(id: "tok", url: "/share/tok", stale: false)
        var stopped = linked
        stopped.share = nil
        let backend = FakeBackend()
        backend.outputReplies = [ChatOutputsResponse(outputs: [linked]), ChatOutputsResponse(outputs: [stopped])]
        let store = ChatOutputsStore(chatId: "c1", backend: backend)
        // The first read holds the old list and ends after a second read.
        backend.duringOutputRead = { await store.load() }
        await store.load()
        #expect(store.outputs.first?.share == nil)
    }

    /// Settings lists chat and file links, each by its kind's icon, and
    /// leaves out a kind this build does not know.
    @Test func settingsTellsAFileLinkFromAChatLink() throws {
        let json = #"[{"id":"a","title":"Trip","url":"/share/a","createdAt":"2026-12-05T09:00:00.000Z"},{"id":"b","title":"plan.md","url":"/share/b","createdAt":"2026-12-05T09:00:00.000Z","kind":"file"},{"id":"c","title":"Trip","url":"/share/c","createdAt":"2026-12-05T09:00:00.000Z","kind":"chat"},{"id":"d","title":"?","url":"/share/d","createdAt":"2026-12-05T09:00:00.000Z","kind":"board"}]"#
        let links = try JSONDecoder().decode([ChatShareLink].self, from: Data(json.utf8))
        #expect(links.filter(\.known).map(\.id) == ["a", "b", "c"])
        #expect(links.map(SharedLinkRow.symbol(of:)) == ["bubble.left.and.bubble.right", "doc.text", "bubble.left.and.bubble.right", "bubble.left.and.bubble.right"])
    }
}
