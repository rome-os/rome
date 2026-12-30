import SwiftUI
import UniformTypeIdentifiers

/// The picked turns of a chat drawn as one image, made on this device
/// (docs/domains/chats.md#share-image). It is kept as a PNG file for the
/// share sheet, and goes with its preview.
struct ChatImage: Identifiable {
    let id = UUID()
    let picture: CGImage
    let file: SharedFile

    /// The width a chat takes on a phone, whatever device draws it.
    static let width: CGFloat = 375
    /// The width a full-width bubble has for its text there.
    static let bubbleText = width - 2 * Metrics.pagePadding - 2 * 14
    /// The tallest image made, in pixels: at three pixels to a point its
    /// bitmap then takes about 135 MB. A taller chat is drawn at two.
    static let maxPixels: CGFloat = 30_000

    enum Failure: Error {
        case picture, tooLong, drawing

        var text: String {
            switch self {
            case .picture: String(localized: "Couldn't load a picture. Try again, or unselect its messages.")
            case .tooLong: String(localized: "Too long for one image. Pick fewer messages.")
            case .drawing: String(localized: "Couldn't create the image.")
            }
        }
    }

    /// How the page reads pictures, and the origin its links are relative to.
    struct Loaders {
        var asset: (@MainActor (String, Int?) async throws -> Data)?
        var api: (@MainActor (String, String?) async throws -> Data)?
        var pictures: InstancePictures?
        var origin: URL?
    }

    /// How the page looks: its appearance, and the names its task links show.
    struct Look {
        var dark: Bool
        var taskLinks: TaskLinkStore?
    }

    /// The rows of the picked turns an image shows: what was said. Cards,
    /// tool lines, errors and time lines stay out.
    static func rows(_ rows: [TranscriptRow], turns: ShareTurns, picked: Set<String>, info: (TranscriptRow) -> RowInfo) -> [TranscriptRow] {
        rows.filter { row in
            guard let turn = turns.turnOfRow[row.id], picked.contains(turn) else { return false }
            switch row {
            case .agentText: return true
            case .userText(_, let text, let images, _): return !text.isEmpty || !images.isEmpty || !notes(info(row)).isEmpty
            default: return false
            }
        }
    }

    /// A message's comments without what they quote, which may not be picked.
    static func notes(_ info: RowInfo) -> [MessagePart.CommentPart] {
        info.comments.filter { !$0.note.isEmpty }.map { MessagePart.CommentPart(quotes: [], note: $0.note) }
    }

    /// The scale an image of this height is drawn at; nil when it is too tall.
    static func scale(height: CGFloat) -> CGFloat? {
        [3, 2].first { height * $0 <= maxPixels }
    }

    @MainActor
    static func make(_ rows: [(row: TranscriptRow, info: RowInfo)], loaders: Loaders, look: Look) async throws -> ChatImage {
        let drawing = try await ChatImageDrawing.load(rows.map(\.row), loaders: loaders, dark: look.dark)
        let page = ChatImagePage(rows: rows)
            .environment(\.chatImage, drawing)
            .environment(\.instanceOrigin, loaders.origin)
            .environment(\.taskLinks, look.taskLinks)
            .environment(\.colorScheme, look.dark ? .dark : .light)
            .dynamicTypeSize(.large)
        let picture = try draw(page)
        guard let data = await Task.detached(priority: .userInitiated, operation: { png(picture) }).value,
              let file = SharedFile.write(data, name: String(localized: "Chat"))
        else { throw Failure.drawing }
        return ChatImage(picture: picture, file: file)
    }

