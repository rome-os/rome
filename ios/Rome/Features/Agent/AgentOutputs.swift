import QuickLook
import SwiftUI
import UIKit

/// One chat's outputs as the Agent page lists them: what was read last shows
/// at once, each opening of the tab reads them again, and while the tab is
/// open the list is read again whenever the instance says it changed.
/// docs/domains/chats.md#outputs
@MainActor
@Observable
final class ChatOutputsStore {
    /// The chat's server id.
    let chatId: String
    private(set) var outputs: [ChatOutput] = []
    /// Earlier outputs are still being read back, so the list may grow.
    private(set) var indexing = false
    /// A list arrived at least once.
    private(set) var loaded = false
    /// The last read failed.
    private(set) var loadFailed = false
    /// The outputs whose share request runs. One runs at a time: until it
    /// ends, every row's Share, Update and Stop wait, and only Copy share
    /// link stays, so a later share never races an earlier one to the
    /// pasteboard.
    private(set) var sharing: Set<String> = []

    /// Goes up with every read: only the newest read's answer is kept, so a
    /// slow read never brings back a link stopped since.
    @ObservationIgnored private var reads = 0
    /// The pasteboard's change count: a share still on its way when anything
    /// else is copied, here or anywhere, copies nothing.
    @ObservationIgnored private let pasteboardChanges: @MainActor () -> Int

    @ObservationIgnored private let backend: RomeBackend

    init(chatId: String, backend: RomeBackend, pasteboardChanges: @escaping @MainActor () -> Int = { UIPasteboard.general.changeCount }) {
        self.chatId = chatId
        self.backend = backend
        self.pasteboardChanges = pasteboardChanges
    }

    /// Reads the list, then again each time the instance says it changed
    /// (`outputs_changed`), once the server first holds the chat's topic,
    /// and once the live socket is back. Runs until the tab goes.
    func open() async {
        // Changes that come while a read runs make one more read after it.
        let (changes, changed) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let chatId = chatId
        let token = backend.events.subscribe(LiveTopic.chat(chatId)) { event in
            switch event {
            case .outputsChanged(let id) where id == chatId: changed.yield()
            // A change before the server held the topic never came.
            case .reconnected, .subscribed: changed.yield()
            default: break
            }
        }
        defer {
            backend.events.unsubscribe(token)
            changed.finish()
        }
        await load()
        for await _ in changes {
            if Task.isCancelled { return }
            await load()
        }
    }

    func load() async {
        reads += 1
        let read = reads
        do {
            let response = try await backend.chatOutputs(chatId: chatId)
            guard read == reads else { return }
            outputs = response.outputs
            indexing = response.indexing
            loaded = true
            loadFailed = false
        } catch is CancellationError {
            // A read given up on says nothing about the list.
        } catch {
            guard read == reads else { return }
            // A list read once stays up; the failure shows only without one.
            loadFailed = true
            indexing = false
        }
    }

    /// What became of a share request.
    enum ShareOutcome: Equatable {
        /// The file's link, made absolute, to copy.
        case link(URL)
        /// Made, but something else was copied meanwhile, here or in
        /// another app, so this one is not.
        case superseded
        case failed
    }

    /// Makes the file's link, or with `update` gives its link a copy of the
    /// file as it is now, then reads the list again. A file that got a link
    /// since the list was read answers that link as it is, as the web does.
    /// The row shows the link at once, so a read that fails keeps it.
    func share(_ output: ChatOutput, update: Bool) async -> ShareOutcome {
        let pasteboard = pasteboardChanges()
        sharing.insert(output.id)
        defer { sharing.remove(output.id) }
        let result = try? await backend.shareOutput(chatId: chatId, outputId: output.id, update: update)
        if let result, let index = outputs.firstIndex(where: { $0.id == output.id }) {
            outputs[index].share = ChatOutput.ShareLink(id: result.id, url: result.url, stale: false)
        }
        await load()
        guard let result, let url = url(of: result.url) else { return .failed }
        return pasteboardChanges() == pasteboard ? .link(url) : .superseded
    }

