import os
import SwiftUI

/// The transcript's scroll, for reading on a device: `log stream --predicate 'category == "TranscriptScroll"'`.
let transcriptScrollLog = Logger(subsystem: "cc.romeos.mobile", category: "TranscriptScroll")

/// Board 4: the Concierge chat, the app's home screen.
struct ChatScreen: View {
    let workspace: Workspace
    /// What it calls in its window's shell: the drawer, the Agent page.
    let shell: ShellActions
    /// Chat is the page in front, with nothing pushed over it.
    var visible = true

    #if DEBUG
    @Environment(AppModel.self) private var model
    #endif
    @State private var draft = ""
    @State private var transcriptScroll = TranscriptScroll()
    @State private var composerFocused = false
    @State private var attachments = ComposerAttachments()
    /// Settings from the header's "…", while its sheet is up.
    @State private var settings: ChatSettingsRequest?
    /// Taps on the header's phone, which the composer answers.
    @State private var callRequests = 0

    private var store: TranscriptStore { workspace.concierge }

    /// What shows is read: the drawer's Chat row loses its count now, not
    /// at the list's next read. Only when the store marks it read: on
    /// screen, with no reply chain in focus.
    private func clearDrawerCount() {
        guard store.onScreen, store.threadFocus == nil else { return }
        workspace.topics.markRead(store.sessionId)
    }

    var body: some View {
        let _ = PerfProbe.count("chatBody")
        VStack(spacing: 0) {
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // The transcript scrolls under the bar's glass items.
        .floatingTopBar {
            VStack(spacing: 0) {
                // The status, the access notice and the push prompt are read
                // by these two, so a change in them never redraws the transcript.
                ChatHeaderBar(workspace: workspace, store: store, onMenu: { [shell] in
                    // The keyboard would stay up over the drawer.
                    composerFocused = false
                    shell.toggleNavigation.run(())
                }, onAgent: { [shell] tab in shell.openAgent.run(tab) }, onSettings: {
                    composerFocused = false
                    settings = ChatSettingsRequest(chatId: store.sessionId, main: true)
                }, onCall: { callRequests += 1 })
                ChatBanners(workspace: workspace, store: store)
            }
            // Rows fade out under the status bar and the header. The list is
            // a UICollectionView, which no SwiftUI scroll edge effect reaches.
            .modifier(ChatHeaderFade(workspace: workspace, store: store))
        }
        // Reply brings the keyboard up.
        .onChange(of: store.replies) { composerFocused = true }
        .sheet(item: $settings) { asked in
            ChatSettingsSheet(workspace: workspace, chatId: asked.chatId, main: asked.main)
        }
        .askRomeCard(store)
        .pageBackground()
        // The task links in its messages draw the task chats' live status.
        .environment(\.taskLinks, workspace.taskLinks(forChat: store.sessionId))
        // Listened to only while on screen: the chat stays mounted, faded
        // out, under the other sections.
        .holdsTaskLinks(visible ? workspace.taskLinks(forChat: store.sessionId) : nil)
        .providerFailurePrompts(store, workspace: workspace)
        // The chat's model and the ones to pick, read each time it opens.
        .task(id: "\(store.sessionId)|\(visible)") {
            guard visible else { return }
            async let options: Void = workspace.modelOptions.refresh()
            await store.readChatSession()
            await options
        }
        // Also when the main chat's store is replaced by the one with its own id.
        .onChange(of: "\(store.sessionId)|\(visible)", initial: true) {
            store.onScreen = visible
            clearDrawerCount()
        }
        .background { ChatLeaveWatch(store: store) }
        .composerDraft(workspace.drafts, chat: workspace.concierge.sessionId, text: $draft, attachments: attachments, transcript: workspace.concierge, onReply: { store.restoreReply($0) }, share: Binding(
            get: { workspace.composerShares[conciergeChatID] },
            set: { workspace.composerShares[conciergeChatID] = $0 }
        ))
        .toolbar(.hidden, for: .navigationBar)
        #if DEBUG
        .onChange(of: model.debugCommand) { _, command in
            if case .composerPhotos(let count) = command { Task { await debugPhotos(count) } }
        }
        #endif
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if workspace.conciergeState == .ready {
                VStack(spacing: 10) {
                    // Inside the composer's inset, so the last message rests above it too.
                    UpdatedNotice(agentName: workspace.agentName, visible: visible)
                    if store.showsQuoteBar {
                        QuoteBar(message: store.quotedMessage) { store.dismissQuote() }
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    CommentChips(store: store)
                    Composer(text: $draft, placeholder: store.threadFocus == nil ? String(localized: "Message") : String(localized: "Message in thread"), stopVisible: store.running && store.visibleTurn, stopping: store.stopping, focused: $composerFocused, attachments: attachments, model: ChatModel(options: workspace.modelOptions, store: store), voiceInput: workspace.voiceInput, voiceKey: workspace.concierge.sessionId, voiceField: .chat, onScreen: visible && !store.share.isSelecting, hasComments: !store.comments.isEmpty, voiceWords: store, call: workspace.voiceConversation, callRequests: callRequests) {
                        // A photo still being made small would land in the next message.
                        guard !attachments.isPreparing else { return }
                        if store.send(draft, images: attachments.images, fromComposer: true, reply: store.composerReply, comments: store.comments) {
                            draft = ""
                            _ = attachments.take()
                            store.cancelQuote()
                            store.setComments([])
                        }
                    } onStop: {
                        store.stopTurn()
                    }
                }
                .shareModeComposer(store.share)
                .animation(.easeOut(duration: 0.2), value: store.rowsEmpty)
                .animation(.easeOut(duration: 0.2), value: store.quote)
                .animation(.easeOut(duration: 0.2), value: store.comments)
                .padding(.horizontal, Metrics.pagePadding)
                .readableColumn()
                .padding(.top, 6)
                .padding(.bottom, 8)
            }
        }
    }

    #if DEBUG
    /// Snapshot runs only: sample photos in the composer, and a file.
    private func debugPhotos(_ count: Int) async {
        _ = attachments.take()
        let colors: [UIColor] = [.systemOrange, .systemTeal, .systemIndigo, .systemPink]
        let images = (0..<count).map { index in
            UIGraphicsImageRenderer(size: CGSize(width: 400, height: 300)).image { context in
                colors[index % colors.count].setFill()
                context.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
            }
        }
        await attachments.add(images: images)
        guard count > 0 else { return }
        let file = FileManager.default.temporaryDirectory.appending(path: demoText("京都行程单.pdf", "Kyoto itinerary.pdf"))
        try? Data("%PDF".utf8).write(to: file)
        _ = await attachments.add(files: [file])
    }
    #endif

    @ViewBuilder
    private var content: some View {
        switch workspace.conciergeState {
        case .loading:
            Spacer()
            Spinner(size: 22, color: Palette.sub)
            Spacer()
        case .off:
            if workspace.isVisitor {
                // Turning Chat on is the owner's setting.
                CenteredMessage(title: "Chat is off", detail: "Ask the owner of this Rome to turn it on.")
            } else {
                CenteredMessage(
                    title: "Chat is off",
                    detail: "Turn it on to chat here.",
                    actionTitle: "Turn on Chat"
                ) { Task { await workspace.enableConcierge() } }
            }
        case .failed:
            CenteredMessage(
                title: "Could not reach your Rome",
                detail: "Check the network and try again",
                actionTitle: "Try again"
            ) { Task { await workspace.openConcierge() } }
        case .ready:
            if BlankChatPage.shows(loaded: store.readOnce, empty: store.rowsEmpty) {
                // The blank page a new topic chat has, with the main chat's headline.
                BlankChatGreeting(headline: BlankChatCopy.mainHeadline, name: workspace.accountLabel)
                .readableColumn()
                .contentShape(Rectangle())
                .onTapGesture { composerFocused = false }
            } else {
                TranscriptList(store: store, showsBackToBottom: false, scrollState: transcriptScroll, composerFocused: composerFocused, latestRequest: workspace.latestRequest) { row, previous in
                    ConciergeListRow(row: row, info: store.info(for: row), store: store, tasks: workspace.taskChats, top: TranscriptSpacing.top(row, after: previous), tinted: store.tinted != nil && row.ownMessageId == store.tinted)
                }
                .overlay(alignment: .top) { if store.threadFocus == nil { UnreadPillButton(store: store) } }
                .threadFocus(store: store, tasks: workspace.taskChats, composerFocused: composerFocused)
                .onTapGesture { composerFocused = false }
                .overlay(alignment: .bottom) { TranscriptBackToBottom(scroll: transcriptScroll, hidden: store.threadFocus != nil) }
                .onAppear { store.arrived(); clearDrawerCount() }
                .onChange(of: store.arrivals) { store.arrived(); clearDrawerCount() }
            }
        }
    }
}

extension Workspace {
    /// What the Concierge is doing in the main chat.
    var mainChatActivity: ConciergeActivity? {
        topics.activity(for: mainChatServerID ?? conciergeChatID)
    }
}

/// Closes the main Chat's open when another page or a sheet covers it, so
/// coming back opens it again; the drawer over it does not. It reads
/// `offScreen` itself, so the change never draws Chat's body again.
private struct ChatLeaveWatch: View {
    let store: TranscriptStore
    @Environment(\.offScreen) private var offScreen

