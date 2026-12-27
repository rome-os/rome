import AVKit
import QuickLook
import SwiftUI

/// A file to open, for `linkedFileViewer`: a link tapped in a chat or an
/// output of the Outputs tab; nil for one the phone cannot open.
struct LinkedFileRequest: Identifiable, Equatable {
    let id = UUID()
    let file: LinkedFile?
}

extension View {
    /// Opens the file set in `request` over this view, by what it previews as
    /// (`LinkedFile.opening`): a picture in the picture viewer, a video or
    /// audio file streamed in the system player, anything else downloaded with
    /// the session and shown in Quick Look, whose Share button sends or saves
    /// it, or straight in the share sheet when Quick Look cannot show it or a
    /// preview would run it. A picture too large for the viewer opens in Quick
    /// Look. A file that fails, or that no route serves, gets a short notice
    /// at the top.
    /// A project or memory path that names a folder goes to `openPage` with
    /// the dashboard's page for it. `top` is how far below the view's top
    /// edge the notice sits.
    /// `shown` hears whether Quick Look or the share sheet covers the view.
    func linkedFileViewer(
        backend: RomeBackend, request: Binding<LinkedFileRequest?>, top: CGFloat = 58,
        shown: @escaping (Bool) -> Void, openPage: @escaping (URL) -> Void
    ) -> some View {
        modifier(LinkedFileViewer(backend: backend, request: request, top: top, shown: shown, openPage: openPage))
    }
}

private struct LinkedFileViewer: ViewModifier {
    let backend: RomeBackend
    @Binding var request: LinkedFileRequest?
    let top: CGFloat
    let shown: (Bool) -> Void
    let openPage: (URL) -> Void

    @State private var preview: URL?
    @State private var picture: Picture?
    @State private var playing: MediaItem?
    @State private var sharing: SharedFile?
    @State private var notice: String?
    @State private var loading = false

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if loading {
                    // From the tap until Quick Look shows: a large file takes a while.
                    TopBanner(kind: .info, text: String(localized: "Loading…"))
                        .readableColumn()
                        .padding(.top, top)
                        .transition(.move(edge: .top).combined(with: .opacity))
                } else if let notice {
                    TopBanner(kind: .error, text: notice)
                        .readableColumn()
                        .padding(.top, top)
                        .transition(.move(edge: .top).combined(with: .opacity))
                        .task(id: notice) {
                            try? await Task.sleep(for: .seconds(3))
                            if self.notice == notice { self.notice = nil }
                        }
                }
            }
            .animation(.spring(response: 0.35, dampingFraction: 0.85), value: notice)
            .animation(.spring(response: 0.35, dampingFraction: 0.85), value: loading)
            .fullScreenCover(item: $picture) { picture in
                // The viewer shows this one file, already downloaded.
                PhotoViewer(images: [picture.file.viewerImage], start: 0)
                    .environment(\.apiFileLoader) { _, _ in picture.data }
                    .environment(\.instancePictures, nil)
            }
            .fullScreenCover(item: $playing) { item in
                StreamPlayer(item: item) { notice = String(localized: "Failed to load the file") }
                    .ignoresSafeArea()
            }
            // The file stays where it is, kept for the next time it opens.
            .quickLookPreview($preview)
            .sheet(item: $sharing) { shared in
                ActivitySheet(items: [shared.url])
                    .presentationDetents([.medium, .large])
            }
            .onChange(of: covers) { _, covers in shown(covers) }
            .onDisappear { if covers { shown(false) } }
            .onChange(of: request) { _, asked in
                guard let asked else { return }
                request = nil
                open(asked.file)
            }
    }

    private var covers: Bool { preview != nil || sharing != nil || picture != nil || playing != nil }

    /// The picture's bytes for the viewer, read off the main actor; nil past
    /// what the viewer loads.
    private static func picture(at url: URL) async -> Data? {
        await Task.detached(priority: .userInitiated) {
            guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size <= APIClient.imageLimit else { return nil }
            return try? Data(contentsOf: url)
        }.value
    }

    private func open(_ file: LinkedFile?) {
        guard let file else {
            notice = String(localized: "This file cannot be opened here.")
            return
        }
        // A second tap while the first downloads opens nothing more.
        guard !loading else { return }
        loading = true
        Task {
            defer { loading = false }
            do {
                // A file whose kind cannot be read gets the download tried.
                switch (try? await backend.linkedFileKind(file)) ?? .file {
                case .folder:
                    if let page = file.page { openPage(page) } else { notice = String(localized: "This file cannot be opened here.") }
                    return
                case .missing:
                    throw APIError.notFound
                case .file:
                    break
                }
                // A player streams from the instance itself, which the demo
                // has not, and a debug build cannot hand a dev host's access
                // headers to AVKit: those download the file instead.
                if file.opening == .media, let origin = backend.origin,
                   let url = APIClient.fileURL(origin: origin, apiPath: file.readPath, percentEncodedQuery: file.query),
                   !DevAccess.stamps(url) {
                    playing = MediaItem(url: url, cookie: backend.webSessionCookie(), kind: file.previewKind)
                    return
                }
                let url = try await backend.linkedFile(file)
                // A picture past what the viewer loads opens in Quick Look.
                if file.opening == .picture, let data = await Self.picture(at: url) {
                    picture = Picture(file: file, data: data)
                    return
                }
                if file.opening != .share, AgentOutputsView.quickLookReads(url) {
                    preview = url
                } else {
                    sharing = SharedFile(url: url)
                }
            } catch {
                notice = switch error as? APIError {
                case .tooLarge: String(localized: "Too large to open on this phone.")
                case .notFound: String(localized: "Moved or deleted")
                default: String(localized: "Failed to load the file")
                }
            }
        }
    }
}

