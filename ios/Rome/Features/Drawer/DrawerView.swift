import SwiftUI

/// Board 2: search, Chat, Apps (for the guardian), the topic chats, and the account row.
struct DrawerView: View {
    let workspace: Workspace
    @Environment(AppModel.self) private var model
    let section: MainSection
    let onSection: (MainSection) -> Void
    let onNewTopic: () -> Void
    let onSettings: () -> Void
    /// A topic chat was archived or deleted from its row.
    var onTopicGone: (String) -> Void = { _ in }
    /// How many topic chats show; a scroll near the end adds a page.
    @State private var topicLimit = TopicChatsStore.pageSize
    @State private var channelsLimit = TopicChatsStore.pageSize
    @State private var olderLimit = TopicChatsStore.pageSize
    @State private var archivedLimit = TopicChatsStore.pageSize
    /// Archive or Delete from a row, while it is read and asked.
    @State private var retiring: TopicRetireRequest?
    /// Unarchive from an archived row's menu, while it is read and asked.
    @State private var restoring: TopicRestoreRequest?
    /// Rename from a row's menu, while its alert asks for the name.
    @State private var renaming: ConciergeChat?
    @State private var newName = ""
    @State private var renameFailed = false
    /// One rename at a time, so an older answer never lands over a newer name.
    @State private var savingName = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var folded: Bool { workspace.topics.folded }
    private var unread: Int { workspace.topics.unreadCount }

