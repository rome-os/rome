import SwiftUI
import UIKit

/// A chat's turns as share mode picks them: an owner message and the replies
/// to it, by the `turnId` its messages carry. Rows of no stored message (a
/// time line, a pending send, the typing dots) belong to no turn.
struct ShareTurns: Equatable {
    /// The turn of each row that has one, by row id.
    private(set) var turnOfRow: [String: String] = [:]
    /// The first row of each turn, where its check circle sits.
    private(set) var leadRows: Set<String> = []
    /// Turn ids in transcript order.
    private(set) var order: [String] = []

    init(messages: [ChatMessage], rows: [TranscriptRow]) {
        var turnOfMessage: [String: String] = [:]
        for message in messages {
            if let turn = message.turnId, !turn.isEmpty { turnOfMessage[message.id] = turn }
        }
        var seen: Set<String> = []
        for row in rows {
            guard let message = Self.messageId(ofRow: row.id), let turn = turnOfMessage[message] else { continue }
            turnOfRow[row.id] = turn
            if seen.insert(turn).inserted {
                order.append(turn)
                leadRows.insert(row.id)
            }
        }
    }

    /// The stored message a row was drawn from, by the row's id.
    static func messageId(ofRow id: String) -> String? {
        if id.hasPrefix("sep-") { return nil }
        for prefix in ["tools-", "replies-"] where id.hasPrefix(prefix) {
            return String(id.dropFirst(prefix.count))
        }
        return TranscriptRow.message(ofPart: id)
    }
}

/// What the system share sheet offers: a link, with its title.
struct ShareOutgoing: Identifiable {
    let id = UUID()
    var url: URL
    var title: String?

    var items: [Any] { [ShareLinkSource(url: url, subject: title)] }
}

/// A link for the share sheet, with the share's title as a mail's subject.
final class ShareLinkSource: NSObject, UIActivityItemSource {
    let url: URL
    let subject: String?

    init(url: URL, subject: String?) {
        self.url = url
        self.subject = subject
    }

    func activityViewControllerPlaceholderItem(_ controller: UIActivityViewController) -> Any { url }
    func activityViewController(_ controller: UIActivityViewController, itemForActivityType type: UIActivity.ActivityType?) -> Any? { url }
    func activityViewController(_ controller: UIActivityViewController, subjectForActivityType type: UIActivity.ActivityType?) -> String { subject ?? "" }
}

/// Sharing one chat: share mode, where the guardian picks turns and makes a
/// read-only public link of them. A message's Share opens share mode. Every
/// link is listed in Settings (`SharedLinksStore`).
@Observable
@MainActor
final class ChatShareFlow {
    /// The turns picked; nil outside share mode.
    private(set) var selection: Set<String>? {
        didSet {
            guard selection != oldValue else { return }
            round += 1
            listFiles()
        }
    }
    /// Goes up with every change to share mode or its picks: a create that
    /// finds it moved on stops, so Cancel never leaves a link behind.
    @ObservationIgnored private var round = 0
    private(set) var creating = false
    /// A short line over Create link after a failure.
    private(set) var error: String?
    /// Set, the share sheet is up with it.
    var outgoing: ShareOutgoing?
    /// The files the picked turns' messages link to. The list before stays
    /// while the next one loads.
    private(set) var files: [ChatShareFile] = []
    /// The picked turns' files are on their way: a link made now could carry
    /// one the guardian has not seen listed.
    private(set) var listingFiles = false
    private(set) var filesFailed = false
    /// The files the guardian took off, by id. Every other file goes along.
    private var leftOut: Set<String> = []
    /// The picked turns drawn as an image, up in its preview.
    var image: ChatImage?
    /// The image is being drawn: its pictures load first.
    private(set) var drawing = false
    /// The Files sheet is up.
    var showingFiles = false
    @ObservationIgnored private var listing: Task<Void, Never>?

