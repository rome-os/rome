import Foundation
import Observation
import SwiftUI

/// The guardian's Concierge topic chats, for the drawer, in the order the
/// instance lists them, each marked when it is in Channels or Older.
/// It refetches when the list shows, after a chat is started here, and
/// while it shows, when events may have been missed, when a turn ends in a
/// topic chat and once for a chat it does not hold, as the web's list does.
/// Names come from those reads. Only the open chat's name also follows its
/// `session_name` events, so a chat started here shows its name once the
/// server picks one, as on the web.
@MainActor
@Observable
final class TopicChatsStore {
    private let backend: RomeBackend
    /// The chat list, shared with the task cards: what a chat is.
    private let list: ChatListStore
    private(set) var chats: [ConciergeChat] = [] { didSet { keepSoon() } }
    /// A list shows: one read from the instance, or the one kept on this phone.
    private(set) var loaded = false { didSet { keepSoon() } }
    /// Why the last read failed; nil once one works.
    private(set) var loadError: APIError?
    /// A list read from the instance shows, not only a kept one.
    @ObservationIgnored private(set) var read = false
    /// How new each chat's place in this list is.
    @ObservationIgnored private(set) var ages = ListAges()
    /// Called once each list read shows.
    @ObservationIgnored var onRead: () -> Void = {}
    /// Where the list is kept for the next launch; nil keeps nothing.
    @ObservationIgnored private let cache: TranscriptCache?
    @ObservationIgnored private var keepWork: Task<Void, Never>?
    @ObservationIgnored private var lastKept: Kept?
    private var statusToken: UUID?
    private var activityToken: UUID?
    /// What the Concierge is doing in each chat, the main chat included, by
    /// chat id. A chat missing here shows no status line.
    private(set) var activities: [String: ConciergeActivity] = [:]
    /// The newest event per chat: its server time, to drop one that arrives
    /// out of order, and when it arrived, so a list fetched before it does
    /// not undo it.
    private var activityAt: [String: Double] = [:]
    private var activityHeard: [String: Date] = [:]
    /// The open chat's topic, for its renames, and the chat it is for. The
    /// chat on screen holds the same topic, so it takes no subscription of
    /// its own on the server.
    @ObservationIgnored private var openNameToken: UUID?
    @ObservationIgnored private var openNameFor: String?
    /// When each pinned chat was pinned, from the Concierge's list. A chat
    /// missing here is not pinned.
    private(set) var pinnedAt: [String: Date] = [:] { didSet { keepSoon() } }
    /// The chat whose pin just changed, for the second its row takes to
    /// slide to its new place: the drawer draws it above the rows it passes.
    private(set) var moving: String?
    @ObservationIgnored private var movingWork: Task<Void, Never>?
    /// The pin moves the server has not answered, sent one after the other:
    /// each names the chat above it.
    @ObservationIgnored private var pinMovesOut: [(id: String, after: String?)] = []
    /// The pinned chats' order with only the answered moves in it, as of the last move.
    @ObservationIgnored private(set) var settledPins: [String] = []
    @ObservationIgnored private var pinMoveWork: Task<Bool, Never>?
    /// Goes up as each move ends: a list asked for before may hold the old order.
    @ObservationIgnored private var pinMovesEnded = 0
    /// The pinned chat whose row a finger holds: a list applied now would drop it.
    private(set) var heldPin: String?
    /// A move was refused during a drag: the list goes back once the row is let go.
    @ObservationIgnored private var refusedInDrag = false
    private var refreshWork: Task<Void, Never>?
    private var refreshAgain = false
    /// A chat was renamed while the list was being read: that read may hold
    /// the old name, so it is dropped and the list read again.
    @ObservationIgnored private var renamedDuringRead = false
    /// Whether the drawer or the iPad sidebar shows the list. Only a list on
    /// screen follows every turn; it is read again each time it shows.
    /// Hidden, the drawer button marks unread replies in its place.
    private(set) var shown = true
    /// The chat on screen, which the drawer button leaves out: it is read as
    /// it shows. Nil while nothing shows one, or something covers it.
    @ObservationIgnored private var onScreen: String?
    /// Chats read for once while the list did not hold them.
    @ObservationIgnored private var askedFor: Set<String> = []
    /// Chats still not a topic chat after that read: never read for again.
    @ObservationIgnored private var absent: Set<String> = []
    /// Whether the drawer folds the list away, kept on this phone per instance.
    private(set) var folded: Bool
    private(set) var channelsExpanded: Bool
    private(set) var olderExpanded: Bool
    private(set) var archivedExpanded: Bool
    /// The open chat, if it was outside Channels and Older when it opened: it stays
    /// there while it is open, even once it is read.
    private(set) var heldCurrent: String?
    /// The open chat, if it was in Channels when it opened: it stays there
    /// while it is open, even once it is a week old and marked older.
    private(set) var heldChannel: String?
    /// The chat `heldCurrent` was decided for.
    @ObservationIgnored private var heldFor: String?
    /// The drawer's open chat, decided or still waiting for the list.
    @ObservationIgnored private var openId: String?
    @ObservationIgnored private let fold: TopicChatsFold?