    var body: some View {
        Color.clear.onChange(of: offScreen) { _, hidden in
            if hidden {
                store.closeThread(animated: false)
                store.endOpen()
            }
        }
    }
}

/// The main Chat's header. It reads the chat's status and whether the chat is
/// on screen itself, so a change in either redraws it alone.
private struct ChatHeaderBar: View {
    let workspace: Workspace
    let store: TranscriptStore
    let onMenu: () -> Void
    let onAgent: (AgentTab?) -> Void
    /// The main Chat's Settings: its working folders and instructions.
    let onSettings: () -> Void
    /// Starts a voice conversation in the chat.
    let onCall: () -> Void
    @Environment(AppModel.self) private var model

    /// The composer starts it, so there is one only once Chat is open.
    private var offersCall: Bool {
        workspace.conciergeState == .ready && VoiceConversationOffer.shows(in: workspace, store: store)
    }

    var body: some View {
        // The main Chat has Settings and Share: no Pin, Archive or Delete.
        // Settings wait for the chat, as everything in it does.
        ChatHeader(name: workspace.agentDisplayName, activity: workspace.mainChatActivity, announces: model.visibleChat == conciergeChatID, onMenu: onMenu, onAgent: onAgent, zoomSource: AgentZoom.source(conciergeChatID), onCloseThread: store.threadFocus == nil ? nil : { store.closeThread() }, onSettings: workspace.conciergeState == .ready ? onSettings : nil, onCall: offersCall ? onCall : nil, call: workspace.voiceConversation(in: store.sessionId))
            .shareModeHeader(store.share)
    }
}

/// The header blur behind the main Chat's header (`ChatHeaderBlur`). It
/// reaches past the status capsule while one hangs below the header row,
/// and over the banners while they show. It reads the status itself, so a
/// status change never redraws the transcript.
private struct ChatHeaderFade: ViewModifier {
    let workspace: Workspace
    let store: TranscriptStore
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var reach: CGFloat {
        if ChatBanners.shows(workspace: workspace, store: store, model: model) { return 0 }
        return ChatHeaderBlur.reach(statusShows: ChatBanners.statusOverhang(workspace, dynamicTypeSize) > 0, dynamicTypeSize)
    }