    /// Revokes the file's link, then reads the list again. A link the
    /// instance no longer knows was revoked already.
    func stopSharing(_ output: ChatOutput) async -> Bool {
        guard let link = output.share else { return false }
        sharing.insert(output.id)
        defer { sharing.remove(output.id) }
        var stopped = true
        do {
            try await backend.revokeShare(id: link.id)
        } catch APIError.notFound {
            // Gone already.
        } catch {
            stopped = false
        }
        // The rows drop the link at once, so a read that fails keeps it gone.
        if stopped {
            for index in outputs.indices where outputs[index].share?.id == link.id { outputs[index].share = nil }
        }
        await load()
        return stopped
    }

    /// A link's `url` on the instance, made absolute: on its origin, or the demo's host.
    func url(of path: String) -> URL? {
        ChatShareFlow.absoluteURL(path, origin: backend.origin ?? URL(string: "https://\(backend.displayOrigin)"))
    }
}

/// What an output's menu does with its file's share link.
/// docs/domains/chats.md#share-link
enum OutputShareAction: Hashable {
    case share, copyLink, update, stop

    var label: String {
        switch self {
        case .share: return String(localized: "Share")
        case .copyLink: return String(localized: "Copy share link")
        case .update: return String(localized: "Share latest version")
        case .stop: return String(localized: "Stop sharing")
        }
    }

    var symbol: String {
        switch self {
        case .share: return "square.and.arrow.up"
        case .copyLink: return "link"
        case .update: return "arrow.clockwise"
        case .stop: return "xmark.circle"
        }
    }
}

extension ChatOutput {
    /// Whether the instance shares files at all: then every row has its "…".
    var sharesFiles: Bool { shareable != nil }

    /// The share link entries of its menu, as the web's `shareActions` gives
    /// them: Share while the file has no link; once it has one, Copy share
    /// link, Share latest version while the file differs from the link's copy,
    /// and Stop sharing. A file that moved or went keeps Copy share link and
    /// Stop sharing.
    var shareActions: [OutputShareAction] {
        let open = shareable == true && !missing
        guard let share else { return open ? [.share] : [] }
        return share.stale && open ? [.copyLink, .update, .stop] : [.copyLink, .stop]
    }
}

/// A share question waiting for its answer, as the web asks it.
struct OutputShareQuestion: Identifiable {
    let id = UUID()
    let action: OutputShareAction
    let output: ChatOutput

    var title: String {
        switch action {
        case .update: return String(localized: "Share the latest version of \(output.name)?")
        case .stop: return String(localized: "Stop sharing \(output.name)?")
        default: return String(localized: "Share \(output.name)?")
        }
    }

    var message: String {
        switch action {
        case .update: return String(localized: "People with the link still see the version shared earlier, and this file changed since. They'll see the latest version instead, at the same link.")
        case .stop: return String(localized: "The link stops working for everyone who has it, and its copy is deleted. Sharing the file again makes a new link.")
        default: return String(localized: "Anyone with the link can open a copy of this file as it is now, without signing in. Later changes to the file don't reach the copy.")
        }
    }

    var confirm: String {
        switch action {
        case .update: return String(localized: "Share latest version")
        case .stop: return String(localized: "Stop sharing")
        default: return String(localized: "Share and copy link")
        }
    }
}

/// A short line at the top of the Outputs tab, gone after a few seconds.
struct OutputsNotice: Equatable {
    let id = UUID()
    let kind: TopBanner.Kind
    let text: String

    static func error(_ text: String) -> Self { Self(kind: .error, text: text) }
    static func done(_ text: String) -> Self { Self(kind: .done, text: text) }
}

/// What an output is, as its row names it. The web's `outputTypeOf`, kept in step.
enum ChatOutputType: Equatable {
    case document, spreadsheet, page, picture, audio, video, code, file

