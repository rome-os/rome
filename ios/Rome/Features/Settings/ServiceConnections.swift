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

    /// Connected services, the ones that need the guardian first.
    var connected: [ServiceEntry] {
        let list = (services ?? []).filter(\.isConnected)
        return list.filter(\.state.isBroken) + list.filter { !$0.state.isBroken }
    }

    /// Services not connected yet, by name.
    var available: [ServiceEntry] {
        (services ?? []).filter { !$0.isConnected }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// Sends the guardian to give access, then waits until the service works.
    func connect(_ key: String) {
        guard let entry = service(key), entry.connectsHere else { return }
        runs[key]?.cancel()
        notes[key] = nil
        phases[key] = .connecting
        let before = Set((services ?? []).filter { $0.kindKey == entry.kindKey }.map(\.key))
        // The demo has no origin: its host stands in, as for shared links.
        let origin = backend.origin ?? URL(string: "https://\(backend.displayOrigin)")
        var runner = ConnectRunner(backend: backend, browser: browser, openDashboard: { _ in }, origin: origin)
        runner.sleep = sleep
        runs[key] = Task { [weak self] in
            let phase = await runner.run(service: entry.service, chatId: nil, origin: entry.origin)
            guard !Task.isCancelled, let self else { return }
            self.runs[key] = nil
            await self.load()
            if self.services?.contains(where: { $0.key == key }) != true,
               let made = self.services?.first(where: { $0.kindKey == entry.kindKey && $0.isConnected && !before.contains($0.key) }) {
                self.movedTo[key] = made.key
            }
            // The page reads Connected from the list; only a failure stays.
            if case .failed = phase { self.phases[key] = phase } else { self.phases[key] = nil }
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
        Task { await load() }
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
    #endif
}

/// One service as Connections reads it.
struct ServiceEntry: Identifiable, Equatable, Sendable {
    enum State: Equatable, Sendable {
        case working, broken, notConnected
        var isBroken: Bool { self == .broken }
    }

    let key: String
    /// The key of its kind, without a connection's id.
    let kindKey: String
    let service: String
    let name: String
    let icon: String?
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
        name = entry.name
        icon = entry.icon
        origin = entry.origin
        connectionId = entry.connectionId
        state = entry.working ? .working : entry.broken ? .broken : .notConnected
        account = entry.account
        connect = entry.connect
    }

    /// Whether this phone can give access: through a sign-in in the browser
    /// sheet. Bots, tokens and pairings are set up on the web.
    var connectsHere: Bool {
        switch connect {
        case .romeOAuth(let url, let available, _): return available && !(url ?? "").isEmpty
        case .composio: return true
        case .dashboard, nil: return false
        }
    }

    /// Why this phone cannot connect it, where Rome Cloud said.
    var unavailableReason: String? {
        if case .romeOAuth(_, false, let reason) = connect { return reason }
        return nil
    }
}

/// Connections' Accounts and services card: each connected service, then
/// Add a service.
struct ServiceAccountsSection: View {
    let store: ServiceConnectionsStore
    let onService: (String) -> Void
    let onAdd: () -> Void

    var body: some View {
        SettingsGroup(header: "Accounts and services") {
            if store.services == nil {
                if store.failed {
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
            } else {
                ForEach(store.connected) { entry in
                    Button { onService(entry.key) } label: { ServiceRow(entry: entry) }
                        .buttonStyle(RowPressStyle())
                }
                Button(action: onAdd) {
                    SettingsRow(systemImage: "plus", title: "Add a service", last: true) {
                        Image(systemName: "chevron.right")
                            .romeFont(13, .semibold)
                            .foregroundStyle(Palette.sub)
                    }
                }
                .buttonStyle(RowPressStyle())
            }
        }
        .task { await store.load() }
    }
}

/// One service's row: its mark and name, then its account or what it needs.
struct ServiceRow: View {
    let entry: ServiceEntry
    var last = false

    var body: some View {
        HStack(spacing: 12) {
            ConnectorMark(icon: entry.icon, label: entry.name, size: 30)
            HStack(spacing: 6) {
                Text(verbatim: entry.name).romeFont(17).foregroundStyle(Palette.fg).lineLimit(1)
                Spacer(minLength: 8)
                if let value {
                    Text(verbatim: value.text)
                        .romeFont(15)
                        .foregroundStyle(value.attention ? Palette.destructive : Palette.sub)
                        .lineLimit(1)
                        .truncationMode(.middle)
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
        .padding(.leading, 16)
        .padding(.trailing, 16)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: entry.name))
        .accessibilityValue(Text(verbatim: value?.text ?? ""))
        .accessibilityAddTraits(.isButton)
    }

    private var value: (text: String, attention: Bool)? {
        switch entry.state {
        case .broken: return (String(localized: "Needs reconnecting"), true)
        case .working: return (entry.account ?? String(localized: "Connected"), false)
        case .notConnected: return nil
        }
    }
}

/// Add a service: every service not connected yet, with a search.
struct AddServiceScreen: View {
    let store: ServiceConnectionsStore
    let onService: (String) -> Void
    @State private var query = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").romeFont(15).foregroundStyle(Palette.sub)
                    TextField("Search", text: $query)
                        .romeFont(17)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 40)
                .background(Palette.secondaryCard, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                let shown = matches
                if store.services == nil {
                    Spinner(size: 20, color: Palette.sub).frame(maxWidth: .infinity).padding(.top, 40)
                } else if shown.isEmpty {
                    Text(query.isEmpty ? "Every service is connected." : "No services match.")
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 24)
                } else {
                    SettingsGroup {
                        ForEach(Array(shown.enumerated()), id: \.element.id) { index, entry in
                            Button { onService(entry.key) } label: { ServiceRow(entry: entry, last: index == shown.count - 1) }
                                .buttonStyle(RowPressStyle())
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            // Clear of the header's fade, as the field is not scrolled yet.
            .padding(.top, 16)
            .padding(.bottom, 32)
        }
        .scrollDismissesKeyboard(.immediately)
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Add a service", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task { await store.load() }
    }

    private var matches: [ServiceEntry] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return store.available }
        return store.available.filter { $0.name.localizedCaseInsensitiveContains(needle) || $0.service.localizedCaseInsensitiveContains(needle) }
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
            Text("Disconnect \(store.service(key)?.name ?? "")?"),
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
            ConnectorMark(icon: entry.icon, label: entry.name, size: 72)
                .accessibilityHidden(true)
            Text(verbatim: entry.name)
                .romeFont(28, .bold)
                .tracking(-0.6)
                .foregroundStyle(Palette.fg)
                .multilineTextAlignment(.center)
            Group {
                switch entry.state {
                case .working: Text(verbatim: entry.account ?? String(localized: "Connected"))
                case .broken: Text("Needs reconnecting").foregroundStyle(Palette.destructive)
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
            if entry.state != .working {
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
