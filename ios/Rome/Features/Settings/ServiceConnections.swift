import SwiftUI

/// The open Rome's connections, as `GET /api/connections` lists them: one
/// entry per kind, its accounts inside (`packages/api-types/src/connection-kinds.ts`). This
/// phone connects, reconnects and disconnects through the setups the
/// instance answers. A kind the instance says only the web finishes, such
/// as a bot that asks for its token, it leaves to the web, and says to do it
/// in a browser; a setup that asks for a form all the same, from an older
/// instance, is finished on the web too.
@Observable
@MainActor
final class ServiceConnectionsStore {
    /// Every kind, as the list reads; nil until it loads.
    private(set) var kinds: [ConnectionKind]?
    private(set) var failed = false
    /// A connect or reconnect running or ended, by the page key that started
    /// it: a kind's id, or `kind#account`.
    private(set) var phases: [String: ConnectPhase] = [:]
    /// Page keys whose setup waits for the guardian on the web: a next step,
    /// not a failure.
    private(set) var onTheWeb: Set<String> = []
    /// Accounts being disconnected now, by id.
    private(set) var disconnecting: Set<String> = []
    /// What a disconnect left to say, by account id: why it failed, or that
    /// the platform may still hold the access.
    private(set) var notes: [String: String] = [:]
    /// What a finished disconnect left to say, such as that the platform may
    /// still hold the access, by the page key it was started from: the
    /// account is gone from the list, so its page shows it apart.
    private(set) var afterDisconnect: [String: String] = [:]
    /// Accounts a reconnect replaced with a new one, old id to new: a page
    /// opened on the old account follows to the new.
    private(set) var replaced: [String: String] = [:]

    /// What to say when a reconnect signed in to another account than its own,
    /// by the page key that started it.
    private(set) var otherAccount: [String: String] = [:]

    func dismissOtherAccount(_ key: String) { otherAccount[key] = nil }

    /// The account id now standing for `id`, after any reconnects.
    func current(_ id: String) -> String {
        var id = id
        var seen: Set<String> = []
        while let next = replaced[id], seen.insert(id).inserted { id = next }
        return id
    }

    @ObservationIgnored private let backend: RomeBackend
    /// A run's own browser, so one that ends late closes no other's page.
    @ObservationIgnored private let makeBrowser: () -> ConnectBrowser
    @ObservationIgnored private var runs: [String: Task<Void, Never>] = [:]
    /// Waits between a setup's checks; tests skip them.
    @ObservationIgnored var sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    /// The clock the sooner reads are timed by; tests move it.
    @ObservationIgnored var now: () -> ContinuousClock.Instant = { .now }
    /// When the instance began answering that it is still checking an
    /// account; nil while it checks none.
    @ObservationIgnored private var checkingSince: ContinuousClock.Instant?
    /// How many reads of the list started, and the newest one shown.
    @ObservationIgnored private var readsStarted = 0
    @ObservationIgnored private var newestShown = 0

    /// How often the list is read while it shows.
    static let refreshInterval: Duration = .seconds(30)
    /// How often while the instance is still checking an account with its
    /// platform, as right after Rome's GitHub App connects, so the page
    /// shows the answer about as soon as the platform gives it.
    static let checkingInterval: Duration = .milliseconds(500)
    /// How long the sooner reads last: a check that has not ended by then,
    /// as while the platform is down, goes back to every 30 seconds.
    static let checkingWindow: Duration = .seconds(30)

    init(backend: RomeBackend, makeBrowser: @escaping () -> ConnectBrowser = { WebSignInBrowser() }) {
        self.backend = backend
        self.makeBrowser = makeBrowser
    }

    /// Reads the list. `retrying` clears a failure first, so a retry the
    /// guardian asked for shows the spinner; a read on the timer keeps the
    /// failure on screen until a read succeeds. Reads overlap (the timer's,
    /// a connect's, a return to the app's), so a reply older than one
    /// already shown is dropped. Whether the list now shown is that fresh.
    @discardableResult
    func load(retrying: Bool = true) async -> Bool {
        if retrying { failed = false }
        readsStarted += 1
        let read = readsStarted
        let reply = try? await backend.connectCall(method: "GET", apiPath: "/api/connections", body: nil)
        guard read > newestShown else { return true }
        guard let reply, reply.ok, let list = reply.body["kinds"]?.array else {
            if kinds == nil { failed = true }
            return false
        }
        newestShown = read
        kinds = list.compactMap(ConnectionKind.init(json:))
        failed = false
        return true
    }

    /// Reads the list now, and again while the page that calls it shows:
    /// it ends when that page's task is cancelled.
    func keepFresh() async {
        while !Task.isCancelled {
            await load(retrying: false)
            await waitForNextRead()
        }
    }

    /// Waits until the next read is due. It looks again every half second,
    /// so a read made meanwhile, such as a connect's, that finds an account
    /// being checked brings the next read forward.
    func waitForNextRead() async {
        let from = now()
        while !Task.isCancelled, now() - from < nextRead() {
            await sleep(Self.checkingInterval)
        }
    }

    /// How long until the list is read again: sooner while the instance is
    /// still checking an account, for `checkingWindow` at most, and again
    /// only after that check ends.
    func nextRead() -> Duration {
        let checking = (kinds ?? []).contains { $0.accounts.contains(where: \.checking) }
        guard checking else {
            if kinds != nil { checkingSince = nil }
            return Self.refreshInterval
        }
        let since = checkingSince ?? now()
        checkingSince = since
        return now() - since < Self.checkingWindow ? Self.checkingInterval : Self.refreshInterval
    }