    private func toggleFold() {
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) {
            workspace.topics.setFolded(!folded)
        }
    }

    private var foldValue: Text {
        guard folded else { return Text("Expanded") }
        return unread > 0 ? Text("Collapsed") + Text(verbatim: ", ") + Text("\(unread) unread") : Text("Collapsed")
    }

    private func pin(_ id: String, _ pinned: Bool) {
        Task { await workspace.pinTopic(id, pinned: pinned) }
    }

    /// A second Archive, Delete or Unarchive while the first is read starts no other.
    private func retire(_ action: TopicRetireRequest.Action, _ chat: ConciergeChat) {
        guard retiring == nil, restoring == nil else { return }
        retiring = TopicRetireRequest(chatId: chat.id, name: TopicChatsStore.title(chat), action: action)
    }

    private func restore(_ chat: ConciergeChat) {
        guard retiring == nil, restoring == nil else { return }
        restoring = TopicRestoreRequest(chatId: chat.id, name: TopicChatsStore.title(chat))
    }

    /// An empty or unchanged name changes nothing.
    private func rename(_ chat: ConciergeChat) {
        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != chat.name else { return }
        savingName = true
        Task {
            defer { savingName = false }
            renameFailed = !(await workspace.renameTopic(chat.id, to: name))
        }
    }

    private func toggle(_ change: () -> Void) {
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.25), change)
    }

    /// The app an app chat is with, for its row's icon; nil for any other chat.
    private func app(of chat: ConciergeChat) -> InstalledApp? {
        chat.appId.map { workspace.installedApp($0, name: chat.appMain == true ? chat.name : nil) }
    }

    /// A pinned row dropped at `offset` among `rows` (`PinDrag`).
    private func drop(_ from: IndexSet, at offset: Int, in rows: [ConciergeChat]) {
        guard let index = from.first, rows.indices.contains(index) else { return }
        let topics = workspace.topics
        let above = TopicChatsStore.pinAbove(offset, in: rows, pinnedAt: topics.pinnedAt)
        if above != rows[index].id { topics.movePin(rows[index].id, after: above) }
    }

    /// A drag's moves for VoiceOver, one place at a time; the menu leaves them out.
    @ViewBuilder
    private func pinMoves(_ chat: ConciergeChat) -> some View {
        let pins = workspace.topics.chats.map(\.id).filter(workspace.topics.isPinned)
        if let place = pins.firstIndex(of: chat.id) {
            if place > 0 {
                Button("Move up") { move(chat, after: place > 1 ? pins[place - 2] : nil) }
            }
            if place < pins.count - 1 {
                Button("Move down") { move(chat, after: pins[place + 1]) }
            }
        }
    }

    private func move(_ chat: ConciergeChat, after: String?) {
        let work = withAnimation(reduceMotion ? nil : .snappy) { workspace.topics.movePin(chat.id, after: after) }
        Task {
            // Where the server has it: another move may be out, or have been refused.
            guard await work.value else { return }
            let pins = workspace.topics.settledPins
            guard let place = pins.firstIndex(of: chat.id) else { return }
            AccessibilityNotification.Announcement(String(localized: "Pinned, \(place + 1) of \(pins.count)")).post()
        }
    }

    /// A row of the current list or of Older.
    private func topicRow(_ chat: ConciergeChat) -> some View {
        let pinned = workspace.topics.isPinned(chat.id)
        return TopicItem(chat: chat, selected: section == .topic(chat.id), pinned: pinned, lifted: workspace.topics.heldPin == chat.id, app: app(of: chat), backend: workspace.backend) {
            onSection(.topic(chat.id))
        }
        // A row sliding to its new place goes over the rows it passes,
        // and the selected row over its neighbours, whose opaque rows
        // would cover its shadow.
        .zIndex(workspace.topics.moving == chat.id ? 2 : section == .topic(chat.id) ? 1 : 0)
        .drawerRow()
        .contextMenu { topicMenu(chat, pinned: pinned) }
        .moveDisabled(!pinned || folded)
        .accessibilityActions { if pinned && !folded { pinMoves(chat) } }
    }

    /// An archived chat's row: it opens read only, and its menu unarchives
    /// or deletes it.
    private func archivedRow(_ chat: ConciergeChat) -> some View {
        TopicItem(chat: chat, selected: section == .topic(chat.id), pinned: false, muted: true, app: app(of: chat), backend: workspace.backend) {
            onSection(.topic(chat.id))
        }
        .zIndex(section == .topic(chat.id) ? 1 : 0)
        .drawerRow()
        .contextMenu { topicMenu(chat, pinned: false, archived: true) }
    }

    /// The same items as the chat's header "…" (`TopicHeaderMenu`), with
    /// Rename for Settings: Pin, Rename, Archive and Delete; an archived chat
    /// only Unarchive and Delete; an app's main chat and a chat on a connection
    /// only Pin. No row has swipe actions: these are seldom used,
    /// and are in the menu.
    @ViewBuilder
    private func topicMenu(_ chat: ConciergeChat, pinned: Bool, archived: Bool = false) -> some View {
        ForEach(TopicHeaderMenu(blank: false, archived: archived, appMain: chat.appMain == true, onConnection: chat.connection != nil, row: true).items, id: \.self) { item in
            switch item {
            case .settings:
                // Only the header's "…" has it.
                EmptyView()
            case .pin:
                TopicPinButton(pinned: pinned) { pin(chat.id, !pinned) }
            case .rename:
                Button {
                    newName = chat.name
                    renaming = chat
                } label: { Label("Rename", systemImage: "pencil") }
                .disabled(savingName)
            case .archive:
                Button { retire(.archive, chat) } label: { Label("Archive", systemImage: "archivebox") }
            case .unarchive:
                Button { restore(chat) } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
            case .delete:
                Button(role: .destructive) { retire(.delete, chat) } label: { Label("Delete", systemImage: "trash") }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { onSection(.search) } label: {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").romeFont(16, .medium)
                    Text("Search").romeFont(17)
                    Spacer()
                }
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, 14)
                .frame(height: 42)
                .background(Palette.drawerField, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(PressScaleStyle(scale: 0.98))

            VStack(spacing: 2) {
                // The main chat's mark, the web's Main chat row's. Its count
                // shows as a topic chat's, and not while it is the open chat,
                // as on the web.
                DrawerItem(title: "Chat", selected: section == .chat, unread: section == .chat ? 0 : workspace.topics.mainUnread, action: { onSection(.chat) }) {
                    Image(systemName: "bubble.left")
                }
                // A dashboard admin has the whole dashboard, Apps and New app included.
                DrawerItem(title: "Apps", selected: section == .apps, action: { onSection(.apps) }) {
                    Image(systemName: "square.grid.2x2")
                }
            }
            .padding(.top, 22)

            Rectangle()
                .fill(Palette.hair)
                .frame(height: 0.5)
                .padding(.horizontal, 12)
                .padding(.top, 14)

            HStack(spacing: 0) {
                // The header folds the list; the "+" beside it keeps its own tap.
                Button(action: toggleFold) {
                    HStack(spacing: 6) {
                        Text("Topic chats")
                            .romeFont(13, .semibold)
                        Image(systemName: "chevron.right")
                            .romeFont(10, .bold)
                            .rotationEffect(.degrees(folded ? 0 : 90))
                            .accessibilityHidden(true)
                        // Folded, the list's unread replies still show.
                        if folded && unread > 0 {
                            // Read out in the header's value instead.
                            UnreadBadge(count: unread)
                                .transition(.opacity)
                                .accessibilityHidden(true)
                        }
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Palette.sub)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(.isHeader)
                .accessibilityValue(foldValue)
                .accessibilityIdentifier("topic-chats-header")
                Button(action: onNewTopic) {
                    // Lighter and thinner than the header beside it, so it
                    // never outweighs the list.
                    Image(systemName: "plus")
                        .romeFont(15, .light)
                        .foregroundStyle(Palette.sub.opacity(0.75))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressScaleStyle())
                .accessibilityLabel("New topic chat")
            }
            .padding(.leading, 12)
            .padding(.top, 6)

            // A List drawn as a plain stack of rows: no separators, insets
            // or backgrounds of its own, and 2 pt between rows.
            let topics = workspace.topics
            let chats = topics.chats
            let active = workspace.archivedTopics.read ? [] : Set(chats.map(\.id))
            let archived = workspace.archivedTopics.chats.filter { !active.contains($0.id) }
            let openId: String? = if case .topic(let id) = section { id } else { nil }
            let groups = TopicChatsStore.groups(chats, held: topics.heldCurrent, heldChannel: topics.heldChannel)
            let rows = folded ? TopicChatsStore.foldedRows(chats, openId: openId) : TopicChatsStore.page(
                groups.current, limit: topicLimit, pinnedAt: topics.pinnedAt, openId: openId
            )
            let channelsShown = TopicChatsStore.shownCount(groups.channels.count, limit: channelsLimit, openIndex: groups.channels.firstIndex { $0.id == openId })
            let olderShown = TopicChatsStore.shownCount(groups.older.count, limit: olderLimit, openIndex: groups.older.firstIndex { $0.id == openId })
            let archivedShown = TopicChatsStore.shownCount(archived.count, limit: archivedLimit, openIndex: archived.firstIndex { $0.id == openId })
            // Where the open chat is, so its group opens to show it. One in
            // neither list yet is unlisted, so the key changes once it is.
            let openPlace: OpenPlace = openId.map { id in
                if groups.channels.contains(where: { $0.id == id }) { return .channels }
                if groups.older.contains(where: { $0.id == id }) { return .older }
                if archived.contains(where: { $0.id == id }) { return .archived }
                return chats.contains { $0.id == id } ? .current : .unlisted
            } ?? .none
            List {
                // No list, read or kept: say why instead of leaving it blank.
                if !folded, !topics.loaded, let error = topics.loadError, error == .offline || error == .network {
                    Text(verbatim: error.errorDescription ?? "")
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .drawerRow()
                }
                ForEach(rows) { chat in topicRow(chat) }
                    .onMove { from, offset in drop(from, at: offset, in: rows) }
                if folded {
                    // Folded, an open archived chat stays reachable too.
                    ForEach(TopicChatsStore.foldedRows(archived, openId: openId)) { chat in archivedRow(chat) }
                }
                if !folded && rows.count < groups.current.count {
                    Color.clear
                        .frame(height: 1)
                        .id("current-\(topicLimit)")
                        .onAppear { topicLimit += TopicChatsStore.pageSize }
                        .accessibilityHidden(true)
                        .drawerRow()
                }
                // No unread or running state on the group's row: its chats
                // show theirs once it opens (docs/domains/chats.md#chat-list).
                if !folded && !groups.channels.isEmpty {
                    DrawerGroupRow(title: "Channels", count: groups.channels.count, expanded: topics.channelsExpanded) {
                        toggle { topics.setChannelsExpanded(!topics.channelsExpanded) }
                    }
                    .accessibilityIdentifier("channel-chats-header")
                    .drawerRow()
                    if topics.channelsExpanded {
                        ForEach(groups.channels.prefix(channelsShown)) { chat in topicRow(chat) }
                        if channelsShown < groups.channels.count {
                            Color.clear
                                .frame(height: 1)
                                .id("channels-\(channelsShown)")
                                .onAppear { channelsLimit = channelsShown + TopicChatsStore.pageSize }
                                .accessibilityHidden(true)
                                .drawerRow()
                        }
                    }
                }
                if !folded && !groups.older.isEmpty {
                    DrawerGroupRow(title: "Older", count: groups.older.count, expanded: topics.olderExpanded) {
                        toggle { topics.setOlderExpanded(!topics.olderExpanded) }
                    }
                    .accessibilityIdentifier("older-topic-chats-header")
                    .drawerRow()
                    if topics.olderExpanded {
                        ForEach(groups.older.prefix(olderShown)) { chat in topicRow(chat) }
                        if olderShown < groups.older.count {
                            Color.clear
                                .frame(height: 1)
                                .id("older-\(olderShown)")
                                .onAppear { olderLimit = olderShown + TopicChatsStore.pageSize }
                                .accessibilityHidden(true)
                                .drawerRow()
                        }
                    }
                }
                if !folded && !archived.isEmpty {
                    DrawerGroupRow(title: "Archived", count: archived.count, expanded: topics.archivedExpanded) {
                        toggle { topics.setArchivedExpanded(!topics.archivedExpanded) }
                    }
                    .accessibilityIdentifier("archived-topic-chats-header")
                    .drawerRow()
                    if topics.archivedExpanded {
                        ForEach(archived.prefix(archivedShown)) { chat in archivedRow(chat) }
                        if archivedShown < archived.count {
                            Color.clear
                                .frame(height: 1)
                                .id("archived-\(archivedShown)")
                                .onAppear { archivedLimit = archivedShown + TopicChatsStore.pageSize }
                                .accessibilityHidden(true)
                                .drawerRow()
                        }
                    }
                }
            }
            // The open chat's group is decided once it is found in the list,
            // and a group holding it opens, so the selection shows.
            .onChange(of: OpenKey(id: openId, place: openPlace), initial: true) { _, key in
                topics.noteOpen(key.id)
                switch key.place {
                case .channels where !topics.channelsExpanded: topics.setChannelsExpanded(true)
                case .older where !topics.olderExpanded: topics.setOlderExpanded(true)
                case .archived where !topics.archivedExpanded: topics.setArchivedExpanded(true)
                default: break
                }
            }
            .listStyle(.plain)
            .listRowSpacing(2)
            .environment(\.defaultMinListRowHeight, 1)
            .scrollContentBackground(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .background {
                ListGestures(pins: folded ? [] : rows.prefix { topics.isPinned($0.id) }.map(\.id)) { topics.holdPin($0) }
            }
            .frame(maxHeight: .infinity)
            .topicRetire($retiring, workspace: workspace, onRetired: onTopicGone)
            .topicRestore($restoring, workspace: workspace)
            .alert(
                "Rename chat",
                isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
                presenting: renaming
            ) { chat in
                TextField("Name", text: $newName)
                Button("Cancel", role: .cancel) {}
                Button("Rename") { rename(chat) }
            }
            .alert("Could not rename chat", isPresented: $renameFailed) {
                Button("OK", role: .cancel) {}
            }

            // The open Rome behind its latest release, or updating in the
            // background, for a guardian and a visitor alike.
            if let state = model.update.rowState {
                DrawerUpdateRow(agentName: workspace.agentName, state: state)
                    .padding(.horizontal, 10)
                    .padding(.top, 8)
            }

            Button(action: onSettings) {
                HStack(spacing: 12) {
                    InitialAvatar(text: workspace.accountLabel, imageURL: workspace.avatarURL, instance: workspace.host, account: workspace.backend.account)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 6) {
                            Text(workspace.instanceName)
                                .romeFont(16, .semibold)
                                .foregroundStyle(Palette.fg)
                                .lineLimit(1)
                            if model.currentInstance?.isVisitor == true { VisitorBadge() }
                        }
                        Text(model.currentInstance?.host ?? workspace.host)
                            .romeFont(13)
                            .foregroundStyle(Palette.sub)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "gearshape")
                        .romeFont(17)
                        .foregroundStyle(Palette.fg)
                        .frame(width: 36, height: 36)
                        .background(Palette.drawerField, in: Circle())
                }
                // Even sides, so the avatar and the gear sit as far from their edges.
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(minHeight: 60)
                .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
            .buttonStyle(PressScaleStyle(scale: 0.98))
            .accessibilityLabel("\(workspace.instanceName), settings")
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 14)
        .frame(maxHeight: .infinity, alignment: .top)
    }
}

/// Which group of the drawer's list holds the open chat.
private enum OpenPlace: Hashable {
    case none, unlisted, current, channels, older, archived
}

private struct OpenKey: Hashable {
    let id: String?
    let place: OpenPlace
}

/// The Channels, Older and Archived rows under the topic chats, as the web's
/// group rows: a chevron in the icon column that turns as it opens in place, then
/// the name and how many chats it holds, in the muted text color.
private struct DrawerGroupRow: View {
    let title: LocalizedStringKey
    let count: Int
    let expanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: "chevron.right")
                    .romeFont(13, .medium)
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                    .frame(width: TopicItem.iconWidth)
                    .accessibilityHidden(true)
                HStack(spacing: 0) {
                    Text(title)
                    Text(verbatim: " · \(count)")
                }
                .romeFont(16, monospacedDigits: true)
                .lineLimit(1)
                Spacer(minLength: 8)
            }
            .foregroundStyle(Palette.sub)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(title) + Text(verbatim: ", \(count)"))
        .accessibilityAddTraits([.isHeader, .isButton])
        .accessibilityValue(expanded ? Text("Expanded") : Text("Collapsed"))
    }
}

