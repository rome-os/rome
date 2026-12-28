import os
import SwiftUI
import UIKit
import UniformTypeIdentifiers

let imageLog = Logger(subsystem: "cc.romeos.mobile", category: "Images")

/// Where a Markdown image's bytes come from, by the web's rules
/// (packages/web/src/lib/markdown-url.ts and internal-href.ts): a URL of the
/// instance's own, fetched with the session; a public https image, fetched
/// with no cookies; anything else is not loaded, and its alt text shows instead.
enum ImageSource: Hashable, Sendable {
    /// A logical path, `projects/…` or `memory/…`, for the instance's asset route.
    case asset(path: String)
    /// An `/api/…` URL of the instance's, sent as written: `path` after `/api`,
    /// `query` still percent-encoded.
    case instance(path: String, query: String?)
    case external(URL)
    case rejected

    /// `origin`: the instance's, so its own absolute URLs count as internal.
    init(src raw: String, origin: URL? = nil) {
        var src = raw.trimmingCharacters(in: .whitespaces)
        if let origin, let url = URL(string: src), url.scheme != nil {
            guard Self.sameOrigin(url, origin) else {
                self = url.scheme?.lowercased() == "https" && url.host() != nil ? .external(url) : .rejected
                return
            }
            // The path and query as written, still percent-encoded.
            let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            src = (components?.percentEncodedPath ?? "") + (components?.percentEncodedQuery.map { "?\($0)" } ?? "")
        } else if src.hasPrefix("projects/") || src.hasPrefix("memory/") {
            src = "/" + src
        }
        if src.hasPrefix("/") && !src.hasPrefix("//") {
            self = Self.internalSource(src)
            return
        }
        if let url = URL(string: src), url.scheme?.lowercased() == "https", url.host() != nil {
            self = .external(url)
            return
        }
        self = .rejected
    }

    private static func sameOrigin(_ url: URL, _ origin: URL) -> Bool {
        func port(_ url: URL) -> Int? { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : url.scheme?.lowercased() == "http" ? 80 : nil) }
        return url.scheme?.lowercased() == origin.scheme?.lowercased()
            && url.host()?.lowercased() == origin.host()?.lowercased()
            && port(url) == port(origin)
    }

    private static func internalSource(_ src: String) -> ImageSource {
        let withoutFragment = String(src.prefix { $0 != "#" })
        let pathname = String(withoutFragment.prefix { $0 != "?" })
        guard pathname.hasPrefix("/api/") else {
            return internalPath(src).map { .asset(path: $0) } ?? .rejected
        }
        // An API URL, such as an asset URL already: as written, through the session.
        let rest = withoutFragment.dropFirst(pathname.count)
        let query = rest.isEmpty ? nil : String(rest.dropFirst())
        guard let path = encoded(String(pathname.dropFirst(4)), allowed: .urlPathAllowed),
              path.count > 1,
              path.split(separator: "/").allSatisfy({ segment in
                  let decoded = String(segment).removingPercentEncoding ?? ""
                  return decoded != "." && decoded != ".." && !decoded.contains("\\")
              })
        else { return .rejected }
        if let query, !query.isEmpty {
            guard let query = encoded(query, allowed: .urlQueryAllowed) else { return .rejected }
            return .instance(path: path, query: query)
        }
        return .instance(path: path, query: nil)
    }

    /// Encodes what a URL cannot carry as is (a space, a CJK name) and keeps
    /// the escapes already there; nil for a stray `%`.
    private static func encoded(_ text: String, allowed: CharacterSet) -> String? {
        guard let result = text.addingPercentEncoding(withAllowedCharacters: allowed.union(CharacterSet(charactersIn: "%"))) else { return nil }
        var rest = Substring(result)
        while let percent = rest.firstIndex(of: "%") {
            let hex = rest[rest.index(after: percent)...].prefix(2)
            guard hex.count == 2, hex.allSatisfy(\.isHexDigit) else { return nil }
            rest = rest[rest.index(percent, offsetBy: 3)...]
        }
        return result
    }

    /// `/projects/a%20b/c.png` → `projects/a b/c.png`; nil for any other
    /// internal path, or one with an empty, `.` or `..` segment.
    private static func internalPath(_ src: String) -> String? {
        let pathname = String(src.split(whereSeparator: { $0 == "?" || $0 == "#" }).first ?? "")
        let trimmed = pathname.dropFirst()
        guard let slash = trimmed.firstIndex(of: "/") else { return nil }
        let root = String(trimmed[trimmed.startIndex..<slash])
        guard root == "projects" || root == "memory" else { return nil }
        let rest = trimmed[trimmed.index(after: slash)...].trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !rest.isEmpty else { return nil }
        var segments: [String] = []
        for segment in rest.split(separator: "/", omittingEmptySubsequences: false) {
            guard let decoded = String(segment).removingPercentEncoding,
                  !decoded.isEmpty, decoded != ".", decoded != "..",
                  !decoded.contains("/"), !decoded.contains("\\")
            else { return nil }
            segments.append(decoded)
        }
        return "\(root)/\(segments.joined(separator: "/"))"
    }
}