    func body(content: Content) -> some View {
        content.background(alignment: .top) { ChatHeaderBlur(reach: reach) }
    }
}

/// What shows under the main Chat's header: a voice conversation in a topic
/// chat, the access notice, the store's banners and the push prompt. It reads their state itself, and the status
/// the header's capsule hangs under it with.
private struct ChatBanners: View {
    let workspace: Workspace
    let store: TranscriptStore
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// How far the header's status capsule reaches below the header row. None
    /// shows while a voice conversation's card is open.
    static func statusOverhang(_ workspace: Workspace, _ size: DynamicTypeSize) -> CGFloat {
        if VoiceConversationCard.shows(in: workspace, chat: workspace.concierge.sessionId, share: workspace.concierge.share) { return 0 }
        return workspace.mainChatActivity?.statusLine == nil ? 0 : ChatIdentity.statusHeight(for: size)
    }

    /// Offered once Concierge is open, never while it loads or is off.
    private static func offersPush(_ workspace: Workspace, _ model: AppModel) -> Bool {
        workspace.conciergeState == .ready && !workspace.isVisitor && model.push.offersPrompt()
    }

    /// Something shows below the header row.
    static func shows(workspace: Workspace, store: TranscriptStore, model: AppModel) -> Bool {
        model.accessNotice != nil || TranscriptBanners.shows(store) || offersPush(workspace, model)
            || VoiceConversationReturnSlot.shows(running: workspace.voiceConversation.active, in: workspace.voiceConversation.chatId, page: workspace.concierge.sessionId)
    }

    private var offersPush: Bool { Self.offersPush(workspace, model) }

    var body: some View {
        VStack(spacing: 8) {
            VoiceConversationReturnSlot(workspace: workspace, chat: workspace.concierge.sessionId)
            if let hint = model.accessNotice {
                TopBanner(kind: .info, text: hint)
                    .onTapGesture { model.accessNotice = nil }
                    .task {
                        try? await Task.sleep(for: .seconds(5))
                        withAnimation { model.accessNotice = nil }
                    }
            }
            TranscriptBanners(store: store)
            if offersPush {
                PushPromptCard(
                    onTurnOn: { Task { await model.push.setEnabled(true) } },
                    onNotNow: { model.push.notNow() }
                )
                .padding(.horizontal, Metrics.pagePadding)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        // Below the header's status capsule, which hangs under the header row.
        .padding(.top, Self.shows(workspace: workspace, store: store, model: model) ? 10 + Self.statusOverhang(workspace, dynamicTypeSize) : 0)
        .readableColumn()
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: model.accessNotice)
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: offersPush)
    }
}

/// A row of a Concierge chat with its share circle and the space above it,
/// the same in the chat's list and in a reply chain's.
struct ConciergeListRow: View {
    let row: TranscriptRow
    let info: RowInfo
    let store: TranscriptStore
    let tasks: TaskChatsStore
    var top: CGFloat = 0
    var tinted = false
    var quotesInteractive = true
    var body: some View {
        ConciergeRow(row: row, info: info, store: store, tasks: tasks, tinted: tinted, quotesInteractive: quotesInteractive)
            .equatable()
            .environment(\.askRome, askRome)
            .shareSelectable(row, share: store.share, top: top)
    }

    /// A message that takes a Reply takes comments on its text too, but not
    /// inside a reply chain in focus (docs/domains/chats.md#comment).
    private var askRome: AskRomeTarget? {
        guard store.takesComments, store.threadFocus == nil, info.canReply, let id = row.ownMessageId else { return nil }
        return AskRomeTarget(messageId: id, store: store)
    }
}

/// One row of a Concierge chat, the main chat or a topic chat. It draws from
/// values (`row`, `info`) and acts through the store's `ChatActions`, and so
/// compares equal, and is not drawn again, while its message does not change.
struct ConciergeRow: View, Equatable {
    let row: TranscriptRow
    /// What the row draws from its message (`TranscriptStore.info(for:)`).
    let info: RowInfo
    let store: TranscriptStore
    let tasks: TaskChatsStore
    /// The row's message is the tinted one: its bubble or card draws the
    /// tint behind its own shape, never behind the whole row.
    var tinted = false
    var quotesInteractive = true

    nonisolated static func == (lhs: ConciergeRow, rhs: ConciergeRow) -> Bool {
        lhs.row == rhs.row && lhs.info == rhs.info && lhs.store === rhs.store && lhs.tasks === rhs.tasks && lhs.tinted == rhs.tinted && lhs.quotesInteractive == rhs.quotesInteractive
    }

    @Environment(\.openTaskChat) private var openTaskChat

    private func openChat(_ chatId: String, _ title: String) {
        openTaskChat?.run((chatId: chatId, title: title))
    }

    /// A quote opens this message's chain. Quotes inside the chain stay plain.
    private func quoteAction() -> (() -> Void)? {
        let actions = store.actions
        guard quotesInteractive, let from = row.ownMessageId else { return nil }
        return info.quote.map { quote in { [rowID = row.id] in actions.quote(original: quote.messageId, from: from, row: rowID) } }
    }

    /// The message's time, and Reply where the message takes one
    /// (`RowInfo.canReply`): the reply bar.
    private var menu: BubbleMenu {
        let actions = store.actions
        let onReply: (() -> Void)? = info.canReply
            ? row.messageId.map { [rowId = row.id] id in { actions.reply(to: id, row: rowId) } }
            : nil
        // Share opens share mode on the message's turn; a pending send has none.
        let onShare: (() -> Void)? = !info.canShare ? nil : { [rowId = row.id] in actions.share(fromRow: rowId) }
        return BubbleMenu(date: info.date, onReply: onReply, onShare: onShare)
    }

    /// The Agent's reply also takes Report.
    private func replyMenu(_ text: String) -> BubbleMenu {
        var menu = self.menu
        let actions = store.actions
        if let id = row.messageId { menu.onReport = { actions.report(messageId: id, text: text) } }
        return menu
    }

    var body: some View {
        content.environment(\.rowTinted, tinted)
    }

