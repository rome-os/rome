import SwiftUI

/// A Concierge topic chat, in the main Chat's style. A blank one (`chatId`
/// nil) creates nothing until the guardian sends: then it starts the chat,
/// sends the message to it, and reports the new id.
struct TopicChatScreen: View {
    let workspace: Workspace
    let chatId: String?
    /// Whose draft the composer keeps: the chat, or the blank chat until it exists.
    let draftKey: String
    let onMenu: () -> Void
    /// The Agent page for this chat: on a tab from the header's buttons, or
    /// as it was last from the mascot (nil).
    let onAgent: (String?, AgentTab?) -> Void
    /// The chat was archived or deleted: the shell shows the main Chat.
    let onArchived: () -> Void
    let onCreated: (String) -> Void
    /// Nothing covers the chat, the drawer included; read for a blank chat,
    /// which `visibleChat` cannot name.
    var inFront = true
    /// An app chat's app, from a tap on the header's avatar.
    let onOpenApp: (InstalledApp) -> Void

    @Environment(\.visibleChat) private var visibleChat
    @State private var draft = ""
    @State private var transcriptScroll = TranscriptScroll()
    @State private var starting: String?
    @State private var startFailed = false
    @State private var startFailure: SendFailure = .unknown
    @State private var startingImages: [ComposerImage] = []
    /// A voice conversation started on the blank page is making its chat.
    @State private var startingVoice = false
    /// Taps on the header's phone, which the composer answers.
    @State private var callRequests = 0
    /// Settings from the header, while its sheet is up.
    @State private var settings: ChatSettingsRequest?
    /// Rename from the header, while its alert is asked for.
    @State private var renaming: TopicRenameRequest?
    /// A new name is on its way to the server.
    @State private var savingName = false
    /// Archive or Delete from the header, while it is read and asked.
    @State private var retiring: TopicRetireRequest?
    /// Unarchive from the archived chat's banner, while it is read and asked.
    @State private var restoring: TopicRestoreRequest?
    @State private var composerFocused = false
    @State private var attachments = ComposerAttachments()

    private var store: TranscriptStore? { chatId.map(workspace.topicStore) }

    /// An archived chat reads only: a banner offers Unarchive, and there is no
    /// composer, so nothing sent can bring it back unasked.
    private var archived: Bool { workspace.isArchivedTopic(chatId) }

    /// A chat on a connection, such as a Discord channel the Concierge
    /// answers: it reads only, since its people speak on their platform.
    private var connection: ChatConnection? { chatId.flatMap(workspace.topicChat)?.connection }

    /// No composer: an archived chat, or a chat on a connection.
    private var readOnly: Bool { archived || connection != nil }

    /// A chat whose transcript loaded empty shows the blank page too.
    private var loadedBlank: Bool {
        guard let store, !readOnly else { return false }
        return BlankChatPage.shows(loaded: store.readOnce, empty: store.rowsEmpty)
    }