    init(name: String, kind: FileKind) {
        let ext = (name as NSString).pathExtension.lowercased()
        if kind == .pdf || kind == .docx { self = .document }
        else if ["md", "markdown", "txt", "doc", "pptx", "ppt"].contains(ext) { self = .document }
        else if ["csv", "tsv", "xlsx", "xls"].contains(ext) { self = .spreadsheet }
        else if ["html", "htm"].contains(ext) { self = .page }
        else if kind == .image { self = .picture }
        else if kind == .audio { self = .audio }
        else if kind == .video { self = .video }
        else if Self.codeExtensions.contains(ext) { self = .code }
        else { self = .file }
    }

    private static let codeExtensions: Set<String> = [
        "c", "cc", "cjs", "cpp", "cs", "css", "diff", "go", "h", "java", "js", "jsx", "json", "kt",
        "mjs", "patch", "py", "rb", "rs", "sh", "sql", "swift", "toml", "ts", "tsx", "xml", "yaml",
        "yml",
    ]

    var label: String {
        switch self {
        case .document: return String(localized: "Document")
        case .spreadsheet: return String(localized: "Spreadsheet")
        case .page: return String(localized: "Page")
        case .picture: return String(localized: "Picture")
        case .audio: return String(localized: "Audio")
        case .video: return String(localized: "Video")
        case .code: return String(localized: "Code")
        case .file: return String(localized: "File")
        }
    }

    var symbol: String {
        switch self {
        case .document: return "doc.text"
        case .spreadsheet: return "tablecells"
        case .page: return "macwindow"
        case .picture: return "photo"
        case .audio: return "waveform"
        case .video: return "film"
        case .code: return "chevron.left.forwardslash.chevron.right"
        case .file: return "doc"
        }
    }
}

extension ChatOutput {
    var type: ChatOutputType { ChatOutputType(name: name, kind: previewKind) }

    /// What it previews as: the server's kind, else what its MIME type or name says.
    var previewKind: FileKind {
        fileKind.flatMap(FileKind.init(rawValue:)) ?? FileKind(mimeType: mimeType) ?? FileKind(name: name)
    }

    /// The file as the phone opens it, the way a chat's link to it opens;
    /// nil while it cannot be served.
    var linkedFile: LinkedFile? {
        guard !missing, let url = contentUrl, url.hasPrefix("/api/") else { return nil }
        // Sent as written: the server already encoded the ids in it.
        return LinkedFile(apiPath: String(url.dropFirst(4)), query: nil, name: name, kind: previewKind)
    }

    /// A file name as a title: words for dashes and underscores, a capital
    /// first, and its extension kept, so `trip-plan.md` reads "Trip plan.md".
    /// The web's `outputTitle`.
    var title: String { Self.title(of: name) }