    @ViewBuilder
    private var content: some View {
        let actions = store.actions
        let _ = PerfProbe.count("rowBody")
        switch row {
        case .separator(_, let date):
            TimeSeparator(date: date)
        case .userText(_, let text, let images, _) where info.saidOnPlatform:
            // Someone said it on the chat's platform: on the people's side,
            // their name over the first of their messages.
            VStack(alignment: .trailing, spacing: 4) {
                if info.namesSender, let name = info.senderName, !name.isEmpty {
                    Text(verbatim: name)
                        .romeFont(12)
                        .foregroundStyle(Palette.sub)
                        .lineLimit(1)
                        .padding(.horizontal, 4)
                }
                UserBubble(text: text, images: images, pending: nil, menu: menu,
                           quote: info.quote, onQuote: quoteAction(), comments: info.comments)
            }
        case .userText(let id, let text, let images, let pending):
            UserBubble(text: text, images: images, pending: pending, onRetry: { actions.retry(id) }, onDelete: info.isPending ? { actions.remove(id) } : nil, menu: menu,
                       mark: info.mark,
                       quote: info.quote, onQuote: quoteAction(), comments: info.comments)
        case .agentText(_, let text, _, let forwardedFrom, let position):
            AgentBubble(text: text, forwardedFrom: forwardedFrom, position: position, onOpenChat: { openChat($0, $1) }, menu: replyMenu(text),
                        quote: info.quote, onQuote: quoteAction())
        case .sourceLabel(_, let text):
            SourceLabelLine(text: text, inset: info.underProviderFailure ? CardScale.paddingH : 6)
        case .taskCard(_, let chatId, _, _, _) where tasks.isGone(chat: chatId):
            // Archived or deleted from this app.
            EmptyView()
        case .taskCard(_, let chatId, let title, let latest, let ask):
            let name = tasks.title(forChat: chatId, fallback: title)
            VStack(alignment: .leading, spacing: 8) {
                TaskCard(title: name, state: tasks.cardState(forChat: chatId)) {
                    openChat(chatId, name)
                }
                // The newest card from before `show`, while it waits on the
                // guardian and its chat is not running, shows what it asks,
                // answered right here.
                if latest, let ask, ask.waits, !tasks.isRunning(chat: chatId) {
                    TaskAskView(chatId: chatId, card: ask, latest: true, store: store) { openChat(chatId, name) }
                }
            }
        case .taskAsk(_, let chatId, _, _, _) where tasks.isGone(chat: chatId):
            EmptyView()
        case .taskAsk(_, let chatId, let title, let card, let latest):
            TaskAskView(chatId: chatId, card: card, latest: latest, store: store) {
                openChat(chatId, tasks.title(forChat: chatId, fallback: title))
            }
        case .typing:
            TypingDots().frame(maxWidth: .infinity, alignment: .leading)
        case .approval, .question, .webOnly, .aiTools, .providerFailure, .routineDraft, .tools, .connect, .widgetUI:
            InteractionRow(row: row, store: store)
        case .providerOutage(_, let part):
            ProviderOutageNotice(part: part)
        case .error(_, let error):
            ErrorLine(error: error)
        case .notice(_, let text):
            NoticeLine(text: text)
        case .statusLine(_, let text):
            NoticeLine(text: text)
        case .unreadDivider:
            UnreadDivider()
        }
    }
}

/// The floating header: the drawer button, the Agent's identity, and one
/// glass capsule holding the phone and "…" (`ChatHeaderButtons`).
struct ChatHeader: View {
    /// The Concierge's name, in the main chat and in topic chats alike.
    let name: String
    /// The chat's own title, atop the "…" menu: a topic chat's name.
    var menuTitle: String? = nil
    /// What the Concierge is doing here; nil shows the name alone.
    var activity: ConciergeActivity? = nil
    /// The chat is the one on screen: its status changes are read out.
    var announces = false
    let onMenu: () -> Void
    /// The Agent page: on a tab from the "…" menu, or as it was last from the
    /// mascot (nil).
    let onAgent: (AgentTab?) -> Void
    /// The avatar the Agent page zooms out of.
    var zoomSource: String? = nil
    var onCloseThread: (() -> Void)? = nil
    /// The chat's options in the "…" menu: Settings in the main Chat and a
    /// topic chat, the rest in a topic chat only.
    /// Settings: the chat's working folders and instructions, and a topic chat's name.
    var onSettings: (() -> Void)? = nil
    /// Whether the topic chat is pinned, for Pin or Unpin.
    var pinned = false
    /// Pin (true) or unpin (false) a topic chat.
    var onPin: ((Bool) -> Void)? = nil
    var onRename: (() -> Void)? = nil
    /// A new name is being saved: Rename is off until it is.
    var savingName = false
    var onArchive: (() -> Void)? = nil
    /// An archived topic chat's Unarchive, in place of Archive.
    var onUnarchive: (() -> Void)? = nil
    var onDelete: (() -> Void)? = nil
    /// Starts a voice conversation in the chat; nil where none is offered.
    var onCall: (() -> Void)? = nil
    /// The voice conversation while it talks in this chat. Open, its card
    /// takes the avatar's and the name's place; folded, the
    /// avatar opens it again, the time takes the name's place, and End the
    /// phone's.
    var call: VoiceConversationController? = nil
    /// A topic chat before its first message: the right holds the phone alone,
    /// since it has no tasks, outputs, settings or anything to share until the chat
    /// exists.
    var blank = false
    /// An app chat's app icon, cut round inside the avatar in place of the
    /// mascot; `name` is then the app's. Made at the size asked for: the
    /// avatar's, or the call card's.
    var tile: ((CGFloat) -> AnyView)? = nil
    /// An app chat's app, opened by a tap on the avatar, in place of the
    /// Agent page, which "…" still opens. Nil in any other chat, and
    /// for an app with no page to open: the tap opens the Agent page.
    var onOpenApp: (() -> Void)? = nil

    /// When End was last tapped here: see `VoiceConversationOffer.takesTap`.
    @State private var hungUpAt: Date?
    /// When the card last folded or opened again here: the avatar and the
    /// card's figure take each other's place.
    @State private var foldChangedAt: Date?
    @Environment(\.chatShare) private var share
    @Environment(\.offScreen) private var offScreen
    @Environment(\.pageBackground) private var page
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// The call while its card is open: see `VoiceConversationCard.shows`.
    private var openCall: VoiceConversationController? {
        guard let call, !call.folded, !(share?.isSelecting ?? false) else { return nil }
        return call
    }
    private var foldedCall: VoiceConversationController? {
        guard let call, call.folded else { return nil }
        return call
    }

