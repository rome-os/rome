import SwiftUI

/// Settings' Connections row: the page with this phone's connections.
struct ConnectionsRow: View {
    var last = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            SettingsRow(systemImage: "point.3.connected.trianglepath.dotted", title: "Connections", last: last) { SettingsChevron() }
        }
        .buttonStyle(RowPressStyle())
    }
}

/// A connection's state on its row: the words VoiceOver reads, and the dot.
enum ConnectionRowValue {
    static func text(connected: Bool, live: Bool, sync: HealthSyncStatus?) -> String {
        guard connected else { return String(localized: "Not connected") }
        if sync == .needsSignIn { return String(localized: "Needs sign-in") }
        let syncing = sync.map { $0 != .off } ?? false
        return live || syncing ? String(localized: "On") : String(localized: "Off")
    }

    /// The row's dot for the same state: none when not connected.
    static func dot(connected: Bool, live: Bool, sync: HealthSyncStatus?) -> ConnectionDot? {
        guard connected else { return nil }
        if sync == .needsSignIn { return .attention }
        let syncing = sync.map { $0 != .off } ?? false
        return live || syncing ? .on : .off
    }
}

/// Settings → Connections: this phone's connections, one per capability,
/// how rome-node stands, then the Rome's accounts and services.
struct ConnectionsScreen: View {
    let isVisitor: Bool
    let services: ServiceConnectionsStore
    let onConnection: (String) -> Void
    let onService: (String) -> Void
    /// Set on a sheet's first page, which has Close in place of Back.
    var onClose: (() -> Void)? = nil
    @Environment(AppModel.self) private var model

    var body: some View {
        let node = model.node
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                VStack(alignment: .leading, spacing: 8) {
                    // The header carries whether the Rome can reach this
                    // device now, at its end, while any Live access is on.
                    HStack(spacing: 8) {
                        Text(node.device.thisDevice)
                            .romeFont(13, .medium)
                            .foregroundStyle(Palette.sub)
                        Spacer(minLength: 8)
                        if node.anyLive {
                            NodeStatusRow(status: node.status, inset: false)
                        }
                    }
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                    SettingsGroup {
                        let capabilities = connectedFirst(node.registry.capabilities)
                        ForEach(Array(capabilities.enumerated()), id: \.element.id) { index, capability in
                            let state = state(capability)
                            Button { onConnection(capability.id) } label: {
                                ConnectionListRow(title: Text(capability.title), dot: ConnectionRowValue.dot(connected: state.connected, live: state.live, sync: state.sync), state: ConnectionRowValue.text(connected: state.connected, live: state.live, sync: state.sync), last: index == capabilities.count - 1) {
                                    Image(systemName: capability.symbol)
                                        .romeFont(15)
                                        .foregroundStyle(Palette.fg)
                                        .frame(width: 30, height: 30)
                                        .background(Palette.secondaryFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                }
                            }
                            .buttonStyle(RowPressStyle())
                        }
                    }
                }
                // The Rome's accounts and services are the guardian's.
                if !isVisitor {
                    ServiceAccountsSection(store: services, onService: onService)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Connections", onClose: onClose, inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
    }

    /// The connected capabilities first, each part in the registry's order.
    private func connectedFirst(_ capabilities: [any NodeCapability]) -> [any NodeCapability] {
        let connected = capabilities.filter { model.connections.isConnected($0) }
        return connected + capabilities.filter { !model.connections.isConnected($0) }
    }

    private func state(_ capability: any NodeCapability) -> (connected: Bool, live: Bool, sync: HealthSyncStatus?) {
        let sync = model.sourceSync(capability.syncSource).flatMap { $0.canSync ? $0.status : nil }
        return (model.connections.isConnected(capability), model.node.liveSwitches[capability.id] ?? false, sync)
    }
}

/// rome-node's state, under a card: whether the Rome can reach the phone now.
struct NodeStatusRow: View {
    let status: NodeHost.Status
    /// Under a card, in line with its rows' text; false where the line sits
    /// in a header that is inset already.
    var inset = true

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(status.color).frame(width: 7, height: 7)
            Text(verbatim: NodeStatusLine.words(status))
                .romeFont(13)
                .foregroundStyle(Palette.sub)
        }
        .padding(.horizontal, inset ? SettingsGroup<EmptyView>.textInset : 0)
        .accessibilityElement(children: .combine)
    }
}