    static func title(of name: String) -> String {
        let ext = name.range(of: #"\.[A-Za-z0-9]{1,8}$"#, options: .regularExpression).map { String(name[$0]) } ?? ""
        let words = String(name.dropLast(ext.count))
            .replacingOccurrences(of: #"[-_]+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        guard let first = words.first else { return name }
        return first.uppercased() + words.dropFirst() + ext
    }

    /// A picture the picture viewer shows; an SVG is not one.
    var isPicture: Bool { linkedFile?.opening == .picture }

    /// Where it came from: the task chat it came from, else how this chat's agent made it.
    var sourceLine: String {
        if missing { return String(localized: "Moved or deleted") }
        if let from { return String(localized: "from \(from.name)") }
        return kind == "shown" ? String(localized: "Shown") : String(localized: "Written")
    }
}

/// The Outputs tab's filters, as the web offers them: Media holds pictures,
/// videos and audio, Files everything else. They show only once a chat holds
/// more than ten outputs, always all three and in this order.
/// docs/domains/chats.md#outputs
enum OutputsFilter: CaseIterable, Hashable {
    case all, files, media

    /// The filters show only past this many outputs.
    static let shownFrom = 10

    static func of(_ output: ChatOutput) -> OutputsFilter {
        switch output.type {
        case .picture, .video, .audio: return .media
        default: return .files
        }
    }

    /// The outputs it shows; at ten or fewer the whole list shows, whatever was picked.
    func apply(to outputs: [ChatOutput]) -> [ChatOutput] {
        guard outputs.count > Self.shownFrom, self != .all else { return outputs }
        return outputs.filter { Self.of($0) == self }
    }

    var label: String {
        switch self {
        case .all: return String(localized: "All")
        case .files: return String(localized: "Files")
        case .media: return String(localized: "Media")
        }
    }

    /// What the list says when the filter leaves nothing.
    var emptyText: String {
        self == .media ? String(localized: "No pictures, videos or audio yet.") : String(localized: "No files yet.")
    }
}

/// The Agent page's Outputs tab: the files the chat's agent wrote or showed,
/// under Today and Earlier, newest first, as the Tasks tab lists its rows.
/// A tap opens one as a chat's link to it opens (`linkedFileViewer`), but a
/// picture opens among the list's pictures, so a swipe sideways shows the next.
struct AgentOutputsView: View {
    let store: ChatOutputsStore?
    let backend: RomeBackend
    let onOpenChat: (ConciergeTask.LinkedChat) -> Void

    @State private var opening: LinkedFileRequest?
    @State private var gallery: OutputsGallery?
    @State private var notice: OutputsNotice?
    @State private var filter: OutputsFilter = .all
    /// The share question waiting for its answer.
    @State private var asking: OutputShareQuestion?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TimelineView(.everyMinute) { context in
            content(now: context.date)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // In the background it neither listens nor reads; back, it reads again.
        .task(id: OpenKey(chatId: store?.chatId, active: scenePhase != .background)) {
            guard scenePhase != .background else { return }
            await store?.open()
        }
        .onChange(of: store?.chatId) { filter = .all }
        .overlay(alignment: .top) {
            if let notice {
                TopBanner(kind: notice.kind, text: notice.text)
                    .padding(.horizontal, 16)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: notice) {
                        try? await Task.sleep(for: .seconds(3))
                        if self.notice == notice { self.notice = nil }
                    }
            }
        }
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: notice)
        // An alert, as Settings' Stop sharing asks: an action sheet opens as
        // a popover on current iOS and drops Cancel.
        .alert(
            Text(verbatim: asking?.title ?? ""),
            isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
            presenting: asking
        ) { question in
            Button(question.confirm, role: question.action == .stop ? .destructive : nil) { answer(question) }
            Button("Cancel", role: .cancel) {}
        } message: { question in
            Text(verbatim: question.message)
        }
        .fullScreenCover(item: $gallery) { gallery in
            PhotoViewer(images: gallery.images, start: gallery.start, showsNames: true)
        }
        .linkedFileViewer(backend: backend, request: $opening, top: 4, shown: { _ in }, openPage: { _ in })
    }

    @ViewBuilder
    private func content(now: Date) -> some View {
        if let store, !store.loaded, store.outputs.isEmpty, !store.loadFailed {
            VStack {
                Spacer()
                Spinner(size: 20, color: Palette.sub)
                Spacer()
            }
        } else if let store, store.loadFailed, store.outputs.isEmpty {
            VStack {
                Spacer()
                Text("Failed to load outputs")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                Spacer()
            }
        } else if let store, !store.outputs.isEmpty {
            list(store, now: now)
        } else if let store, store.indexing {
            VStack {
                indexingNote
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.top, 4)
        } else {
            empty
        }
    }

    private var indexingNote: some View {
        Text("Still finding earlier files.")
            .romeFont(13)
            .foregroundStyle(Palette.sub)
            .padding(.horizontal, 6)
    }