    var body: some View {
        VStack(spacing: 0) {
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .floatingTopBar {
            // The title and the status are read by the header itself, so a
            // change in them never redraws the transcript.
            TopicChatHeader(
                workspace: workspace,
                chatId: chatId,
                draftKey: draftKey,
                // A chat on a connection is shared on its platform, not from here.
                share: connection == nil ? store?.share : nil,
                onMenu: {
                    // The keyboard would stay up over the drawer.
                    composerFocused = false
                    onMenu()
                },
                onAgent: { onAgent(chatId, $0) },
                onSettings: {
                    guard let chatId else { return }
                    composerFocused = false
                    settings = ChatSettingsRequest(chatId: chatId, appMain: workspace.topicChat(chatId)?.appMain == true, connection: workspace.topicChat(chatId)?.connection)
                },
                onPin: { pinned in
                    guard let chatId else { return }
                    Task { await workspace.pinTopic(chatId, pinned: pinned) }
                },
                onRename: { chat in
                    composerFocused = false
                    renaming = TopicRenameRequest(chatId: chat.id, name: chat.name)
                },
                savingName: savingName,
                onArchive: { title in retire(.archive, title) },
                onUnarchive: unarchive,
                onDelete: { title in retire(.delete, title) },
                onOpenApp: { app in
                    // The keyboard goes down under the app.
                    composerFocused = false
                    onOpenApp(app)
                },
                // While the chat is being made, a call would make another.
                onCall: readOnly || starting != nil || startingVoice ? nil : { callRequests += 1 }
            )
        }
        .overlay(alignment: .top) {
            TopicBannerColumn(workspace: workspace, chatId: chatId, draftKey: draftKey, share: store?.share) {
                VStack(spacing: 8) {
                    VoiceConversationReturnSlot(workspace: workspace, chat: chatId ?? draftKey)
                    if archived {
                        TopBanner(kind: .archived, text: String(localized: "This chat is archived"), actionTitle: String(localized: "Unarchive"), busy: restoring != nil, action: unarchive)
                        .transition(.opacity)
                    }
                    if let store { TranscriptBanners(store: store) }
                }
            }
            .animation(.easeOut(duration: 0.2), value: archived)
        }
        // Reply brings the keyboard up.
        .onChange(of: store?.replies) { composerFocused = true }
        .sheet(item: $settings) { asked in
            ChatSettingsSheet(workspace: workspace, chatId: asked.chatId, appMain: asked.appMain, connection: asked.connection)
        }
        .askRomeCard(connection == nil ? store : nil)
        .environment(\.sharesMessages, connection == nil)
        .topicRename($renaming, saving: $savingName, workspace: workspace)
        .topicRetire($retiring, workspace: workspace) { _ in onArchived() }
        .topicRestore($restoring, workspace: workspace)
        .pageBackground()
        .environment(\.taskLinks, chatId.flatMap { workspace.taskLinks(forChat: $0) })
        // Listened to only while on screen, not while another chat covers it.
        .holdsTaskLinks((chatId.map { visibleChat == $0 } ?? inFront) ? chatId.flatMap { workspace.taskLinks(forChat: $0) } : nil)
        .providerFailurePrompts(store, workspace: workspace)
        // The chat's model and the ones to pick, read each time it opens.
        // Read again each time it comes back into view, as after Settings
        // changed the default with the topic still mounted beneath it.
        .task(id: "\(store?.sessionId ?? "")|\(chatId.map { visibleChat == $0 } ?? inFront)") {
            guard chatId.map({ visibleChat == $0 }) ?? inFront else { return }
            async let options: Void = workspace.modelOptions.refresh()
            await store?.readChatSession()
            await options
        }
        .composerDraft(workspace.drafts, chat: chatId ?? draftKey, text: $draft, attachments: attachments, transcript: store, onReply: { store?.restoreReply($0) }, share: Binding(
            get: { workspace.composerShares[chatId ?? draftKey] },
            set: { workspace.composerShares[chatId ?? draftKey] = $0 }
        ))
        .toolbar(.hidden, for: .navigationBar)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 10) {
                // Inside the composer's inset, so the last message rests above it too.
                UpdatedNotice(agentName: workspace.agentName, visible: chatId.map { visibleChat == $0 } ?? inFront)
                if !readOnly, let store, store.showsQuoteBar {
                    QuoteBar(message: store.quotedMessage) { store.dismissQuote() }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                if !readOnly, let store { CommentChips(store: store) }
                if startFailed && store == nil {
                    Text(startFailure.reason.map { String(localized: "Couldn't start the chat · \($0)") } ?? String(localized: "Couldn't start the chat"))
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.destructive)
                        .transition(.opacity)
                }
                if let connection, !archived {
                    ConnectionChatNote(connection: connection)
                } else if !archived {
                    TopicComposer(workspace: workspace, chatId: chatId, store: store, draft: $draft, focused: $composerFocused, attachments: attachments, inThread: store?.threadFocus != nil, sharing: store?.share.isSelecting ?? false, hasComments: !(store?.comments.isEmpty ?? true), newChat: chatId == nil ? NewChatConversation(draft: draftKey, make: startForVoice) : nil, callRequests: callRequests) { send() }
                }
            }
            .shareModeComposer(store?.share)
            .animation(.easeOut(duration: 0.2), value: store?.quote)
            // One chat at a time: nothing is sent while a start makes it.
            .disabled(starting != nil || startingVoice)
            .padding(.horizontal, Metrics.pagePadding)
            .readableColumn()
            .padding(.top, 6)
            .padding(.bottom, 8)
        }
        // The open starts before the first fetch, so a reply that arrives
        // live during it is never counted as unread.
        .onAppear {
            store?.beginOpen()
            store?.start()
        }
        // A new topic chat is for typing: the field takes the keyboard once
        // the page has slid in. One that opened with a share shows it instead.
        .task(id: chatId == nil) {
            guard chatId == nil, !archived else { return }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled, chatId == nil, draft.isEmpty, attachments.images.isEmpty, !attachments.isPreparing else { return }
            // Nor for a call just started here: the keyboard would fold its card.
            guard workspace.voiceConversation(in: draftKey) == nil else { return }
            composerFocused = true
        }
        // A chat on a connection hears nothing live: its people speak on
        // their platform, so it reads itself again while it is on screen.
        .task(id: "\(chatId ?? "")|\(connection != nil)|\(chatId.map { visibleChat == $0 } ?? false)") {
            guard connection != nil, let store, chatId.map({ visibleChat == $0 }) == true else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled else { return }
                store.resync()
            }
        }
        // A blank chat that just started its chat keeps this view.
        .onChange(of: chatId) { store?.start() }
        .onDisappear {
            store?.stop()
            // Left blank, the chat is never made, and its draft goes with it.
            // One a voice conversation is making takes the draft with it.
            if chatId == nil && starting == nil && !startingVoice { workspace.drafts.discard(chat: draftKey) }
        }
    }

    /// Read only while it is the chat on screen: never under an instance
    /// page's sheet, the Agent page or the drawer.
    private func markRead(_ store: TranscriptStore) {
        guard store.threadFocus == nil else { return }
        guard visibleChat == store.sessionId || (chatId != nil && visibleChat == chatId) else { return }
        // Before the read: the open reads where the unread messages start.
        store.beginOpen()
        store.markRead()
        workspace.topics.markRead(store.sessionId)
    }

    /// The app of an app main chat; nil for any other chat.
    private var appMainApp: InstalledApp? {
        guard let chat = chatId.flatMap(workspace.topicChat), chat.appMain == true, let appId = chat.appId else { return nil }
        return workspace.installedApp(appId, name: chat.name)
    }

    @ViewBuilder
    private var content: some View {
        if loadedBlank, let store {
            // An app main chat's blank page names its app, with the app's icon.
            let app = appMainApp
            BlankChatGreeting(
                headline: app.map { BlankChatCopy.appMainHeadline($0.name) } ?? BlankChatCopy.topicHeadline,
                name: workspace.accountLabel,
                mark: app.map { AnyView(AppIcon(app: $0, backend: workspace.backend, size: 36)) }
            )
                .readableColumn()
                .contentShape(Rectangle())
                .onTapGesture { composerFocused = false }
        } else if let store, store.loaded {
            TranscriptList(store: store, showsBackToBottom: false, scrollState: transcriptScroll, composerFocused: composerFocused, latestRequest: workspace.topicLatest[store.sessionId] ?? 0) { row, previous in
                ConciergeListRow(row: row, info: store.info(for: row), store: store, tasks: workspace.taskChats, top: TranscriptSpacing.top(row, after: previous), tinted: store.tinted != nil && row.ownMessageId == store.tinted)
            }
                        .overlay(alignment: .top) { if store.threadFocus == nil { UnreadPillButton(store: store) } }
            .threadFocus(store: store, tasks: workspace.taskChats, composerFocused: composerFocused)
                .onTapGesture { composerFocused = false }
            .overlay(alignment: .bottom) { TranscriptBackToBottom(scroll: transcriptScroll, hidden: store.threadFocus != nil) }
            .onAppear { markRead(store) }
            .onChange(of: store.arrivals) { markRead(store) }
            // Back from under a sheet: what arrived meanwhile is read now.
            .onChange(of: visibleChat) { markRead(store) }
        } else if let starting {
            // The chat is being started: the message waits as a pending bubble.
            ScrollView {
                VStack(spacing: 8) {
                    UserBubble(text: starting, images: startingImages.map(UserImage.local), pending: startFailed ? .failed(startFailure) : .sending) {
                        send(text: starting, images: startingImages)
                    }
                }
                .padding(.horizontal, Metrics.pagePadding)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .readableColumn()
            }
            .defaultScrollAnchor(.bottom)
        } else if store != nil {
            Spacer()
            Spinner(size: 22, color: Palette.sub)
            Spacer()
        } else {
            // A new topic chat: the blank page, with the working folders its
            // first message will start it with.
            BlankChatGreeting(headline: BlankChatCopy.topicHeadline, name: workspace.accountLabel) {
                NewTopicFolderRow(workspace: workspace)
            }
            .readableColumn()
            .contentShape(Rectangle())
            .onTapGesture { composerFocused = false }
        }
    }

    /// Unarchive from the banner or the header's "…": a second tap while
    /// the first is read starts no other.
    private func unarchive() {
        guard let chatId, restoring == nil else { return }
        restoring = TopicRestoreRequest(chatId: chatId, name: TopicChatsStore.title(workspace.topicChat(chatId)))
    }

    /// Archive or Delete from the header: a second tap while the first is
    /// read starts no other.
    private func retire(_ action: TopicRetireRequest.Action, _ name: String) {
        guard let chatId, retiring == nil else { return }
        retiring = TopicRetireRequest(chatId: chatId, name: name, action: action)
    }

    /// Sends the draft with the composer's photos.
    private func send() {
        guard !attachments.isPreparing else { return }
        let images = attachments.images
        if let store {
            if store.send(draft, images: images, fromComposer: true, reply: store.composerReply, comments: store.comments) {
                draft = ""
                _ = attachments.take()
                store.cancelQuote()
                store.setComments([])
            }
            return
        }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !images.isEmpty else { return }
        draft = ""
        _ = attachments.take()
        send(text: text, images: images, fromComposer: true)
    }

    /// Makes the chat for a voice conversation started on the blank page,
    /// once the microphone is allowed, and shows it as a first send would.
    private func startForVoice() async -> (chat: String, words: VoiceConversationWords?)? {
        startingVoice = true
        startFailed = false
        defer { startingVoice = false }
        guard let store = await workspace.startEmptyTopicChat() else {
            startFailed = true
            startFailure = workspace.startFailure ?? .unknown
            return nil
        }
        // What was typed or attached, not sent yet, waits in the chat.
        workspace.drafts.move(chat: draftKey, to: store.sessionId)
        onCreated(store.sessionId)
        return (store.sessionId, store)
    }

    /// Sends `text`, starting the chat first when this one is blank.
    private func send(text: String, images: [ComposerImage] = [], fromComposer: Bool = false) {
        if let store {
            store.send(text, images: images, fromComposer: fromComposer)
            return
        }
        starting = text
        startingImages = images
        startFailed = false
        Task {
            if let id = await workspace.startTopicChat(firstMessage: text, images: images, blankKey: draftKey, fromComposer: fromComposer) {
                starting = nil
                onCreated(id)
            } else {
                // The message goes back into the composer, as the draft.
                starting = nil
                startFailed = true
                startFailure = workspace.startFailure ?? .unknown
                draft = text
                attachments.restore(images)
            }
        }
    }
}