extension ImageSource {
    /// A file of the instance's asset store (`/api/assets/<id>.<ext>`): it
    /// never changes at its name, so it may be kept on disk.
    var isStoredAsset: Bool {
        if case .instance(let path, _) = self { return path.hasPrefix("/assets/") }
        return false
    }

    /// The video or audio file it names, by its extension, with the link that
    /// opens it as a text link to it does; nil for a picture.
    var media: (kind: FileKind, link: URL)? {
        let link: URL?
        switch self {
        case .asset(let path):
            link = path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed).flatMap { URL(string: "/" + $0) }
        case .instance(let path, let query):
            link = URL(string: "/api" + path + (query.map { "?" + $0 } ?? ""))
        case .external(let url):
            link = url
        case .rejected:
            link = nil
        }
        guard let link else { return nil }
        let kind = FileKind(name: link.path(percentEncoded: false))
        return kind == .video || kind == .audio ? (kind, link) : nil
    }

    /// Whether the picture viewer has a page for it.
    var isPicture: Bool { self != .rejected && media == nil }
}

/// The widths the instance makes a picture's thumbnail at with `?w=`, as
/// `IMAGE_THUMBNAIL_WIDTHS` in packages/api-types/src/image-thumbnails.ts
/// lists them; `ChatOutputsTests.theThumbnailWidthsMatchTheServers` holds
/// the two equal.
enum ImageThumbnailWidths {
    static let all = [160, 320, 900, 2048]
    /// A small tile, such as an output's row.
    static let row = 160
    /// A picture in a reply, a picture set's tile, and one photo of the guardian's own.
    static let chat = 900
    /// What the viewer shows for a large still picture until its original is asked for.
    static let viewer = 2048
    /// A copy of `VIEWER_ORIGINAL_MAX_BYTES`: the viewer shows an original
    /// at most this large at once, and a larger still one at `viewer` first.
    static let viewerOriginalMaxBytes = 5 * 1024 * 1024
    /// One of several photos of the guardian's own, 132 pt wide.
    static let smallTile = 320
}

/// Bytes of an image, from the instance or the open web.
enum ImageFetch {
    /// The query of an instance asset URL with `w=width` added; any other URL, or
    /// one that already names a width, keeps its query.
    static func assetQuery(_ query: String?, path: String, width: Int?) -> String? {
        // A stored upload's URL has no query: its thumbnail is just `w=width`.
        if let width, query == nil || query == "", path.hasPrefix("/assets/") { return "w=\(width)" }
        guard let width, let query, !query.isEmpty,
              path == "/projects/asset" || path.hasPrefix("/projects/asset/") || path == "/memory/asset" || path.hasPrefix("/memory/asset/") || path.hasPrefix("/assets/"),
              !query.split(separator: "&").contains(where: { $0.hasPrefix("w=") })
        else { return query }
        return "\(query)&w=\(width)"
    }

    /// No cookies, no cache on disk: an outside host never sees the session.
    static let publicSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        return URLSession(configuration: configuration)
    }()

    @MainActor
    /// `width`: ask the instance for a thumbnail this wide (one of
    /// `ImageThumbnailWidths.all`) of one of its own pictures. An external image ignores it, and nil is the original.
    static func data(_ source: ImageSource, assetLoader: (@MainActor (String, Int?) async throws -> Data)?, apiLoader: (@MainActor (String, String?) async throws -> Data)? = nil, width: Int? = nil) async throws -> Data {
        switch source {
        case .asset(let path):
            guard let assetLoader else { throw APIError.network }
            return try await assetLoader(path, width)
        case .instance(let path, let query):
            guard let apiLoader else { throw APIError.network }
            return try await apiLoader(path, assetQuery(query, path: path, width: width))
        case .external(let url):
            let (data, response) = try await APIClient.cappedData(for: URLRequest(url: url), in: publicSession, limit: APIClient.imageLimit)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { throw APIError.network }
            return data
        case .rejected:
            throw APIError.notFound
        }
    }
}

/// One image the viewer can show.
enum ViewerImage: Identifiable, Hashable {
    case local(ComposerImage)
    case stored(UploadLines.Upload)
    /// `position`: its block in the reply, so the same image twice is two pages.
    case markdown(ImageSource, alt: String, src: String, position: Int)