    private var empty: some View {
        VStack(spacing: 8) {
            Spacer()
            Image(systemName: "doc.on.doc")
                .romeFont(22)
                .foregroundStyle(Palette.sub)
                .frame(width: 52, height: 52)
                .background(Palette.fillStrong, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .padding(.bottom, 8)
                .accessibilityHidden(true)
            Text("No outputs yet")
                .romeFont(19, .semibold)
                .tracking(-0.4)
            Text("Files the agent writes or shows in this chat appear here.")
                .romeFont(15)
                .lineSpacing(4)
                .foregroundStyle(Palette.sub)
                .multilineTextAlignment(.center)
            Spacer()
            Spacer()
        }
        .padding(.horizontal, 52)
    }

    /// One line of the list: rows are made only as they come near the screen,
    /// so a picture's thumbnail loads only then.
    enum Line: Identifiable {
        case filters, indexing, filterEmpty
        case heading(LocalizedStringKey, id: String)
        case row(ChatOutput, place: GroupPlace)

        var id: String {
            switch self {
            case .filters: "filters"
            case .indexing: "indexing"
            case .filterEmpty: "filter-empty"
            case .heading(_, let id): "heading-\(id)"
            case .row(let output, _): output.id
            }
        }
    }

    /// The list's lines in order: the filters, the indexing note, then Today
    /// and Earlier, each a heading and its rows.
    static func lines(_ shown: [ChatOutput], filtered: Bool, indexing: Bool, now: Date) -> [Line] {
        var lines: [Line] = []
        if filtered { lines.append(.filters) }
        if indexing { lines.append(.indexing) }
        // Only a filter can leave nothing: All shows the whole list.
        if shown.isEmpty { lines.append(.filterEmpty) }
        let today = shown.filter { isToday($0, now: now) }
        let earlier = shown.filter { !isToday($0, now: now) }
        for (title, id, items) in [("Today" as LocalizedStringKey, "today", today), ("Earlier", "earlier", earlier)] where !items.isEmpty {
            lines.append(.heading(title, id: id))
            for (index, output) in items.enumerated() {
                lines.append(.row(output, place: GroupPlace(index: index, count: items.count)))
            }
        }
        return lines
    }

    private func list(_ store: ChatOutputsStore, now: Date) -> some View {
        let filtered = store.outputs.count > OutputsFilter.shownFrom
        let active = filtered ? filter : .all
        let lines = Self.lines(active.apply(to: store.outputs), filtered: filtered, indexing: store.indexing, now: now)
        let rows = Self.rows(in: lines)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.element.id) { index, line in
                    self.line(line, active: active, rows: rows, now: now)
                        // 18 between blocks, 8 under a heading, none between rows.
                        .padding(.top, index == 0 || !line.startsBlock ? 0 : 18)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
    }

    @ViewBuilder
    private func line(_ line: Line, active: OutputsFilter, rows: [ChatOutput], now: Date) -> some View {
        switch line {
        case .filters:
            filters(active)
        case .indexing:
            indexingNote
        case .filterEmpty:
            Text(verbatim: active.emptyText)
                .romeFont(15)
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, 6)
        case .heading(let title, _):
            Text(title)
                .romeFont(13, .semibold)
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, 6)
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
        case .row(let output, let place):
            OutputRow(
                output: output,
                backend: backend,
                now: now,
                last: place.last,
                onOpen: { open(output, among: rows) },
                onOpenChat: output.from.map { from in { onOpenChat(.init(id: from.chatId, name: from.name)) } },
                sharing: !(store?.sharing.isEmpty ?? true),
                onShare: { ask($0, about: output) }
            )
            .groupedRow(place)
        }
    }

    /// All, Files and Media as chips; the picked one is filled.
    private func filters(_ active: OutputsFilter) -> some View {
        HStack(spacing: 8) {
            ForEach(OutputsFilter.allCases, id: \.self) { option in
                let picked = option == active
                Button {
                    withAnimation(.easeOut(duration: 0.15)) { filter = option }
                } label: {
                    Text(verbatim: option.label)
                        .romeFont(14, picked ? .semibold : .medium)
                        .foregroundStyle(picked ? Palette.fg : Palette.sub)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 34)
                        .background(picked ? Palette.fillStrong : Color.clear, in: Capsule())
                        .overlay { if !picked { Capsule().strokeBorder(Palette.hair, lineWidth: 1) } }
                        .contentShape(Capsule())
                }
                .buttonStyle(PressScaleStyle())
                .accessibilityAddTraits(picked ? [.isSelected] : [])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Show"))
    }

    static func isToday(_ output: ChatOutput, now: Date, calendar: Calendar = .current) -> Bool {
        guard let date = output.date else { return false }
        return calendar.isDate(date, inSameDayAs: now)
    }

    /// The outputs the list shows, in its order.
    static func rows(in lines: [Line]) -> [ChatOutput] {
        lines.compactMap { line in
            guard case .row(let output, _) = line else { return nil }
            return output
        }
    }

    /// Opens `output`; a picture opens among the pictures of `rows`, the list as shown.
    private func open(_ output: ChatOutput, among rows: [ChatOutput]) {
        if let gallery = OutputsGallery(opening: output, in: rows) {
            self.gallery = gallery
            return
        }
        guard let file = output.linkedFile else {
            notice = .error(output.missing ? String(localized: "Moved or deleted") : String(localized: "This file cannot be opened here."))
            return
        }
        opening = LinkedFileRequest(file: file)
    }

    /// A share entry of a row's menu: Copy share link copies at once, the
    /// rest ask first.
    private func ask(_ action: OutputShareAction, about output: ChatOutput) {
        guard let store else { return }
        guard action == .copyLink else {
            guard store.sharing.isEmpty else { return }
            asking = OutputShareQuestion(action: action, output: output)
            return
        }
        if let url = output.share.flatMap({ store.url(of: $0.url) }) {
            UIPasteboard.general.url = url
            notice = .done(String(localized: "Link copied"))
        } else {
            notice = .error(String(localized: "Couldn't share this file"))
        }
    }

    /// Runs what the question asked once it is answered: the link made or
    /// updated is copied, as the web copies it.
    private func answer(_ question: OutputShareQuestion) {
        let output = question.output
        guard let store else { return }
        Task {
            switch question.action {
            case .share, .update:
                let update = question.action == .update
                switch await store.share(output, update: update) {
                case .link(let url):
                    UIPasteboard.general.url = url
                    notice = .done(update ? String(localized: "Latest version shared, link copied") : String(localized: "Link copied"))
                case .superseded:
                    // Something else was copied meanwhile: it stays on the pasteboard.
                    break
                case .failed:
                    notice = .error(String(localized: "Couldn't share this file"))
                }
            case .stop:
                notice = await store.stopSharing(output)
                    ? .done(String(localized: "Stopped sharing"))
                    : .error(String(localized: "Couldn't stop sharing this file"))
            case .copyLink:
                break
            }
        }
    }

    /// Whether Quick Look shows this file. Mac Catalyst's SDK keeps the
    /// method's Objective-C name.
    static func quickLookReads(_ url: URL) -> Bool {
        #if targetEnvironment(macCatalyst)
        QLPreviewController.canPreviewItem(url as NSURL)
        #else
        QLPreviewController.canPreview(url as NSURL)
        #endif
    }

    /// The bytes in a temporary folder of their own, under the file's own
    /// name, so Quick Look and the share sheet see what it is.
    static func write(_ data: Data, name: String) -> URL? {
        let folder = FileManager.default.temporaryDirectory.appending(path: "Output-\(UUID().uuidString)", directoryHint: .isDirectory)
        let safe = name.components(separatedBy: CharacterSet(charactersIn: "/\\:")).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        let url = folder.appending(path: safe.isEmpty ? "File" : String(safe.prefix(120)))
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}

/// One output: its kind's icon or a thumbnail, its title, what it is and
/// where it came from, and how long ago. Its "…", and a long press, offer
/// its file's share link entries and, for one from a task chat, that chat.
/// The "…" keeps its place on every row while the instance shares files, so
/// the times line up, and shows only where the menu has something.
private struct OutputRow: View {
    let output: ChatOutput
    let backend: RomeBackend
    let now: Date
    let last: Bool
    let onOpen: () -> Void
    let onOpenChat: (() -> Void)?
    /// A share request of the list runs: every entry but Copy share link waits for it.
    let sharing: Bool
    let onShare: (OutputShareAction) -> Void

    /// The "…" button's width, kept free at the row's end.
    static let menuWidth: CGFloat = 44

    private var hasMenu: Bool { !output.shareActions.isEmpty || onOpenChat != nil }

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 12) {
                OutputThumbnail(output: output, backend: backend)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: output.title)
                        .romeFont(16, .medium)
                        .tracking(-0.3)
                        .foregroundStyle(output.missing ? Palette.sub : Palette.fg)
                        .lineLimit(1)
                    Text(verbatim: "\(output.type.label) · \(output.sourceLine)")
                        .romeFont(13)
                        .foregroundStyle(Palette.sub)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let date = output.date {
                    Text(verbatim: TaskListWords.time(date.timeIntervalSince1970 * 1000, now: now))
                        .romeFont(13)
                        .monospacedDigit()
                        .foregroundStyle(Palette.sub)
                        .lineLimit(1)
                }
            }
            .padding(.vertical, 10)
            .padding(.leading, 12)
            .padding(.trailing, output.sharesFiles ? Self.menuWidth : 14)
            .overlay(alignment: .bottom) {
                if !last { Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 60) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPressStyle())
        // Over the row, not in it: a menu inside the row's button would open
        // the file too.
        .overlay(alignment: .trailing) {
            if output.sharesFiles, hasMenu {
                Menu {
                    entries
                } label: {
                    Image(systemName: "ellipsis")
                        .romeFont(15, .semibold)
                        .foregroundStyle(Palette.sub)
                        .frame(width: Self.menuWidth, height: Self.menuWidth)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(Text("More"))
                .accessibilityIdentifier("output-menu-\(output.id)")
            }
        }
        .contextMenu { entries }
        .accessibilityHint(Text(verbatim: output.name))
    }

    @ViewBuilder
    private var entries: some View {
        ForEach(output.shareActions, id: \.self) { action in
            Button(role: action == .stop ? .destructive : nil) {
                onShare(action)
            } label: {
                Label(action.label, systemImage: action.symbol)
            }
            .disabled(sharing && action != .copyLink)
        }
        if let onOpenChat {
            if !output.shareActions.isEmpty { Divider() }
            Button(action: onOpenChat) { Label("Open task chat", systemImage: "bubble.left") }
        }
    }
}