    @ObservationIgnored weak var chat: TranscriptStore?
    @ObservationIgnored private let backend: RomeBackend

    init(backend: RomeBackend) {
        self.backend = backend
    }

    var isSelecting: Bool { selection != nil }
    var count: Int { selection?.count ?? 0 }

    func isSelected(_ turn: String) -> Bool { selection?.contains(turn) ?? false }

    /// The chat's turns as its rows show them now.
    var turns: ShareTurns? {
        chat.map { ShareTurns(messages: $0.messages, rows: $0.rows) }
    }

    /// Share mode, with `turn` picked. A quoted reply and its draft stay as
    /// they are.
    func begin(turn: String?) {
        leftOut = []
        selection = turn.map { [$0] } ?? []
        error = nil
    }

    /// The files the link carries, in the order the messages name them.
    var includedFiles: [ChatShareFile] { files.filter(isIncluded) }
    /// How many of the files cannot go with a link.
    var refusedFiles: Int { files.count { $0.reason != nil } }

    func isIncluded(_ file: ChatShareFile) -> Bool { file.reason == nil && !leftOut.contains(file.id) }

    /// Not while the link is made: it already carries the files as picked.
    func toggle(_ file: ChatShareFile) {
        guard file.reason == nil, !creating else { return }
        if leftOut.remove(file.id) == nil { leftOut.insert(file.id) }
        error = nil
    }

    /// Reads the picked turns' files again.
    func listFiles() {
        listing?.cancel()
        filesFailed = false
        guard let sessionId, let ordered = orderedPicks, !ordered.isEmpty else {
            files = []
            listingFiles = false
            showingFiles = false
            return
        }
        listingFiles = true
        listing = Task { [weak self, backend] in
            var found: [ChatShareFile] = []
            var failed = false
            do {
                found = try await backend.shareFiles(sessionId: sessionId, turnIds: ordered)
            } catch APIError.notFound {
                // An instance from before files went along: the link carries turns only.
            } catch {
                failed = true
            }
            guard let self, !Task.isCancelled else { return }
            files = found
            filesFailed = failed
            listingFiles = false
        }
    }

    /// The picked turns in transcript order.
    private var orderedPicks: [String]? {
        guard let picked = selection else { return nil }
        return turns?.order.filter(picked.contains)
    }

    /// A message's Share: share mode with that message's turn picked.
    func begin(fromRow rowId: String) {
        begin(turn: turns?.turnOfRow[rowId])
    }

    func toggle(_ turn: String) {
        guard var picked = selection else { return }
        if picked.remove(turn) == nil { picked.insert(turn) }
        selection = picked
        error = nil
    }

    func cancel() {
        selection = nil
        error = nil
    }

    /// The chat's id on the instance. The main chat's store may go by the
    /// fixed `concierge` id; its messages carry the real one.
    private var sessionId: String? {
        guard let chat else { return nil }
        return chat.messages.first { $0.turnId != nil }?.sessionId ?? chat.sessionId
    }

    /// Where the instance's links point: its origin, or the demo's host.
    private var origin: URL? {
        backend.origin ?? URL(string: "https://\(backend.displayOrigin)")
    }

    /// A share's `url` on the instance, made absolute.
    static func absoluteURL(_ path: String, origin: URL?) -> URL? {
        if let url = URL(string: path), url.scheme != nil { return url }
        guard let origin else { return nil }
        return URL(string: path, relativeTo: origin)?.absoluteURL
    }

    func url(of link: ChatShareLink) -> URL? { Self.absoluteURL(link.url, origin: origin) }