    var id: String {
        switch self {
        case .local(let photo): return photo.id.uuidString
        case .stored(let upload): return upload.linkPath
        case .markdown(_, _, let src, let position): return "\(position)|\(src)"
        }
    }

    var label: Text {
        switch self {
        case .local, .stored: return Text("Photo")
        case .markdown(_, let alt, _, _): return alt.isEmpty ? Text("Image") : Text(verbatim: alt)
        }
    }

    func matches(position: Int) -> Bool {
        if case .markdown(_, _, _, let own) = self { return own == position }
        return false
    }

    /// A name for the shared file. A file's own name keeps its extension,
    /// which `SharedFile.fileName` does not add twice.
    var fileName: String {
        switch self {
        case .local, .stored: return String(localized: "Photo")
        case .markdown(_, let alt, _, _): return alt.isEmpty ? String(localized: "Image") : alt
        }
    }

    @MainActor
    func data(assetLoader: (@MainActor (String, Int?) async throws -> Data)?, apiLoader: (@MainActor (String, String?) async throws -> Data)? = nil) async throws -> Data {
        switch self {
        case .local(let photo): return photo.data
        case .stored(let upload): return try await ImageFetch.data(upload.source, assetLoader: assetLoader, apiLoader: apiLoader)
        case .markdown(let source, _, _, _): return try await ImageFetch.data(source, assetLoader: assetLoader, apiLoader: apiLoader)
        }
    }
}

/// A Markdown image in a reply: as wide as the bubble, at most about 240 pt
/// tall, filled and cropped. A tap opens the viewer. A video or audio file
/// written as an image shows a play button instead.
struct MarkdownImageView: View {
    let source: ImageSource
    let alt: String
    /// As written, for the log when it does not load.
    var src: String = ""
    let onOpen: () -> Void
    @Environment(\.assetLoader) private var assetLoader
    @Environment(\.apiFileLoader) private var apiLoader
    @Environment(\.instancePictures) private var pictures
    @Environment(\.chatImage) private var chatImage
    @State private var image: CGImage?
    @State private var failed = false

    nonisolated static let maxHeight: CGFloat = 240
    /// Big enough for a bubble's width at 3x. It is also a width the server
    /// offers (`?w=900`), so keep the two in step.
    nonisolated static let pixels: CGFloat = 900

    init(source: ImageSource, alt: String, src: String = "", onOpen: @escaping () -> Void) {
        self.source = source
        self.alt = alt
        self.src = src
        self.onOpen = onOpen
        // Already in memory, it shows in the first frame, with no spinner.
        _image = State(initialValue: StoredImageCache.shared.image(StoredImageCache.shared.key(Self.cacheName(source))))
    }

    /// Where the picture is kept.
    nonisolated static func cacheName(_ source: ImageSource) -> String { "md|\(source)" }

    var body: some View {
        Group {
            if source == .rejected {
                // Not something the app loads: the alt text stands in.
                Text(verbatim: alt.isEmpty ? String(localized: "Image") : alt)
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                    .onAppear { imageLog.notice("reply image not loaded, not an allowed source: \(src, privacy: .public)") }
            } else if let media = source.media {
                MediaTile(kind: media.kind, link: media.link, label: alt)
                    .frame(maxWidth: .infinity)
                    .frame(height: 120)
            } else if let image = chatImage?.pictures[Self.cacheName(source)] ?? image {
                Color.clear
                    .aspectRatio(CGFloat(image.width) / CGFloat(max(1, image.height)), contentMode: .fit)
                    .frame(maxWidth: .infinity, maxHeight: Self.maxHeight)
                    .overlay {
                        Image(decorative: image, scale: 1).resizable().scaledToFill()
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .contentShape(Rectangle())
                    .onTapGesture(perform: onOpen)
                    .accessibilityElement()
                    .accessibilityLabel(alt.isEmpty ? Text("Image") : Text(verbatim: alt))
                    .accessibilityAddTraits([.isImage, .isButton])
                    .accessibilityHint("Opens the image full screen")
            } else if failed {
                ImageFailedTile(label: alt)
                    .frame(maxWidth: .infinity)
                    .frame(height: 120)
                    .onTapGesture { failed = false }
                    .onDisappear { failed = false }
            } else {
                Palette.fill
                    .frame(maxWidth: .infinity)
                    .frame(height: 180)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay { Spinner(size: 16, color: Palette.sub) }
                    .task(id: source) { await load() }
            }
        }
    }

    private func load() async {
        do {
            // A thumbnail of the size it shows at, not the original. The viewer fetches the original.
            let (source, pictures, assetLoader, apiLoader) = (source, pictures, assetLoader, apiLoader)
            image = try await StoredImageCache.shared.load(
                Self.cacheName(source), maxPixel: Self.pixels, keeping: ImageFetch.keeping(source, pictures: pictures)
            ) { etag in
                try await ImageFetch.picture(
                    source, width: Int(Self.pixels), etag: etag, pictures: pictures,
                    assetLoader: assetLoader, apiLoader: apiLoader
                )
            }
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled {
                if (error as? APIError) == .decoding {
                    // Not an image, such as a page or an error in JSON.
                    let described = String(describing: source)
                    imageLog.error(
                        "reply image is not an image: \(src, privacy: .public) as \(described, privacy: .public)"
                    )
                } else {
                    imageLog.error("reply image failed: \(src, privacy: .public) as \(String(describing: source), privacy: .public): \(String(describing: error), privacy: .public)")
                }
                failed = true
            }
        }
    }
}

/// A video or audio file written as an image. A tap opens it as a text link
/// to it does: in the system player when the phone can play it.
struct MediaTile: View {
    let kind: FileKind
    let link: URL
    var label: String = ""
    @Environment(\.openURL) private var openURL