/// The pictures the Outputs list shows, in its order, as the picture viewer's
/// pages, opened at the one tapped. Taken when it opens, so a list that
/// changes meanwhile does not move the pages. Each page loads its own
/// picture, as a reply's pictures do.
struct OutputsGallery: Identifiable {
    let id = UUID()
    let images: [ViewerImage]
    let start: Int

    /// Nil when `output` is not a picture the viewer shows.
    init?(opening output: ChatOutput, in rows: [ChatOutput]) {
        let pictures = rows.filter(\.isPicture)
        guard let start = pictures.firstIndex(where: { $0.id == output.id }) else { return nil }
        // A picture always has its file: `isPicture` says so.
        images = pictures.enumerated().compactMap { index, picture in picture.linkedFile?.viewerImage(position: index) }
        self.start = start
    }
}

/// Which run a task's `open` belongs to: the chat, and whether the app is
/// out of the background.
private struct OpenKey: Hashable {
    let chatId: String?
    let active: Bool
}

extension AgentOutputsView.Line {
    /// Whether the line begins a block, which keeps its distance from the one above.
    var startsBlock: Bool {
        if case .row = self { return false }
        return true
    }
}

/// Where a row sits in its group: the first rounds the group's top corners,
/// the last its bottom ones.
struct GroupPlace: Equatable {
    let first: Bool
    let last: Bool