    /// Drawn into a bitmap of its own: a renderer's `uiImage` stops at the
    /// largest texture the GPU takes.
    @MainActor
    static func draw(_ page: some View) throws -> CGImage {
        let renderer = ImageRenderer(content: page)
        renderer.proposedSize = ProposedViewSize(width: width, height: nil)
        var result: Result<CGImage, Failure> = .failure(.drawing)
        // Lays out to a phone's pixels; at the default, one to a point, hairlines round away.
        renderer.scale = 3
        renderer.render(rasterizationScale: 3) { size, render in
            guard let scale = scale(height: size.height) else { return result = .failure(.tooLong) }
            // Rounded down: a row the page only partly covers would mix with the bitmap's black.
            guard let context = CGContext(
                data: nil, width: Int((size.width * scale).rounded()), height: Int((size.height * scale).rounded(.down)),
                bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { return }
            context.scaleBy(x: scale, y: scale)
            render(context)
            if let image = context.makeImage() { result = .success(image) }
        }
        return try result.get()
    }

    private nonisolated static func png(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    /// Deletes its file.
    func discard() {
        try? FileManager.default.removeItem(at: file.url.deletingLastPathComponent())
    }
}

/// What a message drawn into an image has in hand. An image is drawn in one
/// pass, so nothing in it can load, scroll or measure itself first.
struct ChatImageDrawing {
    /// By the name each view keeps its picture under (`cacheName`).
    var pictures: [String: CGImage] = [:]
    var diagrams: [DiagramDrawing.Key: DiagramDrawing] = [:]

    /// One picture a row shows: its name, where it comes from and how wide.
    struct Needed: Hashable {
        let name: String
        let source: ImageSource
        let width: Int
    }

    /// The pictures and the diagrams of `rows`.
    static func needs(_ rows: [TranscriptRow], origin: URL?) -> (pictures: Set<Needed>, diagrams: Set<String>) {
        var pictures: Set<Needed> = [], diagrams: Set<String> = []
        func add(_ src: String, _ name: (ImageSource) -> String) {
            let source = ImageSource(src: src, origin: origin)
            if source.isPicture { pictures.insert(Needed(name: name(source), source: source, width: ImageThumbnailWidths.chat)) }
        }
        for row in rows {
            switch row {
            case .userText(_, let text, let images, _):
                // Each photo at the width its bubble shows it: a pick's picture and a photo alone, or a small tile.
                let picks = ElementPick.pieces(of: text).count { if case .pick = $0 { true } else { false } }
                let pick = UserBubble.pickPicture(in: images, picks: picks)
                let alone = images.count { $0 != pick && $0.fileName == nil } == 1
                for case .stored(let upload) in images where upload.isImage {
                    let width = alone || .stored(upload) == pick ? ImageThumbnailWidths.chat : ImageThumbnailWidths.smallTile
                    pictures.insert(Needed(name: UserImageTile.cacheName(upload, width: width), source: upload.source, width: width))
                }
            case .agentText(_, let text, _, _, _):
                for block in MarkdownParser.parse(text) {
                    switch block {
                    case .image(_, let src): add(src, MarkdownImageView.cacheName)
                    case .pictures(_, let items): items.forEach { add($0.src, PictureTile.cacheName) }
                    case .table(let header, _, let rows):
                        MarkdownTable.images(header: header, rows: rows).forEach { add($0.src, MarkdownImageView.cacheName) }
                    case .diagram(let source): diagrams.insert(source)
                    default: break
                    }
                }
            default: break
            }
        }
        return (pictures, diagrams)
    }

    @MainActor
    static func load(_ rows: [TranscriptRow], loaders: ChatImage.Loaders, dark: Bool) async throws -> ChatImageDrawing {
        let needs = needs(rows, origin: loaders.origin)
        var drawing = ChatImageDrawing()
        let loads = needs.pictures.map { needed in
            (needed.name, Task {
                try await StoredImageCache.shared.load(
                    needed.name, maxPixel: CGFloat(needed.width), keeping: ImageFetch.keeping(needed.source, pictures: loaders.pictures)
                ) { etag in
                    try await ImageFetch.picture(
                        needed.source, width: needed.width, etag: etag, pictures: loaders.pictures,
                        assetLoader: loaders.asset, apiLoader: loaders.api)
                }
            })
        }
        for (name, load) in loads {
            do { drawing.pictures[name] = try await load.value } catch { throw ChatImage.Failure.picture }
        }
        for source in needs.diagrams {
            let key = DiagramDrawing.Key(source: source, dark: dark, textScale: DiagramDrawing.textScale(.large))
            let drawn: DiagramDrawing = if let cached = DiagramDrawing.cached(key) { cached } else { await DiagramDrawing.draw(key) }
            drawing.diagrams[key] = drawn
        }
        return drawing
    }
}

extension EnvironmentValues {
    /// Set while a message is drawn into an image; nil on screen.
    @Entry var chatImage: ChatImageDrawing? = nil
}

/// The image's page: the messages as the chat shows them, without quotes,
/// reactions and times, over one line with Rome's mark and its site.
struct ChatImagePage: View {
    let rows: [(row: TranscriptRow, info: RowInfo)]

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, item in
                bubble(item.row, item.info)
                    .padding(.top, index == 0 ? 0 : TranscriptSpacing.top(item.row, after: rows[index - 1].row))
            }
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                HStack(spacing: 7) {
                    Mascot(ink: Palette.fg).frame(height: 24)
                    Text(verbatim: "Rome").romeFont(18, .semibold).foregroundStyle(Palette.fg)
                }
                Spacer(minLength: 0)
                Text(verbatim: "romeos.cc").romeFont(15, .medium).foregroundStyle(Palette.sub)
            }
            // In line with the text of a full-width bubble.
            .padding(.horizontal, 14)
            .padding(.top, 18)
        }
        .padding(.horizontal, Metrics.pagePadding)
        .padding(.vertical, 24)
        .frame(width: ChatImage.width)
        .background(Palette.bg)
    }

    @ViewBuilder
    private func bubble(_ row: TranscriptRow, _ info: RowInfo) -> some View {
        switch row {
        case .userText(_, let text, _, _) where info.saidByAgent:
            ConciergeBubble(name: info.senderName ?? "Rome", text: text)
        case .userText(_, let text, let images, _):
            VStack(alignment: .trailing, spacing: 4) {
                if info.namesSender, let name = info.senderName, !name.isEmpty {
                    Text(verbatim: name).romeFont(12).foregroundStyle(Palette.sub).lineLimit(1).padding(.horizontal, 4)
                }
                UserBubble(text: text, images: images, pending: nil, comments: ChatImage.notes(info))
            }
        case .agentText(_, let text, _, let forwarded, let position):
            AgentBubble(text: text, forwardedFrom: forwarded, position: position)
        default:
            EmptyView()
        }
    }
}