    var body: some View {
        Palette.fill
            .overlay {
                VStack(spacing: 6) {
                    Image(systemName: "play.circle.fill").romeFont(36)
                    title.romeFont(12, .medium).lineLimit(1)
                }
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, 12)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
            .onTapGesture { openURL(link) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
            .accessibilityAddTraits([.isButton, .startsMediaSession])
    }

    private var title: Text {
        if !label.isEmpty { return Text(verbatim: label) }
        return kind == .video ? Text("Video") : Text("Audio")
    }
}

/// An image that did not load; a tap tries again.
struct ImageFailedTile: View {
    var label: String = ""

    var body: some View {
        Palette.fill
            .overlay {
                VStack(spacing: 4) {
                    Image(systemName: "photo").romeFont(16, .medium)
                    Text("Image").romeFont(12, .medium)
                }
                .foregroundStyle(Palette.sub)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label.isEmpty ? Text("Image") : Text(verbatim: label))
            .accessibilityHint("Tap to try again")
    }
}

// MARK: - Viewer

/// The page the viewer opens at, presented as the cover's item. A start kept
/// in state of its own reaches the cover's closure only when the presenting
/// view draws again, so a tap that sets both opened the first page.
struct PhotoViewerStart: Identifiable, Equatable {
    let index: Int
    var id: Int { index }

    /// The page of the image with `id`, or nil when the gallery has none.
    init?(id: String, in gallery: [ViewerImage]) {
        guard let index = gallery.firstIndex(where: { $0.id == id }) else { return nil }
        self.index = index
    }

    /// The page of the Markdown image at `position`, else the first.
    init(position: Int, in gallery: [ViewerImage]) {
        index = gallery.firstIndex { $0.matches(position: position) } ?? 0
    }
}

/// The images of one message, full screen on black: pinch or double-tap to
/// zoom, swipe sideways between them, swipe down to close, share at the top.
/// A large still picture of the instance's shows at `ImageThumbnailWidths.viewer`
/// first, with a button that loads its original; sharing always takes the
/// original. With `showsNames`, the page's file name sits between Close and
/// Share, as Quick Look names a file at its top: for pictures that are
/// files, such as the Outputs tab's, not a reply's.
struct PhotoViewer: View {
    let images: [ViewerImage]
    let showsNames: Bool
    @State private var index: Int
    @State private var dragY: CGFloat = 0
    @State private var zoomed = false
    /// Each page's original as it came, shared as it is: full size,
    /// metadata, animation. A file on disk where the page has one.
    @State private var originals: [String: ViewerOriginal] = [:]
    /// The pages showing a copy of a large original, with its size.
    @State private var large: [String: Int?] = [:]
    /// The pages the guardian asked to see the original of.
    @State private var wantsOriginal: Set<String> = []
    /// The page whose share waits for its original.
    @State private var sharesWhenReady: String?
    /// The files the pages downloaded, deleted when the viewer closes.
    @State private var downloads: [URL] = []
    @State private var sharing: SharedFile?
    @Environment(\.dismiss) private var dismiss

    init(images: [ViewerImage], start: Int, showsNames: Bool = false) {
        self.images = images
        self.showsNames = showsNames
        _index = State(initialValue: min(max(0, start), max(0, images.count - 1)))
    }