    /// Makes the link of the picked turns and offers it in the share sheet.
    /// `agentName` is the Agent's name as the header shows it, nil when
    /// unknown. Any failure is a short error, and share mode stays.
    ///
    /// Share mode may be cancelled, or its picks changed, while the link is
    /// made: the link it made is then revoked unseen.
    func create(agentName: String? = nil) async {
        guard let chat, let sessionId, let picked = selection, !picked.isEmpty, !creating else { return }
        let started = round
        var current: Bool { self.round == started }
        creating = true
        error = nil
        defer { creating = false }
        await listing?.value
        guard current else { return }
        let turns = ShareTurns(messages: chat.messages, rows: chat.rows)
        let ordered = turns.order.filter(picked.contains)
        do {
            let link = try await backend.shareChat(sessionId: sessionId, turnIds: ordered, files: includedFiles.map(\.id), agentName: agentName)
            guard current else {
                // Cancelled while the link was made: it never opens.
                try? await backend.revokeShare(id: link.id)
                return
            }
            guard let url = url(of: link) else {
                error = String(localized: "Couldn't create the link.")
                return
            }
            outgoing = ShareOutgoing(url: url, title: link.title)
            selection = nil
        } catch APIError.server(status: 422, _) {
            // A file changed since it was listed. No link was made.
            guard current else { return }
            self.error = String(localized: "A file changed. Check the files and try again.")
            listFiles()
        } catch {
            if current { self.error = String(localized: "Couldn't create the link.") }
        }
    }

    /// The picked turns' rows an image shows, in transcript order.
    var imageRows: [TranscriptRow] {
        guard let chat, let picked = selection, let turns else { return [] }
        return ChatImage.rows(chat.rows, turns: turns, picked: picked) { chat.info(for: $0) }
    }

    /// Draws the picked turns as an image on this device and opens its
    /// preview. Nothing leaves the device, and share mode stays under it.
    func createImage(loaders: ChatImage.Loaders, look: ChatImage.Look) async {
        guard let chat, !drawing, !creating else { return }
        let rows = imageRows
        guard !rows.isEmpty else { return }
        let started = round
        drawing = true
        error = nil
        defer { drawing = false }
        do {
            let made = try await ChatImage.make(rows.map { ($0, chat.info(for: $0)) }, loaders: loaders, look: look)
            guard round == started else { return made.discard() }
            image = made
        } catch {
            guard round == started else { return }
            self.error = (error as? ChatImage.Failure ?? .drawing).text
        }
    }

    /// The share sheet, the Files sheet or the image's preview is up over the chat.
    var coversChat: Bool { outgoing != nil || showingFiles || image != nil }
}

// MARK: Views

extension EnvironmentValues {
    /// The chat's turns while share mode is on, for its rows; nil otherwise.
    @Entry var shareTurns: ShareTurns? = nil
    /// The chat's sharing, for the "…" menu; nil where it cannot share.
    @Entry var chatShare: ChatShareFlow? = nil
    /// The Agent's own name, which a share link shows; nil when none is set.
    @Entry var shareAgentName: String? = nil
}

/// A transcript row in share mode: its turn's check circle on the first row,
/// a soft tint while picked, and a tap anywhere on it toggles the turn.
/// Nothing inside the row acts meanwhile. `top` is the row's space above.
///
/// Share mode never changes a row's layout: a narrower row would rewrap its
/// text and grow taller, and the transcript would jump under the finger.
/// Where the circle goes depends on what starts the turn (`ShareCirclePlacement`).
private struct ShareSelectable: ViewModifier {
    let row: TranscriptRow
    let share: ChatShareFlow
    let top: CGFloat
    let placement: ShareCirclePlacement
    @Environment(\.shareTurns) private var turns

    static let circleSpace: CGFloat = 34

