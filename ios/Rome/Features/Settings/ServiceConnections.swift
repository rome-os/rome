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

    /// The account id now standing for `id`, after any reconnects.
    func current(_ id: String) -> String {
        var id = id
        var seen: Set<String> = []
        while let next = replaced[id], seen.insert(id).inserted { id = next }
        return id
    }

    @ObservationIgnored private let backend: RomeBackend
    @ObservationIgnored private let browser: ConnectBrowser
    @ObservationIgnored private var runs: [String: Task<Void, Never>] = [:]
    /// The setup each running connect follows, by page key.
    @ObservationIgnored private var setups: [String: String] = [:]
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

    init(backend: RomeBackend, browser: ConnectBrowser? = nil) {
        self.backend = backend
        if let browser {
            self.browser = browser
        } else {
            let sheet = WebSignInBrowser()
            self.browser = sheet
            sheet.onCancel = { [weak self] in self?.stopConnecting() }
        }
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

    /// What a link's name opens: a page key, and whether the dashboard's page
    /// takes its place, as this app's could not do what the link is for.
    struct Linked: Equatable {
        let key: String
        let onTheWeb: Bool
    }

    /// What a link's `name` opens, as the dashboard reads it: a kind, or an
    /// account by its id, which has a page of its own only beside other
    /// accounts. A kind managed on the web opens there. So does another way
    /// to a kind: the Concierge links `github` to pick the GitHub App's
    /// repositories, which only the dashboard offers. Nil when the list
    /// holds none of these.
    func linked(_ name: String) -> Linked? {
        let all = kinds ?? []
        if let kind = listedKind(name) { return Linked(key: name, onTheWeb: kind.managedOnTheWeb) }
        if let holder = all.first(where: { $0.otherWays.contains { $0.kind == name } }) { return Linked(key: holder.kind, onTheWeb: true) }
        let id = current(name)
        guard let holder = all.first(where: { $0.accounts.contains { $0.id == id } }) else { return nil }
        return Linked(key: holder.accounts.count > 1 ? "\(holder.kind)#\(id)" : holder.kind, onTheWeb: holder.managedOnTheWeb)
    }

    /// A kind with an entry of its own in the list.
    func listedKind(_ id: String) -> ConnectionKind? { kinds?.first { $0.kind == id } }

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
    /// guardian to the web.
    func start(_ action: ConnectAction?, for key: String) {
        guard case .start(let path) = action else { return }
        runs[key]?.cancel()
        onTheWeb.remove(key)
        afterDisconnect[key] = nil
        phases[key] = .connecting
        runs[key] = Task { [weak self] in
            guard let self else { return }
            let outcome = await self.follow(path, for: key)
            guard !Task.isCancelled else { return }
            self.runs[key] = nil
            self.setups[key] = nil
            await self.load()
            // The page reads the account from the list; only a failure or a
            // step on the web stays.
            switch outcome {
            case .ended(let phase):
                if case .failed = phase { self.phases[key] = phase } else { self.phases[key] = nil }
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

    private func follow(_ path: String, for key: String) async -> Outcome {
        defer { browser.close() }
        guard let apiPath = ConnectRunner.apiPath(path) else { return .ended(.failed(String(localized: "This connection cannot start here"))) }
        let returnOrigin = backend.origin.map { JSONValue.string($0.absoluteString) } ?? .null
        guard let started = try? await backend.connectCall(method: "POST", apiPath: apiPath, body: .object(["returnOrigin": returnOrigin])) else {
            return .ended(.failed(String(localized: "Connection did not start")))
        }
        guard started.ok else {
            return .ended(.failed(started.body["error"]?.string ?? String(localized: "Connection did not start")))
        }
        guard let cid = started.body["cid"]?.string else {
            return await followWithoutSetup(started.body)
        }
        setups[key] = cid
        var step = SetupStep(state: started.body["state"])
        var opened: String?
        for _ in 0..<ConnectTiming.attempts {
            switch step {
            case .done(let id, let ended):
                if let id, let ended, id != ended { replaced[ended] = id }
                return .ended(.connected(account: nil))
            case .failed(let reason): return .ended(.failed(reason))
            case .cancelled: return .ended(.idle)
            case .onTheWeb: return .onTheWeb
            case .openPage(let page):
                if page != opened {
                    guard let url = ConnectRunner.webURL(page, origin: backend.origin) else { return .ended(.failed(String(localized: "Connection did not start"))) }
                    browser.open(url)
                    opened = page
                }
            case .wait: break
            }
            await sleep(ConnectTiming.interval)
            if Task.isCancelled { return .ended(.idle) }
            if let read = try? await backend.connectCall(method: "GET", apiPath: "/api/setups/\(Self.segment(cid))", body: nil), read.ok {
                step = SetupStep(state: read.body["state"])
            }
        }
        return .ended(.failed(nil))
    }

    /// A start that answers a page but no setup to read, as Shopify's and
    /// Composio's do: open the page, and read the list until the kind gains
    /// an account or its broken one works again.
    private func followWithoutSetup(_ body: JSONValue) async -> Outcome {
        let kindId = body["connectionKind"]?.string
        switch SetupStep(state: body["state"]) {
        case .done(let id, let ended):
            if let id, let ended, id != ended { replaced[ended] = id }
            return .ended(.connected(account: nil))
        case .openPage(let page):
            guard let kindId, let url = ConnectRunner.webURL(page, origin: backend.origin) else {
                return .ended(.failed(String(localized: "Connection did not start")))
            }
            let before = kind(kindId)
            browser.open(url)
            for _ in 0..<ConnectTiming.attempts {
                await sleep(ConnectTiming.interval)
                if Task.isCancelled { return .ended(.idle) }
                await load()
                let now = kind(kindId)
                if (now?.accounts.count ?? 0) > (before?.accounts.count ?? 0)
                    || (before?.status != .working && now?.status == .working) {
                    return .ended(.connected(account: nil))
                }
            }
            return .ended(.failed(nil))
        case .failed(let reason): return .ended(.failed(reason))
        default: return .ended(.failed(String(localized: "Connection did not start")))
        }
    }

    /// The guardian closed the sign-in sheet: stop waiting, and read the list
    /// once, in case they finished just before.
    private func stopConnecting() {
        for (key, run) in runs {
            run.cancel()
            phases[key] = nil
        }
        runs = [:]
        let followed = Array(setups.values)
        setups = [:]
        Task {
            // A reconnect may have finished just before the sheet closed:
            // read each setup once, so a page on a replaced account follows.
            for cid in followed {
                if let read = try? await backend.connectCall(method: "GET", apiPath: "/api/setups/\(Self.segment(cid))", body: nil), read.ok,
                   case .done(let newId?, let endedId?) = SetupStep(state: read.body["state"]), newId != endedId {
                    replaced[endedId] = newId
                }
            }
            await load()
        }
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

    private static func segment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? value
    }

    #if DEBUG
    /// Snapshot runs only: a connect that failed, as its page shows it.
    func showDemoPhase(_ phase: ConnectPhase?, for key: String) { phases[key] = phase }
    /// Tests only: the guardian closed the sign-in sheet.
    func debugSheetClosed() { stopConnecting() }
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
        case .broken: return String(localized: "Needs reconnecting")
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

/// The page a link to a connection opens: the app's, or `page`, the
/// dashboard's, where only that one does what the link is for. The instance's
/// list tells which, so all but a kind already listed wait for a fresh read of
/// it; a name the list does not hold goes to `onUnknown`.
struct LinkedServiceScreen: View {
    let workspace: Workspace
    let name: String
    let page: URL?
    let onOpen: (String) -> Void
    let onUnknown: () -> Void
    let onClose: () -> Void
    /// Kept once found: the page stays on it as the list changes.
    @State private var linked: ServiceConnectionsStore.Linked?
    @State private var failed = false
    @State private var attempt = 0

    init(workspace: Workspace, name: String, page: URL?, onOpen: @escaping (String) -> Void, onUnknown: @escaping () -> Void, onClose: @escaping () -> Void) {
        self.workspace = workspace
        self.name = name
        self.page = page
        self.onOpen = onOpen
        self.onUnknown = onUnknown
        self.onClose = onClose
        let store = workspace.services
        _linked = State(initialValue: store.listedKind(name) == nil ? nil : store.linked(name))
    }

    var body: some View {
        if let linked {
            if linked.onTheWeb, let page {
                InstancePageScreen(workspace: workspace, url: page)
            } else {
                ServiceConnectionScreen(store: workspace.services, key: linked.key, onOpen: onOpen, onClose: onClose, onGone: onUnknown)
            }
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
        let fresh = await workspace.services.load()
        guard !Task.isCancelled else { return }
        // An older list could name another account by now.
        guard fresh else { return failed = true }
        if let found = workspace.services.linked(name) { linked = found } else { onUnknown() }
    }
}

/// A kind's page, or one account's. With no account it offers Connect; with
/// one, that account's state, its fix and Disconnect; with several, the
/// accounts, each opening its own page. `key` is the kind's id, or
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
                    if let account {
                        accountActions(account, onTheWeb: kind.managedOnTheWeb, onAComputer: kind.needsAComputer)
                    } else if kind.accounts.count > 1 || (key.contains("#") && !kind.accounts.isEmpty) {
                        accountList(kind)
                    }
                    connectNew(kind)
                    if !kind.otherWays.isEmpty {
                        SettingsGroup(header: "Other ways to connect") {
                            ForEach(Array(kind.otherWays.enumerated()), id: \.element.id) { index, way in
                                KindRow(kind: way, last: index == kind.otherWays.count - 1, onOpen: onOpen)
                            }
                        }
                    }
                    // What it lets the agent do, as the instance writes it:
                    // the account's own lines where they name it, else the kind's.
                    if let about = account?.about ?? kind.about {
                        ServiceAbout(about: about, connected: account != nil || !kind.accounts.isEmpty)
                    }
                    ServiceDataFlow(name: kind.name)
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
    }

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
                    if let label = account.label { Text(verbatim: label) }
                    switch account.status {
                    case .working: if account.label == nil { Text("Connected") }
                    case .needsSetup: Text("Needs setup").foregroundStyle(Palette.warningText)
                    case .broken: Text("Needs reconnecting").foregroundStyle(Palette.destructive)
                    case .unknown: Text("Needs attention").foregroundStyle(Palette.warningText)
                    }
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

    /// One account: the settings it needs, or its reconnect, then Disconnect;
    /// for a kind this app cannot connect, a line saying to manage it on the
    /// web instead.
    @ViewBuilder
    private func accountActions(_ account: ConnectionAccount, onTheWeb: Bool, onAComputer: Bool) -> some View {
        let phaseKey = "\(kindId)#\(account.id)"
        VStack(alignment: .leading, spacing: 12) {
            switch account.status {
            case .needsSetup(let settings) where !settings.isEmpty:
                NeededSettingsGroup(settings: settings)
            case .broken where !onTheWeb:
                action(account.reconnect, title: "Reconnect", onTheWeb: false, onAComputer: false, phaseKey: phaseKey)
            case .broken:
                // Why this Rome cannot reconnect it, wherever it is managed.
                if case .unavailable(let reason) = account.reconnect {
                    Text(verbatim: reason)
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                }
            case .unknown:
                Text("See what it needs in Settings → Connections on the web.")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            default:
                EmptyView()
            }
            // What this app cannot connect, it does not reconnect or
            // disconnect either: the web does.
            if onTheWeb {
                if account.status == .broken, Self.starts(account.reconnect) {
                    WebNote(text: onAComputer
                        ? "Reconnect it on the web: open Settings → Connections in a browser on a computer."
                        : "Reconnect it on the web: open Settings → Connections in a browser.")
                } else if account.status != .unknown {
                    WebNote(text: "Manage it on the web: open Settings → Connections in a browser.")
                }
            } else {
                disconnectButton(account, phaseKey: phaseKey)
            }
        }
    }

    /// Whether `action` is a setup to start, not why one cannot.
    private static func starts(_ action: ConnectAction?) -> Bool {
        if case .start = action { return true }
        return false
    }

    /// Disconnect, with why it failed under it.
    @ViewBuilder
    private func disconnectButton(_ account: ConnectionAccount, phaseKey: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            SettingsGroup {
                Button { confirming = account } label: {
                    HStack(spacing: 10) {
                        if store.disconnecting.contains(account.id) {
                            Spinner(size: 16, color: Palette.destructive)
                        }
                        Text("Disconnect")
                            .romeFont(17, .medium)
                            .foregroundStyle(Palette.destructive)
                    }
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RowPressStyle())
                .disabled(store.disconnecting.contains(account.id) || store.phases[phaseKey] == .connecting)
            }
            if let note = store.notes[account.id] {
                Text(verbatim: note)
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            }
        }
    }

    /// A kind's accounts, each opening its own page. No count: the rows say it.
    private func accountList(_ kind: ConnectionKind) -> some View {
        SettingsGroup(header: "Accounts") {
            ForEach(Array(kind.accounts.enumerated()), id: \.element.id) { index, account in
                Button { onOpen("\(kind.kind)#\(account.id)") } label: {
                    ConnectionListRow(
                        title: Text(verbatim: account.label ?? kind.name),
                        dot: account.status.dot,
                        state: account.status.words,
                        last: index == kind.accounts.count - 1
                    ) {
                        ConnectorMark(urls: kind.iconURLs, label: kind.name, size: 30)
                    }
                }
                .buttonStyle(RowPressStyle())
            }
        }
    }

    /// Connect, or Add another account, where the kind takes a new one. Not
    /// on one account's own page. A kind managed on the web says so once:
    /// here with no account, or under the list of several; one account's
    /// own line says it on its page.
    @ViewBuilder
    private func connectNew(_ kind: ConnectionKind) -> some View {
        if kind.managedOnTheWeb, !key.contains("#"), kind.accounts.count > 1 {
            WebNote(text: "Manage it on the web: open Settings → Connections in a browser.")
        } else if !key.contains("#"), kind.connect != nil, !kind.managedOnTheWeb || kind.accounts.isEmpty {
            action(
                kind.connect,
                title: kind.accounts.isEmpty ? "Connect" : "Add another account",
                onTheWeb: kind.managedOnTheWeb,
                onAComputer: kind.needsAComputer,
                phaseKey: kind.kind
            )
        }
    }

    /// A setup to start, as a button with what it came to; one only the web
    /// finishes, as a line saying to do it in a browser, on a computer where
    /// the phone cannot finish it; or why this Rome cannot start it.
    @ViewBuilder
    private func action(_ action: ConnectAction?, title: LocalizedStringKey, onTheWeb: Bool, onAComputer: Bool, phaseKey: String) -> some View {
        let phase = store.phases[phaseKey]
        VStack(alignment: .leading, spacing: 12) {
            switch action {
            case .start where onTheWeb:
                WebNote(text: onAComputer
                    ? "Connect it on the web: open Settings → Connections in a browser on a computer."
                    : "Connect it on the web: open Settings → Connections in a browser.")
            case .start:
                PrimaryButton(title: title, loading: phase == .connecting) { store.start(action, for: phaseKey) }
            case .unavailable(let reason):
                Text(verbatim: reason)
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            case nil:
                EmptyView()
            }
            if case .failed(let reason) = phase {
                Text(verbatim: reason ?? String(localized: "Not connected yet"))
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            }
            if store.onTheWeb.contains(phaseKey) {
                Text("Finish connecting in Settings → Connections on the web, from a computer.")
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            }
        }
    }
}

/// What an account that needs setup asks the guardian to change on the
/// platform, each opening the platform's page for it. A setting with no
/// page, such as adding Rome's Discord bot to a server, whose link the
/// dashboard makes, stays text.
private struct NeededSettingsGroup: View {
    let settings: [ConnectionStatus.NeededSetting]

    var body: some View {
        SettingsGroup(header: "Change on the platform") {
            ForEach(Array(settings.enumerated()), id: \.offset) { index, setting in
                if let url = setting.url {
                    Link(destination: url) { row(setting, opens: true, last: index == settings.count - 1) }
                        .buttonStyle(RowPressStyle())
                } else {
                    row(setting, opens: false, last: index == settings.count - 1)
                }
            }
        }
    }

    private func row(_ setting: ConnectionStatus.NeededSetting, opens: Bool, last: Bool) -> some View {
        HStack(spacing: 10) {
            Text(verbatim: Self.wording(setting))
                .romeFont(17)
                .foregroundStyle(Palette.fg)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if opens {
                Image(systemName: "arrow.up.right")
                    .romeFont(13, .semibold)
                    .foregroundStyle(Palette.sub)
            }
        }
        .padding(.vertical, 14)
        .overlay(alignment: .bottom) {
            if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
        }
        .padding(.horizontal, 14)
        .contentShape(Rectangle())
    }

    /// A setting in this app's language, by its id; the instance's English
    /// for an id this app does not know.
    static func wording(_ setting: ConnectionStatus.NeededSetting) -> String {
        let login = setting.params["login"] ?? ""
        switch setting.id {
        case "github-app.install": return String(localized: "Install Rome's GitHub App on a repository")
        case "github-app.permissions.personal" where !login.isEmpty: return String(localized: "Approve the new permissions for \(login)")
        case "github-app.permissions.organization" where !login.isEmpty: return String(localized: "An owner of \(login) approves the new permissions")
        case "discord-app.add-to-server": return String(localized: "Add Rome to a server you manage")
        default: return setting.text
        }
    }
}

/// Where to do what this app leaves to the web, as one line under the page's
/// header: no button, since a browser does it.
private struct WebNote: View {
    let text: LocalizedStringKey

    var body: some View {
        Text(text)
            .romeFont(15)
            .foregroundStyle(Palette.sub)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
    }
}

/// What a connection lets the agent do, as the instance writes it in the
/// app's language, with its note on how the access is given and taken back.
struct ServiceAbout: View {
    let about: ConnectionAbout
    /// Whether the kind has an account, which the header's tense follows.
    let connected: Bool

    var body: some View {
        let header: LocalizedStringKey = connected ? "This connection lets your agent" : "This connection will let your agent"
        SettingsGroup(header: header) {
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
                Rectangle().fill(Palette.hair).frame(height: 0.5)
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
}

/// Where a service's data goes: the service, the Rome, the AI model.
private struct ServiceDataFlow: View {
    let name: String

    var body: some View {
        SettingsGroup(header: "Where your data goes") {
            HStack(alignment: .top, spacing: 4) {
                FlowNode(symbol: "globe", label: Text(verbatim: name))
                FlowArrow()
                FlowNode(symbol: "server.rack", label: Text("Your Rome"))
                FlowArrow()
                FlowNode(symbol: "sparkle", label: Text("Your AI model"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 16)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("From \(name) to your Rome, then to your AI model"))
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
}