    var body: some View {
        ZStack {
            Color.black
                .opacity(1 - min(0.7, abs(dragY) / 400))
                .ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(images.enumerated()), id: \.element.id) { offset, image in
                    ViewerPage(image: image, current: offset == index, zoomed: $zoomed, wantsOriginal: wantsOriginal.contains(image.id)) { state in
                        update(image.id, state)
                    }
                    // The page moves, never the pager: a pager that moved often
                    // came to rest with its pages 48 pt too high.
                    .offset(y: offset == index ? dragY : 0)
                    // The pager's own `ignoresSafeArea` does not reach its pages.
                    // Outside the offset, so the page keeps its size as it moves.
                    .ignoresSafeArea()
                    .tag(offset)
                }
            }
            // Each page starts unzoomed; the one left behind zooms back out.
            .onChange(of: index) { zoomed = false }
            .tabViewStyle(.page(indexDisplayMode: images.count > 1 ? .automatic : .never))
            // The dots lie over the picture: a fill keeps them readable on a light one.
            .indexViewStyle(.page(backgroundDisplayMode: .always))
            .ignoresSafeArea()
            .simultaneousGesture(
                DragGesture(minimumDistance: 24)
                    .onChanged { value in
                        guard !zoomed, abs(value.translation.height) > abs(value.translation.width) else { return }
                        dragY = value.translation.height
                    }
                    .onEnded { _ in
                        if abs(dragY) > 120 {
                            dismiss()
                        } else {
                            withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) { dragY = 0 }
                        }
                    }
            )
            VStack {
                HStack {
                    viewerButton("xmark", label: "Close") { dismiss() }
                    Spacer()
                    if let current = currentImage, originals[current.id] != nil || large[current.id] != nil {
                        if sharesWhenReady == current.id {
                            Spinner(size: 18, color: .white)
                                .frame(width: 44, height: 44)
                                .background(Palette.viewerButton, in: Circle())
                        } else {
                            viewerButton("square.and.arrow.up", label: "Share") { share(current) }
                        }
                    }
                }
                .overlay {
                    if showsNames, let current = currentImage {
                        // Centred on the screen whichever buttons show, and
                        // never under them: the extension stays at the end.
                        // On the "View original" capsule's dark fill, so a light
                        // picture under it leaves it readable.
                        Text(verbatim: current.fileName)
                            .romeFont(17, .semibold)
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(Palette.viewerPill, in: Capsule())
                            .padding(.horizontal, 52)
                            // A long name's padding lies over the buttons: taps go to them.
                            .allowsHitTesting(false)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("viewer-name")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                Spacer()
                if let current = currentImage, let size = large[current.id], !wantsOriginal.contains(current.id) {
                    Button {
                        wantsOriginal.insert(current.id)
                    } label: {
                        Text("View original (\(Self.megabytes(size ?? 0)) MB)")
                            .romeFont(15, .medium)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .frame(height: 40)
                            .background(Palette.viewerPill, in: Capsule())
                    }
                    .padding(.bottom, 24)
                    .accessibilityIdentifier("view-original")
                }
            }
            .opacity(dragY == 0 ? 1 : 0)
        }
        .statusBarHidden()
        // Dark inside the viewer only: `preferredColorScheme` reached the
        // chat behind the cover as it opened, and the bubbles drawn then
        // stayed dark after it closed.
        .environment(\.colorScheme, .dark)
        .accessibilityAction(.escape) { dismiss() }
        .onDisappear {
            let files = downloads
            Task.detached(priority: .utility) { files.forEach { try? FileManager.default.removeItem(at: $0) } }
        }
        .sheet(item: $sharing) { shared in
            ActivitySheet(items: [shared.url])
                .presentationDetents([.medium, .large])
        }
    }

    private var currentImage: ViewerImage? {
        images.indices.contains(index) ? images[index] : nil
    }

    private func update(_ id: String, _ state: ViewerPage.State) {
        switch state {
        case .downloaded(let file):
            downloads.append(file)
        case .large(let size):
            large.updateValue(size, forKey: id)
        case .failed:
            if sharesWhenReady == id { sharesWhenReady = nil }
            wantsOriginal.remove(id)
        case .original(let original):
            large[id] = nil
            originals[id] = original
            if sharesWhenReady == id {
                sharesWhenReady = nil
                if let image = images.first(where: { $0.id == id }) { sharing = original.shared(name: image.fileName) }
            }
        }
    }

    /// Shares the page's original, loading it first when the page shows a copy.
    private func share(_ image: ViewerImage) {
        if let original = originals[image.id] {
            sharing = original.shared(name: image.fileName)
        } else {
            sharesWhenReady = image.id
            wantsOriginal.insert(image.id)
        }
    }

    /// `bytes` in MB, to one decimal place.
    nonisolated static func megabytes(_ bytes: Int) -> String {
        String(format: "%.1f", Double(bytes) / (1024 * 1024))
    }

