import UIKit
import Foundation
import Observation

extension ChatMessage {
    /// A live update can omit the reply chain, reaction or status already known to the chat.
    func keepingMetadata(from held: ChatMessage) -> ChatMessage {
        var next = self
        next.chatThreadId = chatThreadId ?? held.chatThreadId
        next.reaction = reaction ?? held.reaction
        next.status = status ?? held.status
        return next
    }
}

/// One chat's transcript: the Concierge chat or a task chat. It loads pages,
/// sends with an optimistic bubble, follows live events, and tracks whether the
/// agent is working.
@MainActor
@Observable
final class TranscriptStore {
    enum Kind { case concierge, task }

    let sessionId: String
    let kind: Kind
    private let backend: RomeBackend

    // The properties with a `didSet` are what `rows` is built from: each
    // change builds the rows again, once, so a read is a plain property read.
    private(set) var messages: [ChatMessage] = [] { didSet {
        rebuildRows()
        threadFocus?.updateHeld(messages, changedFrom: oldValue)
    } }
    private(set) var pending: [PendingSend] = [] { didSet {
        rebuildRows()
        threadFocus?.updatePending(pending)
    } }
    private(set) var loaded = false
    /// A read of the chat worked at least once (or it was made just now), so
    /// an empty transcript is a chat with nothing in it, not one that failed
    /// to load: only then do its empty-chat prompts show.
    private(set) var readOnce = false
    private(set) var loadError: APIError?
    /// A load the guardian started (Retry, or coming back to the chat) is on
    /// its way: the bar's Retry shows a spinner.
    private(set) var retrying = false
    /// Goes up each time a retry ends in failure: the bar shakes once.
    private(set) var retryFailures = 0
    /// The least time a retry's spinner shows, so an attempt that fails at
    /// once is still seen.
    @ObservationIgnored var retryHold: Duration = .seconds(1)
    /// Reads of the newest page that failed in a row, a read made while a
    /// retry waits not counted. One failure is often a blip, such as the
    /// network waking after the lock screen, so only the second in a row
    /// shows its bar: the automatic retry failed too.
    @ObservationIgnored private var failedLoads = 0
    /// How long the first try after a failed read waits; each next one waits
    /// twice as long, at most `autoRetryMost`.
    @ObservationIgnored var autoRetryFirst: Duration = .seconds(1)
    static let autoRetryMost: Duration = .seconds(30)
    @ObservationIgnored private var autoRetry: Task<Void, Never>?
    private(set) var loadingOlder = false
    private(set) var hasOlder = false
    /// The chat is running a turn.
    private(set) var running = false
    /// The running turn is one the guardian should see as typing (not a quiet background turn).
    private(set) var visibleTurn = false
    /// The turns the instance listed as running or queued at the last look.
    private(set) var activeTurns: [ActiveTurn] = []
    /// How often a chat showing its dots asks the instance whether its turn
    /// is over, in case the live event that says so never comes. The web's
    /// `TURN_POLL_FALLBACK_MS`.
    @ObservationIgnored var runningPollInterval: Duration = .seconds(30)
    /// How soon an approval card's read that failed is tried again, doubling
    /// up to 20 times this.
    @ObservationIgnored var approvalRetryInterval: Double = 3
    @ObservationIgnored private var runningPoll: Task<Void, Never>?
    /// `stop()` ran and `start()` has not since: no poll starts.
    @ObservationIgnored private var closed = false
    private(set) var activeTurnId: String?
    private(set) var stopping = false
    /// The guardian stopped the last turn. Cleared when a new turn starts.
    private(set) var stopped = false
    /// Bumps when a new message arrives, so the view can scroll or count it.
    private(set) var arrivals = 0
    /// What was unread when the chat opened, as far as the loaded pages
    /// show it. It stays while the chat is open, once read too. Nil when
    /// nothing was unread, and until the read mark is known.
    private(set) var unread: UnreadSummary? {
        didSet { if unread?.firstId != oldValue?.firstId { rebuildRows() } }
    }
    /// The first message that was unread when the chat opened: the rows put
    /// "New messages" above it. Nil also while the unread run may reach into
    /// an older page not loaded yet.
    var unreadFrom: String? { unread?.firstId }
    /// Whether the "N new messages" pill shows; one per open.
    let unreadPill = UnreadPill()
    /// What the guardian may well write next, as the server last said.
    private var promptSuggestion: String?
    /// The newest page was read since the chat opened or its socket came back.
    /// Until then a card that waits may be missing from `messages`.
    private var caughtUp = false
    /// It, while the composer may offer it: nothing runs, and no question,
    /// approval, reply or comment waits.
    var suggestion: String? {
        guard let promptSuggestion, caughtUp, !running, threadFocus == nil, quote == nil, comments.isEmpty,
              !TranscriptBuilder.waitsOnGuardian(messages, approval: approvalStatus) else { return nil }
        return promptSuggestion
    }
    /// A short line about an action that failed (Stop, an answer), shown for a few seconds.
    private(set) var notice: String?
    @ObservationIgnored private var noticeWork: Task<Void, Never>?

    /// Each approval as it stands, by approval id: as its card's message
    /// says once decided, or as the server answered a read.
    private(set) var approvals: [String: ApprovalRecord] = [:]
    /// How many cards on screen watch each approval.
    @ObservationIgnored private var approvalWatchers: [String: Int] = [:]
    /// Goes up each time a card's message changes what its approval says: a
    /// read asked before then is older than the message and is dropped.
    @ObservationIgnored private var approvalShown: [String: Int] = [:]
    private(set) var resolvingApproval: [String: Bool] = [:]
    private(set) var approvalErrors: [String: String] = [:]
    /// Answers sent this session, before the server echoes them.
    /// Each connect card's state, by row, kept while the card scrolls away.
    private(set) var connectPhases: [String: ConnectPhase] = [:]
    @ObservationIgnored private var connectRuns: [String: Task<Void, Never>] = [:]
    /// The instance's routines, for routine cards; nil until read, or when
    /// they cannot be read (a visitor, an error), which leaves the status out.
    private(set) var routines: [RoutineRef]?
    @ObservationIgnored private var routinesRead: (at: Date, task: Task<Void, Never>)?
    /// Tool calls fetched for an expanded tool summary, by trace message id.
    private(set) var toolCalls: [String: [ToolCall]] = [:]
    /// Traces whose tool calls could not be read; `loadToolCalls` tries again.
    private(set) var failedToolCalls: Set<String> = []

    private var cursor: String?
    private var tokens: [UUID] = []
    private var approvalReads: [String: Task<Void, Never>] = [:]
    /// What the rows do when acted on; the same object for the store's life.
    let actions = ChatActions()
    /// The message whose text is drawn selectable, if any.
    let textSelection = TextSelection()
    /// Where a send is kept until the server takes it.
    var drafts: ChatDrafts?
    /// Where the newest messages are kept across launches: the main Chat and
    /// topic chats only.
    var cache: TranscriptCache?
    /// The rows came from `cache`: the first fetch sets the paging and
    /// replaces what it covers.
    private var fromCache = false
    /// The read of the kept rows `showCached` started, until it lands.
    @ObservationIgnored private var cacheRead: Task<Void, Never>?
    /// A full read of the newest page set up the paging (or the chat was
    /// made just now, with nothing older). A failed first read can show its
    /// bar, and so count as loaded, before this.
    @ObservationIgnored private var pagingKnown = false
    /// How many messages a page holds, the newest page included.
    static let pageSize = 40

    // An open of a Concierge chat (`beginOpen`) until it closes (`endOpen`).
    /// Reads the chat's read mark before the open marks it read.
    @ObservationIgnored private var openRead: Task<Void, Never>?
    /// The read mark at open, in whole seconds; nil until read, or when none.
    @ObservationIgnored private var openMark: Int?
    /// The rows hold what the chat held at open: the first fetch since is in.
    @ObservationIgnored private var openFetched = false
    /// When the newest message the rows held at open was made, in whole
    /// seconds; `Int.min` when they held none. Set with `openFetched`: a
    /// message made after it arrived live, and is never unread.
    @ObservationIgnored private var openedThrough = Int.min
    /// What was unread at open, fixed once the read mark and the rows held at
    /// open are both known.
    @ObservationIgnored private var openUnread: UnreadAtOpen.Snapshot?
    /// The longest a read waits for the read mark.
    @ObservationIgnored var readMarkWait: Duration = .seconds(2)
    /// `start()` ran and no fetch has worked since.
    @ObservationIgnored private var needsFetch = true
    private var resyncWork: Task<Void, Never>?
    private var resyncAgain = false
    /// What the next read in `refresh` asks besides the newest page. Asks
    /// that come while a read runs add up, and the read after it covers them.
    @ObservationIgnored private var refreshReadsTurns = false
    @ObservationIgnored private var refreshReadsChat = false
    /// Whether the last read of the newest page worked.
    @ObservationIgnored private var lastReadWorked = false

    /// Share mode and the chat's share links.
    let share: ChatShareFlow
    /// The chat's working folders.
    let folders: ChatFolders

    init(sessionId: String, kind: Kind, backend: RomeBackend) {
        self.sessionId = sessionId
        self.kind = kind
        self.backend = backend
        share = ChatShareFlow(backend: backend)
        folders = ChatFolders(chatId: sessionId, backend: backend)
        share.chat = self
        actions.store = self
        folders.say = { [weak self] in self?.say($0) }
        folders.queue = { [weak self] save in
            self?.waiting.append(.folders(save))
            self?.advance()
        }
    }

    /// Answers given to cards, as stored.
    var answers: [String: JSONValue] {
        TranscriptBuilder.answers(in: messages)
    }

    /// What the transcript draws, built again whenever one of its inputs
    /// changes (`rebuildRows`), never on a read.
    private(set) var rows: [TranscriptRow] = []
    /// Whether there are no rows: what a screen reads that only needs to
    /// know that, so a new row does not draw it again.
    private(set) var rowsEmpty = true
    /// What each text row draws from its message, built with the rows.
    private(set) var rowInfo: [String: RowInfo] = [:]

