import SwiftUI

/// The card Rome writes into a chat whose turn could not run on its
/// provider: what stopped, and the ways forward the server offers. A press
/// shows "Continuing…" with the buttons off until the server settles the
/// card, which then reads as one line (docs/domains/agents.md#provider-failure).
struct ProviderFailureCardView: View {
    let part: ProviderFailurePart
    let messageId: String
    let store: TranscriptStore
    @Environment(AppModel.self) private var model
    @RowOpen("details") private var showsDetail
    /// Read again when a quota's reset passes, so Continue comes then.
    @State private var now = Date.now

    private var pending: Bool { store.failurePending.contains(messageId) }

    var body: some View {
        let kind = part.kind
        let actions = ProviderFailureAction.of(part, now: now, canLogIn: model.workspace?.canManageAITools == true)
        let detail = part.detail.flatMap { $0.isEmpty ? nil : $0 }
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: Self.symbol(kind))
                    .romeFont(CardScale.iconGlyph, .medium)
                    .foregroundStyle(kind == .model ? Palette.sub : Palette.warningText)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: ProviderFailureCopy.reason(part, now: now))
                        .romeFont(CardScale.title, .semibold)
                        .foregroundStyle(Palette.fg)
                    if kind == .wait {
                        Text(verbatim: ProviderFailureCopy.status(part, now: now))
                            .romeFont(CardScale.caption)
                            .foregroundStyle(Palette.sub)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    if detail != nil { CardDetailsButton(expanded: $showsDetail) }
                    Spacer(minLength: 0)
                    controls(actions)
                }
                VStack(alignment: .trailing, spacing: 8) {
                    controls(actions)
                    if detail != nil { CardDetailsButton(expanded: $showsDetail) }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            if let failed = store.failureErrors[messageId], !pending {
                Text(failed.switchBody == nil ? "Could not continue" : "Could not switch")
                    .romeFont(CardScale.caption, .medium)
                    .foregroundStyle(Palette.destructive)
            }
            if showsDetail, let detail {
                Text(verbatim: detail)
                    .romeFont(12, design: .monospaced)
                    .foregroundStyle(Palette.sub)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(Palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        // A quota's Continue comes once its reset passes: one wait, no timer.
        .task(id: part.until) {
            guard let until = RomeDate.parse(part.until), until > .now else { return }
            try? await Task.sleep(for: .seconds(until.timeIntervalSinceNow + 1))
            if !Task.isCancelled { now = .now }
        }
        .fillsBubbleWidth()
        .cardPadding()
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
        .hairline(radius: Metrics.cardRadius)
        .animation(.easeOut(duration: 0.2), value: pending)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("provider-failure-\(kind.rawValue)")
    }

    static func symbol(_ kind: ProviderFailurePart.Kind) -> String {
        switch kind {
        case .wait: return "pause.circle"
        case .account: return "exclamationmark.triangle"
        case .model: return "info.circle"
        }
    }

    @ViewBuilder
    private func controls(_ actions: [ProviderFailureAction]) -> some View {
        if pending {
            HStack(spacing: 8) {
                Spinner(size: 14, color: Palette.sub)
                Text("Continuing…").romeFont(CardScale.caption).foregroundStyle(Palette.sub)
            }
            .frame(minHeight: CardScale.actionHeight)
        } else {
            ForEach(Array(actions.enumerated()), id: \.element) { index, action in
                let primary = index == 0 && action != .retry
                Button {
                    if action == .logIn, part.provider.account == nil {
                        model.openAIModel()
                    } else {
                        store.press(action, part: part, messageId: messageId)
                    }
                } label: {
                    Text(verbatim: action.title(in: part))
                        .romeFont(CardScale.actionFont, primary ? .semibold : .medium)
                        .foregroundStyle(primary ? Palette.onPrimary : action == .retry ? Palette.primaryText : Palette.fg)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .frame(minHeight: CardScale.actionHeight)
                        .background(primary ? Palette.primary : Palette.fill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                }
                .buttonStyle(PressScaleStyle())
            }
        }
    }
}

struct CardDetailsButton: View {
    @Binding var expanded: Bool

    var body: some View {
        Button {
            withAnimation(.easeOut(duration: 0.2)) { expanded.toggle() }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "chevron.right")
                    .romeFont(10, .semibold)
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                Text("Details").romeFont(CardScale.caption)
            }
            .foregroundStyle(Palette.sub)
            .frame(minHeight: CardScale.actionHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? Text("Expanded") : Text("Collapsed"))
    }
}

/// The main Chat's notice for unattended chats one provider failure stopped:
/// what stopped and the task links. It informs only; each task's own card acts.
struct ProviderOutageNotice: View {
    let part: ProviderOutagePart

    var body: some View {
        VStack(spacing: 4) {
            NoticeLine(text: ProviderFailureCopy.outage(part))
            NoticeLine(text: ProviderFailureCopy.waiting(part.chatIds.count))
            if !part.chatIds.isEmpty {
                // The links read their tasks' names, as task links in a reply do.
                MarkdownText(source: Self.links(part.chatIds), fontSize: 13, lineSpacing: 3, color: Palette.sub)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 24)
            }
        }
        .frame(maxWidth: .infinity)
    }

    /// One task link per stopped chat, as Markdown task links.
    static func links(_ chatIds: [String]) -> String {
        chatIds.compactMap { id in TaskLink.url(chatId: id).map { "[\(String(localized: "Task"))](\($0.absoluteString))" } }.joined(separator: "  ")
    }
}