struct DrawerItem<Icon: View>: View {
    let title: LocalizedStringKey
    let selected: Bool
    /// How many replies wait unread, at the row's end as on a topic chat's row.
    var unread = 0
    let action: () -> Void
    @ViewBuilder let icon: () -> Icon

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                icon()
                    .romeFont(18, selected ? .medium : .regular)
                    .foregroundStyle(selected ? Palette.primaryIcon : Palette.fg)
                    .frame(width: 22)
                Text(title)
                    .romeFont(17, selected ? .semibold : .regular)
                Spacer()
                if unread > 0 {
                    UnreadBadge(count: unread)
                }
            }
            .foregroundStyle(Palette.fg)
            .padding(.horizontal, 12)
            .frame(height: 48)
            .background {
                if selected {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Palette.elevated)
                        .softElevation(radius: 14)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(unread > 0 ? Text("\(unread) unread") : Text(verbatim: ""))
    }
}

/// One topic chat, as the web lists it: its mark in the icon column (the
/// app's icon for an app chat, with a small pin on its corner when it is
/// pinned, else a pin when it is pinned, else `#`), its name, and how many
/// replies wait unread.
struct TopicItem: View {
    /// The icon column, as wide as the Chat and Apps icons above, so every
    /// name starts on one line.
    static let iconWidth: CGFloat = 22