    /// A tap on the avatar.
    private func openAvatar() {
        if let foldedCall {
            setFolded(foldedCall, false)
        } else if let onOpenApp {
            onOpenApp()
        } else {
            onAgent(nil)
        }
    }

    /// Folds the card or opens it again, once for a double tap.
    private func setFolded(_ call: VoiceConversationController, _ folded: Bool) {
        guard VoiceConversationOffer.takesTap(at: .now, after: foldChangedAt) else { return }
        call.setFolded(folded)
    }

    /// The phone, or End in its place while the call is folded.
    private var phone: HeaderPhone? {
        if let foldedCall {
            return HeaderPhone(hangsUp: true) {
                hungUpAt = .now
                foldedCall.end()
            }
        }
        return onCall.map { start in
            HeaderPhone(hangsUp: false) {
                if VoiceConversationOffer.takesTap(at: .now, after: hungUpAt) { start() }
            }
        }
    }

    /// How wide the right is. The left takes as much, so the identity stays in
    /// the middle.
    private var sideWidth: CGFloat {
        ChatHeaderButtons.width(phone: phone != nil && onCloseThread == nil && !blank)
    }

    var body: some View {
        ZStack(alignment: .top) {
            row
            if let openCall {
                VoiceConversationCard(call: openCall, name: name, tile: tile?(VoiceConversationCard.tileSize), onFold: { setFolded(openCall, true) })
                    // On the avatar's top edge.
                    .padding(.top, 4)
                    .transition(cardTransition)
                    // Over the avatar as it shrinks back too.
                    .zIndex(1)
            }
        }
        .frame(maxWidth: .infinity)
        // Rows slip under the bar and are gone by its middle: over it, beside
        // the figure, they would show in strips.
        .background(alignment: .top) {
            if openCall != nil {
                VStack(spacing: 0) {
                    page
                    LinearGradient(colors: [page, page.opacity(0)], startPoint: .top, endPoint: .bottom)
                        .frame(height: VoiceConversationCard.barHeight(for: dynamicTypeSize) / 2)
                    Color.clear.frame(height: VoiceConversationCard.gap)
                }
                .ignoresSafeArea(edges: .top)
                .accessibilityHidden(true)
                .transition(.opacity)
            }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.15) : .smooth(duration: 0.42, extraBounce: 0), value: openCall != nil)
        .onChange(of: foldedCall != nil) { foldChangedAt = .now }
    }

    /// The card grows out of the avatar and folds back into it.
    private var cardTransition: AnyTransition {
        reduceMotion ? .opacity : .modifier(active: CallCardGrowth(growth: 0), identity: CallCardGrowth(growth: 1))
    }

    private var row: some View {
        // The row is as tall as the identity with its name alone, so the
        // buttons never move. A status line grows the pill down, past the
        // row, over the transcript, never pushing it.
        // No spacing: on a narrow phone the name needs the room.
        HStack(alignment: .center, spacing: 0) {
            DrawerButton(action: onMenu)
                .frame(width: sideWidth, alignment: .leading)
            ChatIdentity.Slot {
                ChatIdentity(name: name, activity: activity, announces: announces, zoomSource: zoomSource, onTap: openAvatar, tile: tile?(ChatIdentity.tileSize), call: foldedCall)
                    // The open card shows both.
                    .opacity(openCall == nil ? 1 : 0)
                    .allowsHitTesting(openCall == nil)
                    .accessibilityHidden(openCall != nil)
                    // Nothing moves behind the card.
                    .environment(\.offScreen, offScreen || openCall != nil)
            }
            if let onCloseThread {
                GlassCircleButton(accessibilityLabel: "Close reply chain", action: onCloseThread) {
                    Image(systemName: "xmark").romeFont(15, .semibold)
                }
                .accessibilityIdentifier("close-reply-chain")
                .frame(width: sideWidth, alignment: .trailing)
            } else if blank {
                if let phone {
                    GlassCircleButton(accessibilityLabel: phone.label, action: phone.action) { phone.icon }
                    .accessibilityIdentifier(phone.identifier)
                    .frame(width: sideWidth, alignment: .trailing)
                } else {
                    Color.clear.frame(width: sideWidth, height: 44)
                }
            } else {
            ChatHeaderButtons(title: menuTitle ?? "", phone: phone, onAgent: onAgent, onSettings: onSettings, pinned: pinned, onPin: onPin, onRename: onRename, savingName: savingName, onArchive: onArchive, onUnarchive: onUnarchive, onDelete: onDelete)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, 4)
    }
}

/// What the header's phone does now: starts a voice conversation, or ends the
/// one folded into the avatar.
@MainActor
struct HeaderPhone {
    let hangsUp: Bool
    let action: () -> Void

    var label: LocalizedStringKey { hangsUp ? "End the voice conversation" : "Voice conversation" }
    var identifier: String { hangsUp ? "voice-conversation-end" : "voice-conversation" }

    @ViewBuilder var icon: some View {
        if hangsUp { VoiceConversationHangUp() } else { VoiceConversationPhone() }
    }
}

/// A Concierge chat's identity at the top: a round avatar with the mascot,
/// a small name tag over its lower edge, and, while the Concierge does
/// something, the status in a capsule of its own below. A short name never
/// sits lost in a capsule stretched by a long status.
struct ChatIdentity: View {
    let name: String
    /// Nil or idle: the name alone, and the pill shrinks back.
    var activity: ConciergeActivity? = nil
    /// Read status changes out: only for the chat on screen.
    var announces = false