/// What a chat's provider failure cards ask its screen to show: the confirm
/// of a move to another provider, and an account's login sheet. The pinned
/// hint's Back to default confirm too, since a transcript row presents nothing.
struct ProviderFailurePrompts: ViewModifier {
    /// Nil for a blank topic chat, which has no store yet and no cards:
    /// the modifier stays, so the screen keeps its identity when one comes.
    let store: TranscriptStore?
    let workspace: Workspace

    func body(content: Content) -> some View {
        content
            .alert(
                Text(verbatim: confirmTitle),
                isPresented: Binding(get: { confirming != nil }, set: { if !$0 { store?.failurePrompt = nil } }),
                presenting: confirming
            ) { prompt in
                // A move to an account asks whether it becomes the default too;
                // Rome credits always do.
                if case .switchTo(let provider) = prompt.action {
                    Button("Switch this chat") { confirm(prompt.action, prompt.messageId) }
                    Button(ProviderFailureAction.switchAndMakeDefault(provider).title) { confirm(.switchAndMakeDefault(provider), prompt.messageId) }
                } else {
                    Button("Switch") { confirm(prompt.action, prompt.messageId) }
                }
                Button("Cancel", role: .cancel) { store?.failurePrompt = nil }
            } message: { prompt in
                Text(verbatim: Self.body(prompt.action))
            }
            .sheet(item: Binding(get: { loggingIn }, set: { if $0 == nil { store?.failurePrompt = nil } })) { account in
                AILoginSheet(account: account, backend: workspace.backend) { read in
                    workspace.aiModel.update(read)
                }
            }
            // The pinned hint's Back to default: where the chat goes, asked first.
            .alert(
                "Back to the default?",
                isPresented: Binding(get: { store?.confirmsFollowDefault == true }, set: { store?.confirmsFollowDefault = $0 })
            ) {
                Button("Back to default") {
                    store?.confirmsFollowDefault = false
                    Task { await store?.followDefault() }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(verbatim: PinnedHint.confirmBody(store?.chatSession, default: workspace.aiModel.defaultProvider))
            }
            // The default the confirm names, read as it opens.
            .task(id: store?.confirmsFollowDefault == true) {
                if store?.confirmsFollowDefault == true { await workspace.aiModel.refresh() }
            }
    }

    private func confirm(_ action: ProviderFailureAction, _ messageId: String) {
        store?.failurePrompt = nil
        Task { await store?.send(action, messageId: messageId) }
    }

    private var confirming: (messageId: String, action: ProviderFailureAction)? {
        if case .confirm(let messageId, let action)? = store?.failurePrompt { return (messageId, action) }
        return nil
    }

    private var loggingIn: AIAccount? {
        if workspace.canManageAITools, case .logIn(let account)? = store?.failurePrompt { return account }
        return nil
    }

    private var confirmTitle: String {
        switch confirming?.action {
        case .useCredits?: return String(localized: "Switch to \(DefaultModelProvider.romeCredits.name)?")
        case .switchTo(let provider)?: return String(localized: "Switch to \(provider.name)?")
        default: return ""
        }
    }

    static func body(_ action: ProviderFailureAction) -> String {
        switch action {
        case .useCredits: return String(localized: "Every chat runs on Rome credits, and the stopped turn picks up again.")
        // "Switch all chats and make default" moves the other chats too, but not an owner's pick.
        case .switchTo(let provider):
            return String(localized: "This chat continues on \(provider.name), and the stopped turn picks up again.")
                + "\n\n" + String(localized: "Your other chats move to \(provider.name) too.") + " " + AIDefaultDialog.ownerPicksKeep
        default: return ""
        }
    }
}

extension View {
    /// The confirms and login sheets a chat's failure cards open. A blank
    /// topic chat passes nil: it has no store yet, and no cards.
    func providerFailurePrompts(_ store: TranscriptStore?, workspace: Workspace) -> some View {
        modifier(ProviderFailurePrompts(store: store, workspace: workspace))
    }
}