    /// The kind a page shows, one of the list's or another way to one of
    /// them.
    func kind(_ id: String) -> ConnectionKind? {
        let all = kinds ?? []
        return all.first { $0.kind == id } ?? all.lazy.flatMap(\.otherWays).first { $0.kind == id }
    }

    /// The page key a link's `name` opens, as the dashboard reads it: a kind,
    /// the kind that holds it as another way, or an account by its id, which
    /// has a page of its own only beside other accounts. Nil when the list
    /// holds none of these.
    func pageKey(named name: String) -> String? {
        let all = kinds ?? []
        if let kind = all.first(where: { $0.kind == name }) ?? all.first(where: { $0.otherWays.contains { $0.kind == name } }) { return kind.kind }
        let id = current(name)
        guard let holder = all.first(where: { $0.accounts.contains { $0.id == id } }) else { return nil }
        return holder.accounts.count > 1 ? "\(holder.kind)#\(id)" : holder.kind
    }

    /// Kinds whose account needs the guardian, in the instance's order.
    var needAttention: [ConnectionKind] {
        (kinds ?? []).filter { $0.status?.needsAttention == true }
    }

    /// Kinds whose accounts all work.
    var connected: [ConnectionKind] {
        (kinds ?? []).filter { $0.status == .working }
    }

    /// Rome's own kinds with no account yet, in the instance's order.
    var available: [ConnectionKind] {
        notConnected.filter { $0.origin == .rome }
    }

    /// Composio's services with no account yet, in the instance's order:
    /// listed behind More services, apart from Rome's own.
    var moreServices: [ConnectionKind] {
        notConnected.filter { $0.origin == .composio }
    }

    private var notConnected: [ConnectionKind] {
        (kinds ?? []).filter(\.accounts.isEmpty)
    }

    /// Starts the setup `action` names and follows it until the account
    /// works: a sign-in opens in the browser sheet, and a form sends the
    /// guardian to the web. With `account`, the sign-in chooses what Rome
    /// reaches of it, and the list is read until it shows the choice.
    func start(_ action: ConnectAction?, for key: String, choosingFor account: ConnectionAccount? = nil) {
        guard case .start(let path) = action else { return }
        runs[key]?.cancel()
        onTheWeb.remove(key)
        afterDisconnect[key] = nil
        otherAccount[key] = nil
        phases[key] = .connecting
        runs[key] = Task { [weak self] in
            guard let self else { return }
            let outcome = await self.follow(path, for: key, choosing: account != nil)
            guard !Task.isCancelled else { return }
            self.runs[key] = nil
            await self.load()
            // The page reads the account from the list; only a failure or a
            // step on the web stays.
            switch outcome {
            case .ended(let phase):
                if case .failed = phase { self.phases[key] = phase } else { self.phases[key] = nil }
                if case .connected = phase, let account { await self.readUntilChanged(account) }
            case .onTheWeb:
                self.phases[key] = nil
                self.onTheWeb.insert(key)
            }
        }
    }

    private enum Outcome {
        case ended(ConnectPhase)
        /// The setup asks for what only the web shows, such as a form.
        case onTheWeb
    }

    private func follow(_ path: String, for key: String, choosing: Bool) async -> Outcome {
        let browser = makeBrowser()
        defer { browser.close() }
        var setups = SetupRunner(backend: backend, browser: browser, sleep: sleep)
        if choosing { setups.attempts = ConnectTiming.installAttempts }
        switch await setups.run(path, kind: String(key.prefix { $0 != "#" })) {
        case .connected(let grant, _):
            if let id = grant.connectionId, let ended = grant.ended, id != ended { replaced[ended] = id }
            // The alert shows only once the sheet is gone.
            browser.close()
            if let notice = await setups.otherAccountNotice(grant) {
                await sleep(.milliseconds(700))
                otherAccount[key] = notice
            }
            return .ended(.connected(account: nil))
        case .page(let kind):
            guard let kind else { return .ended(.failed(String(localized: "Connection did not start"))) }
            return await waitForAccount(of: kind, browser)
        // Out of time while choosing: the account is connected all the same.
        case .failed(nil) where choosing: return .ended(.idle)
        case .failed(let reason): return .ended(.failed(reason))
        case .closed: return .ended(.idle)
        case .onTheWeb: return .onTheWeb
        }
    }

    /// Reads the list until the kind gains an account or its broken one works
    /// again, for a page with no setup to read, as Shopify's and Composio's.
    private func waitForAccount(of kindId: String, _ browser: ConnectBrowser) async -> Outcome {
        let before = kind(kindId)
        for _ in 0..<ConnectTiming.attempts {
            let closed = await browser.closed(within: ConnectTiming.interval, sleep: sleep)
            if Task.isCancelled { return .ended(.idle) }
            await load()
            let now = kind(kindId)
            if (now?.accounts.count ?? 0) > (before?.accounts.count ?? 0)
                || (before?.status != .working && now?.status == .working) {
                return .ended(.connected(account: nil))
            }
            if closed { return .ended(.idle) }
        }
        return .ended(.failed(nil))
    }

    /// Reads the list while a page of the platform is open or was just closed.
    @ObservationIgnored private var pageWatch: Task<Void, Never>?
    /// Reads after such a page is closed: the instance keeps what the
    /// platform answered for 15 seconds.
    static let readsAfterPage = 8