/// A topic chat's composer, named after the chat. It reads the chat's name
/// itself, so a rename never redraws the transcript.
private struct TopicComposer: View {
    let workspace: Workspace
    let chatId: String?
    /// The chat's transcript, for Stop while a turn the guardian sees runs;
    /// nil for a blank chat.
    let store: TranscriptStore?
    @Binding var draft: String
    @Binding var focused: Bool
    let attachments: ComposerAttachments
    let inThread: Bool
    /// Share selection hides the field while it lasts.
    let sharing: Bool
    /// Comments wait for the send, so it may go with no text.
    var hasComments = false
    /// The blank page's, while the chat is not made yet.
    var newChat: NewChatConversation? = nil
    /// `Composer.callRequests`.
    let callRequests: Int
    let onSend: () -> Void
    @Environment(\.visibleChat) private var visibleChat
    @Environment(\.offScreen) private var offScreen

    /// A blank chat is never the visible chat, as it has no id yet: it goes
    /// by whether a page or a sheet covers it.
    private var onScreen: Bool { !sharing && (chatId.map { visibleChat == $0 } ?? !offScreen) }

    var body: some View {
        let chat = chatId.flatMap(workspace.topics.chat)
        // Only "Message in <name>" is fitted.
        let name = inThread ? nil : TopicChatsStore.composerName(chat)
        Composer(text: $draft, placeholder: inThread ? String(localized: "Message in thread") : TopicChatsStore.composerPlaceholder(chat), named: name.map { NamedPlaceholder(name: $0, text: TopicChatsStore.messageIn) }, stopVisible: (store?.running ?? false) && (store?.visibleTurn ?? false), stopping: store?.stopping ?? false, focused: $focused, attachments: attachments, model: store.map { ChatModel(options: workspace.modelOptions, store: $0) }, devices: workspace.chatDevices, voiceInput: workspace.voiceInput, voiceKey: chatId, voiceField: .topicChat, onScreen: onScreen, hasComments: hasComments, voiceWords: store, call: workspace.voiceConversation, callRequests: callRequests, newChat: newChat, onSend: onSend, onStop: { store?.stopTurn() })
    }
}