    func info(for row: TranscriptRow) -> RowInfo { rowInfo[row.id] ?? RowInfo() }

    /// A shared bubble keeps the quote it already displayed in the main list.
    /// A backfilled row absent there takes its metadata from the focused page.
    func sharedInfo(for row: TranscriptRow, fallback: TranscriptStore) -> RowInfo {
        rowInfo[row.id] ?? fallback.info(for: row)
    }


    /// A merge changes the messages and the sends together: one rebuild after both.
    @ObservationIgnored private var rowsHeld = false

    private func rebuildRows() {
        guard !rowsHeld else { return }
        PerfProbe.count("rowBuild")
        let answers = answers
        let built = TranscriptBuilder.rows(
            messages: visibleMessages,
            pending: pending,
            answers: answers,
            options: .init(showTools: kind == .task, showNotices: kind == .concierge, typing: showsTyping, unreadFrom: unreadFrom)
        )
        // An equal list is not stored: no reader is told of a change that is none.
        if built != rows { rows = built }
        if built.isEmpty != rowsEmpty { rowsEmpty = built.isEmpty }
        let infos = RowInfo.build(rows: built, messages: messages, pending: pending, kind: kind)
        if infos != rowInfo { rowInfo = infos }
    }

    /// The dots are the only part of the rows that how the turn writes
    /// decides: the rows change only when they come or go.
    private func typingInputChanged() {
        if showsTyping != (rows.last == .typing) { rebuildRows() }
    }

    /// How the running turn shows the typing dots, as the server last said
    /// (`message_writing`); nil when no turn runs.
    private(set) var writing: (turnId: String, mode: WritingMode, writing: Bool)? { didSet { typingInputChanged() } }
    /// New messages of a `simulated` turn waiting behind the dots, oldest
    /// first, each with how long it waits.
    private(set) var held: [(id: String, wait: Duration)] = [] { didSet { rebuildRows() } }
    @ObservationIgnored private var holdWork: Task<Void, Never>?

    /// Whether the Chat shows its typing dots: the Concierge is writing a
    /// message (docs/domains/chats.md#reaction). The server alone says
    /// so: while an `exact` turn writes, or while a `simulated` turn's new
    /// message waits behind them. 👀 on the guardian's message says it started.
    var showsTyping: Bool {
        guard kind == .concierge else { return false }
        if !held.isEmpty { return true }
        guard let writing else { return false }
        return writing.mode == .exact && writing.writing
    }

    /// How long a `simulated` turn's message waits: 5 ms a character, 0.5 to 1 s.
    nonisolated static func simulatedWait(_ message: ChatMessage) -> Duration {
        let length = message.parts.compactMap(\.textContent).reduce(0) { $0 + $1.count }
        return .milliseconds(min(1000, max(500, length * 5)))
    }

    /// A new message of the `simulated` turn, arriving live after every
    /// message held, waits behind the dots, after any already waiting. A
    /// quiet turn's first message never waits: it shows no dots until it
    /// has said something.
    private func hold(_ message: ChatMessage, after newest: Date?) {
        guard kind == .concierge, loaded, let writing, writing.mode == .simulated,
              !message.isUser, !message.isTrace, message.turnId == writing.turnId else { return }
        if let newest, message.date < newest { return }
        guard TranscriptBuilder.isReply(message, parts: message.parts) else { return }
        let quiet = activeTurns.contains { ($0.turnId == writing.turnId || $0.agentTurnId == writing.turnId) && $0.quiet == true }
        if quiet, !messages.contains(where: { $0.turnId == writing.turnId && !$0.isUser && !$0.isTrace }) { return }
        held.append((message.id, Self.simulatedWait(message)))
        releaseHeld()
    }

    private func releaseHeld() {
        guard holdWork == nil, let head = held.first else { return }
        holdWork = Task { [weak self] in
            try? await Task.sleep(for: head.wait)
            guard let self else { return }
            self.holdWork = nil
            if self.held.first?.id == head.id { self.held.removeFirst() }
            self.releaseHeld()
        }
    }

    /// The first message the guardian wrote, which for a task chat is the brief
    /// from Concierge. Unknown until the oldest page is held.
    var brief: ChatMessage? {
        guard !hasOlder else { return nil }
        return messages.first { $0.isUser && $0.parts.contains { $0.textContent != nil } }
    }

    // MARK: Loading

    func start() {
        guard tokens.isEmpty else { return }
        closed = false
        needsFetch = true
        promptSuggestion = nil
        caughtUp = false
        tokens.append(backend.events.subscribe(LiveTopic.chat(sessionId)) { [weak self] event in
            self?.handle(event)
        })
        tokens.append(backend.events.subscribe(LiveTopic.chatStatus) { [weak self] event in
            // The chat's own topic says when to read again: one refetch, not two.
            if case .reconnected = event { return }
            self?.handle(event)
        })
        // Entering a chat whose load failed tries again where it shows: the
        // bar's spinner runs at once, never a Retry left from before. Else the
        // read joins one already asked for, as by the push that opened the chat.
        if loadFailed { retryLoad() } else { resync() }
    }

    /// A chat made just now holds nothing yet: it counts as loaded at once,
    /// so its first message shows in the list instead of behind a spinner
    /// while the first fetch runs.
    func beginEmpty() {
        guard !loaded else { return }
        loaded = true
        readOnce = true
        hasOlder = false
        pagingKnown = true
    }

    /// Shows the rows kept from last time, before anything is fetched. They
    /// are read off the main actor and land a moment later, unless a fetch or
    /// a live message landed first. The first fetch merges into them by id,
    /// so nothing moves that is still there.
    func showCached() {
        guard !loaded, messages.isEmpty, cacheRead == nil, let cache else { return }
        let chat = sessionId
        cacheRead = Task { [weak self] in
            let kept = await cache.messages(chat: chat)
            guard let self else { return }
            self.cacheRead = nil
            guard let kept, !self.loaded, self.messages.isEmpty else { return }
            self.commit(kept, persist: false)
            self.loaded = true
            self.hasOlder = false
            self.fromCache = true
        }
    }

    /// Waits until the rows `showCached` reads have landed, or were not used.
    func cachedShown() async {
        await cacheRead?.value
    }

    func stop() {
        closeThread(animated: false)
        for token in tokens { backend.events.unsubscribe(token) }
        tokens = []
        for read in approvalReads.values { read.cancel() }
        approvalReads = [:]
        approvalWatchers = [:]
        closed = true
        runningPoll?.cancel()
        runningPoll = nil
        resyncWork?.cancel()
        resyncWork = nil
        autoRetry?.cancel()
        autoRetry = nil
        // A blip before it left says nothing about the next visit.
        failedLoads = 0
        // Off the screen nothing waits, so a return replays no dots. The
        // turn's writing state stays: the server says it once, and a return
        // mid-turn shows the dots it still means; the turn's end clears it.
        holdWork?.cancel()
        holdWork = nil
        held = []
        endOpen()
    }

    /// Stops the store for good: its workspace closes, its chat goes, or
    /// the workspace lets go of it (`mayBeDropped`). A screen that comes
    /// back starts a store with `start()` after a `stop()`.
    func close() {
        stop()
    }

    /// Nothing would be lost if the workspace let go of this store: no
    /// screen runs it, no send or model pick is held or on its way, and
    /// no share is open. Reopened, the chat loads again (a topic chat from
    /// the copy kept on disk first).
    var mayBeDropped: Bool {
        tokens.isEmpty && !onScreen && pending.isEmpty && resending.isEmpty && pickingModel == nil
            && !share.isSelecting && !share.coversChat && !share.creating
    }

    /// `readsTurns`: whether the running turn is asked too. A read for a turn
    /// that just ended leaves it out: the event already said it ended.
    func reload(readsTurns: Bool = true) async {
        await readResends()
        do {
            let page = try await backend.messages(sessionId: sessionId, before: nil, limit: Self.pageSize)
            // Keeps the pages already loaded, so a reload never puts the
            // older-page spinner back on top; a page that shares nothing with
            // them starts the history over (`mergeLatest`).
            let known = Set(messages.map(\.id))
            let wasLoaded = loaded
            // The server wins over the copy kept on disk: a kept row the page
            // does not hold was deleted.
            mergeLatest(page, dropsUnlisted: fromCache)
            // Replies a refetch brings count like live ones: the list marks
            // the back-to-bottom button for a guardian reading further up.
            if wasLoaded, page.messages.contains(where: { !known.contains($0.id) && !$0.isUser && !$0.isTrace }) {
                arrivals += 1
            }
            if !pagingKnown || fromCache {
                cursor = page.nextCursor
                hasOlder = page.nextCursor != nil
                fromCache = false
                pagingKnown = true
            }
            loaded = true
            readOnce = true
            loadWorked()
            needsFetch = false
            // One asked for meanwhile, as by a reconnect, may bring more.
            if !resyncAgain { caughtUp = true }
            if openRead != nil, !openFetched {
                openFetched = true
                openedThrough = UnreadAtOpen.newest(in: page.messages)
                settleUnread()
            }
            lastReadWorked = true
            if readsTurns { await refreshRunning() }
        } catch let error as APIError {
            lastReadWorked = false
            readFailed(error)
        } catch {
            lastReadWorked = false
        }
    }

    private func loadWorked() {
        loadError = nil
        failedLoads = 0
        autoRetry?.cancel()
        autoRetry = nil
    }