    private func viewerButton(_ systemImage: String, label: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .romeFont(16, .semibold)
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .background(Palette.viewerButton, in: Circle())
        }
        .accessibilityLabel(label)
    }
}

/// A page's original: its bytes in memory, or a file the viewer downloaded.
enum ViewerOriginal: Equatable {
    case data(Data)
    case file(URL)

    /// A copy named for the share sheet, so it saves or sends the file itself.
    func shared(name: String) -> SharedFile? {
        switch self {
        case .data(let data): return SharedFile.write(data, name: name)
        case .file(let url): return SharedFile.copy(url, name: name)
        }
    }
}

/// An image's original bytes in a temporary file named for what it is, so
/// the share sheet saves or sends the file itself, not a re-encoded copy.
struct SharedFile: Identifiable {
    let id = UUID()
    let url: URL

    static func write(_ data: Data, name: String) -> SharedFile? {
        let folder = FileManager.default.temporaryDirectory.appending(path: "Shared-\(UUID().uuidString)", directoryHint: .isDirectory)
        let url = folder.appending(path: fileName(name, ext: fileExtension(data)))
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
            return SharedFile(url: url)
        } catch {
            return nil
        }
    }

    /// A copy of the file at `url`, named for what it is.
    static func copy(_ url: URL, name: String) -> SharedFile? {
        let folder = FileManager.default.temporaryDirectory.appending(path: "Shared-\(UUID().uuidString)", directoryHint: .isDirectory)
        let ext = CGImageSourceCreateWithURL(url as CFURL, nil)
            .flatMap { CGImageSourceGetType($0) }
            .flatMap { UTType($0 as String)?.preferredFilenameExtension } ?? "jpg"
        let target = folder.appending(path: fileName(name, ext: ext))
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: target)
            return SharedFile(url: target)
        } catch {
            return nil
        }
    }

    /// `name` as a file name ending in `ext`. A picture's own extension in
    /// the name, as an Outputs file's `hotel.jpg` has, is not added again:
    /// it stays when it is the same type (`hotel.jpg`, not `hotel.jpg.jpg`)
    /// and gives way to `ext` when it is another.
    static func fileName(_ name: String, ext: String) -> String {
        var base = name.components(separatedBy: CharacterSet(charactersIn: "/\\:")).joined(separator: " ")
        var own = ext
        let given = (base as NSString).pathExtension
        if !given.isEmpty, let type = UTType(filenameExtension: given.lowercased()), type.conforms(to: .image) {
            base = (base as NSString).deletingPathExtension
            if type == UTType(filenameExtension: ext.lowercased()) { own = given }
        }
        let short = base.prefix(80)
        return "\(short.isEmpty ? "Image" : String(short)).\(own)"
    }

    /// From the bytes themselves: what the image is, not what its link says.
    static func fileExtension(_ data: Data) -> String {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }),
              let ext = type.preferredFilenameExtension
        else { return "jpg" }
        return ext
    }
}

/// One page of the viewer: the full image, decoded off the main actor at
/// up to three times the screen. The thumbnail the chat already holds shows
/// while it loads. A picture of the instance's loads as a file
/// (`ViewerFiles`): its original, or for a large still one its
/// `ImageThumbnailWidths.viewer` copy until `wantsOriginal`.
private struct ViewerPage: View {
    let image: ViewerImage
    /// The page on screen: only it reports zoom, and the others zoom back out.
    let current: Bool
    @Binding var zoomed: Bool
    let wantsOriginal: Bool
    /// What the page shows: a copy of a large original, or the original.
    let onState: (State) -> Void
    @Environment(\.assetLoader) private var assetLoader
    @Environment(\.apiFileLoader) private var apiLoader
    @Environment(\.instancePictures) private var pictures
    @Environment(\.displayScale) private var displayScale
    @SwiftUI.State private var full: UIImage?
    /// The `wantsOriginal` the page last finished loading for: a page that
    /// comes back into view keeps what it has.
    @SwiftUI.State private var loadedFor: Bool?
    @SwiftUI.State private var failed = false
    /// The load failed over a thumbnail or copy, which stays on screen.
    @SwiftUI.State private var stuck = false
    /// Goes up on Try again, so the page loads once more.
    @SwiftUI.State private var attempt = 0

    enum State {
        /// A file was downloaded for the page.
        case downloaded(URL)
        /// A copy shows; the original is this many bytes, when known.
        case large(Int?)
        case original(ViewerOriginal)
        /// The picture, or its original asked for, did not load.
        case failed
    }

    private var loaded: Bool { loadedFor != nil }