/// A topic chat's header. It reads the chat's title, its status and whether it
/// is on screen itself, so a change in any of them redraws it alone.
private struct TopicChatHeader: View {
    let workspace: Workspace
    let chatId: String?
    let draftKey: String
    let share: ChatShareFlow?
    let onMenu: () -> Void
    /// The Agent page for this chat, on a tab or as it was last.
    let onAgent: (AgentTab?) -> Void
    /// Settings: the chat's name, working folders and instructions.
    let onSettings: () -> Void
    /// Pin (true) or unpin (false).
    let onPin: (Bool) -> Void
    /// Rename, for the chat as it is named now.
    let onRename: (ConciergeChat) -> Void
    /// A new name is being saved: Rename is off until it is.
    let savingName: Bool
    /// Archive, with the chat's current title.
    let onArchive: (String) -> Void
    /// Unarchive, for an archived chat.
    let onUnarchive: () -> Void
    /// Delete, with the chat's current title.
    let onDelete: (String) -> Void
    /// Opens an app chat's app.
    let onOpenApp: (InstalledApp) -> Void
    /// Starts a voice conversation in the chat; nil in one with no composer.
    let onCall: (() -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let chat = chatId.flatMap(workspace.topicChat)
        let title = TopicChatsStore.title(chat)
        let activity = workspace.topics.activity(for: chatId)
        let cardOpen = VoiceConversationCard.shows(in: workspace, chat: chatId ?? draftKey, share: share)
        // An app chat goes by its app, its icon inside the avatar.
        let app = workspace.chatApp(chatId)
        let menu = TopicHeaderMenu(
            blank: chatId == nil,
            archived: workspace.isArchivedTopic(chatId),
            appMain: chat?.appMain == true,
            onConnection: chat?.connection != nil
        )
        // A chat not read yet has no name to start from, and may be an app's.
        let rename: (() -> Void)? = menu.has(.rename) ? chat.map { chat in { onRename(chat) } } : nil
        ChatHeader(
            // The Concierge's name, as in the main chat; the topic's own
            // title stays in the "…" menu.
            name: app?.name ?? workspace.agentDisplayName,
            menuTitle: title,
            activity: activity,
            announces: chatId != nil && model.visibleChat == chatId,
            onMenu: onMenu,
            onAgent: onAgent,
            zoomSource: AgentZoom.source(chatId ?? draftKey),
            onCloseThread: chatId.flatMap { id -> (() -> Void)? in
                let store = workspace.topicStore(id)
                return store.threadFocus == nil ? nil : { store.closeThread() }
            },
            // A blank chat has nothing to set, pin, rename, archive or delete yet.
            onSettings: menu.has(.settings) ? onSettings : nil,
            pinned: menu.has(.pin) && (chatId.map(workspace.topics.isPinned) ?? false),
            onPin: menu.has(.pin) ? onPin : nil,
            onRename: rename,
            savingName: savingName,
            onArchive: menu.has(.archive) ? { onArchive(title) } : nil,
            onUnarchive: menu.has(.unarchive) ? onUnarchive : nil,
            onDelete: menu.has(.delete) ? { onDelete(title) } : nil,
            onCall: VoiceConversationOffer.shows(in: workspace, store: chatId.map(workspace.topicStore)) ? onCall : nil,
            call: workspace.voiceConversation(in: chatId ?? draftKey),
            blank: chatId == nil,
            tile: app.map { app in { size in AnyView(AppIcon(app: app, backend: workspace.backend, size: size)) } },
            onOpenApp: workspace.headerApp(chatId).map { app in { onOpenApp(app) } }
        )
        .shareModeHeader(share)
        // Rows blur under the header as in the main Chat, past the status
        // capsule while one hangs below the row.
        .background(alignment: .top) {
            ChatHeaderBlur(reach: ChatHeaderBlur.reach(statusShows: activity?.statusLine != nil && !cardOpen, dynamicTypeSize))
        }
    }
}

