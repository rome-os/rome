import SwiftUI

/// A server-ordered window of one reply chain. The chat owns its live events;
/// this window owns no subscription, read mark or copy on disk.
@MainActor
@Observable
final class ThreadFocus {
    enum Side { case before, after }
    enum Initial { case loading, failed }
    let anchor: String
    let original: String
    private(set) var root: String
    let row: String
    let bubbleY: CGFloat?
    let hitAreas = ThreadFocusHitAreas()
    let transcript: TranscriptStore
    private(set) var hasOlder: Bool
    private(set) var hasNewer: Bool
    private(set) var loading = false
    private(set) var initial: Initial?
    @ObservationIgnored private var updates: [(message: ChatMessage, rewritten: Bool)] = []
    private var fetchedThrough: String?
    private var reconcilePending = false
    @ObservationIgnored private let backend: RomeBackend
    @ObservationIgnored private let sessionId: String

    init(sessionId: String, anchor: String, row: String, bubbleY: CGFloat?, page: ThreadPage, backend: RomeBackend, pending: Bool = false, root: String? = nil, original: String? = nil) {
        self.sessionId = sessionId
        self.anchor = anchor
        self.original = original ?? anchor
        self.row = row
        self.bubbleY = bubbleY
        self.root = root ?? page.messages.first(where: { $0.id == anchor })?.chatThreadId ?? anchor
        initial = pending ? .loading : nil
        hasOlder = page.hasOlder
        hasNewer = page.hasNewer
        self.backend = backend
        transcript = TranscriptStore(sessionId: sessionId, kind: .concierge, backend: backend)
        transcript.holdThreadMessages(page.messages)
        fetchedThrough = page.messages.last(where: { !$0.isTrace })?.id
    }

    static func memory(_ messages: [ChatMessage], root: String, anchor: String) -> [ChatMessage] {
        let said = messages.filter { !$0.isTrace && ($0.chatThreadId == root || $0.id == root || $0.id == anchor) }
        let turns = Set(said.compactMap(\.turnId))
        let ids = Set(said.map(\.id))
        return messages.filter { $0.isTrace ? $0.turnId.map { turns.contains($0) } == true : ids.contains($0.id) }
    }

    func hydrate(_ page: ThreadPage) {
        let held = transcript.messages
        let ids = Set(page.messages.map(\.id))
        let heldIDs = Set(held.map(\.id))
        let anchor = page.messages.first { !$0.isTrace && heldIDs.contains($0.id) }
        let split = anchor.flatMap { anchor in held.firstIndex { $0.id == anchor.id } } ?? 0
        var merged = held[..<split].filter { !ids.contains($0.id) } + page.messages + held[split...].filter { !ids.contains($0.id) }
        // Live edits made after this read began win over its older snapshot.
        for (message, rewritten) in updates {
            if let at = merged.firstIndex(where: { $0.id == message.id }) {
                merged[at] = rewritten ? message.keepingMetadata(from: merged[at]) : message
            } else if !rewritten, !page.hasNewer {
                merged.append(message)
            }
        }
        root = page.messages.first(where: { $0.id == self.anchor })?.chatThreadId ?? root
        hasOlder = page.hasOlder
        hasNewer = page.hasNewer
        fetchedThrough = page.messages.last(where: { !$0.isTrace })?.id
        initial = nil
        updates.removeAll()
        if merged != held { transcript.holdThreadMessages(merged) }
        if reconcilePending {
            reconcilePending = false
            Task { await self.load(.after, reconcile: true) }
        }
    }

    func failed() { initial = .failed }

    /// A retry's read is newer than the live updates already drawn before it
    /// began; only arrivals not drawn yet still wait for it.
    func retry() {
        initial = .loading
        let shown = Set(transcript.messages.map(\.id))
        updates.removeAll { $0.rewritten || shown.contains($0.message.id) }
    }