    init(index: Int, count: Int) {
        first = index == 0
        last = index == count - 1
    }
}

extension View {
    /// Draws the row as its part of a rounded group card: the card's fill and
    /// outline, with the corners of the group's ends. Each row draws its own,
    /// so a lazy list makes the rows on screen only.
    func groupedRow(_ place: GroupPlace) -> some View {
        let radius = Metrics.groupRadius
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: place.first ? radius : 0,
            bottomLeadingRadius: place.last ? radius : 0,
            bottomTrailingRadius: place.last ? radius : 0,
            topTrailingRadius: place.first ? radius : 0,
            style: .continuous
        )
        return background(Palette.elevated, in: shape)
            .clipShape(shape)
            .overlay {
                // The outline runs past an inner edge and is cut there, so
                // only the group's outer edges show.
                shape.strokeBorder(Palette.hair, lineWidth: 0.5)
                    .padding(.top, place.first ? 0 : -1)
                    .padding(.bottom, place.last ? 0 : -1)
            }
            .clipped()
    }
}

/// How an output's thumbnail is loaded: the cache key, where from, and
/// whether it may be kept on disk.
struct OutputThumbnailRequest: Equatable {
    let key: String
    let source: ImageSource
    let onDisk: Bool
}

extension ChatOutput {
    /// The width a row's thumbnail is asked for: its 36 pt tile at 3x and a bit.
    static let rowThumbnailWidth = ImageThumbnailWidths.row