    /// A failed read of the newest page shows only when the one before it
    /// failed too; until then a chat that never loaded keeps its spinner.
    /// While a screen runs the store, the read is tried again by itself
    /// after 1, 2, 4… seconds, at most 30, until one works.
    private func readFailed(_ error: APIError) {
        // A read that fails while a retry waits is part of the same blip:
        // coming back in front reads once at once and once more as the
        // socket confirms, and both meet the same network.
        if autoRetry == nil { failedLoads += 1 }
        // A lost session or Chat turned off is no blip: it shows at once, and
        // the session's own renewal, not a retry, deals with it.
        let retries = error != .unauthorized && error != .conciergeOff
        if !retries || failedLoads >= 2 {
            loadError = error
            loaded = true
        }
        guard retries, !tokens.isEmpty, autoRetry == nil else { return }
        let wait = min(autoRetryFirst * (1 << min(failedLoads - 1, 5)), Self.autoRetryMost)
        autoRetry = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled, let self else { return }
            self.autoRetry = nil
            self.resync()
        }
    }

    /// Reads the newest page again through the one read `refresh` runs, and
    /// says whether it worked. `readsTurns`: the running turn is asked too.
    @discardableResult
    func refreshLatest(readsTurns: Bool = false) async -> Bool {
        refresh(readsTurns: readsTurns, readsChat: false)
        await resyncWork?.value
        return lastReadWorked
    }

    /// Fetches the page before the oldest message held and puts it above the
    /// rows at once: the list keeps the rows in view where they are.
    func loadOlder() async {
        guard hasOlder, !loadingOlder, let cursor else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        guard let page = try? await backend.messages(sessionId: sessionId, before: cursor, limit: Self.pageSize) else { return }
        // A reload that found a gap started the history over while this ran;
        // a page from the old cursor would leave a hole in it.
        guard self.cursor == cursor else { return }
        PerfProbe.count("olderPlaced")
        prepend(page.messages)
        self.cursor = page.nextCursor
        hasOlder = page.nextCursor != nil
        summarizeUnread()
    }

    func markRead() {
        guard threadFocus == nil else { return }
        // A read before the open's read mark is known would erase it.
        let waiting = openRead
        Task {
            if let waiting {
                await waiting.value
                // The chat closed, or opened again, while it waited: a read
                // now would clear messages the guardian never saw.
                guard openRead == waiting else { return }
            }
            await backend.markRead(sessionId: sessionId)
        }
    }

    /// Whether the guardian sees this chat now. The main Chat stays mounted,
    /// hidden, under the other pages, so being mounted is not being seen:
    /// its replies count as read only while it shows, and once it shows again.
    var onScreen = false {
        didSet {
            // The main Chat stays mounted under other pages, so its list
            // never disappears: going off screen ends select mode instead.
            if !onScreen { textSelection.end() }
            if onScreen, !oldValue {
                beginOpen()
                markRead()
            }
        }
    }

    /// The chat opened: the main Chat came on screen after being left, or a
    /// topic chat's screen appeared. Reads the chat's read mark before the
    /// open marks it read, so the rows can show where the unread messages
    /// start. `markRead` waits for it, at most `readMarkWait`. Once an open:
    /// a second call does nothing until `endOpen()`.
    func beginOpen() {
        guard kind == .concierge, openRead == nil else { return }
        // A store that runs and fetched since it started is current; else
        // what it holds waits for the next fetch.
        openFetched = loaded && !needsFetch && !tokens.isEmpty
        openedThrough = openFetched ? UnreadAtOpen.newest(in: messages) : .min
        let backend = backend
        let sessionId = sessionId
        let wait = readMarkWait
        openRead = Task { [weak self] in
            let read = Task { await backend.readMark(sessionId: sessionId) }
            let timer = Task {
                try? await Task.sleep(for: wait)
                read.cancel()
            }
            let mark = await read.value
            timer.cancel()
            guard let self, !Task.isCancelled else { return }
            self.openMark = RomeDate.parse(mark).map { UnreadAtOpen.second($0) }
            self.settleUnread()
        }
    }

    /// The app went to the background: coming back in front opens the chat
    /// again (`chatShown`), and that open waits for the catch-up read that
    /// brings what arrived meanwhile.
    func leftForBackground() {
        guard kind == .concierge else { return }
        endOpen()
        needsFetch = true
    }

    /// The chat closed: the line goes, and the next open looks again.
    func endOpen() {
        openRead?.cancel()
        openRead = nil
        openMark = nil
        openFetched = false
        openedThrough = .min
        openUnread = nil
        unread = nil
        unreadPill.reset()
    }

    /// Fixes what was unread at open, once the read mark and the rows held
    /// at open are both known.
    private func settleUnread() {
        guard openUnread == nil, openFetched, let openMark else { return }
        openUnread = UnreadAtOpen.Snapshot(mark: openMark, through: openedThrough)
        summarizeUnread()
    }

    private func summarizeUnread() {
        unread = openUnread.flatMap { UnreadAtOpen.summary(in: messages, at: $0, hasOlder: hasOlder) }
        // No line drawn yet, the run going on into an older page: the pill
        // shows as for a line above the screen.
        if let unread, unread.firstId == nil { unreadPill.dividerAbove(true) }
    }

    /// The pill was tapped: older pages come in until the line is drawn,
    /// then the transcript brings it to the top. A run that cannot be
    /// found says so briefly.
    func revealUnread() async {
        guard unread != nil else { return }
        var stalled = 0
        // The chat closing ends the search: `endOpen()` drops `unread`.
        while unread != nil, unreadFrom == nil, hasOlder, stalled < 2 {
            let before = messages.count
            await loadOlder()
            if messages.count == before {
                stalled += 1
                try? await Task.sleep(for: .milliseconds(150))
            } else {
                stalled = 0
            }
        }
        guard unread != nil else { return }
        guard unreadFrom != nil else {
            say(String(localized: "Can't find where the new messages start"))
            return
        }
        jumpTarget = TranscriptRow.unreadDivider.id
        jumps += 1
    }

    /// New replies came in, or the list appeared: read, if the chat shows.
    func arrived() {
        if onScreen && threadFocus == nil { markRead() }
    }

    // The server sends every message list in its final order, and the store never
    // sorts: a page is held as it came, an older page goes above the held
    // messages, a live message goes last in the order it arrived, and a message
    // already held is replaced where it stands. The order is right after a reload.

    /// The photos this phone just sent, put in memory where the stored
    /// message's tiles look for them, so they do not download what the phone has.
    static func keepSentPhotos(_ photos: [ComposerImage], of message: ChatMessage) {
        let raw = message.parts.compactMap(\.textContent).first ?? ""
        let files = UploadLines.split(raw).uploads
        // The instance lists them in the order they were sent.
        guard files.count == photos.count else { return }
        let width = files.count == 1 ? ImageThumbnailWidths.chat : ImageThumbnailWidths.smallTile
        for (photo, upload) in zip(photos, files) {
            if let thumbnail = photo.thumbnail {
                StoredImageCache.shared.seed(UserImageTile.cacheName(upload, width: width), image: thumbnail)
            }
        }
    }

    /// Holds `next` as the messages, and keeps a copy on disk.
    private func commit(_ next: [ChatMessage], persist: Bool = true) {
        rowsHeld = true
        defer {
            rowsHeld = false
            rebuildRows()
        }
        if next != messages {
            takeShownApprovals(next)
            messages = next
        }
        let stored = Set(messages.map(\.id))
        if pending.contains(where: { stored.contains($0.id) }) {
            for send in pending where stored.contains(send.id) && !send.images.isEmpty {
                if let message = messages.first(where: { $0.id == send.id }) { Self.keepSentPhotos(send.images, of: message) }
            }
            pending.removeAll { stored.contains($0.id) }
        }
        if persist { cache?.save(chat: sessionId, messages: messages) }
    }

    /// An older page goes above the held messages. A held message it carries
    /// again, such as the trace of a turn on both pages, takes the page's place.
    private func prepend(_ older: [ChatMessage]) {
        let ids = Set(older.map(\.id))
        commit(older + messages.filter { !ids.contains($0.id) })
    }

    /// The newest page, or one that reaches down from it: it replaces the held
    /// messages from its first held message (not a trace) onward, and what
    /// stands above stays. A held message after it that it does not carry, such
    /// as a live one the server read too early, stays after it, unless
    /// `dropsUnlisted`. A page that shares no message with the held ones while
    /// older messages remain leaves a gap behind it: the history starts over
    /// from the page, and the paging follows its cursor. Every refresh of the
    /// newest page goes through here, so they all follow the one rule.
    private func mergeLatest(_ page: MessagePage, dropsUnlisted: Bool = false) {
        threadFocus?.catchUp(page.messages)
        let ids = Set(page.messages.map(\.id))
        let heldIDs = Set(messages.map(\.id))
        guard let anchor = page.messages.first(where: { !$0.isTrace && heldIDs.contains($0.id) }),
              let at = messages.firstIndex(where: { $0.id == anchor.id })
        else {
            if !messages.isEmpty, page.nextCursor != nil {
                commit(page.messages)
                cursor = page.nextCursor
                hasOlder = true
            } else {
                commit(page.messages + (dropsUnlisted ? [] : messages.filter { !ids.contains($0.id) }))
            }
            return
        }
        let above = messages[..<at].filter { !ids.contains($0.id) }
        let below = dropsUnlisted ? [] : messages[at...].filter { !ids.contains($0.id) }
        commit(above + page.messages + below)
    }

    // MARK: Live events

    private func handle(_ event: LiveEvent) {
        threadFocus?.handle(event, sessionId: sessionId)
        switch event {
        case .messageInsert(var message, let rewritten) where message.sessionId == sessionId:
            let index = messages.firstIndex { $0.id == message.id }
            if let index {
                message = message.keepingMetadata(from: messages[index])
            }
            // The reply chain may hold a message outside the chat's loaded pages.
            threadFocus?.receive(message, rewritten: rewritten)
            if let index {
                var next = messages
                next[index] = message
                commit(next)
            } else if !rewritten {
                hold(message, after: messages.map(\.date).max())
                commit(messages + [message])
                if !message.isUser, !message.isTrace { arrivals += 1 }
            }
        case .messageWriting(let id, let turnId, let mode, let isWriting) where id == sessionId:
            writing = (turnId, mode, isWriting)
        case .sessionRunning(let id, let isRunning) where id == sessionId:
            if isRunning != running || isRunning {
                Task { await refreshRunning(hint: isRunning) }
            }
            // A turn started: its message may come from another device, which
            // the server never announces. A turn ended: its trace summary and
            // reply are final now. Either way the read asks only for the page,
            // and in a task chat for its model and effort too: a new depth
            // comes with the turn it is for.
            refresh(readsTurns: false, readsChat: kind == .task)
            // Rome may have changed them in the turn that ended.
            if !isRunning { Task { await folders.readAgain() } }
        case .reaction(let id, let messageId, let reaction) where id == sessionId:
            if let index = messages.firstIndex(where: { $0.id == messageId }) {
                messages[index].reaction = reaction
            }
        case .status(let id, let messageId, let status) where id == sessionId:
            if let index = messages.firstIndex(where: { $0.id == messageId }) {
                messages[index].status = status
            }
        case .cardSettled(let id, let card) where id == sessionId:
            settle(card)
        case .promptSuggestion(let id, let text) where id == sessionId:
            promptSuggestion = text
        case .reconnected:
            // The server sends the one that still holds after this.
            promptSuggestion = nil
            caughtUp = false
            resync()
            // A watched card may sit on a page older than the reload.
            for id in approvalWatchers.keys { startReads(id) }
        default:
            break
        }
    }

    /// Puts a settled card in place of the card of every part that shows it.
    func settle(_ card: JSONValue) {
        editMessages { messages in
            for index in messages.indices {
                if let content = TaskAskCard.settling(content: messages[index].content, with: card) {
                    messages[index].content = content
                }
            }
        }
    }

    /// Changes several messages at once, so the rows are built once for all.
    private func editMessages(_ edit: (inout [ChatMessage]) -> Void) {
        var edited = messages
        edit(&edited)
        if edited != messages { messages = edited }
    }

    /// Shows an answer or a decision the instance took before it announces
    /// it: the cards that show `id` take `outcome`.
    private func settle(kind: String, id: String, outcome: JSONValue) {
        editMessages { messages in
            for index in messages.indices {
                if let content = TaskAskCard.settling(content: messages[index].content, kind: kind, id: id, outcome: outcome) {
                    messages[index].content = content
                }
            }
        }
    }

    var threadFocus: ThreadFocus?
    @ObservationIgnored let focusPosition = TranscriptFocusPosition()
    @ObservationIgnored private var threadEpoch = 0

    func openThread(from messageId: String, row: String, original: String) async {
        guard threadFocus == nil else { return }
        focusPosition.pause()
        let root = message(messageId)?.chatThreadId ?? messageId
        let y = focusPosition.frame(row)?.minY
        let gap = rows.firstIndex(where: { $0.id == row }).map { index in
            TranscriptSpacing.top(rows[index], after: index > 0 ? rows[index - 1] : nil)
        } ?? 0
        let focus = ThreadFocus(sessionId: sessionId, anchor: messageId, row: row,
                                bubbleY: y.map { $0 + gap },
                                page: ThreadPage(messages: ThreadFocus.memory(messages, root: root, anchor: messageId), hasOlder: true, hasNewer: true),
                                backend: backend, pending: true, root: root, original: original)
        focusPosition.begin(focus)
        threadFocus = focus
        focus.updatePending(pending)
        await readThread(focus, original: original)
    }

    private func readThread(_ focus: ThreadFocus, original: String) async {
        let epoch = threadEpoch
        do {
            let page = try await backend.threadPage(sessionId: sessionId, anchor: focus.anchor, before: nil, after: nil, limit: 10)
            guard !Task.isCancelled, epoch == threadEpoch, threadFocus === focus else { return }
            focus.hydrate(page)
        } catch {
            guard !Task.isCancelled, epoch == threadEpoch, threadFocus === focus else { return }
            switch error as? APIError {
            case .notFound, .unauthorized, .conciergeOff, .server(status: 403, message: _):
                closeThread(animated: false)
                if error as? APIError == .notFound { await reveal(quoted: original) }
            default:
                focus.failed()
            }
        }
    }

    func retryThread() {
        guard let focus = threadFocus, focus.initial == .failed else { return }
        focus.retry()
        Task { await readThread(focus, original: focus.original) }
    }

    func closeThread(animated: Bool = true) {
        threadEpoch += 1
        guard let focus = threadFocus else { return }
        focusPosition.close(animated: animated) { [weak self, weak focus] in
            guard let self, let focus, self.threadFocus === focus else { return }
            self.threadFocus = nil
        }
    }

    func holdThreadMessages(_ next: [ChatMessage]) {
        commit(next, persist: false)
    }

    /// The chat's sends a focused chain draws as its own: their Retry and
    /// Delete still act on the chat, which holds them.
    func holdThreadPending(_ next: [PendingSend]) {
        let stored = Set(messages.map(\.id))
        let next = next.filter { !stored.contains($0.id) }
        if next != pending { pending = next }
    }

    /// A message's Share. Turns are picked on the chat itself, so a chain in
    /// focus closes first, and gives the turn of a message only it holds.
    func beginShare(fromRow rowId: String) {
        guard let focus = threadFocus else { return share.begin(fromRow: rowId) }
        let turn = ShareTurns(messages: focus.transcript.messages, rows: focus.transcript.rows).turnOfRow[rowId]
            ?? share.turns?.turnOfRow[rowId]
        closeThread()
        share.begin(turn: turn)
    }

    // MARK: Report

    /// The reply the Report sheet is open on.
    var reporting: ReportTarget?

    /// A reply's Report: the sheet opens on it.
    func beginReport(messageId: String, text: String) {
        reporting = ReportTarget(chatId: sessionId, messageId: messageId, text: text)
    }

    /// Sends the report as feedback, with the reply's ids and words, so it
    /// reaches the same triage as Settings' Send feedback (App Review
    /// guideline 1.2).
    func sendReport(_ target: ReportTarget, note: String) async throws {
        try await backend.sendFeedback(target.body(note: note), context: target.context)
    }

    // MARK: Replies

    /// The message the guardian replies to, quoted in the reply bar above the
    /// composer (docs/domains/chats.md#chat-thread). The reply goes with the
    /// next send.
    private(set) var quote: ReplyTarget?
    /// A message shown tinted: the original a quote led to.
    private(set) var tinted: String?
    /// Goes up when the transcript should bring `jumpTarget` into view.
    private(set) var jumps = 0
    private(set) var jumpTarget: String?
    @ObservationIgnored private var untint: Task<Void, Never>?

    /// An explicit reply wins over the focused chain's implicit send target.
    var composerReply: ReplyTarget? { quote ?? threadFocus?.reply.map { ReplyTarget(messageId: $0.id) } }

    /// Whether the reply bar shows.
    var showsQuoteBar: Bool { quote != nil }

    /// The quoted message, when it is held.
    var quotedMessage: ChatMessage? {
        quote.flatMap { threadFocus?.transcript.message($0.messageId) ?? message($0.messageId) }
    }

    /// Reply on a message, from the menu of its `row`: the reply bar
    /// quotes it.
    func reply(to messageId: String, row: String? = nil) {
        guard kind == .concierge, message(messageId) != nil || threadFocus?.transcript.message(messageId) != nil else { return }
        quote = ReplyTarget(messageId: messageId)
        replyRow = row ?? rows.first(where: { $0.messageId == messageId })?.id
        replies += 1
    }

    /// Goes up on each Reply: the composer takes the keyboard, and the list
    /// keeps `replyRow` in view instead of going to the bottom.
    private(set) var replies = 0
    /// The row the last Reply was picked on.
    private(set) var replyRow: String?

    /// The reply bar's ✕: the reply goes.
    func cancelQuote() {
        quote = nil
    }

    func dismissQuote() {
        cancelQuote()
    }

    /// A restored draft was written as a reply: the reply bar comes back.
    func restoreReply(_ target: ReplyTarget) {
        guard kind == .concierge else { return }
        quote = target
    }

    // MARK: Comments

    /// The comments on selected text waiting in the composer for the next
    /// send (docs/domains/chats.md#comment), as chips beside the reply bar.
    private(set) var comments: [CommentDraft] = []
    /// Ask Rome on a selection, or a chip tapped to edit: the note card is up.
    var askingRome: AskRomeRequest?

    /// Whether a selection in this chat offers Ask Rome: a Concierge chat,
    /// whose messages take a Reply.
    var takesComments: Bool { kind == .concierge }

    /// Ask Rome on `text` selected in the message `messageId`: the note card
    /// opens for a new comment. Past the most a message takes, it says so.
    func askRome(messageId: String, text: String) {
        guard takesComments else { return }
        let quote = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !quote.isEmpty else { return }
        guard comments.count < CommentDraft.maxComments else {
            say(String(localized: "A message takes at most \(CommentDraft.maxComments) comments. Send these first."))
            return
        }
        let original = threadFocus?.transcript.message(messageId) ?? message(messageId)
        let author = original.map { $0.isUser ? ($0.sender?.kind == "automated" ? "automated" : "guardian") : "agent" }
        textSelection.end()
        askingRome = AskRomeRequest(comment: CommentDraft(quotes: [CommentDraft.Quote(messageId: messageId, text: quote, author: author, name: author == "automated" ? original?.sender?.name : nil)], note: ""), editing: false)
    }

    /// A chip tapped: its note card opens to edit it.
    func editComment(_ id: UUID) {
        guard let comment = comments.first(where: { $0.id == id }) else { return }
        askingRome = AskRomeRequest(comment: comment, editing: true)
    }

    /// The note card's Add or Save.
    func saveComment(_ comment: CommentDraft) {
        askingRome = nil
        if let index = comments.firstIndex(where: { $0.id == comment.id }) {
            comments[index] = comment
        } else if comments.count < CommentDraft.maxComments {
            comments.append(comment)
        }
    }

    /// A chip's ✕, or Delete on its card.
    func removeComment(_ id: UUID) {
        if askingRome?.comment.id == id { askingRome = nil }
        comments.removeAll { $0.id == id }
    }

    /// The comments went out with a send, or a restored draft brings them back.
    func setComments(_ next: [CommentDraft]) {
        guard takesComments || next.isEmpty else { return }
        comments = CommentDraft.fitting(next).taken
    }

    /// How many older pages a tap on a quote loads before it gives up.
    static let quotePages = 10

    /// A quote with a containing row opens that message's chain. Without a
    /// row, it reveals the original.
    func quoteAction(original: String, from: String? = nil, row: String? = nil) -> (() -> Void)? {
        guard kind == .concierge else { return nil }
        return { [weak self] in
            guard let self else { return }
            if from != nil && row != nil { self.focusPosition.pause() }
            Task {
                if let from, let row {
                    await self.openThread(from: from, row: row, original: original)
                } else {
                    await self.reveal(quoted: original)
                }
            }
        }
    }

    /// Brings the quoted message into view, paging older history in until it is held.
    func reveal(quoted messageId: String) async {
        var pages = 0
        while message(messageId) == nil, hasOlder, pages < Self.quotePages {
            let before = messages.count
            await loadOlder()
            pages += 1
            // A page that brings nothing ends the search.
            if messages.count == before { break }
        }
        if message(messageId) != nil { jump(to: messageId) }
    }

    /// Brings the message with a task's card into view and tints it. One not
    /// held yet comes in one read that reaches down to it; one not found
    /// says so briefly.
    func revealCard(_ messageId: String) async {
        if message(messageId) == nil,
           let page = try? await backend.messages(sessionId: sessionId, through: messageId, limit: Self.pageSize) {
            // From the newest down past the card, so no gap opens above what is held.
            mergeLatest(page)
            if message(messageId) != nil {
                cursor = page.nextCursor
                hasOlder = page.nextCursor != nil
            }
        }
        guard message(messageId) != nil else {
            say(String(localized: "Could not find the card"))
            return
        }
        jump(to: messageId)
    }

    /// Brings a held message into view and tints it for a moment.
    func jump(to messageId: String) {
        jumpTarget = messageId
        jumps += 1
        tint(messageId, for: .seconds(2))
    }

    private func tint(_ messageId: String?, for duration: Duration? = nil) {
        untint?.cancel()
        tinted = messageId
        guard let duration, messageId != nil else { return }
        untint = Task { [weak self] in
            try? await Task.sleep(for: duration)
            guard !Task.isCancelled else { return }
            self?.tinted = nil
        }
    }

    /// The stored messages drawn: a message sent again gives way to its new
    /// copy, both while the copy is on its way and once it is stored.
    var visibleMessages: [ChatMessage] {
        let hidden = resentOriginals.union(held.map(\.id))
        return hidden.isEmpty ? messages : messages.filter { !hidden.contains($0.id) }
    }

    /// A stored message, by id.
    func message(_ id: String) -> ChatMessage? {
        messages.first { $0.id == id }
    }

    /// Reloads after events may have been missed. A reconnect or a return may
    /// follow a change of the default made elsewhere: whether the chat is
    /// pinned is read again too.
    func resync() {
        refresh(readsTurns: true, readsChat: true)
    }

    /// The one way the newest page is read again: opening the chat, a resume,
    /// a push tap, a turn's end, a send and a stop all come here. A burst of
    /// requests shares one read, plus one more for requests that came while
    /// it ran, so only one read is ever on its way.
    private func refresh(readsTurns: Bool, readsChat: Bool) {
        refreshReadsTurns = refreshReadsTurns || readsTurns
        refreshReadsChat = refreshReadsChat || readsChat
        guard resyncWork == nil else {
            resyncAgain = true
            return
        }
        resyncWork = Task {
            await Task.yield()
            repeat {
                resyncAgain = false
                let turns = refreshReadsTurns
                let chat = refreshReadsChat
                refreshReadsTurns = false
                refreshReadsChat = false
                await reload(readsTurns: turns)
                // Inside the loop, so a resync asked meanwhile is not lost.
                if chat {
                    await readChatSession()
                    // A change to them may have been missed with the rest. On
                    // its own: a slow answer must not hold up the messages.
                    Task { await folders.readAgain() }
                }
            } while resyncAgain
            resyncWork = nil
        }
    }

    /// `onFailure`: what to believe when the server cannot be asked.
    private func refreshRunning(hint: Bool? = nil, onFailure: Bool? = nil) async {
        if hint == false {
            markIdle()
            return
        }
        guard let turns = try? await backend.activeTurns(sessionId: sessionId) else {
            if let hint { running = hint }
            else if onFailure == false { markIdle() }
            return
        }
        guard !turns.isEmpty else {
            markIdle()
            return
        }
        markRunning()
        activeTurns = turns
        visibleTurn = turns.contains { $0.quiet != true }
        activeTurnId = turns.first { $0.status == "running" }?.turnId ?? turns.first?.turnId
    }

    private func markRunning() {
        running = true
        stopped = false
        startRunningPoll()
    }

    /// Tries the failed load again, visibly: the bar stays and its Retry
    /// turns into a spinner for at least `retryHold`. The bar then goes, or
    /// shows Retry again and shakes.
    func retryLoad() {
        guard !retrying else { return }
        retrying = true
        Task {
            let started = ContinuousClock.now
            resync()
            await resyncWork?.value
            let left = retryHold - (ContinuousClock.now - started)
            if left > .zero { try? await Task.sleep(for: left) }
            retrying = false
            if loadFailed { retryFailures += 1 }
        }
    }

    /// The chat is in front again, or entered: a load that failed before is
    /// tried at once and visibly; otherwise only the running turn is looked at.
    func chatShown() {
        // Back in front counts as opening it; an open still under way stays.
        beginOpen()
        if loadFailed { retryLoad() } else { recheckRunning() }
    }

    /// The chat came back to the screen: asks once whether its turn still runs.
    func recheckRunning() {
        guard kind == .concierge, running else { return }
        Task { await refreshRunning() }
    }

    /// While a turn runs, asks the instance now and then whether it still
    /// does, so a live event that never arrives cannot leave Stop up. The
    /// dots go by `message_writing` alone. The poll ends with the running state.
    private func startRunningPoll() {
        guard kind == .concierge, !closed, runningPoll == nil else { return }
        runningPoll = Task { [weak self] in
            while !Task.isCancelled {
                guard let interval = self?.runningPollInterval else { return }
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled, let self, self.running else { return }
                await self.refreshRunning()
            }
        }
    }

    private func markIdle() {
        if stopping { stopped = true }
        // The turn is over: no message is being written.
        if writing?.writing == true { writing?.writing = false }
        running = false
        visibleTurn = false
        activeTurns = []
        runningPoll?.cancel()
        runningPoll = nil
        activeTurnId = nil
        stopping = false
    }

    // MARK: Sending

    @discardableResult
    /// Sends the guardian's text with any photos and files. They are a
    /// message without text too. `fromComposer`: the composer's content, cleared as it goes.
    func send(_ text: String, images: [ComposerImage] = [], fromComposer: Bool = false, reply: ReplyTarget? = nil, comments: [CommentDraft] = []) -> Bool {
        send(text, images: images, fromComposer: fromComposer, keepsDraft: true, reply: reply, comments: comments) != nil
    }

    /// The send's `inputId`, or nil when there is nothing to send. A resend
    /// keeps no draft: its original stays on the instance, and shows again
    /// with its Retry if the copy is lost.
    private func send(_ text: String, images: [ComposerImage], fromComposer: Bool = false, keepsDraft: Bool, reply: ReplyTarget?, comments: [CommentDraft] = []) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // A message of comments alone is a message too.
        guard !trimmed.isEmpty || !images.isEmpty || !comments.isEmpty else { return nil }
        promptSuggestion = nil
        let inputId = UUID().uuidString.lowercased()
        pending.append(PendingSend(id: inputId, text: trimmed, images: images, createdAt: .now, state: .sending, reply: reply, comments: comments, keepsDraft: keepsDraft))
        if kind == .concierge {
            markRunning()
        }
        deliver(inputId: inputId, text: trimmed, images: images, fromComposer: fromComposer, keepsDraft: keepsDraft, reply: reply, comments: comments)
        return inputId
    }

    /// Removes a send that failed for good, and the draft kept for it. A
    /// stored message it was sent in place of shows again.
    func removePending(_ id: String) {
        pending.removeAll { $0.id == id }
        if resends.values.contains(id) {
            resends = resends.filter { $0.value != id }
            if let drafts { drafts.store.forgetResend(chat: drafts.chat, copy: id) }
        }
        if let drafts { drafts.store.delivered(chat: drafts.chat, inputId: id) }
    }

    /// Resends: a stored message the instance did not take, by its id, and
    /// the `inputId` of the copy sent in its place. Recorded when the copy
    /// goes and kept with the chat's drafts, so a relaunch knows the pair.
    private(set) var resends: [String: String] = [:] { didSet { rebuildRows() } }
    @ObservationIgnored private var resendsRead = false
    /// Stored messages whose files are being read back for a resend.
    private var resending: Set<String> = []

    /// The originals a resend took the place of: hidden only while their
    /// copy is still held or stored, so a copy that failed for good and was
    /// dropped (here, or by a relaunch) brings its original back.
    var resentOriginals: Set<String> {
        guard !resends.isEmpty else { return [] }
        let present = Set(pending.map(\.id)).union(messages.map(\.id))
        return Set(resends.filter { present.contains($0.value) }.keys)
    }

    /// Reads the chat's resends once, before the first rows are drawn.
    private func readResends() async {
        guard !resendsRead else { return }
        resendsRead = true
        if let drafts { resends.merge(await drafts.store.resends(chat: drafts.chat)) { mine, _ in mine } }
    }

    private func recordResend(of original: String, as inputId: String) {
        resends[original] = inputId
        if let drafts { drafts.store.recordResend(chat: drafts.chat, original: original, copy: inputId) }
    }

    /// Whether the row is a send the app still holds, which only it can drop.
    func isPending(_ rowId: String) -> Bool { pending.contains { $0.id == rowId } }

    /// Tries a message again. One the app still holds is sent again. One the
    /// instance stored as not delivered or unconfirmed goes as a new message,
    /// to the same reply, with its files, and takes its place.
    func retry(_ id: String) {
        if let index = pending.firstIndex(where: { $0.id == id }) {
            pending[index].state = .sending
            deliver(inputId: id, text: pending[index].text, images: pending[index].images, keepsDraft: pending[index].keepsDraft, reply: pending[index].reply, comments: pending[index].comments)
            return
        }
        // The instance keeps what it stored under its own `inputId` and drops a
        // second send of it as a duplicate, so this goes as a new message.
        guard let messageId = id.split(separator: ":").first.map(String.init), !resending.contains(messageId),
              let stored = message(messageId)
        else { return }
        // A message of comments alone has no text; its comments go again too.
        let raw = stored.parts.compactMap(\.textContent).first ?? ""
        let comments = Self.resendComments(of: stored)
        let (text, uploads) = UploadLines.split(raw)
        guard !text.isEmpty || !uploads.isEmpty || !comments.isEmpty else { return }
        let target = Self.resendTarget(of: stored)
        guard !uploads.isEmpty else {
            if let inputId = send(text, images: [], keepsDraft: false, reply: target, comments: comments) { recordResend(of: messageId, as: inputId) }
            return
        }
        // The instance takes files only as bytes, so its stored copies are
        // read back and sent again as attachments, not as their link lines.
        resending.insert(messageId)
        Task {
            defer { resending.remove(messageId) }
            guard let images = await readBack(uploads) else {
                say(String(localized: "Couldn't send. Try again"))
                return
            }
            if let inputId = send(text, images: images, keepsDraft: false, reply: target, comments: comments) { recordResend(of: messageId, as: inputId) }
        }
    }

    /// The comments a stored message carried, to send again with it.
    static func resendComments(of message: ChatMessage) -> [CommentDraft] {
        message.parts.compactMap(\.comment).map { comment in
            CommentDraft(quotes: comment.quotes.map { CommentDraft.Quote(messageId: $0.messageId, text: $0.text, author: $0.author, name: $0.name) }, note: comment.note)
        }
    }

    /// Where a stored message went: the message it replied to.
    static func resendTarget(of message: ChatMessage) -> ReplyTarget? {
        message.parts.lazy.compactMap(\.replyQuote).first.map { ReplyTarget(messageId: $0.messageId) }
    }

    /// In the order they were sent: the text can refer to their file numbers,
    /// which the instance assigns in multipart order.
    private func readBack(_ uploads: [UploadLines.Upload]) async -> [ComposerImage]? {
        var images: [ComposerImage] = []
        let backend = backend
        for upload in uploads {
            guard upload.isImage else {
                guard let (path, query) = ImageFetch.request(upload.source, width: nil),
                      let download = try? await backend.downloadFile(path: path, query: query, limit: APIClient.outputLimit),
                      let file = try? AttachedFile(download, name: upload.name, moving: true)
                else { return nil }
                images.append(ComposerImage(file: file))
                continue
            }
            guard let data = try? await ImageFetch.data(
                upload.source,
                assetLoader: { path, width in try await backend.asset(path: path, width: width) },
                apiLoader: { path, query in try await backend.apiFile(path: path, query: query) }
            ) else { return nil }
            guard let photo = await Task.detached(operation: { ComposerImage.prepared(from: data) }).value else { return nil }
            images.append(photo)
        }
        return images
    }

    private func deliver(inputId: String, text: String, images: [ComposerImage], fromComposer: Bool = false, keepsDraft: Bool = true, reply: ReplyTarget? = nil, comments: [CommentDraft] = []) {
        // Kept as the chat's draft until the server takes it.
        // Kept with the reply it was for, so a lost send comes back there.
        if keepsDraft, let drafts { drafts.store.sending(chat: drafts.chat, inputId: inputId, text: text, photos: images, fromComposer: fromComposer, reply: reply, comments: comments) }
        // During a voice conversation it joins the turn Rome is answering,
        // rather than cutting off what it says.
        let priority: InputPriority = kind == .concierge && !voiceTalks ? .now : .next
        waiting.append(.send { [self] refused in
            do {
                if let refused { throw refused }
                let turn = try await backend.send(
                    sessionId: sessionId,
                    text: text,
                    files: OutgoingFile.media(images),
                    inputId: inputId,
                    priority: priority,
                    reply: reply,
                    comments: comments
                )
                if let index = pending.firstIndex(where: { $0.id == inputId }) {
                    pending[index].state = .sent
                }
                if let drafts { drafts.store.delivered(chat: drafts.chat, inputId: inputId) }
                if let focus = threadFocus, !focus.hasNewer {
                    Task { await focus.load(.after, reconcile: true) }
                }
                // The server does not announce the guardian's own input, so fetch it,
                // and once more if that fetch fails. A turn that ended or never
                // started (a model that could not be reached) must not leave the
                // typing dots on: the read asks for the running turn too.
                Task {
                    let readsTurns = self.kind == .concierge
                    try? await Task.sleep(for: .seconds(1.5))
                    if await !self.refreshLatest(readsTurns: readsTurns) {
                        try? await Task.sleep(for: .seconds(3))
                        await self.refreshLatest(readsTurns: readsTurns)
                    }
                }
                if kind == .concierge, turn.turnId == nil { await refreshRunning() }
                if kind == .task {
                    markRunning()
                    if let turnId = turn.turnId { activeTurnId = turnId }
                }
            } catch {
                if let index = pending.firstIndex(where: { $0.id == inputId }) {
                    pending[index].state = .failed(SendFailure(error))
                }
                // Offline, the server cannot say; the message did not go, so nothing runs for it.
                if kind == .concierge { await refreshRunning(onFailure: false) }
            }
        })
        advance()
    }

    /// Shows `text` for a few seconds.
    private func say(_ text: String) {
        notice = text
        noticeWork?.cancel()
        noticeWork = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }

    /// What the load-error bar shows: nil for no bar.
    var loadBar: LoadBar? {
        if retrying { return loadFailed || loadError == nil ? .retrying : nil }
        return loadFailed ? .failed : nil
    }

    /// The chat's newest page could not be read, and nothing offline explains it.
    var loadFailed: Bool {
        switch loadError {
        case nil, .offline?, .unauthorized?, .conciergeOff?: return false
        default: return true
        }
    }

    func stopTurn() {
        guard let turnId = activeTurnId, !stopping else { return }
        stopping = true
        Task {
            do {
                try await backend.interrupt(turnId: turnId)
            } catch {
                stopping = false
                say(String(localized: "Couldn't stop. Try again"))
                return
            }
            // The socket usually announces that the turn ended. When that event
            // never comes, the active turns tell, so Stop never leaves the chat
            // looking busy.
            for delay in [0.5, 1.0, 2.0, 4.0] {
                try? await Task.sleep(for: .seconds(delay))
                guard stopping else { return }
                await refreshRunning()
                if !running {
                    await refreshLatest()
                    return
                }
            }
            // Still running: let the guardian try again.
            stopping = false
        }
    }

    // MARK: Routines

    func routineStatus(_ part: MessagePart.RoutineDraftPart) -> RoutineStatus? {
        routines.map { RoutineStatus.find(part, in: $0) }
    }

    /// Reads the routines for the cards on screen. Cards that appear together
    /// share one read, and a card seen again a few seconds later reads them
    /// again, so a routine turned on in the dashboard shows as on.
    func loadRoutines() async {
        if let read = routinesRead, Date.now.timeIntervalSince(read.at) < 5 {
            await read.task.value
            return
        }
        let task = Task { [weak self] in
            guard let self else { return }
            do {
                self.routines = try await self.backend.routines()
            } catch {
                // A failed read keeps what was read before; with nothing, the line stays out.
            }
        }
        routinesRead = (.now, task)
        await task.value
    }

    // MARK: Voice conversation

    /// The row that holds a voice conversation's words while Rome hears them.
    static let heardID = "voice-heard"
    /// The turns a voice conversation sent here, until the chat has them.
    @ObservationIgnored private var voiceSent: Set<String> = []
    @ObservationIgnored var voiceTalks = false

    /// Routine cards turning their routine on, by tool use id.
    private(set) var turningOn: Set<String> = []
    /// Why a routine card could not turn its routine on, by tool use id.
    private(set) var turnOnErrors: [String: String] = [:]

    /// A routine card's Turn it on: makes the routine as the dashboard's card
    /// does, in this chat. The card shows it on at once.
    func turnOn(_ part: MessagePart.RoutineDraftPart) async {
        guard let body = RoutineCardText.createBody(part, chatId: sessionId), !turningOn.contains(part.toolUseId) else { return }
        turningOn.insert(part.toolUseId)
        turnOnErrors[part.toolUseId] = nil
        defer { turningOn.remove(part.toolUseId) }
        do {
            let made = try await backend.createRoutine(body)
            var list = routines ?? []
            list.removeAll { $0.id == made.id }
            list.append(RoutineRef(id: made.id, name: made.name ?? part.name, key: made.key ?? part.routineKey, enabled: made.enabled ?? true))
            routines = list
        } catch APIError.server(let status, _) where status == 409 && part.routineKey != nil {
            // Made already, by another press or client, and left as it is,
            // perhaps paused: its own state is read rather than taken as on.
            routinesRead = nil
            await loadRoutines()
            // Not read back: say so rather than offer a press that 409s again.
            if routineStatus(part)?.routineId == nil {
                turnOnErrors[part.toolUseId] = String(localized: "Already on. Open Routines to see it.")
            }
        } catch {
            turnOnErrors[part.toolUseId] = RoutineCardText.failure(error)
        }
    }

    // MARK: Approvals

    func approvalStatus(_ part: MessagePart.ApprovalPart) -> ApprovalStatus {
        ApprovalStatus.derive(stored: part.storedStatus, record: approvals[part.approvalId])
    }

    /// An approval card's message, as the instance rewrites it each time the
    /// approval changes, says how it stands: what a message newly says
    /// replaces the record held, a live replace and a reload alike. Only
    /// messages that hold a card and changed are read.
    private func takeShownApprovals(_ next: [ChatMessage]) {
        let cards = next.filter { $0.content.contains("\"approval_card\"") }
        guard !cards.isEmpty else { return }
        let held = Dictionary(messages.map { ($0.id, $0.content) }, uniquingKeysWith: { _, last in last })
        for message in cards where held[message.id] != message.content {
            for case .approval(let part) in message.parts {
                guard let record = ApprovalRecord(shown: part), approvals[part.approvalId] != record else { continue }
                approvals[part.approvalId] = record
                approvalShown[part.approvalId, default: 0] += 1
            }
        }
    }

    /// Whether nothing about the approval changes any more, as held now.
    private func approvalEnded(_ id: String) -> Bool {
        ApprovalStatus.derive(stored: nil, record: approvals[id]).ended
    }

    /// Reads the approval's record once. A message that changed what the
    /// approval says while the read was out is newer, and the read is dropped.
    @discardableResult
    private func readApproval(_ id: String) async -> Bool {
        let shown = approvalShown[id, default: 0]
        guard let record = try? await backend.approval(id: id) else { return false }
        if approvalShown[id, default: 0] == shown {
            if record.status == "pending", let held = approvals[id], held.status != "pending" { return true }
            approvals[id] = record
        }
        return true
    }

    /// A card on screen watches its approval until `unwatchApproval`. The
    /// instance rewrites the card's message as the approval changes, so the
    /// card reads the approval once as it shows, retrying until a read
    /// answers, and again each time the live events come back
    /// (`.reconnected`), as it may sit on a page older than the reload.
    func watchApproval(_ id: String) {
        approvalWatchers[id, default: 0] += 1
        startReads(id)
    }

    private func startReads(_ id: String) {
        guard approvalReads[id] == nil, !approvalEnded(id) else { return }
        approvalReads[id] = Task { [weak self] in
            guard let base = self?.approvalRetryInterval else { return }
            var delay = base
            while !Task.isCancelled {
                guard let self, !self.approvalEnded(id) else { break }
                if await self.readApproval(id) { break }
                delay = min(delay * 2, 20 * base)
                await Self.pause(seconds: delay)
            }
            // A cancelled read may already have a replacement; leave its entry alone.
            if !Task.isCancelled { self?.approvalReads[id] = nil }
        }
    }

    /// A card stopped watching: it left the screen, or its chat was covered.
    /// The last one stops the reads.
    func unwatchApproval(_ id: String) {
        let left = (approvalWatchers[id] ?? 0) - 1
        approvalWatchers[id] = left > 0 ? left : nil
        guard left <= 0 else { return }
        approvalReads[id]?.cancel()
        approvalReads[id] = nil
    }

    /// Waits `seconds`, or less when the app comes back to the front, so a
    /// retry waiting in the background reads at once on the return.
    private static func pause(seconds: Double) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { try? await Task.sleep(for: .seconds(seconds)) }
            group.addTask {
                for await _ in NotificationCenter.default.notifications(named: UIApplication.didBecomeActiveNotification) { break }
            }
            await group.next()
            group.cancelAll()
        }
    }

    /// A grant resolves the approval in the same request. Never follow it with an approve POST.
    func grantVault(_ request: VaultGrant, pin: String, watch: Bool = true) async throws {
        let id = request.approvalId
        guard VaultGrant.accepts(pin) else { throw VaultFailure.invalid }
        guard resolvingApproval[id] == nil, (approvals[id]?.status ?? "pending") == "pending" else { throw VaultFailure.stale }
        resolvingApproval[id] = true
        approvalErrors[id] = nil
        defer { resolvingApproval[id] = nil }
        do {
            try await backend.grantVault(request, pin: pin)
        } catch APIError.network, APIError.offline, VaultFailure.unconfirmed {
            // A lost reply can still mean the signer issued the grant.
            refresh(readsTurns: false, readsChat: false)
            if watch {
                await readApproval(id)
                if approvals[id]?.status == "approved" { return }
            }
            throw VaultFailure.unconfirmed
        } catch VaultFailure.stale {
            refresh(readsTurns: false, readsChat: false)
            if watch { Task { await readApproval(id) } }
            throw VaultFailure.stale
        }
        settle(kind: "approval", id: id, outcome: .object(["kind": .string("approved")]))
        guard watch, !approvalEnded(id) else { return }
        approvalShown[id, default: 0] += 1
        approvals[id] = ApprovalRecord(id: id, status: "approved")
        Task {
            for wait in [0.0, 0.25, 0.75] {
                try? await Task.sleep(for: .seconds(wait))
                if approvalEnded(id) { break }
                await readApproval(id)
            }
        }
    }

    /// `watch`: an approval of the chat's own reads its record again soon
    /// after, in case the rewritten message is slow; a task card's outcome
    /// comes from its `card` instead.
    func resolve(_ id: String, approve: Bool, watch: Bool = true) {
        guard resolvingApproval[id] == nil else { return }
        resolvingApproval[id] = approve
        approvalErrors[id] = nil
        Task {
            do {
                try await backend.resolveApproval(id: id, approve: approve)
                settle(kind: "approval", id: id, outcome: .object(["kind": .string(approve ? "approved" : "rejected")]))
                if watch {
                    await readApproval(id)
                    resolvingApproval[id] = nil
                    // Again at 250 ms and 1 s, as the dashboard does.
                    for wait in [0.25, 0.75] {
                        try? await Task.sleep(for: .seconds(wait))
                        await readApproval(id)
                    }
                    return
                }
            } catch {
                approvalErrors[id] = String(localized: "Couldn't send your decision")
            }
            resolvingApproval[id] = nil
        }
    }

    // MARK: Connect cards

    #if DEBUG
    /// Snapshot runs show each card state at once, by service.
    nonisolated(unsafe) static var previewPhases: [String: ConnectPhase] = [:]
    static func previewPhase(_ service: String) -> ConnectPhase? { previewPhases[service] }
    #else
    static func previewPhase(_ service: String) -> ConnectPhase? { nil }
    #endif

    /// An event a widget fired, sent to core by the widget's id; core decides
    /// what it means. What it changed, such as an answer and the turn it
    /// starts, comes back with the next read: the server announces no message
    /// of the guardian's own.
    func answerWidget(widgetId: String, name: String, context: JSONValue) async throws -> WidgetEventReply {
        // Whatever core said, read the chat again: a card answered elsewhere
        // shows its answer, and a turn the event started shows even if it
        // ended before this chat saw it run.
        defer { resync() }
        return try await backend.answerWidget(widgetId: widgetId, name: name, context: context)
    }

    /// What a provider failure card asks the chat's screen to show.
    enum FailurePrompt: Identifiable, Equatable {
        /// A move to another provider, asked first.
        case confirm(messageId: String, action: ProviderFailureAction)
        /// The login of the card's account.
        case logIn(AIAccount)

        var id: String {
            switch self {
            case .confirm(let messageId, _): return "confirm-\(messageId)"
            case .logIn(let account): return "login-\(account.rawValue)"
            }
        }
    }

    var failurePrompt: FailurePrompt?
    /// Failure cards whose button the server is acting on, by message id. The
    /// card waits for the server's settled part; nothing settles it here.
    private(set) var failurePending: Set<String> = []
    /// The button that failed on each card, until the next press.
    private(set) var failureErrors: [String: ProviderFailureAction] = [:]
    /// How long a pressed card waits for the server to settle it before its
    /// buttons come back.
    static var failurePendingLimit: Duration = .seconds(60)

    /// A failure card's button: asks first where the web asks, opens the
    /// login, or sends it.
    func press(_ action: ProviderFailureAction, part: ProviderFailurePart, messageId: String) {
        switch action {
        case .logIn:
            if let account = part.provider.account { failurePrompt = .logIn(account) }
        case _ where action.confirms:
            failurePrompt = .confirm(messageId: messageId, action: action)
        default:
            Task { await send(action, messageId: messageId) }
        }
    }

    /// Runs a failure card's button on the server, then reads the chat: the
    /// card settles once its turn runs again.
    func send(_ action: ProviderFailureAction, messageId: String) async {
        guard !failurePending.contains(messageId) else { return }
        failurePending.insert(messageId)
        failureErrors[messageId] = nil
        do {
            if let change = action.switchBody {
                // An option that no longer worked wrote a fresh card in its
                // place: the chat is read again and shows it, with no error.
                if try await backend.switchProviderFailure(messageId: messageId, change: change) {
                    failurePending.remove(messageId)
                    resync()
                    return
                }
            } else {
                try await backend.continueProviderFailure(messageId: messageId)
            }
        } catch {
            failurePending.remove(messageId)
            failureErrors[messageId] = action
            return
        }
        // A switch pins this chat, or lets it follow a new default: the
        // resync reads that too.
        resync()
        let limit = Self.failurePendingLimit
        Task { [weak self] in
            try? await Task.sleep(for: limit)
            self?.failurePending.remove(messageId)
        }
    }

    /// The chat as the server shows it, for the model it runs.
    private(set) var chatSession: ChatSession?

    /// Reads the chat's model. A failed read keeps what shows.
    /// While a pick waits it would read the model from before it, so it goes after.
    func readChatSession() async {
        guard pickingModel == nil else { return readsAfterPick = true }
        let picks = modelPicks
        if let read = try? await backend.chatSession(sessionId), picks == modelPicks { chatSession = read }
    }

    /// The model picked for the chat, shown at once, until the server has it.
    private(set) var pickingModel: String?
    @ObservationIgnored private var modelPicks = 0
    @ObservationIgnored private var readsAfterPick = false

    /// Messages and model picks go in the order they were made, so a message
    /// runs on the model that showed when it was sent: the server reads the
    /// chat's model only once it has the whole message. One it queues behind
    /// a running turn takes the chat's model as its own turn starts.
    private enum Outgoing {
        /// With an error, the message fails at once and offers Retry.
        case send((Error?) async -> Void)
        case pick(String)
        /// Stores a change to the working folders, which a turn reads.
        case folders(() async -> Bool)
    }
    @ObservationIgnored private var waiting: [Outgoing] = []
    @ObservationIgnored private var sendsOut = 0
    @ObservationIgnored private var settingOut = false

    /// Starts what can go: messages side by side, a pick or a folder change on
    /// its own.
    private func advance() {
        while !settingOut, let next = waiting.first {
            switch next {
            case .send(let send):
                sendsOut += 1
                Task {
                    await send(nil)
                    sendsOut -= 1
                    advance()
                }
            case .pick(let selection):
                guard sendsOut == 0 else { return }
                settingOut = true
                Task {
                    await setModel(selection)
                    settingOut = false
                    advance()
                }
            case .folders(let save):
                guard sendsOut == 0 else { return }
                settingOut = true
                Task {
                    if await !save() { holdBackSends(CancellationError()) }
                    settingOut = false
                    advance()
                }
            }
            waiting.removeFirst()
        }
    }

    /// A setting could not be stored, which the chat said: no message behind it
    /// goes with the one from before. They offer Retry instead.
    private func holdBackSends(_ error: Error) {
        let behind = waiting
        waiting.removeAll { if case .send = $0 { true } else { false } }
        for case .send(let send) in behind { Task { await send(error) } }
    }

    /// Sets the chat's model, or Auto. Of picks with no message between them,
    /// only the newest is sent.
    func pickModel(_ selection: String) {
        modelPicks += 1
        pickingModel = selection
        if case .pick? = waiting.last { waiting.removeLast() }
        waiting.append(.pick(selection))
        advance()
    }

    private func setModel(_ selection: String) async {
        var selection = selection
        if case .pick(let newer)? = waiting.first {
            waiting.removeFirst()
            selection = newer
        }
        do {
            chatSession = try await backend.setModel(sessionId: sessionId, selection)
        } catch {
            // A newer pick right behind it makes up for it.
            if case .pick? = waiting.first { return }
            say(String(localized: "Could not change the model. Try again."))
            // The messages sent on it do not go to the model from before. A
            // refused model is no refusal of theirs: they can go again.
            let refused = SendFailure(error).retryable ? error : CancellationError()
            holdBackSends(refused)
            // The server may have the pick even so.
            readsAfterPick = true
        }
        guard !waiting.contains(where: { if case .pick = $0 { true } else { false } }) else { return }
        pickingModel = nil
        guard readsAfterPick else { return }
        readsAfterPick = false
        Task { await readChatSession() }
    }

    /// Cards whose answer is on its way, by tool-use id: each is sent once.
    private(set) var answeringCards: Set<String> = []
    /// Cards whose answer did not go through, by tool-use id: they offer Retry.
    private(set) var failedCards: Set<String> = []

    /// Answers a card the turn waits on, such as Chat's connect-AI card once
    /// an account is logged in; the chat is read again so the answer shows.
    func answerCard(toolUseId: String, sessionId: String, output: JSONValue) async {
        guard !answeringCards.contains(toolUseId) else { return }
        answeringCards.insert(toolUseId)
        failedCards.remove(toolUseId)
        defer { resync() }
        do {
            try await backend.answerInteraction(sessionId: sessionId, toolUseId: toolUseId, output: output)
        } catch {
            // The card offers Retry: nothing else would send it again.
            answeringCards.remove(toolUseId)
            failedCards.insert(toolUseId)
        }
    }

    /// A widget's read of its own app, with this chat's backend.
    func appCall(appId: String, method: String, path: String, body: JSONValue?) async throws -> ConnectReply {
        try await backend.appCall(appId: appId, method: method, path: path, body: body)
    }

    /// A card for a service that already works shows Connected when it opens,
    /// and tells nobody: an old card must not wake Chat again. GitHub with no
    /// repository picked keeps its button, which goes on to pick some.
    func checkConnected(_ part: MessagePart.ConnectCardPart, rowId: String) async {
        guard connectPhases[rowId] == nil || connectPhases[rowId] == .idle else { return }
        guard let list = try? await backend.connectors(),
              let entry = list.first(where: { $0.service == part.service }), entry.working
        else { return }
        if entry.service == ConnectRunner.gitHubApp, let id = entry.connectionId,
           await SetupRunner(backend: backend, browser: WebSignInBrowser()).install(of: id) != .done { return }
        guard connectPhases[rowId] == nil || connectPhases[rowId] == .idle
        else { return }
        connectPhases[rowId] = .connected(account: entry.account)
    }

    /// The card's button: connects the service on this phone, then tells Chat.
    func connect(_ part: MessagePart.ConnectCardPart, rowId: String, chatId: String) {
        connectRuns[rowId]?.cancel()
        connectPhases[rowId] = .connecting
        let backend = backend
        let runner = ConnectRunner(
            backend: backend,
            browser: WebSignInBrowser(),
            openDashboard: { url in UIApplication.shared.open(url) },
            origin: backend.origin
        )
        connectRuns[rowId] = Task { [weak self] in
            let phase = await runner.run(service: part.service, chatId: chatId)
            guard !Task.isCancelled else { return }
            self?.connectPhases[rowId] = phase
            self?.connectRuns[rowId] = nil
        }
    }

    // MARK: Tools

    func loadToolCalls(_ traceMessageId: String) {
        guard toolCalls[traceMessageId] == nil else { return }
        failedToolCalls.remove(traceMessageId)
        Task {
            if let calls = try? await backend.toolCalls(traceMessageId: traceMessageId) {
                toolCalls[traceMessageId] = calls
            } else {
                failedToolCalls.insert(traceMessageId)
            }
        }
    }
}