/// Whether the Rome can reach this phone now.
enum NodeStatusLine {
    static func words(_ status: NodeHost.Status) -> String {
        switch status {
        case .online: return String(localized: "Online")
        case .connecting: return String(localized: "Connecting…")
        case .stopped(.superseded): return String(localized: "Replaced")
        case .stopped(.revoked): return String(localized: "Removed from your account")
        case .off: return String(localized: "Offline")
        }
    }
}

/// One connection's page, the same for every capability: its header; then
/// one Connect button, or its Live access (and Sync, for one that syncs);
/// where its data goes; and what the Rome can do with it.
struct ConnectionScreen: View {
    let id: String
    let onActivity: () -> Void
    /// Opens Sync history, for the personal-data source it names.
    let onHistory: (String) -> Void
    @Environment(AppModel.self) private var model
    @State private var connecting = false

    var body: some View {
        let node = model.node
        ScrollViewReader { proxy in
            ScrollView {
                if let capability = node.registry.capability(id: id) {
                    VStack(alignment: .leading, spacing: 26) {
                        ConnectionHeader(capability: capability)
                        if model.connections.isConnected(capability) {
                            LiveAccessSection(capability: capability, onActivity: onActivity)
                            if let source = capability.syncSource, let sync = model.sourceSync(source) {
                                SourceSyncSection(sync: sync, source: source, onHistory: { onHistory(source) })
                            }
                        } else {
                            PrimaryButton(title: "Connect", loading: connecting) { connect() }
                        }
                        DataFlowSection(capability: capability)
                        CapabilityExamples(capability: capability)
                            .id("end")
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    .padding(.bottom, 32)
                }
            }
            .softTopScrollEdge()
            #if DEBUG
            // The snapshot runner reads the page's end too.
            .onChange(of: model.debugHealthScroll) { _, id in
                if let id { proxy.scrollTo(id, anchor: .bottom) }
            }
            #endif
        }
        .floatingTopBar { PageHeader(title: "", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: node.requestSerial) { await node.reloadRecent() }
    }

    private func connect() {
        connecting = true
        Task {
            await model.connect(id)
            connecting = false
        }
    }
}

/// Live access: its switch and the reads it answered, then whether the Rome
/// can reach the phone now.
private struct LiveAccessSection: View {
    let capability: any NodeCapability
    let onActivity: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        let node = model.node
        let on = node.liveSwitches[capability.id] ?? false
        let reads = node.recent.filter { capability.handles($0.action) }.count
        VStack(alignment: .leading, spacing: 8) {
            SettingsGroup {
                PlainRow(title: "Live access", last: false) {
                    Toggle("Live access", isOn: Binding(get: { on }, set: { value in node.setLive(capability.id, on: value) }))
                        .labelsHidden()
                        .tint(Palette.primary)
                }
                .accessibilityElement(children: .combine)
                Button(action: onActivity) {
                    PlainRow(title: "Recent reads") {
                        HStack(spacing: 6) {
                            Text(verbatim: "\(reads)").romeFont(17, monospacedDigits: true).foregroundStyle(Palette.sub)
                            Image(systemName: "chevron.right")
                                .romeFont(13, .semibold)
                                .foregroundStyle(Palette.sub)
                        }
                    }
                }
                .buttonStyle(RowPressStyle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Recent reads")
                .accessibilityValue(Text(verbatim: "\(reads)"))
                .accessibilityAddTraits(.isButton)
            }
            if on { NodeStatusRow(status: node.status) }
        }
    }
}

/// A connection page's top: its mark, its name and what it is for.
private struct ConnectionHeader: View {
    let capability: any NodeCapability

    var body: some View {
        VStack(spacing: 10) {
            if capability.id == HealthCapability.id {
                Image(systemName: "heart.fill")
                    .font(.system(size: 56))
                    .foregroundStyle(Palette.healthPink)
                    .accessibilityHidden(true)
            } else {
                Image(systemName: capability.symbol)
                    .romeFont(36)
                    .foregroundStyle(Palette.fg)
                    .frame(width: 72, height: 72)
                    .background(Palette.secondaryFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .accessibilityHidden(true)
            }
            Text(capability.title)
                .romeFont(28, .bold)
                .tracking(-0.6)
                .foregroundStyle(Palette.fg)
            Text(capability.summary)
                .romeFont(15)
                .foregroundStyle(Palette.sub)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
    }
}

/// Where a connection's data goes: this phone, the Rome, the AI model, and
/// one line on what the Rome does with it.
struct DataFlowSection: View {
    let capability: any NodeCapability
    @Environment(AppModel.self) private var model

    var body: some View {
        let device = model.node.device
        SettingsGroup(header: "Where your data goes") {
            HStack(alignment: .top, spacing: 4) {
                FlowNode(symbol: device.symbol, label: Text(device.thisDevice))
                FlowArrow()
                FlowNode(symbol: "server.rack", label: Text("Your Rome"))
                FlowArrow()
                FlowNode(symbol: "sparkle", label: Text("Your AI model"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 16)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(device.dataFlowLabel)
            // What the Rome does with it, in the same card under the flow.
            Group {
                if capability.syncSource != nil {
                    Text("Sent to your Rome and the AI model it uses, from Anthropic (Claude) or OpenAI (ChatGPT), whose terms apply · Never sold or used for ads · Delete anytime · [Privacy Policy](https://romeos.cc/privacy)")
                } else {
                    Text("Read only when you ask · [Privacy Policy](https://romeos.cc/privacy)")
                }
            }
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

struct FlowNode: View {
    let symbol: String
    let label: Text

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: symbol)
                .romeFont(26)
                .foregroundStyle(Palette.fg)
                .frame(height: 32)
            label
                .romeFont(12)
                .foregroundStyle(Palette.sub)
                .multilineTextAlignment(.center)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .top)
    }
}

struct FlowArrow: View {
    var body: some View {
        Image(systemName: "chevron.right")
            .romeFont(12, .semibold)
            .foregroundStyle(Palette.sub.opacity(0.45))
            .frame(height: 32)
            .accessibilityHidden(true)
    }
}

/// A card's row with no icon: a title and its control, with a hairline
/// under it unless it is the card's last.
struct PlainRow<Trailing: View>: View {
    let title: LocalizedStringKey
    var last = true
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            Text(title).romeFont(17).foregroundStyle(Palette.fg)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .overlay(alignment: .bottom) {
            if !last { Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, 16) }
        }
        .contentShape(Rectangle())
    }
}

/// A card asked to connect: the connection's header and where its data
/// goes, then the same authorization as Settings, or Not now.
struct ConnectDeviceSheet: View {
    let request: DeviceConnectRequest
    /// Snapshot runs only: drawn at its own height in a stand-in frame.
    var standIn = false
    @Environment(AppModel.self) private var model
    @State private var connecting = false
    /// The scrolling part's and the buttons' heights: the sheet is as tall as
    /// both, so the whole "Where your data goes" card shows above Connect.
    @State private var contentHeight: CGFloat = 0
    @State private var buttonsHeight: CGFloat = 0

    private static let padding: CGFloat = 20
    private static let spacing: CGFloat = 20

    private var height: CGFloat? {
        guard contentHeight > 0, buttonsHeight > 0 else { return nil }
        return contentHeight + Self.spacing + buttonsHeight + Self.padding * 2
    }

    var body: some View {
        VStack(spacing: Self.spacing) {
            if let capability = model.node.registry.capability(id: request.capability) {
                // It scrolls when the text is larger than the screen allows.
                ScrollView {
                    VStack(spacing: 20) {
                        ConnectionHeader(capability: capability)
                            .padding(.top, 12)
                        DataFlowSection(capability: capability)
                    }
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { contentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                VStack(spacing: 10) {
                    PrimaryButton(title: "Connect", loading: connecting) {
                        connecting = true
                        Task {
                            await model.connect(request.capability)
                            connecting = false
                            request.finish(true)
                        }
                    }
                    // Usable mid-connect too: the connect goes on, and the card
                    // stays open to check later.
                    Button("Not now") { request.finish(false) }
                        .romeFont(17, .medium)
                        .foregroundStyle(Palette.primaryText)
                        .frame(minHeight: 44)
                        .buttonStyle(PressScaleStyle())
                }
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { buttonsHeight = $0 }
            }
        }
        .padding(Self.padding)
        .frame(height: standIn ? height : nil)
        .presentationDetents(height.map { [.height($0)] } ?? [.medium])
        .onDisappear { if !standIn { request.finish(false) } }
    }
}

/// What the Rome can do with a connection, as the short chats its capability declares.
struct CapabilityExamples: View {
    let capability: any NodeCapability

    var body: some View {
        let examples = capability.examples
        if !examples.isEmpty {
            SettingsGroup(header: "What your Rome can do") {
                ForEach(Array(examples.enumerated()), id: \.offset) { index, example in
                    ExampleRow(example: example, last: index == examples.count - 1)
                }
            }
        }
    }
}

/// One example as a short chat: the request in the guardian's bubble and the
/// Rome's answer in its own, both the real chat's.
private struct ExampleRow: View {
    let example: CapabilityExample
    var last = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                Image(systemName: example.symbol)
                    .romeFont(20)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 30, alignment: .center)
                    .accessibilityHidden(true)
                Text(example.title).romeFont(16, .semibold).foregroundStyle(Palette.fg)
                Spacer(minLength: 0)
            }
            VStack(spacing: 8) {
                UserBubble(text: String(localized: example.request), pending: nil)
                AgentBubble(text: String(localized: example.reply), forwardedFrom: nil, position: .single)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) {
            if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
        }
        .accessibilityElement(children: .combine)
    }
}

extension NodeHost.Status {
    var color: Color {
        switch self {
        case .online: return Palette.success
        case .connecting: return Palette.sub
        case .off: return Palette.sub.opacity(0.5)
        case .stopped: return Palette.destructive
        }
    }
}

/// One capability's live reads from the audit log, by day: the last 50
/// requests. It records what was asked and how it went, never a value.
struct NodeRequestsScreen: View {
    let capability: String
    @Environment(AppModel.self) private var model

    var body: some View {
        let node = model.node
        let mine = node.registry.capability(id: capability)
        let entries = node.recent.filter { entry in mine?.handles(entry.action) ?? false }
        let days = NodeActivityFormatter(registry: node.registry).days(entries)
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if days.isEmpty {
                    Text("No live reads yet")
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 40)
                }
                ForEach(days) { day in
                    SettingsGroup(header: LocalizedStringKey(day.title)) {
                        ForEach(Array(day.rows.enumerated()), id: \.element.id) { index, row in
                            NodeActivityRowView(row: row, last: index == day.rows.count - 1)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Live reads", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: node.requestSerial) { await node.reloadRecent() }
    }
}

/// One request: what was read, how it went, and when.
struct NodeActivityRowView: View {
    let row: NodeActivityRow
    /// "Today" or a date, where rows of several days share a card.
    var day: String? = nil
    let last: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: row.title).romeFont(16, .medium).lineLimit(2)
                Text(verbatim: row.detail)
                    .romeFont(13)
                    .foregroundStyle(row.failed ? Palette.destructive : Palette.sub)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            Spacer(minLength: 8)
            Text(verbatim: day.map { "\($0), \(row.time)" } ?? row.time)
                .romeFont(13, monospacedDigits: true)
                .foregroundStyle(Palette.sub)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) {
            if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
        }
        .accessibilityElement(children: .combine)
    }
}