    /// Opens a page of the platform, in the sign-in sheet, that changes how
    /// `account` stands or what Rome reaches of it, and reads the list until
    /// it changed. A page opened for `setting` closes itself once the account
    /// no longer waits on that one; a page of choices, with no setting, stays
    /// until the guardian closes it.
    func openPage(_ url: URL, for account: ConnectionAccount, setting: ConnectionStatus.NeededSetting? = nil) {
        pageWatch?.cancel()
        let browser = makeBrowser()
        browser.open(url)
        pageWatch = Task { [weak self, sleep] in
            for _ in 0..<ConnectTiming.installAttempts {
                if await browser.closed(within: ConnectTiming.interval, sleep: sleep) { break }
                if Task.isCancelled { return browser.close() }
                guard let setting else { continue }
                guard let self else { return browser.close() }
                if let now = await self.read(account), !now.status.waits(on: setting) { return browser.close() }
            }
            await self?.readUntilChanged(account)
        }
    }

    /// Reads the list until it shows `account` otherwise than before, a few
    /// times at most.
    private func readUntilChanged(_ account: ConnectionAccount) async {
        for _ in 0..<Self.readsAfterPage {
            if let now = await read(account), now.status != account.status || now.reach != account.reach { return }
            await sleep(ConnectTiming.interval)
            if Task.isCancelled { return }
        }
    }

    /// Reads the list, and `account` in it; nil while it is not there or the
    /// instance is still checking it.
    private func read(_ account: ConnectionAccount) async -> ConnectionAccount? {
        await load(retrying: false)
        return kinds?.lazy.flatMap(\.accounts).first { $0.id == account.id && !$0.checking }
    }

    /// Whether a connect or reconnect of the kind runs now.
    func connecting(_ kindId: String) -> Bool {
        phases.contains { $0.value == .connecting && $0.key.prefix { $0 != "#" } == kindId }
    }

    /// Ends the account's connection, a Composio service's too.
    /// Whether the instance ended it.
    @discardableResult
    func disconnect(_ account: ConnectionAccount, from pageKey: String) async -> Bool {
        var ended = false
        disconnecting.insert(account.id)
        notes[account.id] = nil
        afterDisconnect[pageKey] = nil
        defer { disconnecting.remove(account.id) }
        do {
            let reply = try await backend.connectCall(method: "DELETE", apiPath: "/api/connections/\(Self.segment(account.id))", body: nil)
            if !reply.ok {
                notes[account.id] = reply.body["message"]?.string ?? reply.body["error"]?.string ?? String(localized: "Could not disconnect")
            } else {
                ended = true
                if let warning = reply.body["warning"]?.string, !warning.isEmpty { afterDisconnect[pageKey] = warning }
            }
        } catch {
            notes[account.id] = String(localized: "Could not disconnect")
        }
        await load()
        return ended
    }

    /// Whether a page has nothing left to show after a disconnect from it:
    /// an account's page (`kind#account`), or a retired kind's page once the
    /// kind left the list. A warning from the instance keeps either page, and
    /// a listed kind's own page stays to offer Connect again.
    func leavesPage(_ pageKey: String) -> Bool {
        guard afterDisconnect[pageKey] == nil else { return false }
        return pageKey.contains("#") || kind(String(pageKey.prefix { $0 != "#" })) == nil
    }

    static func segment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? value
    }

    #if DEBUG
    /// Snapshot runs only: a connect that failed, as its page shows it.
    func showDemoPhase(_ phase: ConnectPhase?, for key: String) { phases[key] = phase }
    #endif
}

/// Connections' second group: one row per kind. Kinds that need the guardian
/// come first, then the connected ones, then Rome's own to add. Composio's
/// services wait behind More services at the end.
struct ServiceAccountsSection: View {
    let store: ServiceConnectionsStore
    let onService: (String) -> Void
    @State private var showsMore = false

    var body: some View {
        SettingsGroup(header: "Accounts and services") {
            if store.kinds != nil {
                let more = store.moreServices
                let rows = store.needAttention + store.connected + store.available + (showsMore ? more : [])
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, kind in
                    KindRow(kind: kind, last: more.isEmpty && index == rows.count - 1, onOpen: onService)
                }
                if !more.isEmpty {
                    Button { withAnimation(.snappy) { showsMore.toggle() } } label: {
                        PlainRow(title: showsMore ? "Fewer services" : "More services") {
                            Image(systemName: showsMore ? "chevron.up" : "chevron.down")
                                .romeFont(13, .semibold)
                                .foregroundStyle(Palette.sub)
                        }
                    }
                    .buttonStyle(RowPressStyle())
                }
            } else if store.failed {
                Button { Task { await store.load() } } label: {
                    PlainRow(title: "Could not load services") {
                        Text("Try again").romeFont(17).foregroundStyle(Palette.primaryText)
                    }
                }
                .buttonStyle(RowPressStyle())
            } else {
                Spinner(size: 16, color: Palette.sub)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .accessibilityLabel("Loading")
            }
        }
        .task { await store.keepFresh() }
    }
}

/// How an account stands, in words and as a row's dot.
extension ConnectionStatus {
    var words: String {
        switch self {
        case .working: return String(localized: "Connected")
        case .needsSetup: return String(localized: "Needs setup")
        case .broken(.accessRefused): return String(localized: "Sign-in expired")
        case .broken(.accountUnknown): return String(localized: "Rome can't tell which account this is")
        case .broken(.permissionMissing): return String(localized: "Some permissions weren't allowed")
        case .broken(.other): return String(localized: "Needs reconnecting")
        case .unknown: return String(localized: "Needs attention")
        }
    }

    var dot: ConnectionDot { self == .working ? .on : .attention }
}