    /// The avatar the Agent page zooms out of.
    var zoomSource: String? = nil
    /// After the poke: the Agent page, or in an app chat its app.
    var onTap: (() -> Void)? = nil
    /// An app's icon, cut round inside the avatar in place of the mascot, as
    /// an app chat shows its app; the name tag stays under it.
    var tile: AnyView? = nil
    /// The voice conversation folded into the avatar: its time takes the
    /// name's place, and a tap opens its card.
    var call: VoiceConversationController? = nil

    @State private var pokes = 0
    @State private var haptic = UIImpactFeedbackGenerator(style: .soft)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.agentZoom) private var agentZoom

    /// What VoiceOver reads when the status changes: nothing for a chat
    /// that is not the one on screen.
    static func announcement(_ line: String?, announces: Bool) -> String? {
        announces ? line : nil
    }

    static let avatarSize: CGFloat = 50
    /// The mascot's height inside the avatar.
    static let mascotSize: CGFloat = 28
    /// An app's icon inside the avatar: about 78% of it, as on the web.
    static let tileSize: CGFloat = 39
    /// How far the name tag reaches up over the avatar's lower edge.
    static let overlap: CGFloat = 6
    /// The name tag's padding around its text.
    static let tagPadding = (horizontal: CGFloat(8), vertical: CGFloat(2.5))
    /// The widest the name runs before it is cut: about eight CJK characters.
    static func nameWidth(for size: DynamicTypeSize) -> CGFloat { ScaledFont.scaled(12, for: size) * 8.5 }
    /// The widest the status capsule grows, on an iPad too.
    static let statusWidth: CGFloat = 360
    /// The status capsule's height with its gap: what it adds below the
    /// header row, which banners under the header leave room for.
    static func statusHeight(for size: DynamicTypeSize) -> CGFloat {
        UIFont.systemFont(ofSize: ScaledFont.scaled(12, for: size), weight: .medium).lineHeight + 8 + 4
    }

    /// The identity's height with the name alone, at the current text size:
    /// what the header row is laid out for.
    static func restingHeight(for size: DynamicTypeSize) -> CGFloat {
        let name = UIFont.systemFont(ofSize: ScaledFont.scaled(12, for: size), weight: .medium).lineHeight
        return avatarSize - overlap + name + tagPadding.vertical * 2
    }

    /// Holds the identity at the top of a fixed-height slot: the slot is the
    /// resting height, and what grows below it overflows downward.
    struct Slot<Content: View>: View {
        @ViewBuilder var content: () -> Content
        @Environment(\.dynamicTypeSize) private var dynamicTypeSize

        var body: some View {
            Color.clear
                .frame(maxWidth: .infinity)
                .frame(height: ChatIdentity.restingHeight(for: dynamicTypeSize))
                .overlay(alignment: .top) { content() }
        }
    }

    /// What VoiceOver reads of a folded call, where no time shows.
    private var callWords: Text {
        guard let call, let words = VoiceConversationLine.words(call.connection, muted: call.muted, inCard: false) else { return Text(verbatim: "") }
        return Text(words)
    }

    private var status: String? { activity?.statusLine }
    private var busy: Bool { activity?.isBusy ?? false }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(spacing: 4) {
            VStack(spacing: -Self.overlap) {
                if let tile {
                    // The same disc as the mascot's, the app's icon cut round
                    // inside it with a ring of the disc around.
                    tile
                        .frame(width: Self.tileSize, height: Self.tileSize)
                        .clipShape(Circle())
                        .frame(width: Self.avatarSize, height: Self.avatarSize)
                        .background(Palette.elevated, in: Circle())
                        .overlay(Circle().strokeBorder(Palette.hair, lineWidth: 0.5))
                        .shadow(color: Palette.avatarShadow, radius: 4, x: 0, y: 1)
                        .agentZoomSource(zoomSource, in: agentZoom)
                        .contentShape(Circle())
                        .onTapGesture {
                            haptic.impactOccurred()
                            haptic.prepare()
                            onTap?()
                        }
                } else {
                    // A solid disc: two overlapping layers never share a color
                    // (DESIGN.md 1). Busy, the mascot bobs and glances; at rest it
                    // blinks; under Reduce Motion it stays still.
                    Mascot(alive: busy && call == nil && !reduceMotion, blinks: !reduceMotion, pokes: pokes)
                        .frame(height: Self.mascotSize)
                        .frame(width: Self.avatarSize, height: Self.avatarSize)
                        .background(Palette.elevated, in: Circle())
                        .overlay(Circle().strokeBorder(Palette.hair, lineWidth: 0.5))
                        .shadow(color: Palette.avatarShadow, radius: 4, x: 0, y: 1)
                        // The Agent page grows out of the avatar.
                        .agentZoomSource(zoomSource, in: agentZoom)
                        // The avatar: a soft tap, a reaction, then the Agent page.
                        .contentShape(Circle())
                        .onTapGesture {
                            haptic.impactOccurred()
                            haptic.prepare()
                            pokes += 1
                            onTap?()
                        }
                        .onAppear { haptic.prepare() }
                }
                // The name tag, over the avatar's lower edge; wider than the
                // avatar for a long name, cut at the end past about eight CJK
                // characters.
                CappedWidth(max: Self.nameWidth(for: dynamicTypeSize)) {
                    if let call {
                        VoiceConversationLine(call: call)
                            .romeFont(12, .medium, monospacedDigits: true)
                            .foregroundStyle(Palette.primaryText)
                            .lineLimit(1)
                            // Opens the card, as the avatar does. Never on the
                            // tag itself: it would take taps on the avatar with
                            // no call too.
                            .contentShape(Rectangle())
                            .onTapGesture { onTap?() }
                    } else {
                        Text(verbatim: name)
                            .romeFont(12, .medium)
                            .foregroundStyle(Palette.fg)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .padding(.horizontal, Self.tagPadding.horizontal)
                    .padding(.vertical, Self.tagPadding.vertical)
                    .modifier(HeaderCapsule())
                    .zIndex(1)
            }
            if let status {
                // The status in its own capsule: one muted line, cut at the end.
                StatusLine(text: status, shimmers: busy && !reduceMotion)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .modifier(HeaderCapsule())
                    .frame(maxWidth: Self.statusWidth)
            }
        }
        // A new status or name switches at once: no resize or fade. Only
        // those changes: the mascot's blink, bob and reactions keep theirs.
        .animation(nil, value: status)
        .animation(nil, value: name)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(call == nil ? Text(verbatim: status.map { "\(name), \($0)" } ?? name) : Text("Show the call"))
        .accessibilityValue(callWords)
        .accessibilityAddTraits(onTap == nil ? .isHeader : [.isHeader, .isButton])
        .accessibilityAction { onTap?() }
        .accessibilityIdentifier("chat-identity")
        .onChange(of: status) { _, line in
            // Read out politely, as the web's live region is.
            guard let line = Self.announcement(line, announces: announces) else { return }
            var announcement = AttributedString(line)
            announcement.accessibilitySpeechAnnouncementPriority = .low
            AccessibilityNotification.Announcement(announcement).post()
        }
    }
}

/// The surface of the header's name tag and status capsule: solid, like the
/// avatar, so rows scrolling under never show through the text (DESIGN.md 1).
private struct HeaderCapsule: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Palette.elevated, in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.hair, lineWidth: 0.5))
            .shadow(color: Palette.avatarShadow, radius: 4, x: 0, y: 1)
    }
}