/// What was unread when a Concierge chat opened, by the server's rule: an
/// agent message is unread when it was made after the chat's read mark. Both
/// times are whole seconds, so a message in the mark's own second is read.
enum UnreadAtOpen {
    static func second(_ date: Date) -> Int { Int(date.timeIntervalSince1970.rounded(.down)) }

    /// The read mark at open, and when the newest message the chat held then
    /// was made: a message made after it arrived live, and is never unread.
    struct Snapshot: Equatable {
        let mark: Int
        let through: Int
    }

    /// When the newest message of `messages` was made, `Int.min` for none.
    /// A trace is no message: it comes with the page of its turn.
    static func newest(in messages: [ChatMessage]) -> Int {
        messages.filter { !$0.isTrace }.map { second($0.date) }.max() ?? .min
    }

    /// The unread messages of `messages`, which are in time order, the chat
    /// draws: how many, and the first; nil when none is drawn. While older
    /// pages remain and the oldest loaded message is unread, the run may
    /// start on an older page: no first until it loads, and the count is a
    /// lower bound.
    static func summary(in messages: [ChatMessage], at open: Snapshot, hasOlder: Bool) -> UnreadSummary? {
        let drawn = messages.filter {
            let at = second($0.date)
            return $0.role == "assistant" && at > open.mark && at <= open.through
                && TranscriptBuilder.isReply($0, parts: $0.parts)
        }
        guard let first = drawn.first else { return nil }
        let more = hasOlder && messages.first { !$0.isTrace }.map { second($0.date) > open.mark } == true
        return UnreadSummary(firstId: more ? nil : first.id, count: drawn.count, more: more)
    }
}

