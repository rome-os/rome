import AuthenticationServices
import SwiftUI

/// A page's header, as the chats have it: one row with a plain title in
/// the middle, a glass button at the left (Back on a pushed page, the drawer
/// on a drawer page) and the close button at the right on a sheet's first
/// page. It floats over the scroll (`floatingTopBar`), which fades under it.
struct PageHeader: View {
    let title: LocalizedStringKey
    var onClose: (() -> Void)? = nil
    /// A drawer page shows the drawer button where a pushed page has Back.
    var onMenu: (() -> Void)? = nil
    /// Pages in a sheet keep their buttons clear of its round top corners.
    var inSheet = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        HStack {
            if let onMenu {
                DrawerButton(action: onMenu)
            } else if onClose == nil {
                GlassCircleButton(accessibilityLabel: "Back", action: { dismiss() }) {
                    Image(systemName: "chevron.left").romeFont(17, .semibold)
                }
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
            PlainHeaderTitle(title: Text(title), size: inSheet ? PlainHeaderTitle.secondarySize : 15)
            if let onClose {
                GlassCircleButton(accessibilityLabel: "Close", action: onClose) {
                    Image(systemName: "xmark").romeFont(16, .semibold)
                }
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
        }
        .padding(.horizontal, inSheet ? 16 : 12)
        .padding(.top, inSheet ? 12 : 4)
        .padding(.bottom, 4)
        .headerFade()
    }
}

private extension SharedColors.Theme {
    /// The accent as a dot, beside the theme's name in the menu. A menu draws
    /// its icons in its own color, except a picture that carries one.
    func dot(dark: Bool) -> Image {
        guard let accent = pair("primary"), let dot = UIImage(systemName: "circle.fill") else { return Image(systemName: "circle.fill") }
        return Image(uiImage: dot.withTintColor((dark ? accent.dark : accent.light).uiColor, renderingMode: .alwaysOriginal))
    }
}

/// The app's languages, each named in its own language, as iOS's picker shows them.
enum AppLanguage {
    /// `preferredLocalizations.first`: the language iOS resolved for the app.
    static func name(_ localization: String?) -> String {
        switch localization {
        case let code? where code.hasPrefix("zh"): return "简体中文"
        default: return "English"
        }
    }
}

/// An inset group: a white rounded card with hairline rows.
struct SettingsGroup<Content: View>: View {
    /// Text around a card (its header, a status line, a footer) starts where
    /// the card's row text does, as in iOS inset-grouped lists.
    static var textInset: CGFloat { 16 }

    var header: LocalizedStringKey? = nil
    /// The header in capitals, as Settings' own sections have it.
    var caps = false
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let header {
                // In line with the rows' text, like every section header.
                Text(header)
                    .romeFont(13, caps ? .semibold : .medium)
                    .textCase(caps ? .uppercase : nil)
                    .tracking(caps ? 0.4 : 0)
                    .foregroundStyle(Palette.sub)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                    .accessibilityAddTraits(.isHeader)
            }
            VStack(spacing: 0, content: content)
                .background(Palette.secondaryCard, in: RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
                .hairline(radius: Metrics.groupRadius)
        }
    }
}

/// A row with its icon, a label, and a trailing accessory. Its hairline
/// starts where the label does and runs to the card's edge.
struct SettingsRow<Trailing: View>: View {
    /// Where a row's label starts, from the card's edge.
    static var textLeading: CGFloat { 52 }

    let systemImage: String
    let title: LocalizedStringKey
    var last = false
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            SettingsIcon(systemImage: systemImage)
            Text(title).romeFont(17).foregroundStyle(Palette.fg)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .rowHairline(hidden: last)
        .contentShape(Rectangle())
    }
}

/// A Settings row's icon: a plain line glyph in a column every row keeps.
struct SettingsIcon: View {
    let systemImage: String

    var body: some View {
        Image(systemName: systemImage)
            .romeFont(17)
            .foregroundStyle(Palette.fg)
            .frame(width: 24)
            .accessibilityHidden(true)
    }
}

/// A row that opens the next page, pushed from the right.
struct SettingsChevron: View {
    var body: some View {
        Image(systemName: "chevron.right")
            .romeFont(13, .semibold)
            .foregroundStyle(Palette.sub)
    }
}

/// A row that leaves the app, as for the Settings app.
struct LeavesAppMark: View {
    var body: some View {
        Image(systemName: "arrow.up.right")
            .romeFont(13, .semibold)
            .foregroundStyle(Palette.sub)
    }
}

extension View {
    /// The hairline under a row of a card, from where its text starts to the
    /// card's edge. None under a card's last row.
    func rowHairline(hidden: Bool, leading: CGFloat = SettingsRow<EmptyView>.textLeading) -> some View {
        overlay(alignment: .bottom) {
            if !hidden { Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, leading) }
        }
    }
}