    /// Without a `fold`, the folded state lasts only as long as the store.
    /// Without a `list`, it reads one of its own when it needs one.
    init(backend: RomeBackend, fold: TopicChatsFold? = nil, list: ChatListStore? = nil, cache: TranscriptCache? = nil) {
        self.backend = backend
        self.cache = cache
        self.list = list ?? ChatListStore(backend: backend)
        self.fold = fold
        folded = fold?.load() ?? false
        channelsExpanded = fold?.loadChannelsExpanded() ?? false
        olderExpanded = fold?.loadOlderExpanded() ?? false
        archivedExpanded = fold?.loadArchivedExpanded() ?? false
    }

    /// What the drawer shows, as kept on this phone.
    struct Kept: Codable, Equatable, Sendable {
        var chats: [ConciergeChat]
        var pinnedAt: [String: Date]
        var mainUnread: Int
        var mainChatId: String?
    }

    /// Shows the list kept last time, unless one is shown already. The first
    /// read replaces it.
    func showKept() async {
        guard let kept = await cache?.kept(.topics, as: Kept.self), !loaded else { return }
        lastKept = kept
        pinnedAt = kept.pinnedAt
        mainUnread = kept.mainUnread
        mainChatId = kept.mainChatId
        apply(kept.chats)
    }

    /// Takes out chats a newer list holds as archived.
    func drop(_ ids: Set<String>) {
        if !ids.isEmpty { apply(chats.filter { !ids.contains($0.id) }) }
    }

    /// Keeps the list once the changes of this step are all in.
    private func keepSoon() {
        guard cache != nil, keepWork == nil else { return }
        keepWork = Task { [weak self] in
            await Task.yield()
            guard let self else { return }
            self.keepWork = nil
            guard self.loaded else { return }
            let next = Kept(chats: self.chats.map(\.kept), pinnedAt: self.pinnedAt, mainUnread: self.mainUnread, mainChatId: self.mainChatId)
            guard next != self.lastKept else { return }
            self.lastKept = next
            self.cache?.keep(next, as: .topics)
        }
    }

    func setFolded(_ folded: Bool) {
        self.folded = folded
        fold?.save(folded)
    }

    func setChannelsExpanded(_ expanded: Bool) {
        channelsExpanded = expanded
        fold?.saveChannelsExpanded(expanded)
    }

    func setOlderExpanded(_ expanded: Bool) {
        olderExpanded = expanded
        fold?.saveOlderExpanded(expanded)
    }

    func setArchivedExpanded(_ expanded: Bool) {
        archivedExpanded = expanded
        fold?.saveArchivedExpanded(expanded)
    }