/// The unread messages of a chat at open, as far as its loaded pages show them.
struct UnreadSummary: Equatable, Sendable {
    /// The first one the chat draws; nil while the run may start on an older page.
    var firstId: String?
    /// How many the chat draws among the loaded messages.
    var count: Int
    /// More wait on an older page: the count reads "N+".
    var more: Bool
}

/// When the "N new messages" pill shows. It appears once the unread line is
/// above the visible transcript (under the header counts), or not loaded
/// yet, and goes for good when tapped or when the line comes into view. A
/// line that stays in view from the open, because the unread messages fit
/// on screen, never shows it.
@MainActor
@Observable
final class UnreadPill {
    enum Phase: Equatable { case waiting, shown, done }

    private(set) var phase: Phase = .waiting
    /// How long a line in view must stay so before the pill gives up on it:
    /// cards and pictures that load late can still push it up out of view.
    @ObservationIgnored var settleDelay: Duration = .milliseconds(600)
    @ObservationIgnored private var settle: Task<Void, Never>?

    /// Where the line is against the visible transcript.
    func dividerAbove(_ above: Bool) {
        guard phase != .done else { return }
        if above {
            settle?.cancel()
            settle = nil
            if phase != .shown { phase = .shown }
            return
        }
        if phase == .shown {
            phase = .done
            return
        }
        guard settle == nil else { return }
        let delay = settleDelay
        settle = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled, self.phase == .waiting else { return }
            self.phase = .done
        }
    }

    func tapped() {
        settle?.cancel()
        settle = nil
        phase = .done
    }

    /// A new open of the chat.
    func reset() {
        settle?.cancel()
        settle = nil
        if phase != .waiting { phase = .waiting }
    }
}