/// Rome Cloud's own pages that Settings opens: the app's terms are the service's.
enum LegalPage: Hashable {
    case privacy, terms

    var title: LocalizedStringKey {
        switch self {
        case .privacy: return "Privacy policy"
        case .terms: return "Terms of service"
        }
    }

    func url(origin: URL) -> URL {
        switch self {
        case .privacy: return CloudPages.privacy(origin: origin)
        case .terms: return CloudPages.terms(origin: origin)
        }
    }
}

/// Board 3: the account; Rome (AI Tools, Connections, Team); General
/// (Appearance, Theme, Language, Voice, Notifications); Data & privacy; About; then
/// sign out and account deletion. › opens the next page, pushed from the
/// right; ↗ leaves the app.
struct SettingsScreen: View {
    let workspace: Workspace
    let onInstances: () -> Void
    let onConnections: () -> Void
    var onAIModel: () -> Void = {}
    var onSharedLinks: () -> Void = {}
    var onAIData: () -> Void = {}
    var onTeam: () -> Void = {}
    var onVoice: () -> Void = {}
    var onFeedback: () -> Void = {}
    var onLegal: (LegalPage) -> Void = { _ in }
    let onClose: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var confirmSignOut = false
    @State private var notificationsOn = false

    var body: some View {
        // Voice: the microphone voice input records from, and how Rome
        // speaks in a voice conversation. That is one setting for the
        // whole Rome, so the guardian's alone.
        let speaks = VoicePage.speaks(workspace)
        let voiceShown = VoicePage.shown(workspace)
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                accountCard
                    .padding(.top, 8)
                SettingsGroup(header: "Rome", caps: true) {
                    if workspace.canManageAITools {
                        AIModelRow(summary: workspace.aiModel.summary, action: onAIModel)
                    }
                    ConnectionsRow(action: onConnections)
                    // Who else uses this Rome, and removing them.
                    TeamRow(last: true, action: onTeam)
                }
                SettingsGroup(header: "General", caps: true) {
                    SettingsRow(systemImage: "circle.lefthalf.filled", title: "Appearance") {
                        Menu {
                            Picker("Appearance", selection: Binding(get: { model.appearance.current }, set: { model.appearance.set($0) })) {
                                ForEach(Appearance.allCases) { option in
                                    Text(option.title).tag(option)
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text(model.appearance.current.title)
                                    .romeFont(17)
                                    .foregroundStyle(Palette.sub)
                                Image(systemName: "chevron.up.chevron.down")
                                    .romeFont(12, .semibold)
                                    .foregroundStyle(Palette.sub)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Appearance")
                        .accessibilityValue(Text(model.appearance.current.title))
                    }
                    SettingsRow(systemImage: "paintpalette", title: "Theme") {
                        Menu {
                            Picker("Theme", selection: Binding(
                                get: { model.appearance.theme.id },
                                set: { id in if let theme = SharedColors.themes.first(where: { $0.id == id }) { model.appearance.set(theme) } }
                            )) {
                                ForEach(SharedColors.themes) { theme in
                                    Label { Text(verbatim: theme.name) } icon: { theme.dot(dark: colorScheme == .dark) }.tag(theme.id)
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text(verbatim: model.appearance.theme.name)
                                    .romeFont(17)
                                    .foregroundStyle(Palette.sub)
                                Image(systemName: "chevron.up.chevron.down")
                                    .romeFont(12, .semibold)
                                    .foregroundStyle(Palette.sub)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Theme")
                        .accessibilityValue(Text(verbatim: model.appearance.theme.name))
                    }
                    // iOS keeps the app's language: its own picker, in the app's
                    // page in Settings, relaunches the app when it changes.
                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    } label: {
                        SettingsRow(systemImage: "globe", title: "Language", last: workspace.isVisitor && !voiceShown) {
                            HStack(spacing: 6) {
                                Text(verbatim: AppLanguage.name(Bundle.main.preferredLocalizations.first))
                                    .romeFont(17)
                                    .foregroundStyle(Palette.sub)
                                LeavesAppMark()
                            }
                        }
                    }
                    .buttonStyle(RowPressStyle())
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Language")
                    .accessibilityValue(Text(verbatim: AppLanguage.name(Bundle.main.preferredLocalizations.first)))
                    .accessibilityHint("Opens Settings")
                    .accessibilityAddTraits(.isButton)
                    if voiceShown {
                        Button(action: onVoice) {
                            SettingsRow(systemImage: "waveform", title: "Voice", last: workspace.isVisitor) {
                                HStack(spacing: 6) {
                                    if speaks, let summary = workspace.conversationVoice.summary {
                                        Text(verbatim: summary)
                                            .romeFont(17)
                                            .foregroundStyle(Palette.sub)
                                            .lineLimit(1)
                                    }
                                    SettingsChevron()
                                }
                            }
                        }
                        .buttonStyle(RowPressStyle())
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Voice")
                        .accessibilityValue(Text(verbatim: speaks ? workspace.conversationVoice.summary ?? "" : ""))
                        .accessibilityAddTraits(.isButton)
                        .accessibilityIdentifier("settings-voice")
                    }
                    // Pushes reach the guardian only: a visitor has no Notifications row.
                    if !workspace.isVisitor {
                        SettingsRow(systemImage: "bell", title: "Notifications", last: true) {
                            // A closure, not the method itself: Swift 6.3 crashes making the
                            // thunk from a main-actor method to the setter's plain type.
                            Toggle("Notifications", isOn: Binding(get: { notificationsOn }, set: { on in setNotifications(on) }))
                                .labelsHidden()
                                .tint(Palette.switchOn)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("settings-notifications")
                        if model.push.needsSystemSettings {
                            SystemSettingsNote {
                                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                            }
                            .transition(.opacity)
                        }
                    }
                }
                SettingsGroup(header: "Data & privacy", caps: true) {
                    // Every link of the signed-in person, from all their
                    // chats: no chat screen lists them.
                    pageRow(systemImage: "link", title: "Shared links", action: onSharedLinks)
                    // What goes to the AI companies, as the consent page said.
                    pageRow(systemImage: "checkmark.shield", title: "AI and your data", action: onAIData)
                    pageRow(systemImage: "lock", title: "Privacy policy", last: true) { onLegal(.privacy) }
                }
                // Version is always there, so the group never ends up empty.
                SettingsGroup(header: "About", caps: true) {
                    // Feedback goes out as the guardian's.
                    if !workspace.isVisitor {
                        pageRow(systemImage: "bubble.left", title: "Send feedback", action: onFeedback)
                    }
                    pageRow(systemImage: "doc.text", title: "Terms of service") { onLegal(.terms) }
                    SettingsRow(systemImage: "info.circle", title: "Version", last: true) {
                        Text(appVersion)
                            .romeFont(17, monospacedDigits: true)
                            .foregroundStyle(Palette.sub)
                    }
                }
                SettingsGroup {
                    Button { confirmSignOut = true } label: { destructiveLabel("Sign out") }
                        .buttonStyle(RowPressStyle())
                    Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.leading, SettingsRow<EmptyView>.textLeading)
                    Button { AccountDeletion.openPage(webAuthenticationSession, model: model) } label: { destructiveLabel("Delete account") }
                        .buttonStyle(RowPressStyle())
                        .accessibilityHint("Opens your Rome Cloud account page")
                }
                #if DEBUG
                // The snapshot runner reads the page's end too. A reader finds
                // only the ids inside it, so the end is marked in here.
                .background {
                    ScrollViewReader { proxy in
                        Color.clear
                            .id("end")
                            .onChange(of: model.debugHealthScroll) { _, id in
                                if let id { proxy.scrollTo(id, anchor: .bottom) }
                            }
                    }
                }
                #endif
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Settings", onClose: onClose, inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: workspace.canManageAITools) {
            if workspace.canManageAITools { await workspace.aiModel.refresh() }
        }
        .task { await workspace.voiceInput.refresh(now: true) }
        // The Voice row shows the voice and speed a voice conversation speaks with.
        .task(id: speaks) { if speaks { await workspace.conversationVoice.load() } }
        .task {
            await model.push.refresh()
            notificationsOn = model.push.isOn
        }
        // The guardian may change it in the Settings app and come back.
        .onChange(of: model.push.isOn) { _, on in notificationsOn = on }
        .animation(.easeOut(duration: 0.2), value: model.push.needsSystemSettings)
        // An alert, not an action sheet: on current iOS an action sheet opens
        // as a popover at the button and drops Cancel.
        .alert("Sign out?", isPresented: $confirmSignOut) {
            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    /// A row that pushes its page from the right.
    private func pageRow(systemImage: String, title: LocalizedStringKey, last: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            SettingsRow(systemImage: systemImage, title: title, last: last) { SettingsChevron() }
        }
        .buttonStyle(RowPressStyle())
    }

    private var accountCard: some View {
        Button(action: onInstances) {
            HStack(spacing: 14) {
                InitialAvatar(text: workspace.accountLabel, imageURL: workspace.avatarURL, instance: workspace.host, account: workspace.backend.account, size: 44)
                // Centered on the avatar as a pair, with room between the lines.
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        // An email keeps its start and its domain; the name is
                        // cut, never the badge.
                        Text(workspace.accountLabel)
                            .romeFont(16, .semibold)
                            .foregroundStyle(Palette.fg)
                            .lineLimit(1)
                            .truncationMode(workspace.accountLabel.contains("@") ? .middle : .tail)
                        if model.currentInstance?.isVisitor == true { VisitorBadge(fill: Palette.secondaryFill).fixedSize() }
                    }
                    HStack(spacing: 6) {
                        Circle().fill(Palette.success).frame(width: 7, height: 7)
                        // The version before the host: a long domain is cut, never the version.
                        // The instance's own answer; Rome Cloud's check only when it has none.
                        if let version = InstanceLine.version(workspace.release.answer?.version ?? model.update.runningVersion) {
                            Text(verbatim: "\(version) ·").fixedSize()
                        }
                        Text(verbatim: workspace.host).lineLimit(1).truncationMode(.middle)
                    }
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .romeFont(13, .semibold)
                    .foregroundStyle(Palette.sub)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .background(Palette.secondaryCard, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
            .softElevation(radius: Metrics.cardRadius)
            .contentShape(RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .accessibilityHint("Switches instances.")
    }

    private func destructiveLabel(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .romeFont(17, .medium)
            .foregroundStyle(Palette.destructive)
            .frame(maxWidth: .infinity, minHeight: 52)
            .contentShape(Rectangle())
    }

    /// The switch moves at once and settles on what the system and the
    /// preference allow, so it springs back when the system says no.
    private func setNotifications(_ on: Bool) {
        notificationsOn = on
        Task {
            await model.push.setEnabled(on)
            withAnimation { notificationsOn = model.push.isOn }
        }
    }

    private var appVersion: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"
        return "\(version) (\(build))"
    }
}

/// Under the Notifications row when the system has notifications off for
/// the app: only the Settings app can turn them back on, so it leaves the app (↗).
private struct SystemSettingsNote: View {
    let open: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Text("Turn on notifications in Settings")
                .romeFont(14)
                .foregroundStyle(Palette.sub)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(action: open) {
                HStack(spacing: 4) {
                    Text("Open Settings").romeFont(14, .semibold)
                    Image(systemName: "arrow.up.right").romeFont(11, .semibold)
                }
                .foregroundStyle(Palette.primaryText)
            }
            .buttonStyle(PressScaleStyle())
            .accessibilityLabel("Open Settings")
        }
        .padding(.leading, SettingsRow<EmptyView>.textLeading)
        .padding(.trailing, 16)
        .padding(.bottom, 12)
    }
}

/// Settings → Send feedback, a page pushed from the right. Once sent, it
/// says thank you and goes back.
struct FeedbackScreen: View {
    let backend: RomeBackend
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var sending = false
    @State private var sent = false
    @State private var failed = false
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if sent {
                VStack(spacing: 10) {
                    StatusGlyph(tone: .done, size: 36)
                    Text("Sent. Thank you.").romeFont(17, .semibold)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .transition(.opacity.combined(with: .scale(scale: 0.95)))
            } else {
                TextField("What works, and what does not?", text: $text, axis: .vertical)
                    .romeFont(16)
                    .lineLimit(5...10)
                    .focused($focused)
                    .padding(14)
                    .background(Palette.secondaryCard, in: RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
                    .hairline(radius: Metrics.groupRadius)
                if failed {
                    Text("Could not send. Please try again.")
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.destructive)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                }
                Spacer(minLength: 0)
                PrimaryButton(title: "Send", loading: sending, disabled: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    send()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .floatingTopBar { PageHeader(title: "Send feedback", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .onAppear { focused = true }
        .animation(.spring(response: 0.4, dampingFraction: 0.85), value: sent)
    }

    private func send() {
        sending = true
        failed = false
        Task {
            do {
                try await backend.sendFeedback(text.trimmingCharacters(in: .whitespacesAndNewlines))
                sent = true
                try? await Task.sleep(for: .seconds(1.2))
                dismiss()
            } catch {
                failed = true
            }
            sending = false
        }
    }
}

/// The second line of the Settings header: the release the instance runs,
/// once the update check has said, then its domain. No placeholder before.
enum InstanceLine {
    /// "v1.1.190", or nil before the check says.
    static func version(_ version: String?) -> String? {
        guard let version = version?.trimmingCharacters(in: .whitespaces), !version.isEmpty else { return nil }
        return version.hasPrefix("v") ? version : "v" + version
    }

    static func text(host: String, version: String?) -> String {
        guard let version = self.version(version) else { return host }
        return "\(version) · \(host)"
    }
}