/// The header's status line: small and muted in every state, with a
/// highlight sweeping left to right while the Concierge works.
struct StatusLine: View {
    let text: String
    let shimmers: Bool
    @Environment(\.offScreen) private var offScreen

    /// One sweep, then a pause before the next, so it reads as a deliberate pass.
    static let sweep: TimeInterval = 1.6
    static let pause: TimeInterval = 0.4
    /// The highlight band, as a share of the line's width.
    static let band: CGFloat = 0.35

    var body: some View {
        // Dimmed a little while it shimmers, so the sweep stands out against it.
        let line = Text(verbatim: text)
            .romeFont(12, .medium)
            .foregroundStyle(shimmers ? Palette.sub.opacity(0.7) : Palette.sub)
        if shimmers {
            line.overlay {
                TimelineView(.animation(paused: offScreen)) { context in
                    let _ = PerfProbe.count("shimmerTick")
                    let progress = Self.progress(at: context.date.timeIntervalSinceReferenceDate)
                    GeometryReader { geometry in
                        let band = geometry.size.width * Self.band
                        LinearGradient(
                            stops: [
                                .init(color: .clear, location: 0),
                                .init(color: Palette.fg.opacity(0.35), location: 0.25),
                                .init(color: Palette.fg.opacity(0.95), location: 0.5),
                                .init(color: Palette.fg.opacity(0.35), location: 0.75),
                                .init(color: .clear, location: 1),
                            ],
                            startPoint: .leading, endPoint: .trailing
                        )
                        .frame(width: band)
                        .offset(x: -band + (geometry.size.width + band) * progress)
                        .opacity(progress < 1 ? 1 : 0)
                    }
                    .mask(line)
                }
                .allowsHitTesting(false)
            }
        } else {
            line
        }
    }

    /// Where the band is, from 0 (off the left edge) to 1 (off the right
    /// edge): a pass of `sweep` seconds left to right, then `pause` seconds at 1.
    static func progress(at time: TimeInterval) -> Double {
        #if DEBUG
        if let fixed = ProcessInfo.processInfo.environment["ROME_SHIMMER_PROGRESS"].flatMap(Double.init) { return fixed }
        #endif
        let cycle = time.truncatingRemainder(dividingBy: sweep + pause)
        return min(cycle / sweep, 1)
    }
}

/// A menu title cut to one line at the end. A system menu wraps a long
/// title onto as many lines as it needs and ignores a line limit.
enum MenuTitle {
    /// The width a menu's section title gets: a system menu is about 250 pt
    /// wide on every phone and iPad and leaves about 190 pt for its title,
    /// so this keeps a margin for heavier text settings.
    static let width: CGFloat = 168

    static func oneLine(_ title: String, width: CGFloat = width, font: UIFont = .preferredFont(forTextStyle: .footnote, compatibleWith: UITraitCollection(legibilityWeight: .bold))) -> String {
        func fits(_ text: String) -> Bool {
            (text as NSString).size(withAttributes: [.font: font]).width <= width
        }
        guard !fits(title) else { return title }
        var characters = Array(title)
        while !characters.isEmpty {
            characters.removeLast()
            let cut = String(characters).trimmingCharacters(in: .whitespaces) + "…"
            if fits(cut) { return cut }
        }
        return "…"
    }
}

/// The right of a chat's header: one glass capsule holding the phone and
/// "…". The phone starts a voice conversation in the chat, and shows where one
/// can start (`VoiceConversationOffer`), and End takes its place while one is
/// folded; a blank topic chat has it alone (`ChatHeader.blank`). "…" holds the
/// Agent page's tabs (Tasks and Outputs), then what is done to the chat: a
/// topic chat's Settings, Pin or Unpin and Rename, then Share, then Archive
/// and Delete. An archived topic chat has Share, Unarchive and Delete. The
/// main Chat is only shared. Every link is listed in Settings, never here.
/// Each button keeps a 44 pt target; the targets overlap so the icons sit as
/// close as iOS's own paired toolbar buttons.
struct ChatHeaderButtons: View {
    /// 44 pt targets overlapping by 10: "…", after the phone where it shows.
    static func width(phone: Bool) -> CGFloat { phone ? 78 : 44 }
    /// A topic chat's title, atop the menu.
    let title: String
    /// nil shows no phone.
    var phone: HeaderPhone? = nil
    let onAgent: (AgentTab?) -> Void
    /// The chat's Settings: its working folders, and a topic chat's name.
    var onSettings: (() -> Void)? = nil
    var pinned = false
    var onPin: ((Bool) -> Void)? = nil
    var onRename: (() -> Void)? = nil
    var savingName = false
    var onArchive: (() -> Void)? = nil
    var onUnarchive: (() -> Void)? = nil
    var onDelete: (() -> Void)? = nil
    @Environment(\.chatShare) private var share

