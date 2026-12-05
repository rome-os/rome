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
    /// The instance says when the list changes (`outputs_changed`).
    private(set) var pushesChanges = false

    @ObservationIgnored private let backend: RomeBackend

    /// How often the tab reads again while earlier outputs are still being
    /// read back, on an older instance that does not say when they change.
    static let indexingRefetch: Duration = .seconds(3)
    /// How long it reads again on that timer at most.
    static let indexingRefetchLimit: Duration = .seconds(120)

    init(chatId: String, backend: RomeBackend) {
        self.chatId = chatId
        self.backend = backend
    }

    /// Reads the list, then again each time the instance says it changed, once
    /// the server first holds the chat's topic, and once the live socket is back. An older instance says nothing: the list
    /// is read every few seconds while it is still reading back earlier
    /// outputs, for two minutes at most. Runs until the tab goes.
    func open(refetchEvery: Duration = indexingRefetch, refetchFor: Duration = indexingRefetchLimit) async {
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
        var waited = Duration.zero
        while indexing, !pushesChanges, waited < refetchFor, !Task.isCancelled {
            try? await Task.sleep(for: refetchEvery)
            waited += refetchEvery
            if Task.isCancelled { return }
            await load()
        }
        for await _ in changes {
            if Task.isCancelled { return }
            await load()
        }
    }

    func load() async {
        do {
            let response = try await backend.chatOutputs(chatId: chatId)
            outputs = response.outputs
            indexing = response.indexing
            pushesChanges = response.pushesChanges
            loaded = true
            loadFailed = false
        } catch is CancellationError {
            // A read given up on says nothing about the list.
        } catch {
            // A list read once stays up; the failure shows only without one.
            loadFailed = true
            indexing = false
        }
    }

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
/// A tap opens one as a chat's link to it opens (`linkedFileViewer`).
struct AgentOutputsView: View {
    let store: ChatOutputsStore?
    let backend: RomeBackend
    let onOpenChat: (ConciergeTask.LinkedChat) -> Void

    @State private var opening: LinkedFileRequest?
    @State private var notice: String?
    @State private var filter: OutputsFilter = .all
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
                TopBanner(kind: .error, text: notice)
                    .padding(.horizontal, 16)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task {
                        try? await Task.sleep(for: .seconds(3))
                        self.notice = nil
                    }
            }
        }
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: notice)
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
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.element.id) { index, line in
                    self.line(line, active: active, now: now)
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
    private func line(_ line: Line, active: OutputsFilter, now: Date) -> some View {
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
                makesThumbnails: store?.pushesChanges == true,
                now: now,
                last: place.last,
                onOpen: { open(output) },
                onOpenChat: output.from.map { from in { onOpenChat(.init(id: from.chatId, name: from.name)) } }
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

    private func open(_ output: ChatOutput) {
        guard let file = output.linkedFile else {
            notice = output.missing ? String(localized: "Moved or deleted") : String(localized: "This file cannot be opened here.")
            return
        }
        opening = LinkedFileRequest(file: file)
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
/// where it came from, and how long ago. Long-pressed, one from a task chat
/// offers that chat.
private struct OutputRow: View {
    let output: ChatOutput
    let backend: RomeBackend
    let makesThumbnails: Bool
    let now: Date
    let last: Bool
    let onOpen: () -> Void
    let onOpenChat: (() -> Void)?

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 12) {
                OutputThumbnail(output: output, backend: backend, makesThumbnails: makesThumbnails)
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
            .padding(.trailing, 14)
            .overlay(alignment: .bottom) {
                if !last { Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 60) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPressStyle())
        .contextMenu {
            if let onOpenChat {
                Button(action: onOpenChat) { Label("Open task chat", systemImage: "bubble.left") }
            }
        }
        .accessibilityHint(Text(verbatim: output.name))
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

    /// Where the row's picture comes from: the instance's own thumbnail of the
    /// output, or on an older instance its 600-wide copy by the output's link,
    /// as any picture of the chat. Either is kept on disk only for a picture
    /// that never changes at its link, else in memory only. Nil for anything
    /// else, and for a picture an instance that makes thumbnails
    /// (`makesThumbnails`) gave none, as it cannot shrink it: those show the
    /// kind's icon, never the whole file.
    func thumbnailRequest(origin: URL?, makesThumbnails: Bool) -> OutputThumbnailRequest? {
        guard isPicture, !missing else { return nil }
        if let thumbnailUrl {
            // `w` goes into whatever query the URL carries.
            let separator = thumbnailUrl.contains("?") ? "&" : "?"
            let source = ImageSource(src: "\(thumbnailUrl)\(separator)w=\(Self.rowThumbnailWidth)", origin: origin)
            guard case .instance = source else { return nil }
            return OutputThumbnailRequest(key: "out|\(id)|\(at)|\(Self.rowThumbnailWidth)", source: source, onDisk: unchanging)
        }
        guard !makesThumbnails, let link else { return nil }
        let source = ImageSource(src: link, origin: origin)
        switch source {
        case .asset, .instance:
            // Keyed by the output and its time too: a file written again at
            // the same link is a new record, so its new picture loads.
            return OutputThumbnailRequest(key: "out|\(id)|\(at)|\(source)|600", source: source, onDisk: unchanging)
        case .external, .rejected:
            return nil
        }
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

    init(output: ChatOutput, backend: RomeBackend, makesThumbnails: Bool) {
        self.output = output
        self.backend = backend
        let request = output.thumbnailRequest(origin: backend.origin, makesThumbnails: makesThumbnails)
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
        // An older instance's copy is 600 wide; the instance's thumbnail names its width.
        let width: Int? = output.thumbnailUrl == nil ? 600 : nil
        image = try? await StoredImageCache.shared.load(
            request.key,
            maxPixel: Self.size * max(displayScale, 2),
            onDisk: request.onDisk
        ) {
            try await ImageFetch.data(
                source,
                assetLoader: { path, width in try await backend.asset(path: path, width: width) },
                apiLoader: { path, query in try await backend.apiFile(path: path, query: query) },
                width: width
            )
        }
    }
}