    /// The drawer's open chat, or none. Its group is decided once, when it
    /// is first found in the list, here or when a list arrives later (a
    /// link or a push at launch): a chat outside Older then stays outside
    /// while it is open, so reading it never drops it into Older under the
    /// guardian's finger. An older chat stays in Older.
    func noteOpen(_ id: String?) {
        openId = id
        followOpenName()
        decideOpen()
    }

    /// Follows the open chat's renames while the store runs, and no other
    /// chat's: the rest pick up a new name when the list is read again.
    private func followOpenName() {
        let id = statusToken == nil ? nil : openId
        guard id != openNameFor else { return }
        if let openNameToken { backend.events.unsubscribe(openNameToken) }
        openNameToken = nil
        openNameFor = id
        guard let id else { return }
        openNameToken = backend.events.subscribe(LiveTopic.chat(id)) { [weak self] event in
            if case .sessionName(let chatId, let name) = event { self?.rename(chatId, to: name) }
        }
    }

    private func decideOpen() {
        guard openId != heldFor else { return }
        guard let id = openId, let chat = chat(id) else {
            heldFor = nil
            if heldCurrent != nil { heldCurrent = nil }
            if heldChannel != nil { heldChannel = nil }
            return
        }
        heldFor = id
        let held = Self.isOlder(chat) || Self.isInChannels(chat) ? nil : id
        if heldCurrent != held { heldCurrent = held }
        let channel = Self.isInChannels(chat) ? id : nil
        if heldChannel != channel { heldChannel = channel }
    }

    /// Replies waiting unread in the main chat, for its row in the drawer.
    /// The main chat is no topic chat: the folded header leaves it out.
    private(set) var mainUnread = 0 { didSet { keepSoon() } }

    /// Whether a reply waits unread in a chat of the list other than
    /// `chatId`, the main chat included, for the dot on the drawer button.
    func hasUnread(besides chatId: String?) -> Bool {
        let mainShows = chatId == conciergeChatID || (chatId != nil && chatId == mainChatId)
        if !mainShows && mainUnread > 0 { return true }
        return chats.contains { $0.id != chatId && $0.connection == nil && ($0.unread ?? 0) > 0 }
    }

    /// The chat on screen changed: its own turns never read the list.
    func noteOnScreen(_ chatId: String?) {
        onScreen = chatId
    }

    /// Whether `chatId` is the chat on screen, the main chat by either id.
    private func isOnScreen(_ chatId: String) -> Bool {
        guard let onScreen else { return false }
        if onScreen == chatId { return true }
        let main: Set<String?> = [conciergeChatID, mainChatId]
        return main.contains(onScreen) && main.contains(chatId)
    }

    /// Replies waiting unread across every topic chat, for the folded header.
    /// A chat on a connection counts on its own row only, as the web's
    /// total and the app icon's badge leave it out.
    var unreadCount: Int {
        chats.reduce(0) { $0 + ($1.connection == nil ? max($1.unread ?? 0, 0) : 0) }
    }

    func start() {
        guard statusToken == nil else { return }
        statusToken = backend.events.subscribe(LiveTopic.chatStatus) { [weak self] event in
            self?.handle(event)
        }
        // The server answers a subscription with each chat's current state.
        activityToken = backend.events.subscribe(LiveTopic.conciergeActivity) { [weak self] event in
            if case .conciergeActivity(let chatId, let activity, let at) = event { self?.heardActivity(activity, for: chatId, at: at) }
        }
        followOpenName()
        refresh()
    }

    func stop() {
        if let statusToken { backend.events.unsubscribe(statusToken) }
        statusToken = nil
        if let activityToken { backend.events.unsubscribe(activityToken) }
        activityToken = nil
        followOpenName()
    }

    /// The list shows, or stops showing. Showing reads it again.
    func setShown(_ shown: Bool) {
        guard shown != self.shown else { return }
        self.shown = shown
        if shown { refresh() }
    }