/// The image before it is shared. Closing it goes back to share mode, with
/// the turns still picked.
struct ChatImagePreview: View {
    let image: ChatImage
    @State private var sharing = false
    @Environment(\.dismiss) private var dismiss

    /// The image cut into strips the screen can show: one layer takes no
    /// picture taller than the GPU's largest texture.
    private var strips: [CGImage] {
        let picture = image.picture, step = 4096
        return stride(from: 0, to: picture.height, by: step).compactMap { y in
            picture.cropping(to: CGRect(x: 0, y: y, width: picture.width, height: min(step, picture.height - y)))
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(Array(strips.enumerated()), id: \.offset) { _, strip in
                    Image(decorative: strip, scale: 1).resizable().aspectRatio(contentMode: .fit)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .shadow(color: Palette.softShadow, radius: 13, y: 6)
            .frame(maxWidth: 420)
            .padding(.horizontal, 36)
            .padding(.top, 72)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
            .accessibilityElement()
            .accessibilityLabel("Image")
            .accessibilityAddTraits(.isImage)
        }
        .scrollIndicators(.hidden)
        .background(Palette.secondaryPage.ignoresSafeArea())
        .overlay(alignment: .topLeading) {
            GlassCircleButton(accessibilityLabel: "Close", action: { dismiss() }) {
                Image(systemName: "xmark").romeFont(16, .semibold)
            }
            .padding(.horizontal, 12)
            .padding(.top, 4)
        }
        .safeAreaInset(edge: .bottom) {
            PrimaryButton(title: "Share") { sharing = true }
                .frame(maxWidth: Metrics.buttonWidth)
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.bottom, 8)
        }
        .sheet(isPresented: $sharing) {
            ActivitySheet(items: [image.file.url]).presentationDetents([.medium, .large])
        }
        .onDisappear { image.discard() }
    }
}