    /// Whether the picture never changes at its link: a shown copy in the
    /// instance's asset store. A written file can be rewritten in place.
    private var unchanging: Bool {
        link.map { ImageSource(src: $0).isStoredAsset } ?? false
    }

    /// Where the row's picture comes from: the instance's own thumbnail of
    /// the output, kept on disk only for a picture that never changes at its
    /// link, else in memory only. Keyed by the output and its time too: a
    /// file written again at the same link is a new record, so its new
    /// picture loads. Nil for anything else, and for a picture the instance
    /// gave no thumbnail, as it cannot shrink it: those show the kind's icon,
    /// never the whole file.
    func thumbnailRequest(origin: URL?) -> OutputThumbnailRequest? {
        guard isPicture, !missing, let thumbnailUrl else { return nil }
        // `w` goes into whatever query the URL carries.
        let separator = thumbnailUrl.contains("?") ? "&" : "?"
        let source = ImageSource(src: "\(thumbnailUrl)\(separator)w=\(Self.rowThumbnailWidth)", origin: origin)
        guard case .instance = source else { return nil }
        return OutputThumbnailRequest(key: "out|\(id)|\(at)|\(Self.rowThumbnailWidth)", source: source, onDisk: unchanging)
    }
}

/// A picture's own thumbnail, from memory or disk when it was loaded before;
/// any other file gets its kind's icon.
private struct OutputThumbnail: View {
    let output: ChatOutput
    let backend: RomeBackend

    static let size: CGFloat = 36
    @Environment(\.displayScale) private var displayScale
    @State private var image: CGImage?
    private let request: OutputThumbnailRequest?

    init(output: ChatOutput, backend: RomeBackend) {
        self.output = output
        self.backend = backend
        let request = output.thumbnailRequest(origin: backend.origin)
        self.request = request
        // Already in memory, it shows in the first frame.
        _image = State(initialValue: request.flatMap { StoredImageCache.shared.image(StoredImageCache.shared.key($0.key)) })
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Palette.fillStrong)
            if let image {
                Image(decorative: image, scale: 1)
                    .resizable()
                    .scaledToFill()
            } else {
                Image(systemName: output.type.symbol)
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
            }
        }
        .frame(width: Self.size, height: Self.size)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityHidden(true)
        .task(id: request?.key) { await load() }
    }

    private func load() async {
        guard let request, image == nil else { return }
        let backend = backend
        let source = request.source
        image = try? await StoredImageCache.shared.load(
            request.key,
            maxPixel: Self.size * max(displayScale, 2),
            onDisk: request.onDisk
        ) {
            // The thumbnail's URL names its width already.
            try await ImageFetch.data(
                source,
                assetLoader: nil,
                apiLoader: { path, query in try await backend.apiFile(path: path, query: query) }
            )
        }
    }
}