    /// Refetches the list. Requests that come while one runs share one more.
    func refresh() {
        guard refreshWork == nil else {
            refreshAgain = true
            return
        }
        refreshWork = Task {
            await Task.yield()
            repeat {
                refreshAgain = false
                renamedDuringRead = false
                let asked = Date.now
                let movesEnded = pinMovesEnded
                // Off or unreachable: keep what is held.
                var all: [ConciergeChat]?
                do {
                    all = try await backend.conciergeChats()
                    if loadError != nil { loadError = nil }
                } catch {
                    loadError = error as? APIError
                }
                // One read around a pin's drag or move is dropped: its end reads again.
                if let all, !renamedDuringRead, heldPin == nil, pinMovesOut.isEmpty, movesEnded == pinMovesEnded {
                    setPins(all)
                    let main = all.first { $0.main }
                    if main?.id != mainChatId { mainChatId = main?.id }
                    let unread = max(main?.unread ?? 0, 0)
                    if unread != mainUnread { mainUnread = unread }
                    // A chat whose event came after the list was asked for keeps the event.
                    for chat in all where chat.activity != nil && (activityHeard[chat.id] ?? .distantPast) < asked {
                        setActivity(chat.activity, for: chat.id)
                    }
                    apply(Self.topics(in: all))
                    read = true
                    ages.read(askedAt: asked)
                    onRead()
                }
            } while refreshAgain || renamedDuringRead
            refreshWork = nil
        }
    }

    private func setPins(_ chats: [ConciergeChat]) {
        var pins: [String: Date] = [:]
        for chat in chats {
            if let at = chat.pinnedAt.flatMap(RomeDate.parse) { pins[chat.id] = at }
        }
        // Written only when it changed: every drawer row reads it, and a
        // write redraws them all, which can cut short a press on a row (an
        // unchanged list each time the drawer opens).
        if pins != pinnedAt { pinnedAt = pins }
    }

    /// Reads the list once for a chat it does not hold, which may be a topic
    /// chat started elsewhere; one that is still not there after that is
    /// never read for again.
    private func readForUnknown(_ id: String) {
        guard !absent.contains(id), !askedFor.contains(id) else { return }
        askedFor.insert(id)
        refresh()
        let work = refreshWork
        Task {
            await work?.value
            askedFor.remove(id)
            if chat(id) == nil { absent.insert(id) }
        }
    }

    /// The chat was read: its badge clears now, not at the next refetch. A
    /// pinned drawer (iPad) shows the list beside the chat being read.
    func markRead(_ chatId: String) {
        if chatId == conciergeChatID || chatId == mainChatId {
            if mainUnread != 0 { mainUnread = 0 }
            return
        }
        guard let index = chats.firstIndex(where: { $0.id == chatId }), (chats[index].unread ?? 0) > 0 else { return }
        chats[index].unread = 0
    }

    /// What the Concierge is doing in a chat; nil when it shows no status line.
    func activity(for chatId: String?) -> ConciergeActivity? {
        guard let chatId, let activity = activities[chatId], activity != .idle else { return nil }
        return activity
    }

    func setActivity(_ activity: ConciergeActivity?, for chatId: String) {
        if activities[chatId] != activity { activities[chatId] = activity }
    }

    /// A live event: applied unless an event the server stamped later is held already.
    func heardActivity(_ activity: ConciergeActivity?, for chatId: String, at: Double?) {
        if let at {
            if let held = activityAt[chatId], at < held { return }
            activityAt[chatId] = at
        }
        activityHeard[chatId] = .now
        setActivity(activity, for: chatId)
    }

    /// A chat this app just started: listed now, ahead of the next refetch,
    /// under the pinned chats, where the newest chat goes.
    func add(_ chat: ConciergeChat) {
        ages.note(chat.id)
        guard !chat.main, !chats.contains(where: { $0.id == chat.id }) else { return }
        var list = chats
        list.insert(chat, at: list.firstIndex(where: { pinnedAt[$0.id] == nil }) ?? list.endIndex)
        apply(list)
        refresh()
    }