/// How the phone opens a file, by what it previews as.
enum FileOpening: Equatable {
    /// In the picture viewer.
    case picture
    /// Streamed in the system player, never downloaded first, where the
    /// instance can stream it.
    case media
    /// Downloaded, then in Quick Look when it reads the file.
    case preview
    /// Downloaded, then only in the share sheet: a page or an SVG would run in a preview.
    case share
}

extension LinkedFile: Identifiable {
    var id: String { apiPath + "?" + (query ?? "") }

    /// The video and audio extensions AVFoundation plays. WebM and Ogg are
    /// not among them: those download and go to Quick Look or the share sheet.
    static let playable: Set<String> = ["mp4", "mov", "m4v", "m4a", "mp3", "aac", "wav", "flac"]

    var opening: FileOpening {
        let ext = (name as NSString).pathExtension.lowercased()
        if ["html", "htm", "svg", "xhtml"].contains(ext) { return .share }
        switch previewKind {
        case .image: return .picture
        case .video, .audio: return Self.playable.contains(ext) ? .media : .preview
        default: return .preview
        }
    }

    /// Where the phone reads it: a project or memory file's asset route,
    /// which answers ranges, for a player, and an ETag, so a kept copy is
    /// only checked again, where its download does neither.
    var readPath: String {
        for folder in ["projects", "memory"] where apiPath == "/\(folder)/download" { return "/\(folder)/asset" }
        return apiPath
    }

    /// The picture viewer's page for it, read through the session.
    var viewerImage: ViewerImage { viewerImage(position: 0) }

    /// Its page at `position` among several, so each page has an id of its own.
    func viewerImage(position: Int) -> ViewerImage {
        let src = "/api" + apiPath + (query.map { "?" + $0 } ?? "")
        return .markdown(ImageSource(src: src), alt: name, src: src, position: position)
    }
}

/// A picture to show, with the bytes already downloaded for it.
private struct Picture: Identifiable {
    let file: LinkedFile
    let data: Data
    var id: String { file.id }
}

/// A video or audio file to stream, with the session that reads it.
struct MediaItem: Identifiable {
    let id = UUID()
    let url: URL
    let cookie: HTTPCookie?
    let kind: FileKind
}

/// The audio session while the player is open: `.playback`, so a video or
/// audio file opened on purpose sounds with the phone on silent, which the
/// app's usual `.soloAmbient` mutes. Closing puts the session back as it was.
/// Voice input or a voice conversation that holds the session keeps it.
@MainActor
final class PlaybackSession {
    /// Whether voice input or a voice conversation runs now.
    private let voiceRuns: @MainActor () -> Bool
    private var before: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?