    var body: some View {
        GeometryReader { geometry in
            Group {
                if let full {
                    ZoomableImage(image: full, current: current, zoomed: $zoomed)
                        .accessibilityElement()
                        .accessibilityLabel(image.label)
                        .accessibilityAddTraits(.isImage)
                        // Above the home indicator and the "View original" button.
                        .overlay(alignment: .bottom) {
                            if stuck {
                                Button {
                                    stuck = false
                                    loadedFor = nil
                                    attempt += 1
                                } label: {
                                    Text("Try again")
                                        .romeFont(15, .medium)
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 16)
                                        .frame(height: 40)
                                        .background(Palette.viewerPill, in: Capsule())
                                }
                                .padding(.bottom, 114)
                            } else if !loaded {
                                Spinner(size: 18, color: .white.opacity(0.7)).padding(.bottom, 114)
                            }
                        }
                } else if failed {
                    ImageFailedTile()
                        .frame(width: 160, height: 120)
                        .onTapGesture { failed = false }
                } else {
                    Spinner(size: 22, color: .white.opacity(0.7))
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
            .task(id: "\(image.id)|\(wantsOriginal)|\(failed)|\(attempt)") {
                guard !failed, loadedFor != wantsOriginal else { return }
                await load(longEdge: max(geometry.size.width, geometry.size.height) * min(3, displayScale))
            }
        }
    }

    private func load(longEdge: CGFloat) async {
        if full == nil, let thumbnail = image.cachedThumbnail { full = UIImage(cgImage: thumbnail) }
        loadedFor = nil
        stuck = false
        let maxPixel = max(600, longEdge)
        do {
            if let source = image.instanceSource, let pictures {
                // Only a route that makes a smaller copy can show one, so
                // only it is asked the original's size and type first.
                let head: FileHead? = if ViewerFiles.makesCopies(of: source) {
                    await ViewerFiles.head(source, pictures: pictures)
                } else {
                    nil
                }
                let moves = head?.type == "image/gif" || head?.type == "image/webp"
                let isLarge = !wantsOriginal && !moves
                    && (head?.size ?? 0) > ImageThumbnailWidths.viewerOriginalMaxBytes
                let file = try await ViewerFiles.file(
                    source, width: isLarge ? ImageThumbnailWidths.viewer : nil, pictures: pictures
                )
                // The viewer deletes it when it closes, whatever comes next.
                onState(.downloaded(file))
                let decoded = await Task.detached(priority: .userInitiated) {
                    ViewerDecoder.image(at: file, maxPixel: maxPixel)
                }.value
                guard let decoded else { throw APIError.decoding }
                full = decoded
                onState(isLarge ? .large(head?.size) : .original(.file(file)))
            } else {
                let data = try await image.data(assetLoader: assetLoader, apiLoader: apiLoader)
                let decoded = await Task.detached(priority: .userInitiated) {
                    ViewerDecoder.image(from: data, maxPixel: maxPixel)
                }.value
                guard let decoded else { throw APIError.network }
                full = decoded
                onState(.original(.data(data)))
            }
            loadedFor = wantsOriginal
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled {
                // A copy or thumbnail on screen stays; the viewer is told, so
                // a share waiting on the original stops and can be tried again.
                onState(.failed)
                if full == nil { failed = true } else { loadedFor = wantsOriginal; stuck = true }
            }
        }
    }
}

extension ViewerImage {
    /// The instance's picture behind this page, which the viewer loads as a
    /// file; nil for a photo still on the phone and a picture of the open web.
    var instanceSource: ImageSource? {
        switch self {
        case .local: return nil
        case .stored(let upload): return upload.source
        case .markdown(let source, _, _, _):
            return ImageFetch.request(source, width: nil) == nil ? nil : source
        }
    }

    /// The thumbnail the chat drew of it, if still in memory.
    @MainActor
    var cachedThumbnail: CGImage? {
        let cache = StoredImageCache.shared
        switch self {
        case .local(let photo): return photo.thumbnail
        case .stored(let upload):
            return [ImageThumbnailWidths.chat, ImageThumbnailWidths.smallTile].lazy
                .compactMap { cache.image(cache.key(UserImageTile.cacheName(upload, width: $0))) }.first
        case .markdown(let source, _, _, _):
            return ["md|\(source)", "pic|\(source)"].lazy.compactMap { cache.image(cache.key($0)) }.first
        }
    }
}

/// The viewer's decode of an image file: a GIF of several frames as an
/// animated image, anything else as its first frame, each frame at most
/// `maxPixel` on the long edge. A GIF past the caps shows still.
enum ViewerDecoder {
    /// More frames than this shows still.
    static let maxFrames = 300
    /// Decoded pixels across all frames, 4 bytes each: about 64 MB. The
    /// paged `TabView` keeps the pages it has shown, so a neighbour's frames
    /// stay in memory beside the current one's.
    static let maxPixels = 16_000_000

