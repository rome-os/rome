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
                GlassCircleButton(accessibilityLabel: "Open navigation", action: onMenu) {
                    MenuGlyph()
                }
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
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let header {
                // In line with the rows' text, like every section header.
                Text(header)
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.sub)
                    .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            }
            VStack(spacing: 0, content: content)
                .background(Palette.secondaryCard, in: RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: Metrics.groupRadius, style: .continuous))
                .hairline(radius: Metrics.groupRadius)
        }
    }
}

/// A row with a 30 pt icon tile, a label, and a trailing accessory.
struct SettingsRow<Trailing: View>: View {
    let systemImage: String
    let title: LocalizedStringKey
    var last = false
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .romeFont(15)
                .foregroundStyle(Palette.fg)
                .frame(width: 30, height: 30)
                .background(Palette.secondaryFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            HStack {
                Text(title).romeFont(17).foregroundStyle(Palette.fg)
                Spacer(minLength: 8)
                trailing()
            }
            .frame(minHeight: 52)
            .overlay(alignment: .bottom) {
                if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 14)
        .contentShape(Rectangle())
    }
}

/// Board 3: account, AI Tools, Connections, Team, the app's
/// own settings and links, sign out and account deletion. Groups carry no titles.
struct SettingsScreen: View {
    let workspace: Workspace
    let onInstances: () -> Void
    let onConnections: () -> Void
    var onAIModel: () -> Void = {}
    var onSharedLinks: () -> Void = {}
    var onTeam: () -> Void = {}
    let onClose: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var confirmSignOut = false
    @State private var legalPage: InAppSafari.Page?
    @State private var showFeedback = false
    @State private var notificationsOn = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                accountCard
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                // The guardian's own model and accounts: not a visitor's to see.
                if !workspace.isVisitor {
                    SettingsGroup {
                        AIModelRow(summary: workspace.aiModel.summary, action: onAIModel)
                    }
                    .padding(.horizontal, 16)
                }
                SettingsGroup { ConnectionsRow(action: onConnections) }
                    .padding(.horizontal, 16)
                // Who else uses this Rome, and removing them.
                SettingsGroup { TeamRow(action: onTeam) }
                    .padding(.horizontal, 16)
                SettingsGroup {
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
                    // iOS keeps the app's language: its own picker, in the app's
                    // page in Settings, relaunches the app when it changes.
                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    } label: {
                        SettingsRow(systemImage: "globe", title: "Language", last: true) {
                            HStack(spacing: 6) {
                                Text(verbatim: AppLanguage.name(Bundle.main.preferredLocalizations.first))
                                    .romeFont(17)
                                    .foregroundStyle(Palette.sub)
                                Image(systemName: "arrow.up.right")
                                    .romeFont(13, .semibold)
                                    .foregroundStyle(Palette.sub)
                            }
                        }
                    }
                    .buttonStyle(RowPressStyle())
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Language")
                    .accessibilityValue(Text(verbatim: AppLanguage.name(Bundle.main.preferredLocalizations.first)))
                    .accessibilityHint("Opens Settings")
                    .accessibilityAddTraits(.isButton)
                }
                .padding(.horizontal, 16)
                // Pushes reach the guardian only: a visitor has no Notifications group.
                if !workspace.isVisitor {
                    SettingsGroup {
                        SettingsRow(systemImage: "bell", title: "Notifications", last: true) {
                            // A closure, not the method itself: Swift 6.3 crashes making the
                            // thunk from a main-actor method to the setter's plain type.
                            Toggle("Notifications", isOn: Binding(get: { notificationsOn }, set: { on in setNotifications(on) }))
                                .labelsHidden()
                                .tint(Palette.primary)
                        }
                        .accessibilityElement(children: .combine)
                        if model.push.needsSystemSettings {
                            SystemSettingsNote {
                                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                            }
                            .transition(.opacity)
                        }
                    }
                    .padding(.horizontal, 16)
                }
                // Voice: the microphone voice input records from, and how Rome
                // speaks in a voice conversation. That is one setting for the
                // whole Rome, so the guardian's alone.
                let speaks = !workspace.isVisitor && workspace.voiceInput.conversationAvailable
                if workspace.voiceInput.available || speaks {
                    VoiceSettingsGroup(backend: workspace.backend, speaks: speaks) {
                        if workspace.voiceInput.available {
                            // Only while Rome Cloud cannot serve voice input: why.
                            if let problem = workspace.voiceInput.info?.problemText {
                                SettingsRow(systemImage: "mic", title: "Voice input") {
                                    Text(verbatim: problem)
                                        .romeFont(15)
                                        .foregroundStyle(Palette.sub)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("Voice input")
                                .accessibilityValue(Text(verbatim: problem))
                                .accessibilityIdentifier("voice-input-place")
                            }
                            MicrophoneRow(last: !speaks)
                        }
                    }
                    .padding(.horizontal, 16)
                }
                // About: links, feedback and the version. Version
                // is always there, so the group never ends up empty.
                SettingsGroup {
                    // Every link of the signed-in person, from all their
                    // chats: no chat screen lists them.
                    Button(action: onSharedLinks) {
                        SettingsRow(systemImage: "link", title: "Shared links") {
                            Image(systemName: "chevron.right")
                                .romeFont(13, .semibold)
                                .foregroundStyle(Palette.sub)
                        }
                    }
                    .buttonStyle(RowPressStyle())
                    // Feedback goes out as the guardian's.
                    if !workspace.isVisitor {
                        Button { showFeedback = true } label: {
                            SettingsRow(systemImage: "bubble.left.and.text.bubble.right", title: "Send feedback") {
                                Image(systemName: "chevron.right")
                                    .romeFont(13, .semibold)
                                    .foregroundStyle(Palette.sub)
                            }
                        }
                        .buttonStyle(RowPressStyle())
                    }
                    // Rome Cloud's own pages: the app's terms are the service's.
                    Button { legalPage = InAppSafari.Page(url: CloudPages.privacy(origin: model.cloud.origin)) } label: {
                        SettingsRow(systemImage: "hand.raised", title: "Privacy policy") { webPageMark }
                    }
                    .buttonStyle(RowPressStyle())
                    Button { legalPage = InAppSafari.Page(url: CloudPages.terms(origin: model.cloud.origin)) } label: {
                        SettingsRow(systemImage: "doc.text", title: "Terms of service") { webPageMark }
                    }
                    .buttonStyle(RowPressStyle())
                    SettingsRow(systemImage: "info.circle", title: "Version", last: true) {
                        Text(appVersion)
                            .romeFont(17, monospacedDigits: true)
                            .foregroundStyle(Palette.sub)
                    }
                }
                .padding(.horizontal, 16)
                SettingsGroup {
                    Button { confirmSignOut = true } label: { destructiveLabel("Sign out") }
                        .buttonStyle(RowPressStyle())
                    Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.horizontal, 14)
                    Button(action: openAccountPage) { destructiveLabel("Delete account") }
                        .buttonStyle(RowPressStyle())
                        .accessibilityHint("Opens your Rome Cloud account page")
                }
                .padding(.horizontal, 16)
                .padding(.top, 2)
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
            .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Settings", onClose: onClose, inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task { if !workspace.isVisitor { await workspace.aiModel.refresh() } }
        .task { await workspace.voiceInput.refresh(now: true) }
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
        .sheet(item: $legalPage) { page in
            InAppSafari(url: page.url).ignoresSafeArea()
        }
        .sheet(isPresented: $showFeedback) {
            FeedbackSheet(backend: workspace.backend)
                .presentationDetents([.medium])
                .presentationBackground(Palette.sheet)
                .presentationCornerRadius(22)
        }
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
                        if let version = InstanceLine.version(model.update.runningVersion) {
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

    /// A page on the web, opened over Settings.
    private var webPageMark: some View {
        Image(systemName: "arrow.up.right")
            .romeFont(13, .semibold)
            .foregroundStyle(Palette.sub)
    }

    /// Rome Cloud's account page, where the account is deleted. It opens in
    /// the browser session the sign-in shares with Safari, so the guardian
    /// is already signed in there; the page lists what must go first (a
    /// hosted Rome, a plan) and asks for the email to confirm. Once the page
    /// closes, an account deleted there signs this phone out.
    private func openAccountPage() {
        let url = CloudPages.account(origin: model.cloud.origin)
        Task {
            // The page never calls back: the guardian closes it either way.
            _ = try? await webAuthenticationSession.authenticate(
                using: url,
                callbackURLScheme: CloudAuth.callbackScheme,
                preferredBrowserSession: .shared
            )
            await model.accountPageClosed()
        }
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
/// the app: only the Settings app can turn them back on.
private struct SystemSettingsNote: View {
    let open: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Text("Turn on notifications in Settings")
                .romeFont(14)
                .foregroundStyle(Palette.sub)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button("Open Settings", action: open)
                .romeFont(14, .semibold)
                .foregroundStyle(Palette.primaryText)
                .buttonStyle(PressScaleStyle())
        }
        .padding(.leading, 56)
        .padding(.trailing, 14)
        .padding(.bottom, 12)
    }
}

struct FeedbackSheet: View {
    let backend: RomeBackend
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var sending = false
    @State private var sent = false
    @State private var failed = false
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Send feedback").romeFont(24, .bold).tracking(-0.6)
                Spacer()
                SheetCloseButton { dismiss() }
            }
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
                    .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .hairline(radius: 16)
                if failed {
                    Text("Could not send. Please try again.")
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.destructive)
                }
                Spacer()
                PrimaryButton(title: "Send", loading: sending, disabled: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    send()
                }
            }
        }
        .padding(20)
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