    var body: some View {
        HStack(spacing: -10) {
            if let phone {
                Button(action: phone.action) {
                    phone.icon
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressScaleStyle(scale: 0.9))
                .accessibilityLabel(phone.label)
                .accessibilityIdentifier(phone.identifier)
            }
            Menu {
                Section {
                    Button { onAgent(.tasks) } label: { Label("Tasks", systemImage: "checklist") }
                    Button { onAgent(.outputs) } label: { Label("Outputs", systemImage: "doc.on.doc") }
                } header: {
                    // A system menu wraps its title whatever the line limit: it is cut here.
                    if !title.isEmpty { Text(verbatim: MenuTitle.oneLine(title)) }
                }
                Section {
                    if let onSettings {
                        Button(action: onSettings) { Label("Settings", systemImage: "gearshape") }
                    }
                    if let onPin {
                        TopicPinButton(pinned: pinned) { onPin(!pinned) }
                    }
                    if let onRename {
                        TopicRenameButton(action: onRename).disabled(savingName)
                    }
                    if let share {
                        // Share mode with nothing picked yet, as the web's Share chat.
                        Button { share.begin(turn: nil) } label: { Label("Share", systemImage: "square.and.arrow.up") }
                    }
                    if let onArchive {
                        // Not red: an archived chat can come back.
                        Button(action: onArchive) { Label("Archive", systemImage: "archivebox") }
                    }
                    if let onUnarchive {
                        Button(action: onUnarchive) { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                    }
                    if let onDelete {
                        Button(role: .destructive, action: onDelete) { Label("Delete", systemImage: "trash") }
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .romeFont(17, .semibold)
                    .foregroundStyle(Palette.fg)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("More")
        }
        .glassSurface(Capsule(), interactive: true)
        .frame(width: Self.width(phone: phone != nil), alignment: .trailing)
    }
}

/// A drawer page's header (Search): the drawer button at the left
/// and a plain title in the middle, as a topic chat has it.
struct DrawerPageHeader: View {
    let title: Text
    let onMenu: () -> Void

    var body: some View {
        HStack {
            DrawerButton(action: onMenu)
            PlainHeaderTitle(title: title)
            // Balances the button, so the title sits in the middle.
            Color.clear.frame(width: 44, height: 44)
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .frame(height: 52)
        .headerFade()
    }
}

/// The fade a plain title needs; the main Chat's pill reads on its own.
/// A header title without a pill: one line of small semibold text, cut at
/// the end, centered between the side buttons.
struct PlainHeaderTitle: View {
    let title: Text
    /// 15 on a first-level page's header, `secondarySize` on a second-level page's.
    var size: CGFloat = 15

    /// A second-level page's title (DESIGN.md rule 12).
    static let secondarySize: CGFloat = 17

    var body: some View {
        title
            .romeFont(size, .semibold)
            .foregroundStyle(Palette.fg)
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The drawer button at the left of a first-level page's header. While the
/// drawer's list is off screen, a dot in Rome's orange says a reply waits in
/// one of its chats other than the one on screen; the drawer holds the
/// counts.
struct DrawerButton: View {
    let action: () -> Void
    @Environment(AppModel.self) private var model

    private var dot: Bool {
        guard let topics = model.workspace?.topics, !topics.shown else { return false }
        return topics.hasUnread(besides: model.visibleChat)
    }

    var body: some View {
        let dot = dot
        GlassCircleButton(accessibilityLabel: "Open navigation", action: action) {
            MenuGlyph()
                .overlay(alignment: .topTrailing) {
                    if dot {
                        Circle().fill(Palette.primary).frame(width: 7, height: 7).offset(x: 3, y: -3)
                    }
                }
        }
        .accessibilityValue(dot ? Text("Unread messages in other chats") : Text(verbatim: ""))
    }
}

/// Three lines, the last one shorter.
struct MenuGlyph: View {
    var body: some View {
        Canvas { context, size in
            var path = Path()
            let scale = size.width / 20
            for (y, length) in [(6.0, 13.0), (10.0, 13.0), (14.0, 9.0)] {
                path.move(to: CGPoint(x: 3.5 * scale, y: y * scale))
                path.addLine(to: CGPoint(x: (3.5 + length) * scale, y: y * scale))
            }
            context.stroke(path, with: .color(Palette.fg), style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
        }
        .frame(width: 20, height: 20)
    }
}

/// Three ticked rows.
struct ChecklistGlyph: View {
    var color: Color = Palette.fg

    var body: some View {
        Canvas { context, size in
            let s = size.width / 20
            var path = Path()
            for y in [5.2, 10.2, 15.2] {
                path.move(to: CGPoint(x: 3 * s, y: y * s))
                path.addLine(to: CGPoint(x: 4.4 * s, y: (y + 1.4) * s))
                path.addLine(to: CGPoint(x: 7 * s, y: (y - 1.2) * s))
                path.move(to: CGPoint(x: 9.8 * s, y: (y + 0.3) * s))
                path.addLine(to: CGPoint(x: 16.8 * s, y: (y + 0.3) * s))
            }
            context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
        }
        .frame(width: 20, height: 20)
    }
}

/// A title, a line, and one button, centered: empty and error states.
struct CenteredMessage: View {
    let title: LocalizedStringKey
    let detail: LocalizedStringKey
    /// No button when nil: there is nothing this person can do here.
    var actionTitle: LocalizedStringKey? = nil
    var action: () -> Void = {}

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            VStack(spacing: 8) {
                Text(title).romeFont(20, .semibold)
                Text(detail).romeFont(15).foregroundStyle(Palette.sub)
            }
            .multilineTextAlignment(.center)
            if let actionTitle {
                PrimaryButton(title: actionTitle, action: action)
                    .frame(maxWidth: 240)
            }
            Spacer()
            Spacer()
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity)
    }
}