/// A connection's state, as the small dot at the end of its row. No dot:
/// not connected.
enum ConnectionDot {
    case on, attention, off

    var color: Color {
        switch self {
        case .on: return Palette.success
        case .attention: return Palette.warning
        case .off: return Palette.sub.opacity(0.45)
        }
    }
}

/// One row of Connections, the same for a device's and a service's: its
/// 30 pt mark, its name, its state's dot, and a chevron.
struct ConnectionListRow<Mark: View>: View {
    let title: Text
    var dot: ConnectionDot?
    /// What the dot says, for VoiceOver.
    var state: String?
    /// A word before the chevron, such as On the web.
    var note: String? = nil
    /// A connection this Rome cannot add: its mark and name faded, no chevron.
    var faded = false
    var last = false
    @ViewBuilder let mark: () -> Mark

    var body: some View {
        HStack(spacing: 12) {
            mark().frame(width: 30, height: 30).opacity(faded ? 0.5 : 1)
            HStack(spacing: 10) {
                title.romeFont(17).foregroundStyle(faded ? Palette.faint : Palette.fg).lineLimit(1)
                Spacer(minLength: 8)
                if let note {
                    Text(verbatim: note)
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .lineLimit(1)
                        .fixedSize()
                }
                if let dot {
                    Circle().fill(dot.color).frame(width: 8, height: 8)
                }
                if !faded {
                    Image(systemName: "chevron.right")
                        .romeFont(13, .semibold)
                        .foregroundStyle(Palette.sub)
                }
            }
            .frame(minHeight: 52)
            .overlay(alignment: .bottom) {
                if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            }
        }
        .padding(.horizontal, 14)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(Text(verbatim: [state, note].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityAddTraits(.isButton)
    }
}

/// One kind's row, drawn as a device's: its mark and name, its state's dot
/// (none when no account is connected) and a chevron. The whole row opens
/// the kind's page, where Connect and any fix are. A kind with no account
/// that only the web connects says On the web, and its page says how. A
/// kind this Rome cannot add is faded, with no chevron (its page says why).
struct KindRow: View {
    let kind: ConnectionKind
    var last = false
    let onOpen: (String) -> Void

    /// Whether the row leads anywhere: the kind needs the guardian, has an
    /// account, or can be connected here or on the web.
    private var addable: Bool {
        if let status = kind.status, status != .working { return true }
        if !kind.accounts.isEmpty { return true }
        if case .start = kind.connect { return true }
        return false
    }

    /// Nothing to show here yet, and only the web connects it.
    private var note: String? {
        guard kind.managedOnTheWeb, kind.accounts.isEmpty, case .start = kind.connect else { return nil }
        return String(localized: "On the web")
    }

    var body: some View {
        Button { onOpen(kind.kind) } label: {
            ConnectionListRow(
                title: Text(verbatim: kind.name),
                dot: kind.status?.dot,
                state: kind.status?.words ?? String(localized: "Not connected"),
                note: note,
                faded: !addable,
                last: last
            ) {
                ConnectorMark(urls: kind.iconURLs, label: kind.name, size: 30)
            }
        }
        .buttonStyle(RowPressStyle())
    }
}

/// The page a link to a connection opens. Only the instance's list tells
/// whether the link names a kind or an account, so all but a kind already
/// listed wait for a fresh read of it; a name the list does not hold goes to
/// `onUnknown`.
struct LinkedServiceScreen: View {
    let store: ServiceConnectionsStore
    let name: String
    let onOpen: (String) -> Void
    let onUnknown: () -> Void
    let onClose: () -> Void
    /// Kept once found: the page stays on it as the list changes.
    @State private var key: String?
    @State private var failed = false
    @State private var attempt = 0

    init(store: ServiceConnectionsStore, name: String, onOpen: @escaping (String) -> Void, onUnknown: @escaping () -> Void, onClose: @escaping () -> Void) {
        self.store = store
        self.name = name
        self.onOpen = onOpen
        self.onUnknown = onUnknown
        self.onClose = onClose
        _key = State(initialValue: store.kind(name) == nil ? nil : store.pageKey(named: name))
    }

    var body: some View {
        if let key {
            ServiceConnectionScreen(store: store, key: key, onOpen: onOpen, onClose: onClose, onGone: onUnknown)
        } else {
            Group {
                if failed {
                    CenteredMessage(title: "Could not load services", detail: "Check the network and try again", actionTitle: "Try again") { attempt += 1 }
                } else {
                    Spinner(size: 20, color: Palette.sub).padding(.top, 80).accessibilityLabel("Loading")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .floatingTopBar { PageHeader(title: "", onClose: onClose, inSheet: true) }
            .secondaryPageBackground()
            .toolbar(.hidden, for: .navigationBar)
            .task(id: attempt) { await find() }
        }
    }

    private func find() async {
        failed = false
        let fresh = await store.load()
        guard !Task.isCancelled else { return }
        // An older list could name another account by now.
        guard fresh else { return failed = true }
        if let found = store.pageKey(named: name) { key = found } else { onUnknown() }
    }
}

/// A kind's page, or one account's. Every page keeps one order: what it is
/// and how it stands, the one step it needs, what Rome reaches, the accounts,
/// what it is for, and Disconnect last. Only Connect and Reconnect are filled
/// buttons, so a page that needs nothing has none. `key` is the kind's id, or
/// `kind#account` for one account of several.
struct ServiceConnectionScreen: View {
    let store: ServiceConnectionsStore
    let key: String
    let onOpen: (String) -> Void
    /// Set on a sheet's first page, which has Close in place of Back.
    var onClose: (() -> Void)? = nil
    /// Where to go when what this page shows leaves the list; nil goes back.
    var onGone: (() -> Void)? = nil
    @State private var confirming: ConnectionAccount?
    /// A disconnect was started from this page, which then leaves by its
    /// own rule (`leavesPage`).
    @State private var disconnectedHere = false
    /// The connect or reconnect last started from this page.
    @State private var startedHere: String?
    @Environment(\.dismiss) private var dismiss

    private var kindId: String { String(key.prefix { $0 != "#" }) }

    /// Whether the list still holds what this page shows: its kind, or on
    /// one account's page that account.
    private var shownIsListed: Bool {
        guard let kind = store.kind(kindId) else { return false }
        return !key.contains("#") || account(of: kind) != nil
    }

    /// The account this page shows: the one its key names, or a kind's only
    /// one. Nil on a kind's page with none or with several.
    private func account(of kind: ConnectionKind) -> ConnectionAccount? {
        if let hash = key.firstIndex(of: "#") {
            let id = store.current(String(key[key.index(after: hash)...]))
            return kind.accounts.first { $0.id == id }
        }
        return kind.accounts.count == 1 ? kind.accounts[0] : nil
    }

    var body: some View {
        ScrollView {
            if let kind = store.kind(kindId) {
                let account = account(of: kind)
                VStack(alignment: .leading, spacing: 26) {
                    header(kind, account)
                    afterDisconnectNote
                    if let account { accountParts(kind, account) }
                    if kind.accounts.isEmpty { connect(kind) }
                    if listsAccounts(kind) { accountList(kind) }
                    if kind.managedOnTheWeb, kind.accounts.count > 1, !key.contains("#") {
                        WebNote(text: "Manage it on the web: open Settings → Connections in a browser.")
                    }
                    if !kind.otherWays.isEmpty {
                        SettingsGroup(header: "Other ways to connect") {
                            ForEach(Array(kind.otherWays.enumerated()), id: \.element.id) { index, way in
                                KindRow(kind: way, last: index == kind.otherWays.count - 1, onOpen: onOpen)
                            }
                        }
                    }
                    if kind.accounts.isEmpty {
                        ServiceDescription(kind: kind, about: kind.about)
                    } else {
                        // What it lets the agent do, as the instance writes it:
                        // the account's own lines where they name it, else the kind's.
                        ServiceDisclosures(kind: kind, about: account?.about ?? kind.about)
                        if let account, !kind.managedOnTheWeb { disconnectButton(kind, account) }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 32)
            } else if store.kinds == nil {
                Spinner(size: 20, color: Palette.sub).frame(maxWidth: .infinity).padding(.top, 80)
            } else {
                // A retired kind leaves the list once its last account goes.
                VStack(alignment: .leading, spacing: 12) {
                    if store.afterDisconnect[key] != nil {
                        Text("Disconnected")
                            .romeFont(28, .bold)
                            .foregroundStyle(Palette.fg)
                            .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                    }
                    afterDisconnectNote
                }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
            }
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "", onClose: onClose, inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task { await store.keepFresh() }
        // What this page shows left the list without a disconnect from this
        // page, as after a disconnect or a reconnect to another account in a
        // browser, or a read that could not list Composio's services: back a
        // page, rather than say what is not known. A disconnect made here
        // leaves the page by its own rule (`leavesPage`).
        .onChange(of: shownIsListed) { was, now in
            guard was, !now, store.kinds != nil, !disconnectedHere else { return }
            if let onGone { onGone() } else { dismiss() }
        }
        // Back from the platform's page, where a setting may have changed.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            Task { await store.load() }
        }
        // An alert, not an action sheet, as Sign out: on current iOS an action
        // sheet opens as a popover at the button and drops Cancel.
        .alert(
            Text("Disconnect \(confirming?.label ?? store.kind(kindId)?.name ?? "")?"),
            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
            presenting: confirming
        ) { account in
            Button("Disconnect", role: .destructive) {
                disconnectedHere = true
                Task {
                    let ended = await store.disconnect(account, from: key)
                    if ended, store.leavesPage(key) { dismiss() } else if !ended { disconnectedHere = false }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Your Rome can no longer use this account. Chats, tasks and follows that use it stop until it is connected again.")
        }
        .alert(
            Text("Another account was connected"),
            isPresented: Binding(get: { otherAccount != nil }, set: { if !$0, let startedHere { store.dismissOtherAccount(startedHere) } }),
            presenting: otherAccount
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { Text(verbatim: $0) }
    }

    /// What a reconnect started here left to say of another account.
    private var otherAccount: String? { startedHere.flatMap { store.otherAccount[$0] } }

    @ViewBuilder
    private var afterDisconnectNote: some View {
        if let note = store.afterDisconnect[key] {
            Text(verbatim: note)
                .romeFont(15)
                .foregroundStyle(Palette.sub)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
        }
    }

    /// Whether the page lists the kind's accounts: not on one account's own
    /// page, nor for a kind with one account managed on the web. The header
    /// names the account there.
    private func listsAccounts(_ kind: ConnectionKind) -> Bool {
        !key.contains("#") && !kind.accounts.isEmpty && (kind.accounts.count > 1 || !kind.managedOnTheWeb)
    }

    private func header(_ kind: ConnectionKind, _ account: ConnectionAccount?) -> some View {
        VStack(spacing: 10) {
            ConnectorMark(urls: kind.iconURLs, label: kind.name, size: 72)
                .accessibilityHidden(true)
            Text(verbatim: kind.name)
                .romeFont(28, .bold)
                .tracking(-0.6)
                .foregroundStyle(Palette.fg)
                .multilineTextAlignment(.center)
            VStack(spacing: 4) {
                if let account {
                    if !listsAccounts(kind), let label = account.label { Text(verbatim: label) }
                    HStack(spacing: 7) {
                        Circle().fill(account.status.dot.color).frame(width: 8, height: 8)
                        Text(verbatim: account.status.words)
                            .foregroundStyle(account.status.needsAttention ? Palette.warningText : Palette.sub)
                    }
                    .accessibilityElement(children: .combine)
                } else if kind.accounts.isEmpty {
                    Text("Not connected")
                } else if key.contains("#") {
                    Text("Disconnected")
                }
            }
            .romeFont(15)
            .foregroundStyle(Palette.sub)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        // Clear of the header's fade, so the mark's top edge stays sharp.
        .padding(.top, 16)
        .padding(.bottom, 4)
    }

    /// What one account needs or reaches: its reconnect, the settings it
    /// waits on, and what Rome reaches of it. What this app does not manage
    /// it says to do on the web.
    @ViewBuilder
    private func accountParts(_ kind: ConnectionKind, _ account: ConnectionAccount) -> some View {
        switch account.status {
        case .needsSetup(let settings) where !settings.isEmpty:
            NeededSettingsCard(settings: settings) { store.openPage($0, for: account, setting: $1) }
        case .broken:
            if kind.managedOnTheWeb, Self.starts(account.reconnect) {
                WebNote(text: kind.needsAComputer
                    ? "Reconnect it on the web: open Settings → Connections in a browser on a computer."
                    : "Reconnect it on the web: open Settings → Connections in a browser.")
            } else {
                connectButton(account.reconnect, title: "Reconnect", phaseKey: "\(kindId)#\(account.id)")
            }
        case .unknown:
            WebNote(text: "See what it needs in Settings → Connections on the web.")
        default:
            EmptyView()
        }
        if let reach = account.reach {
            // Apart from the reconnect, whose failure is not the choice of these.
            let choosing = "\(kindId)#\(account.id)#reach"
            VStack(alignment: .leading, spacing: 8) {
                ReachCard(reach: reach, busy: store.phases[choosing] == .connecting, disabled: store.connecting(kindId)) { change in
                    switch change {
                    case .page(let url): store.openPage(url, for: account)
                    case .signIn(let path): start(.start(path), for: choosing, choosingFor: account)
                    }
                }
                outcome(of: choosing)
            }
        }
        if kind.managedOnTheWeb {
            // Said already where the web reconnects it.
            if account.status != .unknown, !(account.status.isBroken && Self.starts(account.reconnect)) {
                WebNote(text: "Manage it on the web: open Settings → Connections in a browser.")
            }
        } else if kind.kind == Self.slack, !account.status.isBroken {
            WebNote(text: "Choose where Rome answers in \(kind.name) on the web: open Settings → Connections in a browser.")
        }
    }

    /// The kind this app connects, while the web turns its chats on and off
    /// one by one.
    private static let slack = "slack_app"

    /// Whether `action` is a setup to start, not why one cannot.
    private static func starts(_ action: ConnectAction?) -> Bool {
        if case .start = action { return true }
        return false
    }

    private func start(_ action: ConnectAction?, for phaseKey: String, choosingFor account: ConnectionAccount? = nil) {
        startedHere = phaseKey
        store.start(action, for: phaseKey, choosingFor: account)
    }

    /// Connect, for a kind with no account; one only the web finishes, as a
    /// line saying to do it in a browser, on a computer where the phone
    /// cannot finish it.
    @ViewBuilder
    private func connect(_ kind: ConnectionKind) -> some View {
        if kind.managedOnTheWeb, Self.starts(kind.connect) {
            WebNote(text: kind.needsAComputer
                ? "Connect it on the web: open Settings → Connections in a browser on a computer."
                : "Connect it on the web: open Settings → Connections in a browser.")
        } else {
            connectButton(kind.connect, title: "Connect", phaseKey: kind.kind)
        }
    }

    /// The page's one filled button, with what it came to; or why this Rome
    /// cannot start it.
    @ViewBuilder
    private func connectButton(_ action: ConnectAction?, title: LocalizedStringKey, phaseKey: String) -> some View {
        switch action {
        case .start:
            VStack(alignment: .leading, spacing: 12) {
                PrimaryButton(title: title, loading: store.phases[phaseKey] == .connecting) { start(action, for: phaseKey) }
                outcome(of: phaseKey)
            }
        case .unavailable(let reason): PageNote(text: Text(verbatim: reason))
        case nil: EmptyView()
        }
    }

    /// Why a connect ended without an account, or that the web finishes it.
    @ViewBuilder
    private func outcome(of phaseKey: String) -> some View {
        if case .failed(let reason) = store.phases[phaseKey] {
            PageNote(text: Text(verbatim: reason ?? String(localized: "Not connected yet")), failed: true)
        }
        if store.onTheWeb.contains(phaseKey) {
            PageNote(text: Text("Finish connecting in Settings → Connections on the web, from a computer."))
        }
    }

    /// A kind's accounts, each of several opening its own page, then Add
    /// account where the kind takes another here.
    private func accountList(_ kind: ConnectionKind) -> some View {
        let adds = !kind.managedOnTheWeb && Self.starts(kind.connect)
        let several = kind.accounts.count > 1
        return VStack(alignment: .leading, spacing: 8) {
            SettingsGroup(header: "Accounts") {
                ForEach(Array(kind.accounts.enumerated()), id: \.element.id) { index, account in
                    let last = !adds && index == kind.accounts.count - 1
                    if several {
                        Button { onOpen("\(kind.kind)#\(account.id)") } label: { AccountRow(kind: kind, account: account, opens: true, last: last) }
                            .buttonStyle(RowPressStyle())
                    } else {
                        AccountRow(kind: kind, account: account, opens: false, last: last)
                    }
                }
                if adds {
                    Button { start(kind.connect, for: kind.kind) } label: {
                        HStack(spacing: 12) {
                            Group {
                                if store.phases[kind.kind] == .connecting {
                                    Spinner(size: 16, color: Palette.sub)
                                } else {
                                    Image(systemName: "plus").romeFont(17, .medium).foregroundStyle(Palette.sub)
                                }
                            }
                            .frame(width: 30, height: 30)
                            Text("Add account").romeFont(17).foregroundStyle(Palette.fg)
                            Spacer(minLength: 0)
                        }
                        .opacity(store.connecting(kind.kind) ? 0.4 : 1)
                        .padding(.horizontal, 16)
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RowPressStyle())
                    .disabled(store.connecting(kind.kind))
                }
            }
            outcome(of: kind.kind)
        }
    }

    /// Disconnect, with why it failed under it.
    private func disconnectButton(_ kind: ConnectionKind, _ account: ConnectionAccount) -> some View {
        let running = store.disconnecting.contains(account.id)
        return VStack(alignment: .leading, spacing: 8) {
            SettingsGroup {
                Button { confirming = account } label: {
                    HStack(spacing: 10) {
                        Text("Disconnect").romeFont(17).foregroundStyle(Palette.destructive)
                        Spacer(minLength: 0)
                        if running { Spinner(size: 16, color: Palette.destructive) }
                    }
                    .opacity(store.connecting(kind.kind) ? 0.4 : 1)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 52)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RowPressStyle())
                .disabled(running || store.connecting(kind.kind))
            }
            if let note = store.notes[account.id] { PageNote(text: Text(verbatim: note), failed: true) }
        }
    }
}

/// One account in its kind's list: its mark and name, and among several its
/// state's dot, with what it needs under the name.
private struct AccountRow: View {
    let kind: ConnectionKind
    let account: ConnectionAccount
    let opens: Bool
    let last: Bool

    var body: some View {
        HStack(spacing: 12) {
            ConnectorMark(urls: kind.iconURLs, label: kind.name, size: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: account.label ?? kind.name)
                    .romeFont(17)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if opens, account.status.needsAttention {
                    Text(verbatim: account.status.words)
                        .romeFont(13)
                        .foregroundStyle(Palette.warningText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if opens {
                Circle().fill(account.status.dot.color).frame(width: 8, height: 8)
                    .accessibilityLabel(Text(verbatim: account.status.needsAttention ? "" : account.status.words))
                SettingsChevron()
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .rowHairline(hidden: last, leading: 58)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// What an account that needs setup asks the guardian to change on the
/// platform, each opening the platform's page for it in the app. A setting
/// with no page, such as adding Rome's Discord bot to a server, whose link the
/// dashboard makes, stays text.
private struct NeededSettingsCard: View {
    let settings: [ConnectionStatus.NeededSetting]
    let onOpen: (URL, ConnectionStatus.NeededSetting) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(settings.enumerated()), id: \.offset) { index, setting in
                let last = index == settings.count - 1
                if let url = setting.url {
                    Button { onOpen(url, setting) } label: { row(setting, opens: true, last: last) }.buttonStyle(RowPressStyle())
                } else {
                    row(setting, opens: false, last: last)
                }
            }
        }
        .background(Palette.warning.opacity(0.14))
        .background(Palette.secondaryCard)
        .clipShape(RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous).strokeBorder(Palette.warning.opacity(0.45), lineWidth: 1))
    }

    private func row(_ setting: ConnectionStatus.NeededSetting, opens: Bool, last: Bool) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: Self.wording(setting)).romeFont(17, .semibold).foregroundStyle(Palette.fg)
                if setting.id == "github-app.install" {
                    Text("Rome can't work in any repository until you do.").romeFont(15).foregroundStyle(Palette.sub)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            if opens { SettingsChevron() }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .rowHairline(hidden: last, leading: 16)
        .contentShape(Rectangle())
    }

    /// A setting in this app's language, by its id; the instance's English
    /// for an id this app does not know.
    static func wording(_ setting: ConnectionStatus.NeededSetting) -> String {
        let login = setting.params["login"] ?? ""
        switch setting.id {
        case "github-app.install": return String(localized: "Choose repositories")
        case "github-app.permissions.personal" where !login.isEmpty: return String(localized: "Approve the new permissions for \(login)")
        case "github-app.permissions.organization" where !login.isEmpty: return String(localized: "An owner of \(login) approves the new permissions")
        case "discord-app.add-to-server": return String(localized: "Add Rome to a server you manage")
        default: return setting.text
        }
    }
}

/// The repositories or pages Rome reaches, opening where they are changed. One
/// owner's stand beside the title where they fit, else under it; several
/// owners' under it, a line each.
private struct ReachCard: View {
    let reach: AccountReach
    let busy: Bool
    let disabled: Bool
    let onChange: (AccountReach.Change) -> Void

    var body: some View {
        SettingsGroup {
            if let change = reach.change {
                Button { onChange(change) } label: { row }
                    .buttonStyle(RowPressStyle())
                    .disabled(disabled)
            } else {
                row
            }
        }
    }

    private var row: some View {
        HStack(spacing: 8) {
            if reach.parts.count == 1 {
                let words = Text(verbatim: reach.words(reach.parts[0])).romeFont(15).foregroundStyle(Palette.sub)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        title
                        Spacer(minLength: 8)
                        words
                    }
                    .lineLimit(1)
                    VStack(alignment: .leading, spacing: 2) {
                        title
                        words.fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    title
                    ForEach(Array(reach.parts.enumerated()), id: \.offset) { _, part in
                        Text(verbatim: "\(part.owner ?? ""): \(reach.words(part))")
                            .romeFont(15)
                            .foregroundStyle(Palette.sub)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if busy { Spinner(size: 16, color: Palette.sub) } else if reach.change != nil { SettingsChevron() }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var title: some View {
        Text(reach.of == .repositories ? "Repositories" : "Pages").romeFont(17).foregroundStyle(Palette.fg)
    }
}

extension AccountReach {
    /// One owner's part, such as "rome, remmo and 2 more".
    func words(_ part: Part) -> String {
        if part.all { return String(localized: "All repositories") }
        guard let names = part.names else {
            return of == .repositories ? String(localized: "Selected repositories") : String(localized: "Selected pages")
        }
        if names.isEmpty { return String(localized: "No pages shared with Rome") }
        let listed = names.map { $0.isEmpty ? String(localized: "Untitled page") : $0 }.joined(separator: String(localized: ", "))
        guard let more = part.more else { return String(localized: "\(listed) and more") }
        return more > 0 ? String(localized: "\(listed) and \(more) more") : listed
    }
}

/// A line of text on the page itself, in line with the cards' text.
private struct PageNote: View {
    let text: Text
    var failed = false

    var body: some View {
        text
            .romeFont(failed ? 13 : 15, failed ? .medium : .regular)
            .foregroundStyle(failed ? Palette.destructive : Palette.sub)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
    }
}

/// Where to do what this app leaves to the web, as a card of one line: no
/// button, since a browser does it.
private struct WebNote: View {
    let text: LocalizedStringKey

    var body: some View {
        SettingsGroup {
            Text(text)
                .romeFont(15)
                .foregroundStyle(Palette.sub)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
        }
    }
}

/// Before a kind is connected: what it will let the agent do, and where its
/// data goes, in full.
private struct ServiceDescription: View {
    let kind: ConnectionKind
    let about: ConnectionAbout?

    var body: some View {
        if let about {
            SettingsGroup(header: "This connection will let your agent") { ServiceAbout(about: about) }
        }
        SettingsGroup(header: "Where your data goes") { ServiceDataFlow(kind: kind) }
    }
}

/// Once connected: the same, folded into two rows that open in place.
private struct ServiceDisclosures: View {
    let kind: ConnectionKind
    let about: ConnectionAbout?
    @State private var showsAbout = false
    @State private var showsFlow = false

    var body: some View {
        SettingsGroup {
            if let about {
                row("What your agent can do", open: $showsAbout)
                if showsAbout { ServiceAbout(about: about) }
                Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 16)
            }
            row("Where your data goes", open: $showsFlow)
            if showsFlow { ServiceDataFlow(kind: kind) }
        }
    }

    private func row(_ title: LocalizedStringKey, open: Binding<Bool>) -> some View {
        Button { withAnimation(.snappy) { open.wrappedValue.toggle() } } label: {
            HStack(spacing: 12) {
                Text(title).romeFont(17).foregroundStyle(Palette.fg)
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                    .romeFont(13, .semibold)
                    .foregroundStyle(Palette.sub)
                    .rotationEffect(.degrees(open.wrappedValue ? 180 : 0))
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 52)
            .rowHairline(hidden: !open.wrappedValue, leading: 16)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPressStyle())
        .accessibilityValue(open.wrappedValue ? Text("Expanded") : Text("Collapsed"))
    }
}

/// What a connection lets the agent do, as the instance writes it in the
/// app's language, with its note on how the access is given and taken back.
private struct ServiceAbout: View {
    let about: ConnectionAbout

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(about.lines.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(verbatim: "•")
                        .foregroundStyle(Palette.sub)
                        .accessibilityHidden(true)
                    Text(verbatim: line)
                        .foregroundStyle(Palette.fg)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .romeFont(15)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        if let note = about.note {
            Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 16)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "lock")
                    .romeFont(13)
                    .accessibilityHidden(true)
                Text(verbatim: note)
                    .romeFont(15)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .foregroundStyle(Palette.sub)
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
    }
}

/// Where a service's data goes: the service, the Rome, the AI model.
private struct ServiceDataFlow: View {
    let kind: ConnectionKind

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            VStack(spacing: 8) {
                ConnectorMark(urls: kind.iconURLs, label: kind.name, size: 26).frame(height: 32)
                Text(verbatim: kind.name)
                    .romeFont(12)
                    .foregroundStyle(Palette.sub)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)
            }
            .frame(maxWidth: .infinity, alignment: .top)
            FlowArrow()
            FlowNode(symbol: "server.rack", label: Text("Your Rome"))
            FlowArrow()
            FlowNode(symbol: "sparkle", label: Text("Your AI model"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 16)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 16) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("From \(kind.name) to your Rome, then to your AI model"))
        Text("Read when a chat or task needs it, and sent to the AI model your Rome uses, from Anthropic (Claude) or OpenAI (ChatGPT), whose terms apply · [Privacy Policy](https://romeos.cc/privacy)")
            .romeFont(15)
            .foregroundStyle(Palette.sub)
            .tint(Palette.primaryText)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
    }
}
