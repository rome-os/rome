import SwiftUI

/// Board 6: one task chat. Its brief sits on top, tool work folds into a pill,
/// and what needs the guardian (an approval, a question) stands out.
struct TaskChatScreen: View {
    let workspace: Workspace
    let chatId: String
    let initialTitle: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.visibleChat) private var visibleChat
    /// Kept on the workspace, so a failed send's bubble and Retry are still
    /// there when the guardian comes back, and the draft waits for it to load.
    private var store: TranscriptStore { workspace.taskStore(chatId) }
    @State private var draft = ""
    @State private var composerFocused = false
    @State private var attachments = ComposerAttachments()
    @State private var confirmDelete = false

    private var title: String { workspace.taskChats.title(forChat: chatId, fallback: initialTitle) }

    /// The header shows a spinner only while this chat runs a turn. The
    /// task's own state is left out: it is not reported accurately enough.
    private var spinning: Bool { store.running }

    var body: some View {
        VStack(spacing: 0) {
            if store.loaded {
                transcript(store)
            } else {
                Spacer()
                Spinner(size: 22, color: Palette.sub)
                Spacer()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .providerFailurePrompts(store, workspace: workspace)
        // The model and effort it runs at, for the "…" menu, read each time
        // it comes into view.
        .task(id: "\(chatId)|\(visibleChat == chatId)") { if visibleChat == chatId { await store.readChatSession() } }
        .floatingTopBar { header }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                VoiceConversationReturnSlot(workspace: workspace, chat: chatId)
                TranscriptBanners(store: store)
            }
            .padding(.top, 62)
        }
        .background(Palette.bg.ignoresSafeArea())
        .composerDraft(workspace.drafts, chat: chatId, text: $draft, attachments: attachments, transcript: store)
        .toolbar(.hidden, for: .navigationBar)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Composer(
                text: $draft,
                placeholder: String(localized: "Reply to this task"),
                suggestion: store.suggestion,
                stopVisible: store.running,
                stopping: store.stopping,
                focused: $composerFocused,
                attachments: attachments,
                voiceInput: workspace.voiceInput,
                voiceKey: chatId,
                voiceField: .taskChat,
                onScreen: visibleChat == chatId && !store.share.isSelecting,
                // None starts here; voice input waits while one talks elsewhere.
                call: workspace.voiceConversation,
                onSend: {
                    guard !attachments.isPreparing else { return }
                    if store.send(draft, images: attachments.images, fromComposer: true) {
                        draft = ""
                        _ = attachments.take()
                    }
                },
                onStop: { store.stopTurn() }
            )
            .shareModeComposer(store.share)
            .padding(.horizontal, Metrics.pagePadding)
            .readableColumn()
            .padding(.top, 6)
            .padding(.bottom, 8)
        }
        .onAppear {
            // Starting again after a return reloads and resubscribes; it is a no-op while running.
            store.start()
        }
        .onDisappear {
            store.markRead()
            store.stop()
        }
        // Keep the swipe-back gesture with a hidden navigation bar.
        .background(SwipeBackEnabler())
        .deleteChatAlert(isPresented: $confirmDelete) {
            Task { if await workspace.deleteTaskChat(chatId) { dismiss() } }
        }
    }

    private func archive() {
        Task { if await workspace.archiveTaskChat(chatId) { dismiss() } }
    }

    private var header: some View {
        HStack(spacing: 8) {
            GlassCircleButton(accessibilityLabel: "Back", action: { dismiss() }) {
                Image(systemName: "chevron.left").romeFont(17, .semibold)
            }
            HStack(spacing: 6) {
                Text(title)
                    .romeFont(15, .semibold)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityAddTraits(.isHeader)
                if spinning {
                    Spinner(size: 11, lineWidth: 2.2, color: Palette.sub, trackOpacity: 0.3)
                        .transition(.opacity)
                        .accessibilityLabel("Running")
                }
            }
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity)
            .animation(.easeInOut(duration: 0.25), value: spinning)
            Menu {
                Section {
                    Button(action: archive) { Label("Archive", systemImage: "archivebox") }
                    Button(role: .destructive) { confirmDelete = true } label: {
                        Label("Delete", systemImage: "trash")
                    }
                } header: {
                    // For reading only: the app changes neither.
                    if let runsAt = store.chatSession?.runsAt { Text(verbatim: runsAt) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .romeFont(17, .semibold)
                    .foregroundStyle(Palette.fg)
                    .frame(width: 44, height: 44)
                    .glassSurface(Circle(), interactive: true)
            }
            .accessibilityLabel("More")
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .frame(height: 52)
        .shareModeHeader(store.share)
        .headerFade()
    }

    @ViewBuilder
    private func transcript(_ store: TranscriptStore) -> some View {
        let briefID = store.brief?.id
        let agentName = workspace.agentDisplayName
        TranscriptList(
            store: store,
            composerFocused: composerFocused,
            alignTop: true,
            footer: footer(store)
        ) { row, previous in
            // A row that draws nothing takes no space either: a row view of
            // its own would still take the spacing above it.
            if TaskChatRow.draws(row, briefID: briefID) {
                TaskChatRow(row: row, info: store.info(for: row), briefID: briefID, agentName: agentName, store: store)
                    .equatable()
                    .shareSelectable(row, share: store.share, top: Self.spacing(row, after: previous, briefID: briefID), placement: isBrief(row, briefID) ? .corner : nil)
            }
        }
        .onTapGesture { composerFocused = false }
    }

    /// After the last row: "Running…" while a turn runs.
    private func footer(_ store: TranscriptStore) -> AnyView? {
        store.running && store.loaded ? AnyView(runningLine(store)) : nil
    }

    private func runningLine(_ store: TranscriptStore) -> some View {
        HStack(spacing: 8) {
            Spinner(size: 15, color: Palette.running)
            Text(store.stopping ? "Stopping…" : "Running…")
                .romeFont(15)
                .foregroundStyle(Palette.sub)
            Spacer()
        }
        .padding(.horizontal, 2)
        .padding(.top, 14)
        .accessibilityElement(children: .combine)
    }

    /// The brief opens the chat as a card, though it is the guardian's message.
    private func isBrief(_ row: TranscriptRow, _ briefID: String?) -> Bool {
        guard let briefID, case .userText(let id, _, _, _) = row else { return false }
        return id.hasPrefix(briefID + ":")
    }

    /// Task chats space every block by 12 pt, as on the board; bubbles in a run keep 3 pt.
    private static func spacing(_ row: TranscriptRow, after previous: TranscriptRow?, briefID: String?) -> CGFloat {
        guard let previous else { return 12 }
        if case .separator = row { return 20 }
        if case .separator(let id, _) = previous {
            // Directly under a hidden separator: the brief starts the page.
            return id == "sep-\(briefID ?? "")" ? 4 : 14
        }
        if case .agentText = row, case .agentText = previous { return 3 }
        return 12
    }
}

/// One row of a task chat. It draws from values (`row`, `info`, the brief's
/// id, the Concierge's name) and acts through the store's `ChatActions`, so
/// a row whose values did not change is not drawn again.
private struct TaskChatRow: View, Equatable {
    let row: TranscriptRow
    let info: RowInfo
    let briefID: String?
    let agentName: String
    let store: TranscriptStore

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.row == b.row && a.info == b.info && a.briefID == b.briefID && a.agentName == b.agentName && a.store === b.store
    }

    /// Whether a task chat draws the row at all: not the brief's time line,
    /// nor the rows only a Concierge chat shows.
    static func draws(_ row: TranscriptRow, briefID: String?) -> Bool {
        switch row {
        case .separator(let id, _): briefID.map { id != "sep-\($0)" } ?? true
        case .taskAsk, .sourceLabel, .unreadDivider, .providerOutage: false
        default: true
        }
    }

    var body: some View {
        let _ = PerfProbe.count("taskRowBody")
        let actions = store.actions
        switch row {
        case .separator(let id, let date):
            // The brief opens the chat; no time line above it.
            if let briefID, id == "sep-\(briefID)" {
                EmptyView()
            } else {
                TimeSeparator(date: date)
            }
        case .userText(let id, let text, let images, let pending):
            if let briefID, id.hasPrefix(briefID + ":") {
                BriefCard(text: text)
            } else if info.saidByAgent {
                // The Concierge relays the guardian's words: their side, its name.
                ConciergeBubble(name: info.senderName ?? agentName, text: text, menu: menu)
            } else {
                UserBubble(text: text, images: images, pending: pending, onRetry: { actions.retry(id) }, onDelete: info.isPending ? { actions.remove(id) } : nil, menu: menu)
            }
        case .agentText(_, let text, _, let forwardedFrom, let position):
            AgentBubble(text: text, forwardedFrom: forwardedFrom, position: position, menu: replyMenu(text))
        case .tools, .approval, .question, .webOnly, .aiTools, .providerFailure, .routineDraft, .connect, .widgetUI:
            InteractionRow(row: row, store: store)
        case .providerOutage:
            // Only the main Chat gets the notice.
            EmptyView()
        case .error(_, let error):
            ErrorLine(error: error)
        case .notice(_, let text):
            NoticeLine(text: text)
        case .statusLine(_, let text):
            NoticeLine(text: text)
        case .taskCard(_, _, let title, _, _):
            TaskCard(title: title) {}
        case .taskAsk, .sourceLabel:
            // Only a Concierge chat shows a task's question alone, or thread labels.
            EmptyView()
        case .typing:
            TypingDots().frame(maxWidth: .infinity, alignment: .leading)
        case .unreadDivider:
            // Only a Concierge chat draws its faint lines.
            EmptyView()
        }
    }

    /// A task chat's bubbles: the time, Copy and Share; no threads to reply in.
    private var menu: BubbleMenu {
        let actions = store.actions
        let onShare: (() -> Void)? = info.canShare ? { [rowId = row.id] in actions.share(fromRow: rowId) } : nil
        return BubbleMenu(date: info.date, onShare: onShare)
    }

    /// The Agent's reply also takes Report.
    private func replyMenu(_ text: String) -> BubbleMenu {
        var menu = self.menu
        let actions = store.actions
        if let id = row.messageId { menu.onReport = { actions.report(messageId: id, text: text) } }
        return menu
    }
}

/// Keeps the edge swipe-back working on screens that hide the navigation bar.
/// The gesture only begins when there is a screen to go back to, so a swipe on
/// the root screen never leaves the stack waiting on a pop that cannot happen.
struct SwipeBackEnabler: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UIViewController { Controller() }
    func updateUIViewController(_ controller: UIViewController, context: Context) {}

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let gesture = navigationController?.interactivePopGestureRecognizer else { return }
            gesture.isEnabled = true
            gesture.delegate = self
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            let begins = (navigationController?.viewControllers.count ?? 0) > 1
            // The back swipe starts: the keyboard goes with the page.
            if begins {
                Keyboard.dismiss()
                Scrolling.stopGlides()
            }
            return begins
        }
    }
}