    func body(content: Content) -> some View {
        let active = share.isSelecting
        let turn = active ? turns?.turnOfRow[row.id] : nil
        let lead = turns?.leadRows.contains(row.id) ?? false
        let picked = turn.map(share.isSelected) ?? false
        content
            .allowsHitTesting(!active)
            .offset(x: active && lead && placement == .shift ? Self.circleSpace : 0)
            // The first row's tint stops at its own top; later rows reach up
            // over the space above them, so a turn reads as one block.
            .background { if picked && lead { tint } }
            .overlay(alignment: placement == .corner ? .topLeading : .leading) {
                if active, lead, let turn {
                    ShareCheckCircle(on: picked, badge: placement == .corner)
                        // On a card's corner, half out of it: the circle is
                        // centred in a 30 × 44 tap frame.
                        .offset(x: placement == .corner ? -12 : 2, y: placement == .corner ? -18 : 0)
                        .accessibilityHidden(true)
                        .onTapGesture { share.toggle(turn) }
                }
            }
            .padding(.top, top)
            .background { if picked && !lead { tint } }
            .overlay {
                if active, let turn {
                    Color.clear
                        .contentShape(Rectangle())
                        .onTapGesture { share.toggle(turn) }
                        // One element per turn, on its first row.
                        .accessibilityElement()
                        .accessibilityLabel("Select turn")
                        .accessibilityAddTraits(picked ? [.isButton, .isSelected] : .isButton)
                        .accessibilityHidden(!lead)
                }
            }
            .animation(.easeOut(duration: 0.15), value: picked)
            .animation(.easeOut(duration: 0.2), value: active)
    }

    private var tint: some View {
        Rectangle()
            .fill(Palette.primarySoft.opacity(0.6))
            .padding(.horizontal, -Metrics.pagePadding)
    }
}

extension View {
    /// A transcript row that share mode can pick, with `top` space above it.
    /// `placement` overrides where the row kind puts the circle, for a row
    /// drawn unlike its kind (a task's brief is the guardian's message as a
    /// card).
    func shareSelectable(_ row: TranscriptRow, share: ChatShareFlow, top: CGFloat, placement: ShareCirclePlacement? = nil) -> some View {
        modifier(ShareSelectable(row: row, share: share, top: top, placement: placement ?? .of(row)))
    }

    /// The chat's header, covered by Cancel and the count in share mode.
    /// Nil: a chat not started yet, with nothing to share.
    func shareModeHeader(_ share: ChatShareFlow?) -> some View {
        let selecting = share?.isSelecting ?? false
        return self
            .environment(\.chatShare, share)
            .opacity(selecting ? 0 : 1)
            .allowsHitTesting(!selecting)
            // A container of its own: `false` would otherwise undo the header's
            // own `accessibilityHidden`, of the avatar behind an open call card.
            .accessibilityElement(children: .contain)
            .accessibilityHidden(selecting)
            .overlay {
                if selecting, let share { ShareModeBar(share: share) }
            }
    }

    /// The composer, covered by Create link and Create image in share mode;
    /// also the share sheet and the image's preview.
    @ViewBuilder
    func shareModeComposer(_ share: ChatShareFlow?) -> some View {
        if let share { modifier(ShareModeComposer(share: share)) } else { self }
    }
}

/// Where a turn's check circle goes on the row that starts it, never taking
/// space from the row.
enum ShareCirclePlacement: Equatable {
    /// In the empty space left of the guardian's bubble.
    case gutter
    /// An Agent bubble moves right by drawing only; it has room on its right.
    case shift
    /// A card or anything else that reaches the left edge: a badge on its
    /// top-left corner.
    case corner

    static func of(_ row: TranscriptRow) -> ShareCirclePlacement {
        switch row {
        case .userText: return .gutter
        case .agentText: return .shift
        default: return .corner
        }
    }
}

/// A turn's check circle: an empty ring, or filled coral with a check. As a
/// badge on a card it has a solid fill, so the card's edge does not show
/// through.
struct ShareCheckCircle: View {
    let on: Bool
    var badge = false

    var body: some View {
        ZStack {
            Circle()
                .strokeBorder(on ? Palette.primary : Palette.sub.opacity(0.55), lineWidth: 1.5)
                .background(Circle().fill(on ? Palette.primary : (badge ? Palette.bg : .clear)))
            if on {
                Image(systemName: "checkmark")
                    .romeFont(11, .bold)
                    .foregroundStyle(.white)
            }
        }
        .frame(width: 22, height: 22)
        .frame(width: 30, height: 44)
        .contentShape(Rectangle())
    }
}