    init(voiceRuns: @escaping @MainActor () -> Bool = { MicrophoneSource.capturing || VoiceConversationRemote.shared.current != nil }) {
        self.voiceRuns = voiceRuns
    }

    func take(_ session: AVAudioSession = .sharedInstance()) {
        guard before == nil, !voiceRuns() else { return }
        before = (session.category, session.mode, session.categoryOptions)
        try? session.setCategory(.playback, mode: .moviePlayback)
        try? session.setActive(true)
    }

    func release(_ session: AVAudioSession = .sharedInstance()) {
        guard let before else { return }
        self.before = nil
        guard !voiceRuns() else { return }
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setCategory(before.category, mode: before.mode, options: before.options)
    }
}

/// The system player over the whole screen, streaming `item`: AVKit asks the
/// instance for the parts it plays and seeks to, so nothing is downloaded
/// first. The cover holds a bare controller that presents the player the
/// standard way, so the player's own close button and swipe down close it,
/// and then the cover goes.
struct StreamPlayer: UIViewControllerRepresentable {
    // Read the presentation stack of this window rather than keeping an app-wide
    // rotation flag that could outlive a failed or dismissed video.
    static func orientations(for idiom: UIUserInterfaceIdiom, root: UIViewController?) -> UIInterfaceOrientationMask {
        guard idiom == .phone else { return .all }
        // Controls presented over a video do not end full-screen playback.
        var current = root
        while let shown = current, !shown.isBeingDismissed {
            if let player = shown as? ClosingPlayer, player.kind == .video {
                return .allButUpsideDown
            }
            current = shown.presentedViewController
        }
        return .portrait
    }

    let item: MediaItem
    /// Runs when the player cannot play the file, once the cover is gone.
    let failed: () -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> Host {
        Host(item: item, onClose: { didFail in
            dismiss()
            if didFail { failed() }
        })
    }

    func updateUIViewController(_ host: Host, context: Context) {}

    final class Host: UIViewController {
        private let item: MediaItem
        private let onClose: (Bool) -> Void
        private var shown = false

        init(item: MediaItem, onClose: @escaping (Bool) -> Void) {
            self.item = item
            self.onClose = onClose
            super.init(nibName: nil, bundle: nil)
            view.backgroundColor = .black
        }

        required init?(coder: NSCoder) { nil }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard !shown else { return }
            shown = true
            var options: [String: Any] = [:]
            if let cookie = item.cookie { options[AVURLAssetHTTPCookiesKey] = [cookie] }
            let player = ClosingPlayer()
            player.kind = item.kind
            player.onClose = onClose
            player.watch(AVPlayerItem(asset: AVURLAsset(url: item.url, options: options)))
            player.modalPresentationStyle = .fullScreen
            // `.playback` would let it shrink into Picture in Picture, which
            // closes the player here and stops it.
            player.allowsPictureInPicturePlayback = false
            player.session.take()
            present(player, animated: false) { player.player?.play() }
        }
    }

    /// Says when it closed: by the person, or by itself when the file
    /// cannot be played (a refused request, a format it cannot read).
    class ClosingPlayer: AVPlayerViewController {
        var kind: FileKind = .audio
        var onClose: ((Bool) -> Void)?
        private weak var presenter: UIViewController?

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard kind == .video, UIDevice.current.userInterfaceIdiom == .phone else { return }
            presenter = presentingViewController
            setNeedsUpdateOfSupportedInterfaceOrientations()
        }

        let session = PlaybackSession()
        private var failed = false
        private var status: NSKeyValueObservation?

        func watch(_ item: AVPlayerItem) {
            player = AVPlayer(playerItem: item)
            status = item.observe(\.status) { [weak self] item, _ in
                guard item.status == .failed else { return }
                Task { @MainActor in
                    guard let self, !self.failed else { return }
                    self.failed = true
                    self.dismiss(animated: true)
                }
            }
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            guard isBeingDismissed else { return }
            status = nil
            player?.pause()
            session.release()
            presenter?.setNeedsUpdateOfSupportedInterfaceOrientations()
            onClose?(failed)
            onClose = nil
        }
    }
}