    /// Whether the chat is pinned atop the list.
    func isPinned(_ id: String) -> Bool {
        pinnedAt[id] != nil
    }

    /// A pin this app made or took off: the list moves now, and is read
    /// again once the row has settled, for the server's order. A pinned
    /// chat goes to the top, as the latest pin; an unpinned one goes under
    /// the pinned chats until the server places it.
    func setPinned(_ id: String, _ pinned: Bool) {
        pinnedAt[id] = pinned ? .now : nil
        settledPins.removeAll { $0 == id }
        if pinned { settledPins.insert(id, at: 0) }
        moving = id
        if let index = chats.firstIndex(where: { $0.id == id }) {
            var list = chats
            var chat = list.remove(at: index)
            chat.older = nil
            chat.channels = nil
            list.insert(chat, at: pinned ? 0 : (list.firstIndex(where: { pinnedAt[$0.id] == nil }) ?? list.endIndex))
            apply(list)
        }
        movingWork?.cancel()
        // The server's list is read once the row has settled: a list that
        // lands while the row slides would redraw the rows under it.
        movingWork = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self else { return }
            self.moving = nil
            self.refresh()
        }
    }

    /// Moves a pinned chat right under the pinned chat `after`, or on top when
    /// nil. The row moves now, and goes back when the server refuses. Ends
    /// with whether the server took it.
    @discardableResult
    func movePin(_ id: String, after: String?) -> Task<Bool, Never> {
        let pins = chats.map(\.id).filter(isPinned)
        guard let moved = Self.moved(pins, id, after: after), moved != pins else { return Task { true } }
        if pinMovesOut.isEmpty, !refusedInDrag { settledPins = pins }
        showPins(moved)
        pinMovesOut.append((id, after))
        let last = pinMoveWork
        let work = Task {
            _ = await last?.value
            let taken = (try? await backend.movePin(id, after: after)) != nil
            pinMovesOut.removeFirst()
            pinMovesEnded += 1
            if taken {
                settledPins = Self.moved(settledPins, id, after: after) ?? settledPins
            } else if heldPin != nil {
                refusedInDrag = true
            } else {
                showSettledPins()
            }
            if pinMovesOut.isEmpty { refresh() }
            return taken
        }
        pinMoveWork = work
        return work
    }

    /// A pinned row was picked up or let go.
    func holdPin(_ id: String?) {
        heldPin = id
        guard id == nil else { return }
        if refusedInDrag { showSettledPins() }
        refusedInDrag = false
        // A move on its way reads the list as it ends.
        if pinMovesOut.isEmpty { refresh() }
    }

    /// Shows the answered moves, with the ones still out on top of them.
    private func showSettledPins() {
        let pins = pinMovesOut.reduce(settledPins) { Self.moved($0, $1.id, after: $1.after) ?? $0 }
        withAnimation(.snappy) { showPins(pins) }
    }

    /// `pins` with `id` right under `after`, or on top when nil; nil when either is not among them.
    private static func moved(_ pins: [String], _ id: String, after: String?) -> [String]? {
        var rest = pins.filter { $0 != id }
        guard rest.count < pins.count else { return nil }
        guard let after else { return [id] + rest }
        guard let above = rest.firstIndex(of: after) else { return nil }
        rest.insert(id, at: above + 1)
        return rest
    }

    /// Shows the pinned chats in the order of `ids`; one not in it, just pinned, goes on top.
    private func showPins(_ ids: [String]) {
        let pinned = chats.filter { isPinned($0.id) }
        let known = ids.compactMap { id in pinned.first { $0.id == id } }
        apply(pinned.filter { !ids.contains($0.id) } + known + chats.filter { !isPinned($0.id) })
    }

    /// Where a row dropped at `offset` of `rows` goes among the pinned chats
    /// on top of them: the chat it goes under, nil for the top. One dropped
    /// past the pinned chats goes last among them.
    nonisolated static func pinAbove(_ offset: Int, in rows: [ConciergeChat], pinnedAt: [String: Date]) -> String? {
        let pins = rows.prefix { pinnedAt[$0.id] != nil }
        return offset > 0 ? pins.prefix(offset).last?.id : nil
    }

    /// A rename this app made, shown ahead of its `session_name` event, or
    /// the open chat's event.
    func rename(_ id: String, to name: String) {
        guard let index = chats.firstIndex(where: { $0.id == id }), chats[index].name != name else { return }
        chats[index].name = name
        renamedDuringRead = refreshWork != nil
    }

    /// An archived chat leaves the list.
    func remove(_ id: String) {
        apply(chats.filter { $0.id != id })
    }

    func chat(_ id: String) -> ConciergeChat? {
        chats.first { $0.id == id }
    }

    /// What a topic chat is called in the drawer and its header.
    static func title(_ chat: ConciergeChat?) -> String {
        guard let name = chat?.name.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
            return String(localized: "New chat")
        }
        return name
    }

    /// The composer's placeholder in a topic chat: "Message in <name>" once
    /// the chat has a name, as on the web. A chat with no name yet keeps
    /// "Message".
    static func composerPlaceholder(_ chat: ConciergeChat?) -> String {
        composerName(chat).map(messageIn) ?? String(localized: "Message")
    }

    /// The name the composer's placeholder shows: nil for a chat with no name yet.
    static func composerName(_ chat: ConciergeChat?) -> String? {
        guard let name = chat?.name.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
        return name
    }

    nonisolated static func messageIn(_ name: String) -> String {
        String(localized: "Message in \(name)")
    }

    /// How many topic chats the drawer shows at first, and how many more each
    /// scroll near the end adds, as on the web.
    nonisolated static let pageSize = 30

    /// A group's page, including an open row beyond its end.
    nonisolated static func shownCount(_ count: Int, limit: Int, openIndex: Int?) -> Int {
        min(count, max(limit, (openIndex ?? -1) + 1))
    }

    /// Whether a chat is in Older, as the instance decides it.
    nonisolated static func isOlder(_ chat: ConciergeChat) -> Bool {
        chat.older == true
    }

    /// Whether a chat on a connection is in Channels, as the instance decides it.
    nonisolated static func isInChannels(_ chat: ConciergeChat) -> Bool {
        chat.channels == true
    }

    /// Preserves the drawer's order. The open chat stays in its group, with
    /// only its selected state: `held` is a chat kept outside Channels and
    /// Older, and `heldChannel` one kept in Channels once it is older (`noteOpen`).
    nonisolated static func groups(_ chats: [ConciergeChat], held: String? = nil, heldChannel: String? = nil) -> (current: [ConciergeChat], channels: [ConciergeChat], older: [ConciergeChat]) {
        var current: [ConciergeChat] = []
        var channels: [ConciergeChat] = []
        var older: [ConciergeChat] = []
        for chat in chats {
            if chat.id != held && (isInChannels(chat) || (chat.id == heldChannel && isOlder(chat))) {
                channels.append(chat)
            } else if chat.id != held && isOlder(chat) {
                older.append(chat)
            } else {
                current.append(chat)
            }
        }
        return (current, channels, older)
    }

    /// Exceptions past the page stay visible without revealing the intervening rows.
    nonisolated static func page(_ chats: [ConciergeChat], limit: Int, pinnedAt: [String: Date], openId: String?) -> [ConciergeChat] {
        chats.enumerated().compactMap { index, chat in
            index < limit || pinnedAt[chat.id] != nil || (chat.unread ?? 0) > 0 || chat.id == openId ? chat : nil
        }
    }

    /// The rows a folded list keeps: only the open chat, so it stays
    /// reachable, whichever group it is in.
    nonisolated static func foldedRows(_ chats: [ConciergeChat], openId: String?) -> [ConciergeChat] {
        chats.filter { $0.id == openId }
    }

    /// The topic chats of a `GET /concierge/chats` list, in its order.
    nonisolated static func topics(in all: [ConciergeChat]) -> [ConciergeChat] {
        all.filter { !$0.main && $0.id != conciergeChatID }
    }

    /// This person's main chat on the server: a visitor's is not `concierge`.
    private var mainChatId: String?

    /// Takes a list in the drawer's order.
    private func apply(_ list: [ConciergeChat]) {
        if list != chats { chats = list }
        if !loaded { loaded = true }
        // An open chat the list did not hold yet is decided before it is read.
        decideOpen()
    }

    private func handle(_ event: LiveEvent) {
        switch event {
        case .sessionRunning(let id, let running):
            guard shown else {
                // Hidden, a turn's end in another chat of the list may leave
                // a reply for the drawer button's dot. The chat on screen is
                // read as it shows, and a new chat waits for the drawer.
                let listed = id == conciergeChatID || id == mainChatId || chat(id) != nil
                if !running && listed && !isOnScreen(id) { refresh() }
                return
            }
            if id == conciergeChatID || id == mainChatId {
                // The main chat's turn may have started or renamed a topic
                // chat, which tells no event, as on the web.
                if !running { refresh() }
                return
            }
            if chat(id) != nil {
                // A turn ending changes the chat's unread count, name and
                // time. One starting changes nothing the list shows, as on the
                // web, so a status replayed on a reconnect moves nothing.
                if !running { refresh() }
                return
            }
            // A chat the chat list knows to be another kind is none of this list's.
            if let kind = list.kind(id), kind != .topic { return }
            readForUnknown(id)
        case .reconnected:
            // Events may have been missed, the dot's included.
            refresh()
        default:
            break
        }
    }
}