    let chat: ConciergeChat
    let selected: Bool
    let pinned: Bool
    var showsUnread = true
    /// What the list is drawn on.
    var ground = Palette.drawer
    /// A finger holds the row: it is drawn as a card over the rows it passes.
    var lifted = false
    /// An archived chat's name, in the muted text color.
    var muted = false
    /// An app chat's app, whose icon leads the row, as on the web.
    var app: InstalledApp? = nil
    var backend: RomeBackend? = nil
    let action: () -> Void

    private var unread: Int { showsUnread ? chat.unread ?? 0 : 0 }

    private var accessibilityValue: Text {
        switch (unread > 0, pinned) {
        case (true, true): Text("Pinned") + Text(verbatim: ", ") + Text("\(unread) unread")
        case (true, false): Text("\(unread) unread")
        case (false, true): Text("Pinned")
        case (false, false): Text(verbatim: "")
        }
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Group {
                    if let connection = chat.connection {
                        // A chat on a connection keeps its platform's mark:
                        // its logo alone in the `#`'s color where the
                        // instance has one, else the platform's tile.
                        Group {
                            if let markUrl = connection.markUrl {
                                ConnectorMark(urls: ConnectorIconURLs(light: markUrl), label: connection.platformName, size: 18, template: true)
                            } else {
                                ConnectorMark(urls: connection.iconURLs, label: connection.platformName, size: 20)
                            }
                        }
                        .overlay(alignment: .topTrailing) {
                            if pinned { PinCorner(ground: selected || lifted ? Palette.elevated : ground).offset(x: 5, y: -5) }
                        }
                    } else if let app, let backend {
                        AppIcon(app: app, backend: backend, size: 20)
                            .overlay(alignment: .topTrailing) {
                                if pinned { PinCorner(ground: selected || lifted ? Palette.elevated : ground).offset(x: 5, y: -5) }
                            }
                    } else if pinned {
                        Image(systemName: "pin").romeFont(15)
                    } else {
                        Image(systemName: "number").romeFont(15)
                    }
                }
                .foregroundStyle(Palette.sub)
                .frame(width: Self.iconWidth)
                .accessibilityHidden(true)
                Text(verbatim: TopicChatsStore.title(chat))
                    // The highlight shows the selection; the weight stays.
                    .romeFont(16)
                    .foregroundStyle(muted || chat.connection?.reachable == false ? Palette.sub : Palette.fg)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if unread > 0 {
                    UnreadBadge(count: unread)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background {
                if selected || lifted {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Palette.elevated)
                        .softElevation(radius: 14)
                } else {
                    // In the list's own color: a row moving past another hides it.
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(ground)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(accessibilityValue)
        .accessibilityIdentifier("topic-chat")
    }
}

/// The topic chat list's own gestures, on the collection view the List draws,
/// found by frame: a pinned row's drag (`PinDrag`), and `SidewaysPan`.
///
/// `SidewaysPan` keeps a sideways drag on the list from opening a chat. No row
/// has a swipe action, so nothing in the list claimed that drag, and the
/// row's button took the touch up as a tap. A pan on the list claims a drag
/// that starts more sideways than up or down, which cancels the row's touch,
/// and lets the drawer's own drag run beside it, so a drag to the left still
/// closes the drawer. Vertical drags stay the list's scroll.
private struct ListGestures: UIViewRepresentable {
    /// The chats of the rows on top of the list that are pinned and can move.
    let pins: [String]
    let onDragging: (String?) -> Void

    func makeUIView(context: Context) -> CatcherView { CatcherView() }
    func updateUIView(_ view: CatcherView, context: Context) {
        view.pinDrag.pins = pins
        view.pinDrag.onDragging = onDragging
    }

    final class CatcherView: UIView {
        private let pan = SidewaysPan()
        let pinDrag = PinDrag()

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            isAccessibilityElement = false
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func layoutSubviews() {
            super.layoutSubviews()
            attach()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            // The List lays its collection view out after this view.
            DispatchQueue.main.async { [weak self] in self?.attach() }
        }

        private func attach() {
            guard window != nil, bounds.width > 0, let list = list() else { return }
            if pan.view !== list { list.addGestureRecognizer(pan) }
            pinDrag.attach(to: list)
        }

        /// The collection view drawn in this view's frame: the List's.
        private func list() -> UICollectionView? {
            let frame = convert(bounds, to: nil)
            var ancestor = superview
            while let view = ancestor {
                if let found = Self.collection(in: view, matching: frame) { return found }
                ancestor = view.superview
            }
            return nil
        }

        private static func collection(in view: UIView, matching frame: CGRect) -> UICollectionView? {
            if let list = view as? UICollectionView {
                let other = list.convert(list.bounds, to: nil)
                if abs(other.minX - frame.minX) < 2, abs(other.minY - frame.minY) < 2, abs(other.width - frame.width) < 2 { return list }
            }
            for subview in view.subviews {
                if let found = collection(in: subview, matching: frame) { return found }
            }
            return nil
        }
    }

    final class SidewaysPan: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
        init() {
            super.init(target: nil, action: nil)
            delegate = self
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            let move = translation(in: view)
            return abs(move.x) > abs(move.y)
        }

        /// The drawer's drag, outside the list, runs beside this pan. The
        /// list's own recognizers, the rows' included, give way to it.
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            guard let list = view, let otherView = other.view else { return false }
            return !otherView.isDescendant(of: list)
        }
    }
}

/// The pin on a pinned app chat's icon: the app's icon stays, and a filled
/// pin sits on its top right corner, on a disc in the row's fill that keeps
/// it apart from the icon.
private struct PinCorner: View {
    let ground: Color

    var body: some View {
        Image(systemName: "pin.fill")
            .romeFont(7, .semibold)
            .foregroundStyle(Palette.sub)
            .frame(width: 12, height: 12)
            .background(ground, in: Circle())
            .accessibilityHidden(true)
    }
}

/// How many replies wait unread, in the web sidebar's unread red.
private struct UnreadBadge: View {
    let count: Int

    var body: some View {
        Text(verbatim: "\(count)")
            .romeFont(12, .bold, monospacedDigits: true)
            .foregroundStyle(.white)
            .padding(.horizontal, 6)
            .frame(minWidth: 20, minHeight: 20)
            .background(Palette.unread, in: Capsule())
    }
}

private extension View {
    /// A drawer list row with nothing of the List's own: no inset, separator
    /// or background, so it draws as the row alone.
    func drawerRow() -> some View {
        listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}