/// Share mode's top bar: Cancel, and how many turns are picked.
private struct ShareModeBar: View {
    let share: ChatShareFlow

    var body: some View {
        ZStack {
            Text("\(share.count) selected")
                .romeFont(15, .semibold)
                .foregroundStyle(Palette.fg)
                .monospacedDigit()
                .padding(.horizontal, 16)
                .frame(height: 44)
                .glassSurface(Capsule())
                .accessibilityAddTraits(.isHeader)
            HStack {
                Button("Cancel") { share.cancel() }
                    .romeFont(15, .medium)
                    .foregroundStyle(Palette.fg)
                    .padding(.horizontal, 16)
                    .frame(height: 44)
                    .glassSurface(Capsule(), interactive: true)
                    .buttonStyle(PressScaleStyle())
                Spacer()
            }
        }
        .padding(.horizontal, 12)
    }
}

private struct ShareModeComposer: ViewModifier {
    @Bindable var share: ChatShareFlow
    @Environment(\.shareAgentName) private var agentName
    @Environment(\.assetLoader) private var assetLoader
    @Environment(\.apiFileLoader) private var apiLoader
    @Environment(\.instancePictures) private var pictures
    @Environment(\.instanceOrigin) private var origin
    @Environment(\.taskLinks) private var taskLinks
    @Environment(\.colorScheme) private var colorScheme
    @State private var barHeight: CGFloat = 0

    /// The files row makes the bar much taller than the composer, so the
    /// transcript gets room to scroll its last row clear of it.
    private var reservedHeight: CGFloat? {
        share.isSelecting && (share.filesFailed || !share.files.isEmpty) ? barHeight : nil
    }

    // The composer stays in the layout, faded out, and the bar lies over it:
    // swapping them would change the space under the transcript, which then
    // moves.
    func body(content: Content) -> some View {
        content
            .opacity(share.isSelecting ? 0 : 1)
            .allowsHitTesting(!share.isSelecting)
            .accessibilityHidden(share.isSelecting)
            .frame(minHeight: reservedHeight, alignment: .bottom)
            .overlay(alignment: .bottom) {
                if share.isSelecting {
                    VStack(spacing: 8) {
                        if let error = share.error {
                            Text(verbatim: error)
                                .romeFont(13, .medium)
                                .foregroundStyle(Palette.destructive)
                                .transition(.opacity)
                        }
                        ShareFilesRow(share: share)
                            .disabled(share.creating || share.drawing)
                        HStack(spacing: 10) {
                            linkButton
                            imageButton
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
                    .transition(.opacity)
                    .onAppear { Keyboard.dismiss() }
                }
            }
            .animation(.easeOut(duration: 0.2), value: share.isSelecting)
            .animation(.easeOut(duration: 0.2), value: share.error)
        .sheet(item: $share.outgoing) { outgoing in
            ActivitySheet(items: outgoing.items)
                .presentationDetents([.medium, .large])
        }
        .fullScreenCover(item: $share.image) { ChatImagePreview(image: $0) }
    }

    private var linkButton: some View {
        SecondaryButton(title: "Create link", loading: share.creating, disabled: share.count == 0 || share.listingFiles || share.drawing) {
            Task { await share.create(agentName: agentName) }
        }
    }

    private var imageButton: some View {
        PrimaryButton(title: "Create image", loadingTitle: "Creating…", loading: share.drawing, disabled: share.creating || share.imageRows.isEmpty) {
            let loaders = ChatImage.Loaders(asset: assetLoader, api: apiLoader, pictures: pictures, origin: origin)
            Task { await share.createImage(loaders: loaders, look: .init(dark: colorScheme == .dark, taskLinks: taskLinks)) }
        }
        .accessibilityIdentifier("share-image")
    }
}