/// The topic list, Channels, Older and Archived choices, per instance. The
/// whole list starts open, and the groups start closed.
struct TopicChatsFold {
    static let prefix = "topicChatsFolded."
    private static let channelsPrefix = "channelChatsExpanded."
    private static let olderPrefix = "olderTopicChatsExpanded."
    private static let archivedPrefix = "archivedTopicChatsExpanded."

    let host: String
    var defaults: UserDefaults = .standard

    private var key: String { Self.prefix + host }

    func load() -> Bool { defaults.bool(forKey: key) }

    func save(_ folded: Bool) {
        if folded { defaults.set(true, forKey: key) } else { defaults.removeObject(forKey: key) }
    }

    func loadChannelsExpanded() -> Bool { defaults.bool(forKey: Self.channelsPrefix + host) }

    func saveChannelsExpanded(_ expanded: Bool) {
        if expanded { defaults.set(true, forKey: Self.channelsPrefix + host) }
        else { defaults.removeObject(forKey: Self.channelsPrefix + host) }
    }

    func loadOlderExpanded() -> Bool { defaults.bool(forKey: Self.olderPrefix + host) }

    func saveOlderExpanded(_ expanded: Bool) {
        if expanded { defaults.set(true, forKey: Self.olderPrefix + host) }
        else { defaults.removeObject(forKey: Self.olderPrefix + host) }
    }

    func loadArchivedExpanded() -> Bool { defaults.bool(forKey: Self.archivedPrefix + host) }

    func saveArchivedExpanded(_ expanded: Bool) {
        if expanded { defaults.set(true, forKey: Self.archivedPrefix + host) }
        else { defaults.removeObject(forKey: Self.archivedPrefix + host) }
    }

    /// Sign-out, or another account: every instance's choice.
    static func removeAll(defaults: UserDefaults = .standard) {
        defaults.removeKeys(prefix: prefix)
        defaults.removeKeys(prefix: channelsPrefix)
        defaults.removeKeys(prefix: olderPrefix)
        defaults.removeKeys(prefix: archivedPrefix)
    }
}