    var reply: ChatMessage? {
        transcript.messages.last { message in
            !message.isTrace && message.parts.contains { ($0.textContent ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
        }
    }

    func load(_ side: Side, reconcile: Bool = false) async {
        guard initial == nil else {
            if reconcile { reconcilePending = true }
            return
        }
        guard !loading else {
            if reconcile { reconcilePending = true }
            return
        }
        guard reconcile || (side == .before ? hasOlder : hasNewer) else { return }
        let said = transcript.messages.filter { !$0.isTrace }
        guard let cursor = reconcile ? fetchedThrough : (side == .before ? said.first?.id : said.last?.id) else { return }
        loading = true
        defer {
            loading = false
            if reconcilePending {
                reconcilePending = false
                if !hasNewer { Task { await self.load(.after, reconcile: true) } }
            }
        }
        guard let page = try? await backend.threadPage(sessionId: sessionId, anchor: anchor, before: side == .before ? cursor : nil, after: side == .after ? cursor : nil, limit: 20), !Task.isCancelled else { return }
        let ids = Set(page.messages.map(\.id))
        if side == .before {
            transcript.holdThreadMessages(page.messages + transcript.messages.filter { !ids.contains($0.id) })
            hasOlder = page.hasOlder
        } else {
            // Traces may occur on both pages. Their new copy takes their
            // server-specified position, as on the main transcript.
            let held = transcript.messages
            let split = held.firstIndex(where: { $0.id == cursor }).map { $0 + 1 } ?? held.count
            transcript.holdThreadMessages(held[..<split].filter { !ids.contains($0.id) } + page.messages + held[split...].filter { !ids.contains($0.id) })
            fetchedThrough = page.messages.last(where: { !$0.isTrace })?.id ?? fetchedThrough
            hasNewer = page.hasNewer
        }
    }

    func receive(_ message: ChatMessage, rewritten: Bool = false) {
        var held = transcript.messages
        let traceOfChain = message.isTrace && message.turnId.map { turn in held.contains { $0.turnId == turn } } == true
        let index = held.firstIndex { $0.id == message.id }
        // Rewrites carry no chain ID. The first page tells us which ones belong here.
        if rewritten, index == nil {
            if initial != nil { remember(message, rewritten: true) }
            return
        }
        guard index != nil || message.chatThreadId == root || traceOfChain else { return }
        var message = message
        if rewritten, let index {
            message = message.keepingMetadata(from: held[index])
        }
        if initial != nil { remember(message, rewritten: rewritten) }
        if let index {
            held[index] = message
        } else {
            guard initial == nil, !hasNewer else { return }
            held.append(message)
        }
        transcript.holdThreadMessages(held)
    }

    private func remember(_ message: ChatMessage, rewritten: Bool = false) {
        // A new arrival edited before the page comes back still belongs at the end.
        if let at = updates.firstIndex(where: { $0.message.id == message.id }) {
            updates[at].message = rewritten ? message.keepingMetadata(from: updates[at].message) : message
        } else if !rewritten || initial == .loading {
            updates.append((message, rewritten))
        }
    }

    func handle(_ event: LiveEvent, sessionId: String) {
        switch event {
        case .reaction(let id, let messageId, let reaction) where id == sessionId:
            if var message = transcript.message(messageId) { message.reaction = reaction; receive(message) }
        case .status(let id, let messageId, let status) where id == sessionId:
            if var message = transcript.message(messageId) { message.status = status; receive(message) }
        case .cardSettled(let id, let card) where id == sessionId:
            let before = transcript.messages
            transcript.settle(card)
            if initial != nil {
                for (old, new) in zip(before, transcript.messages) where old != new { remember(new) }
            }
        default: break
        }
    }

    /// The chat's messages changed from `old`. Only the copies that change
    /// pass to the chain: one the chat holds unchanged can be older than the
    /// chain's own read. Without `old`, as from a fresh page, all pass.
    func updateHeld(_ messages: [ChatMessage], changedFrom old: [ChatMessage]? = nil) {
        if initial != nil {
            for message in Self.memory(messages, root: root, anchor: anchor) where transcript.message(message.id) != message { receive(message) }
        }
        let before = old.map { Dictionary($0.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }) }
        let byID = Dictionary(messages.filter { before?[$0.id] != $0 }.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let held = transcript.messages.map { byID[$0.id] ?? $0 }
        if held != transcript.messages { transcript.holdThreadMessages(held) }
    }

    /// The guardian's sends to this chain that the server has not stored
    /// yet, sending or failed, drawn here as the chat draws them.
    func updatePending(_ pending: [PendingSend]) {
        let held = Set(transcript.messages.map(\.id))
        transcript.holdThreadPending(pending.filter { $0.reply.map { held.contains($0.messageId) } == true })
    }

    /// A newest-page read can include the guardian's own send, which has no
    /// live insert. Only append beyond a shared message, never across a gap.
    func catchUp(_ messages: [ChatMessage]) {
        updateHeld(messages)
        if initial != nil { reconcilePending = true; return }
        guard !hasNewer, let last = transcript.messages.last(where: { !$0.isTrace }) else { return }
        let known = Set(transcript.messages.map(\.id))
        let unknown = messages.indices.filter { messages[$0].chatThreadId == root && !known.contains(messages[$0].id) }
        let at = messages.firstIndex(where: { $0.id == last.id })
        // An old chain can be absent from the newest main-chat page. A live
        // answer can also arrive before that page brings the guardian's send.
        // Reconcile from the thread API's last confirmed cursor, not that answer.
        if !unknown.isEmpty, at == nil || unknown.contains(where: { $0 <= at! }) {
            Task { await self.load(.after, reconcile: true) }
            return
        }
        if let at { for message in messages.dropFirst(at + 1) { receive(message) } }
    }
}

/// How a reply chain opens over the chat and closes again.
enum ThreadGlide {
    /// The rows slow down to their place and never pass it.
    static let duration: TimeInterval = 0.35
    static let fade: TimeInterval = 0.15
    static let blur: CGFloat = 14
    static let dim = 0.35
}

/// Whether the chat stands back behind a reply chain. Its modifier alone
/// reads it, so a change draws neither list again.
@MainActor
@Observable
final class ThreadBackdrop {
    fileprivate(set) var shown = false
}

/// Moves between the chat's list and a reply chain's list over it. Each list
/// draws its own rows in its own cells. The chain's copy of a row that both
/// show glides from the chat's place for it, and back on close. The chat's
/// copies of the chain's rows are hidden meanwhile, and the rest of the chat
/// blurs where it is.
@MainActor
final class TranscriptFocusPosition {
    private struct Chat {
        weak var list: UICollectionView?
        weak var kept: WidgetSurfaces?
        let pause: () -> Void
        let frame: (String) -> CGRect?
    }
    /// The chat's lists on screen, oldest first. It can have two, such as the
    /// old one fading out as a new one fades in, or the chat pushed over
    /// itself. The newest is the chat's, and the one before it once it leaves.
    private var chats: [Chat] = []
    var main: UICollectionView? { chats.last?.list }
    /// What the chat's rows keep, such as an unsent answer or opened details.
    /// The chain's copies read it too, so both draw the same.
    var kept: WidgetSurfaces? { chats.last?.kept }
    weak var focused: UICollectionView?
    let backdrop = ThreadBackdrop()
    var reduceMotion: () -> Bool = { UIAccessibility.isReduceMotionEnabled }
    /// Starts a handoff's animator. Tests hold it instead and step it to
    /// chosen fractions, so a busy runner cannot skip the frames they check.
    var runAnimation: (UIViewPropertyAnimator) -> Void = { $0.startAnimation() }
    /// The handoffs in flight, oldest first. A close during the opening adds
    /// its own and lets the first run on: UIKit sums them, so the rows turn
    /// back without a stop.
    private var animators: [UIViewPropertyAnimator] = []
    private weak var active: ThreadFocus?
    private(set) var handoffs = 0
    private var closing = false
    /// The rows of the chain, which the chat does not draw while it is open.
    private var chainRows: Set<String> = []
    private var opened = false
    var transitioning: Bool { !animators.isEmpty }

    /// Whether the chat's own copy of a row is hidden, as the chain draws it.
    func hides(_ id: String, in list: UICollectionView?) -> Bool {
        opened && list === main && chainRows.contains(id)
    }

    /// The chain's rows changed, such as when its page arrives.
    func hold(rows: [TranscriptRow]) {
        chainRows = Set(rows.map(\.id))
        if opened, !transitioning { hideChainRows() }
    }

    private func hideChainRows() {
        for (id, cell) in rowCells(main) { cell.contentView.alpha = hides(id, in: main) ? 0 : 1 }
    }

    /// A list of the chat is on screen. One already here keeps its place.
    func add(_ list: UICollectionView, kept: WidgetSurfaces, pause: @escaping () -> Void, frame: @escaping (String) -> CGRect?) {
        guard !chats.contains(where: { $0.list === list }) else { return }
        chats.append(Chat(list: list, kept: kept, pause: pause, frame: frame))
    }

    func pause() { chats.last?.pause() }

    /// A row's frame in the window, on the chat's list.
    func frame(_ id: String) -> CGRect? { chats.last?.frame(id) }

    func begin(_ focus: ThreadFocus) {
        active = focus
        closing = false
        // A field in a card would go on taking keys behind the chain. The
        // message box is outside the list and keeps its focus.
        main?.endEditing(true)
    }

    func ready(_ list: UICollectionView, for focus: ThreadFocus) {
        guard active === focus, focused !== list else { return }
        focused = list
        guard main != nil else { list.alpha = 1; return }
        move(opening: true) {}
    }

    func close(animated: Bool = true, _ completion: @escaping () -> Void) {
        guard !closing || !animated else { return }
        active = nil
        guard focused != nil, main != nil else { reset(); completion(); return }
        closing = true
        move(opening: false, animated: animated) { [weak self] in
            self?.focused = nil
            self?.closing = false
            completion()
        }
    }

    /// A drag takes over: the rows land at once.
    func finishForDrag() {
        for animator in animators where animator.state == .active {
            animator.stopAnimation(false)
            animator.finishAnimation(at: .end)
        }
    }

    /// A list left the screen.
    func detach(_ list: UICollectionView) {
        guard list === main || list === focused else { return chats.removeAll { $0.list === list } }
        for animator in animators where animator.state == .active { animator.stopAnimation(true) }
        animators.removeAll()
        if list === focused { reset() }
        chats.removeAll { $0.list === list }
        if list === focused { focused = nil }
    }

    /// The chat as it is with no chain open.
    private func reset() {
        opened = false
        chainRows = []
        backdrop.shown = false
        for cell in rowCells(main).values { cell.contentView.alpha = 1 }
    }

    /// The cells on screen that draw a row, by its id.
    private func rowCells(_ list: UICollectionView?) -> [String: TranscriptCell] {
        guard let list else { return [:] }
        let shown = list.visibleCells.compactMap { $0 as? TranscriptCell }.filter { $0.gap != nil && $0.frame.intersects(list.bounds) }
        return Dictionary(shown.compactMap { cell in cell.accessibilityIdentifier.map { ($0, cell) } }, uniquingKeysWith: { first, _ in first })
    }

    private func move(opening: Bool, animated: Bool = true, completion: @escaping () -> Void) {
        guard let main, let chain = focused else { return completion() }
        main.layoutIfNeeded()
        chain.layoutIfNeeded()
        let mine = rowCells(main), theirs = rowCells(chain)
        let reduced = reduceMotion()
        // From each row's place in the chain to its place in the chat. A row
        // only one list shows has nowhere to glide from, so it fades.
        // Under Reduce Motion every row that would move fades.
        let away = theirs.compactMapValues { cell -> CGFloat? in
            guard let y = cell.accessibilityIdentifier.flatMap({ mine[$0] })?.contentTop else { return nil }
            let distance = y - cell.contentTop
            return reduced && abs(distance) > 1 ? nil : distance
        }
        handoffs += 1
        let handoff = handoffs
        PerfProbe.count("threadHandoff")
        PerfProbe.sample("threadMatched", Double(away.count))
        let fading = chain.visibleCells.filter { cell in cell.accessibilityIdentifier.map { away[$0] == nil } ?? true }
        if opening {
            opened = true
            UIView.performWithoutAnimation {
                chain.alpha = 1
                for (id, distance) in away {
                    theirs[id]?.contentView.transform = CGAffineTransform(translationX: 0, y: distance)
                    mine[id]?.contentView.alpha = 0
                }
                for cell in fading { cell.contentView.alpha = 0 }
            }
        }
        let changes = { [chainRows] in
            for (id, distance) in away {
                theirs[id]?.contentView.transform = opening ? .identity : CGAffineTransform(translationX: 0, y: distance)
            }
            for cell in fading { cell.contentView.alpha = opening ? 1 : 0 }
            for (id, cell) in mine where away[id] == nil && chainRows.contains(id) { cell.contentView.alpha = opening ? 0 : 1 }
        }
        let finish = { [weak self] in
            // A close that began meanwhile finishes for both.
            guard let self, handoff == self.handoffs else { return }
            self.animators.removeAll()
            if opening {
                // Rows that reached the chain meanwhile are still in the chat.
                self.hideChainRows()
            } else {
                chain.alpha = 0
                self.reset()
            }
            completion()
        }
        guard animated, chain.window != nil else {
            for animator in animators where animator.state == .active { animator.stopAnimation(true) }
            UIView.performWithoutAnimation(changes)
            finish()
            return
        }
        withAnimation(reduced ? .easeInOut(duration: ThreadGlide.fade) : .smooth(duration: ThreadGlide.duration)) { backdrop.shown = opening }
        // Commit the starting places before UIKit reads them.
        CATransaction.flush()
        let animator = reduced
            ? UIViewPropertyAnimator(duration: ThreadGlide.fade, curve: .easeInOut)
            : UIViewPropertyAnimator(duration: 0, timingParameters: UISpringTimingParameters(duration: ThreadGlide.duration, bounce: 0))
        animator.addAnimations(changes)
        animator.addCompletion { _ in finish() }
        animators.append(animator)
        runAnimation(animator)
    }
}

private struct ThreadBackdropModifier: ViewModifier {
    let backdrop: ThreadBackdrop
    func body(content: Content) -> some View {
        content
            .blur(radius: backdrop.shown ? ThreadGlide.blur : 0)
            .opacity(backdrop.shown ? ThreadGlide.dim : 1)
    }
}

private struct ThreadFocusModifier: ViewModifier {
    let store: TranscriptStore
    let tasks: TaskChatsStore
    let composerFocused: Bool

    func body(content: Content) -> some View {
        content
            .modifier(ThreadBackdropModifier(backdrop: store.focusPosition.backdrop))
            .allowsHitTesting(store.threadFocus == nil)
            .accessibilityHidden(store.threadFocus != nil)
            .overlay {
                if let focus = store.threadFocus {
                    TranscriptList(store: focus.transcript, showsBackToBottom: false, composerFocused: composerFocused, alignTop: true, thread: focus, focusPosition: store.focusPosition, onBlankTap: { store.closeThread() }) { row, previous in
                        ConciergeListRow(row: row, info: store.sharedInfo(for: row, fallback: focus.transcript), store: store, tasks: tasks, top: TranscriptSpacing.top(row, after: previous), quotesInteractive: false)
                    }
                    .environment(\.threadFocusHitAreas, focus.hitAreas)
                }
            }
            .overlay(alignment: .top) {
                if let focus = store.threadFocus, focus.initial == .failed {
                    TopBanner(kind: .error, text: String(localized: "Couldn't load this chat"), actionTitle: String(localized: "Retry")) { store.retryThread() }
                        .padding(.top, 70)
                }
            }

    }
}

extension View {
    func threadFocus(store: TranscriptStore, tasks: TaskChatsStore, composerFocused: Bool) -> some View {
        modifier(ThreadFocusModifier(store: store, tasks: tasks, composerFocused: composerFocused))
    }
}

@MainActor
final class ThreadFocusHitAreas {
    private let views = NSHashTable<UIView>.weakObjects()
    func add(_ view: UIView) { views.add(view) }
    func contains(_ point: CGPoint) -> Bool {
        views.allObjects.contains { $0.window != nil && $0.convert($0.bounds, to: nil).contains(point) }
    }
}

extension EnvironmentValues {
    @Entry var threadFocusHitAreas: ThreadFocusHitAreas? = nil
}

private struct ThreadFocusHitArea: ViewModifier {
    @Environment(\.threadFocusHitAreas) private var areas
    func body(content: Content) -> some View {
        content.background { if areas != nil { ThreadFocusMarker(areas: areas) } }
    }
}

private struct ThreadFocusMarker: UIViewRepresentable {
    let areas: ThreadFocusHitAreas?
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        areas?.add(view)
        return view
    }
    func updateUIView(_ view: UIView, context: Context) {}
}

extension View {
    func threadFocusHitArea() -> some View { modifier(ThreadFocusHitArea()) }
}
