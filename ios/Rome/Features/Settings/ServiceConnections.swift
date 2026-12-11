import SwiftUI

/// The open Rome's accounts and services, as `GET /concierge/connectors`
/// lists them, and what this phone does to each: connect, reconnect and
/// disconnect. A service that only the web can set up, such as a Telegram bot,
/// shows its state and can be disconnected here.
@Observable
@MainActor
final class ServiceConnectionsStore {
    /// Every service, as the list reads; nil until it loads.
    private(set) var services: [ServiceEntry]?
    private(set) var failed = false
    /// A connect running or ended, by the service's key.
    private(set) var phases: [String: ConnectPhase] = [:]
    /// Services being disconnected now, by key.
    private(set) var disconnecting: Set<String> = []
    /// What a disconnect left to say on the service's page: why it failed,
    /// or that the service may still hold the access.
    private(set) var notes: [String: String] = [:]

    @ObservationIgnored private let backend: RomeBackend
    @ObservationIgnored private let browser: ConnectBrowser
    @ObservationIgnored private var runs: [String: Task<Void, Never>] = [:]
    /// Each running connect's kind and the entries of that kind before it,
    /// so the connection it makes is found however the wait ends.
    @ObservationIgnored private var starts: [String: (kind: String, before: Set<String>)] = [:]
    /// A page's key that a connect replaced: a reconnect to another account
    /// ends the connection and makes a new one, with a new id.
    private var movedTo: [String: String] = [:]
    /// A connection this phone disconnected that left no placeholder, as
    /// when another account of its kind stays: its page still shows it, and
    /// what the disconnect said.
    private var ended: [String: ServiceEntry] = [:]
    /// Waits between a connect's checks; tests skip them.
    @ObservationIgnored var sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }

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

    func load() async {
        failed = false
        do {
            services = try await backend.connectors().map(ServiceEntry.init)
        } catch {
            if services == nil { failed = true }
        }
    }

    /// The entry a page shows. Connecting gives a placeholder an id and
    /// disconnecting takes it away, so a key that is gone finds the entry
    /// that took its place: the connection a connect made, the placeholder a
    /// connection left, or the connection as it was when it ended.
    func service(_ key: String) -> ServiceEntry? {
        guard let services else { return nil }
        if let exact = services.first(where: { $0.key == key }) { return exact }
        if let moved = movedTo[key], let entry = services.first(where: { $0.key == moved }) { return entry }
        let kind = String(key.prefix { $0 != "#" })
        let same = services.filter { $0.kindKey == kind }
        let replacing = key.contains("#") ? same.first { $0.connectionId == nil } : same.count == 1 ? same.first : nil
        return replacing ?? ended[key]
    }

    /// The entry's name, with its account when another account of its kind
    /// is listed too, so two Telegram bots read apart.
    func title(of entry: ServiceEntry) -> String {
        let twins = (services ?? []).filter { $0.kindKey == entry.kindKey && $0.isConnected }.count > 1
        guard twins, entry.isConnected, let account = entry.account, !account.isEmpty else { return entry.name }
        return "\(entry.name) · \(account)"
    }

    /// Connected services, the ones that need the guardian first.
    var connected: [ServiceEntry] {
        let list = (services ?? []).filter(\.isConnected)
        return list.filter(\.state.needsAttention) + list.filter { !$0.state.needsAttention }
    }

    /// Rome's own connections not connected yet, by name. A retired kind is
    /// offered no more.
    var available: [ServiceEntry] {
        notConnected.filter { !$0.throughComposio && !$0.isRetired }
    }

    /// Composio's services not connected yet, by name: Connections lists
    /// them behind More services, apart from Rome's own.
    var moreServices: [ServiceEntry] {
        notConnected.filter(\.throughComposio)
    }

    private var notConnected: [ServiceEntry] {
        (services ?? []).filter { !$0.isConnected }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// Sends the guardian to give access, then waits until the service works.
    func connect(_ key: String) {
        guard let entry = service(key), entry.connectsHere else { return }
        runs[key]?.cancel()
        notes[key] = nil
        phases[key] = .connecting
        starts[key] = (entry.kindKey, Set((services ?? []).filter { $0.kindKey == entry.kindKey }.map(\.key)))
        // The demo has no origin: its host stands in, as for shared links.
        let origin = backend.origin ?? URL(string: "https://\(backend.displayOrigin)")
        var runner = ConnectRunner(backend: backend, browser: browser, openDashboard: { _ in }, origin: origin)
        runner.sleep = sleep
        runs[key] = Task { [weak self] in
            let phase = await runner.run(service: entry.service, chatId: nil, origin: entry.origin)
            guard !Task.isCancelled, let self else { return }
            self.runs[key] = nil
            await self.load()
            self.follow(key)
            // The page reads Connected from the list; only a failure stays.
            if case .failed = phase { self.phases[key] = phase } else { self.phases[key] = nil }
        }
    }

    /// The guardian closed the sign-in sheet: stop waiting, and read the list
    /// once, in case they finished just before.
    private func stopConnecting() {
        let stopped = Array(runs.keys)
        for (key, run) in runs {
            run.cancel()
            phases[key] = nil
        }
        runs = [:]
        Task {
            await load()
            for key in stopped { follow(key) }
        }
    }

    /// After a connect: when its page's key is gone, as a reconnect to
    /// another account makes a new connection, the page follows the
    /// connection that appeared.
    private func follow(_ key: String) {
        guard let start = starts.removeValue(forKey: key), services?.contains(where: { $0.key == key }) != true,
              let made = services?.first(where: { $0.kindKey == start.kind && $0.isConnected && !start.before.contains($0.key) })
        else { return }
        movedTo[key] = made.key
    }

    /// Ends the connection, as the web's Disconnect does.
    func disconnect(_ key: String) async {
        guard let entry = service(key), entry.isConnected else { return }
        disconnecting.insert(key)
        notes[key] = nil
        defer { disconnecting.remove(key) }
        do {
            let reply = try await disconnectCall(entry)
            if !reply.ok {
                // Rome's routes say why in `error`, the connector app in `message`.
                notes[key] = reply.body["message"]?.string ?? reply.body["error"]?.string ?? String(localized: "Could not disconnect")
            } else if let warning = reply.body["warning"]?.string, !warning.isEmpty {
                notes[key] = warning
            }
        } catch {
            notes[key] = String(localized: "Could not disconnect")
        }
        await load()
        ended[key] = service(key) == nil ? entry.ended : nil
    }

    /// A Rome connection gives up its grant, as the web's Disconnect does:
    /// the connection ends, and a live setup for it stops first. A Composio
    /// toolkit is removed from the Composio account.
    private func disconnectCall(_ entry: ServiceEntry) async throws -> ConnectReply {
        if entry.origin == "composio" {
            return try await backend.appCall(appId: "connector", method: "DELETE", path: "connectors/\(Self.segment(entry.service))", body: nil)
        }
        guard let id = entry.connectionId else { return ConnectReply(ok: false, body: .object([:])) }
        let base = "/api/connections/\(Self.segment(id))"
        let read = try await backend.connectCall(method: "GET", apiPath: base, body: nil)
        guard read.ok, let grant = read.body["connection"]?["grants"]?.object?.keys.sorted().first else {
            return read.ok ? ConnectReply(ok: false, body: .object([:])) : read
        }
        return try await backend.connectCall(method: "DELETE", apiPath: "\(base)/grants/\(Self.segment(grant))", body: nil)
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

/// One service as Connections reads it.
struct ServiceEntry: Identifiable, Equatable, Sendable {
    /// How the service stands, as the instance answers it.
    enum State: Equatable, Sendable {
        case working
        /// A setting on the platform stops some or all of what it does.
        case needsSetup([ConnectorStatus.NeededSetting])
        /// Only a reconnect fixes it.
        case broken
        case notConnected

        var needsAttention: Bool {
            switch self {
            case .needsSetup, .broken: return true
            case .working, .notConnected: return false
            }
        }
    }

    /// Kinds Rome no longer offers, by their key, and the name each shows
    /// where one is still connected: an own Discord bot, which Rome's
    /// Discord app replaced.
    private static let retired = ["connection/discord": String(localized: "Discord (legacy)")]

    let key: String
    /// The key of its kind, without a connection's id.
    let kindKey: String
    let service: String
    let name: String
    let iconURLs: ConnectorIconURLs?
    let origin: String?
    let connectionId: String?
    private(set) var state: State
    private(set) var account: String?
    private(set) var connect: MessagePart.ConnectEntry?

    var id: String { key }
    var isConnected: Bool { state != .notConnected }

    /// The connection as it is once it ended: not connected, and connected
    /// again only on the web, since a new connection would be another entry.
    var ended: ServiceEntry {
        var copy = self
        copy.state = .notConnected
        copy.account = nil
        copy.connect = nil
        return copy
    }

    init(_ entry: ConnectorState) {
        key = entry.key
        kindKey = entry.kindKey
        service = entry.service
        name = Self.retired[entry.kindKey] ?? entry.name
        iconURLs = entry.iconURLs
        origin = entry.origin
        connectionId = entry.connectionId
        state = switch entry.status {
        case .working: .working
        case .needsSetup(let settings): .needsSetup(settings)
        case .broken: .broken
        case nil: .notConnected
        }
        account = entry.account
        connect = entry.connect
    }

    /// A kind Rome no longer offers to connect.
    var isRetired: Bool { Self.retired[kindKey] != nil }

    /// A Composio service, which connects through the guardian's Composio
    /// account.
    var throughComposio: Bool { origin == "composio" }

    /// Whether this phone can give access: through a sign-in in the browser
    /// sheet. Bots, tokens and pairings are set up on the web.
    var connectsHere: Bool {
        switch connect {
        case .romeOAuth(let url, let available, _): return available && !(url ?? "").isEmpty
        case .composio: return true
        case .dashboard, nil: return false
        }
    }

    /// Only the web sets it up: a bot, a token or a pairing. A service that
    /// Rome Cloud cannot offer says why instead (`unavailableReason`).
    var setsUpOnWeb: Bool { !connectsHere && unavailableReason == nil }

    /// Why this phone cannot connect it, where Rome Cloud said.
    var unavailableReason: String? {
        if case .romeOAuth(_, false, let reason) = connect { return reason }
        return nil
    }
}

/// Connections' second group: every account and service of the Rome, the
/// connected ones first (those that need the guardian at the top), then the
/// rest by name. Composio's services wait behind More services at the end.
struct ServiceAccountsSection: View {
    let store: ServiceConnectionsStore
    let onService: (String) -> Void
    @State private var showsMore = false

    var body: some View {
        SettingsGroup(header: "Accounts and services") {
            if store.services != nil {
                let more = store.moreServices
                let entries = store.connected + store.available + (showsMore ? more : [])
                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                    if showsMore, entry.id == more.first?.id {
                        Text("These connect through your Composio account.")
                            .romeFont(15)
                            .foregroundStyle(Palette.sub)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 14)
                            .padding(.top, 14)
                            .padding(.bottom, 6)
                    }
                    Button { onService(entry.key) } label: {
                        ServiceRow(entry: entry, title: store.title(of: entry), last: more.isEmpty && index == entries.count - 1)
                    }
                    .buttonStyle(RowPressStyle())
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
        .task { await store.load() }
    }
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
    var last = false
    @ViewBuilder let mark: () -> Mark

    var body: some View {
        HStack(spacing: 12) {
            mark().frame(width: 30, height: 30)
            HStack(spacing: 10) {
                title.romeFont(17).foregroundStyle(Palette.fg).lineLimit(1)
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
                Image(systemName: "chevron.right")
                    .romeFont(13, .semibold)
                    .foregroundStyle(Palette.sub)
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

/// One service's row: its mark, its name and its state's dot. The account
/// and what to do show on its page.
struct ServiceRow: View {
    let entry: ServiceEntry
    /// Its name, and its account when its kind has several.
    var title: String? = nil
    var last = false

    var body: some View {
        ConnectionListRow(title: Text(verbatim: title ?? entry.name), dot: dot, state: state, note: note, last: last) {
            ConnectorMark(urls: entry.iconURLs, label: entry.name, size: 30)
        }
    }

    /// A service this phone cannot connect or reconnect, as only the web
    /// sets it up, says so on its row.
    private var note: String? {
        switch entry.state {
        case .broken, .notConnected: return entry.setsUpOnWeb ? String(localized: "On the web") : nil
        case .working, .needsSetup: return nil
        }
    }

    private var dot: ConnectionDot? {
        switch entry.state {
        case .working: return .on
        case .needsSetup, .broken: return .attention
        case .notConnected: return nil
        }
    }

    private var state: String {
        switch entry.state {
        case .working: return String(localized: "Connected")
        case .needsSetup: return String(localized: "Needs setup")
        case .broken: return String(localized: "Needs reconnecting")
        case .notConnected: return String(localized: "Not connected")
        }
    }
}

/// One service's page: its mark, name and account; Connect, Reconnect or
/// Disconnect; and where its data goes.
struct ServiceConnectionScreen: View {
    let store: ServiceConnectionsStore
    let key: String
    @State private var confirmDisconnect = false

    var body: some View {
        ScrollView {
            if let entry = store.service(key) {
                VStack(alignment: .leading, spacing: 26) {
                    header(entry)
                    actions(entry)
                    ServiceDataFlow(entry: entry)
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 32)
            } else if store.services == nil {
                Spinner(size: 20, color: Palette.sub).frame(maxWidth: .infinity).padding(.top, 80)
            }
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task { if store.services == nil { await store.load() } }
        // An alert, not an action sheet, as Sign out: on current iOS an action
        // sheet opens as a popover at the button and drops Cancel.
        .alert(
            Text("Disconnect \(store.service(key).map { entry in entry.account.map { "\(entry.name) (\($0))" } ?? entry.name } ?? "")?"),
            isPresented: $confirmDisconnect
        ) {
            Button("Disconnect", role: .destructive) { Task { await store.disconnect(key) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Your Rome can no longer use this account. Chats, tasks and follows that use it stop until it is connected again.")
        }
    }

    private func header(_ entry: ServiceEntry) -> some View {
        VStack(spacing: 10) {
            ConnectorMark(urls: entry.iconURLs, label: entry.name, size: 72)
                .accessibilityHidden(true)
            Text(verbatim: entry.name)
                .romeFont(28, .bold)
                .tracking(-0.6)
                .foregroundStyle(Palette.fg)
                .multilineTextAlignment(.center)
            Group {
                switch entry.state {
                case .working: Text(verbatim: entry.account ?? String(localized: "Connected"))
                case .needsSetup:
                    VStack(spacing: 4) {
                        if let account = entry.account { Text(verbatim: account) }
                        Text("Needs setup").foregroundStyle(Palette.warningText)
                    }
                case .broken:
                    VStack(spacing: 4) {
                        if let account = entry.account { Text(verbatim: account) }
                        Text("Needs reconnecting").foregroundStyle(Palette.destructive)
                    }
                case .notConnected: Text("Not connected")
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

    @ViewBuilder
    private func actions(_ entry: ServiceEntry) -> some View {
        let phase = store.phases[key]
        VStack(alignment: .leading, spacing: 12) {
            if case .needsSetup(let settings) = entry.state {
                NeededSettingsGroup(settings: settings)
            }
            if entry.state == .broken || entry.state == .notConnected {
                if entry.connectsHere {
                    PrimaryButton(
                        title: entry.state == .broken ? "Reconnect" : "Connect",
                        loading: phase == .connecting
                    ) { store.connect(key) }
                } else {
                    Group {
                        if let reason = entry.unavailableReason {
                            Text(verbatim: reason)
                        } else {
                            Text("Connect it in Settings → Connections on the web, from a computer.")
                        }
                    }
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                }
                if case .failed(let reason) = phase {
                    Text(verbatim: reason ?? String(localized: "Not connected yet"))
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.destructive)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                }
            }
            if entry.isConnected {
                SettingsGroup {
                    Button { confirmDisconnect = true } label: {
                        HStack(spacing: 10) {
                            if store.disconnecting.contains(key) {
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
                    .disabled(store.disconnecting.contains(key) || phase == .connecting)
                }
            }
            if let note = store.notes[key] {
                Text(verbatim: note)
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            }
        }
    }
}

/// What a connection that needs setup asks the guardian to change on the
/// platform, each opening the platform's page for it.
private struct NeededSettingsGroup: View {
    let settings: [ConnectorStatus.NeededSetting]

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

    private func row(_ setting: ConnectorStatus.NeededSetting, opens: Bool, last: Bool) -> some View {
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
    static func wording(_ setting: ConnectorStatus.NeededSetting) -> String {
        let login = setting.params["login"] ?? ""
        switch setting.id {
        case "github-app.install": return String(localized: "Install Rome's GitHub App on a repository")
        case "github-app.permissions.personal": return String(localized: "Approve the new permissions for \(login)")
        case "github-app.permissions.organization": return String(localized: "An owner of \(login) approves the new permissions")
        default: return setting.text
        }
    }
}

/// Where a service's data goes: the service, the Rome, the AI model.
private struct ServiceDataFlow: View {
    let entry: ServiceEntry

    var body: some View {
        SettingsGroup(header: "Where your data goes") {
            HStack(alignment: .top, spacing: 4) {
                FlowNode(symbol: "globe", label: Text(verbatim: entry.name))
                FlowArrow()
                FlowNode(symbol: "server.rack", label: Text("Your Rome"))
                FlowArrow()
                FlowNode(symbol: "sparkle", label: Text("Your AI model"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 16)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("From \(entry.name) to your Rome, then to your AI model"))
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