/// A voice conversation in this chat shows the guardian's words as Rome hears
/// them, faint at the end of the chat, then as the message Rome sent them as,
/// which the stored message replaces by its id, as the web does.
extension TranscriptStore: VoiceConversationWords {
    func voiceHeard(_ words: String) {
        let text = words.trimmingCharacters(in: .whitespacesAndNewlines)
        var next = pending.filter { $0.id != Self.heardID }
        if !text.isEmpty {
            next.append(PendingSend(id: Self.heardID, text: text, createdAt: .now, state: .heard, keepsDraft: false))
        }
        if next != pending { pending = next }
    }

    func voiceTurnSent(_ text: String, inputId: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var next = pending.filter { $0.id != Self.heardID }
        if !text.isEmpty, !next.contains(where: { $0.id == inputId }), !messages.contains(where: { $0.id == inputId }) {
            next.append(PendingSend(id: inputId, text: text, createdAt: .now, state: .sent, keepsDraft: false))
            voiceSent.insert(inputId)
        }
        if next != pending { pending = next }
        promptSuggestion = nil
        if kind == .concierge { markRunning() }
        // Rome stores the turn just after it says so, and never announces it:
        // read now, then again, as a typed send does, so the reply never
        // draws above the words it answers.
        resync()
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            if await !self.refreshLatest() {
                try? await Task.sleep(for: .seconds(3))
                await self.refreshLatest()
            }
        }
    }

    func voiceTurnsRefused() {
        let refused = voiceSent
        voiceSent = []
        if pending.contains(where: { refused.contains($0.id) }) { pending.removeAll { refused.contains($0.id) } }
        resync()
    }
}