/// What a topic chat's header "…" and its row's menu in the drawer offer for
/// the chat itself, besides Share: a blank chat nothing yet; an archived one,
/// as on the web, only Unarchive and Delete, since it is set up and pinned
/// once it is back; an app's main chat, which the server never deletes, no
/// Delete; a chat on a connection, which stays while its platform has it,
/// only Settings and Pin. Rename is there for a chat whose name is its
/// owner's to change. A row's menu has no Settings.
struct TopicHeaderMenu: Equatable {
    enum Item: Hashable, CaseIterable { case settings, pin, rename, archive, unarchive, delete }

    let items: [Item]

    init(blank: Bool, archived: Bool, appMain: Bool = false, onConnection: Bool = false, row: Bool = false) {
        let settings: [Item] = row ? [] : [.settings]
        if blank {
            items = []
        } else if archived {
            items = appMain ? [.unarchive] : [.unarchive, .delete]
        } else if onConnection {
            items = settings + [.pin]
        } else if appMain {
            items = settings + [.pin, .archive]
        } else {
            items = settings + [.pin, .rename, .archive, .delete]
        }
    }

    func has(_ item: Item) -> Bool { items.contains(item) }
}

/// A topic chat's banners, below its header row and, while the chat works,
/// the status capsule that hangs under it, or a voice conversation's open
/// card, as in the main Chat (`ChatBanners`). It reads the status itself, so a status change moves
/// the banners and never redraws the transcript.
private struct TopicBannerColumn<Content: View>: View {
    let workspace: Workspace
    let chatId: String?
    let draftKey: String
    let share: ChatShareFlow?
    @ViewBuilder var content: () -> Content
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        content().padding(.top, 70 + below)
    }

    private var below: CGFloat {
        if VoiceConversationCard.shows(in: workspace, chat: chatId ?? draftKey, share: share) {
            return VoiceConversationCard.room(for: dynamicTypeSize)
        }
        return workspace.topics.activity(for: chatId)?.statusLine == nil ? 0 : ChatIdentity.statusHeight(for: dynamicTypeSize)
    }
}

/// Where a chat on a connection's composer would be: its people speak on
/// their platform, so this page only reads it.
private struct ConnectionChatNote: View {
    let connection: ChatConnection

    var body: some View {
        HStack(spacing: 10) {
            ConnectorMark(urls: connection.iconURLs, label: connection.platformName, size: 20)
                .accessibilityHidden(true)
            Group {
                if connection.reachable {
                    Text("People talk with Rome here on \(connection.platformName.isEmpty ? String(localized: "their platform") : connection.platformName). Reply there.")
                } else {
                    Text("This chat's account is no longer connected. You can still read it.")
                }
            }
            .romeFont(13)
            .foregroundStyle(Palette.sub)
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}