    nonisolated static func image(from data: Data, maxPixel: CGFloat, maxFrames: Int = maxFrames, maxPixels: Int = maxPixels) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return image(source, maxPixel: maxPixel, maxFrames: maxFrames, maxPixels: maxPixels)
    }

    /// The same from a file, read as it is decoded, never whole into memory.
    nonisolated static func image(at url: URL, maxPixel: CGFloat, maxFrames: Int = maxFrames, maxPixels: Int = maxPixels) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return image(source, maxPixel: maxPixel, maxFrames: maxFrames, maxPixels: maxPixels)
    }

    nonisolated private static func image(_ source: CGImageSource, maxPixel: CGFloat, maxFrames: Int, maxPixels: Int) -> UIImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard let first = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let count = CGImageSourceGetCount(source)
        let isGIF = (CGImageSourceGetType(source) as String?) == UTType.gif.identifier
        guard isGIF, count > 1, count <= maxFrames, first.width * first.height * count <= maxPixels else {
            return UIImage(cgImage: first)
        }
        var frames: [CGImage] = [first]
        var delays: [Double] = [delay(source, at: 0)]
        for index in 1..<count {
            guard let frame = CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary) else { continue }
            frames.append(frame)
            delays.append(delay(source, at: index))
        }
        guard frames.count > 1 else { return UIImage(cgImage: first) }
        return animated(frames.map { UIImage(cgImage: $0) }, delays: delays)
    }

    /// A frame's delay in seconds. Like browsers, a delay of 10 ms or less
    /// plays at 100 ms: many GIFs say 0 and mean "the default".
    nonisolated static func delay(_ source: CGImageSource, at index: Int) -> Double {
        let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
        let gif = properties?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
        let value = (gif?[kCGImagePropertyGIFUnclampedDelayTime] as? Double).flatMap { $0 > 0 ? $0 : nil }
            ?? gif?[kCGImagePropertyGIFDelayTime] as? Double
            ?? 0
        return value <= 0.011 ? 0.1 : value
    }

    /// `UIImage.animatedImage` shows every frame for the same time, so a
    /// frame repeats to hold its own delay, in steps of the delays' greatest
    /// common divisor (in centiseconds, as a GIF stores them). Repeats share
    /// the frame's pixels. Past a sane number of steps, frames play evenly.
    nonisolated static func animated(_ frames: [UIImage], delays: [Double]) -> UIImage? {
        let centis = delays.map { max(1, Int(($0 * 100).rounded())) }
        let total = Double(centis.reduce(0, +)) / 100
        let step = centis.reduce(0) { gcd($0, $1) }
        let steps = centis.reduce(0) { $0 + $1 / step }
        guard steps <= 2_000 else { return UIImage.animatedImage(with: frames, duration: total) }
        var sequence: [UIImage] = []
        sequence.reserveCapacity(steps)
        for (frame, centi) in zip(frames, centis) {
            sequence += Array(repeating: frame, count: centi / step)
        }
        return UIImage.animatedImage(with: sequence, duration: total)
    }

    private nonisolated static func gcd(_ a: Int, _ b: Int) -> Int { b == 0 ? a : gcd(b, a % b) }
}

/// Pinch and double-tap zoom on an image, the system way.
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    let current: Bool
    @Binding var zoomed: Bool

    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.delegate = context.coordinator
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 4
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.backgroundColor = .clear
        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(imageView)
        NSLayoutConstraint.activate([
            imageView.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
            imageView.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
        ])
        context.coordinator.imageView = imageView
        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        return scroll
    }

    func updateUIView(_ scroll: UIScrollView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.imageView?.image !== image { context.coordinator.imageView?.image = image }
        if !current && scroll.zoomScale > 1 { scroll.setZoomScale(1, animated: false) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        var parent: ZoomableImage
        weak var imageView: UIImageView?

        init(parent: ZoomableImage) { self.parent = parent }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            guard parent.current else { return }
            let zoomed = scrollView.zoomScale > 1.01
            if parent.zoomed != zoomed { parent.zoomed = zoomed }
        }

        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let scroll = gesture.view as? UIScrollView else { return }
            if scroll.zoomScale > 1.01 {
                scroll.setZoomScale(1, animated: true)
            } else {
                let point = gesture.location(in: imageView)
                let size = CGSize(width: scroll.bounds.width / 2.5, height: scroll.bounds.height / 2.5)
                scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
            }
        }
    }
}

/// The system share sheet: save to Photos, send, and so on.
struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
