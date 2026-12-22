import SwiftUI

/// What the phone sends to the AI companies behind Rome, and to whom: the
/// consent page after sign-in and Settings' "AI and your data" page read it
/// (App Review guideline 5.1.2(i)). The AI model is the one the instance
/// runs (docs/domains/agents.md#default-provider); speech goes through Rome
/// Cloud to its speech provider.
struct AIDataSharing: Equatable {
    enum Company: Equatable {
        case anthropic, openai

        /// The company, then its product: "Anthropic (Claude)".
        var name: String {
            switch self {
            case .anthropic: return String(localized: "Anthropic (Claude)")
            case .openai: return String(localized: "OpenAI (ChatGPT)")
            }
        }
    }

    /// The AI model companies this Rome uses now, the default first. Empty
    /// while that is not known: not read yet or nothing set up.
    let models: [Company]
    /// The speech provider Rome Cloud names, such as "Soniox"; nil while unknown.
    let speech: String?

    /// Reads it from the AI Tools status and voice input's place. Rome
    /// credits run on OpenAI's models.
    static func of(_ status: AIToolsStatus?, voice: VoiceInputInfo?) -> AIDataSharing {
        var models: [Company] = []
        func add(_ company: Company) { if !models.contains(company) { models.append(company) } }
        switch status?.defaultProvider?.provider {
        case .anthropic: add(.anthropic)
        case .openai, .romeCredits: add(.openai)
        case .unknown, nil: break
        }
        // A chat can stay on the other logged-in account, so it receives data too.
        if status?.claude?.loggedIn == true { add(.anthropic) }
        if status?.codex?.loggedIn == true { add(.openai) }
        let speech = voice?.place?.provider.trimmingCharacters(in: .whitespaces)
        return AIDataSharing(models: models, speech: speech?.isEmpty == false ? speech : nil)
    }

    /// Who receives messages, photos and allowed data.
    var modelText: String {
        switch models.count {
        case 0:
            return String(localized: "\(Company.anthropic.name) or \(Company.openai.name), whichever your Rome uses")
        case 1:
            return models[0].name
        default:
            return String(localized: "\(models[0].name) and \(models[1].name)")
        }
    }

    var messagesLine: String {
        String(localized: "Sent to \(modelText) to write your Agent's replies.")
    }

    var voiceLine: String {
        guard let speech else {
            return String(localized: "Sent through Rome Cloud to its speech provider, with a list of names and terms from your memory, to turn it into text and speak replies. The text then goes to \(modelText).")
        }
        return String(localized: "Sent through Rome Cloud to \(speech), with a list of names and terms from your memory, to turn it into text and speak replies. The text then goes to \(modelText).")
    }

    var personalDataLine: String {
        String(localized: "Only what you allow. Sent to \(modelText) when your Agent needs it to answer you.")
    }
}

/// Whether the guardian agreed to send their data to the AI companies: once
/// for the signed-in account, whichever instance it opens. Kept on the
/// phone until sign-out, so the next account to sign in is asked again.
@MainActor
@Observable
final class AIConsent {
    static let shared = AIConsent()

    /// Bumped when what the page says changes enough to ask again.
    static let key = "aiDataConsent.v2"

    @ObservationIgnored private let defaults: UserDefaults
    private(set) var given: Bool
    #if DEBUG
    /// Snapshot runs and UI tests: the page shows over the demo too.
    var debugAsk = ProcessInfo.processInfo.environment["ROME_AI_CONSENT"] == "ask"
    #endif

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        given = defaults.bool(forKey: Self.key)
        #if DEBUG
        // Runs against a local Rome (UI tests, `ROME_LOCAL_*`) start agreed,
        // unless they ask to see the page.
        let environment = ProcessInfo.processInfo.environment
        if environment["ROME_LOCAL_ORIGIN"] != nil, environment["ROME_AI_CONSENT"] != "ask" { given = true }
        #endif
    }

    func give() {
        given = true
        defaults.set(true, forKey: Self.key)
    }

    /// Sign-out: another person may sign in next.
    func forget() {
        given = false
        defaults.removeObject(forKey: Self.key)
    }

    /// The page shows before Chat until the guardian agrees. The demo data
    /// sends nothing anywhere, so it opens straight to Chat.
    func asks(isDemo: Bool) -> Bool {
        #if DEBUG
        if debugAsk { return true }
        #endif
        return !isDemo && !given
    }
}

/// The three kinds of data and who receives each, as one card.
struct AIDataSharingCard: View {
    let sharing: AIDataSharing

    var body: some View {
        SettingsGroup(header: "What Rome sends, and to whom") {
            AIDataRow(systemImage: "bubble.left.and.text.bubble.right", title: "Messages and photos", detail: sharing.messagesLine)
            AIDataRow(systemImage: "waveform", title: "Your voice", detail: sharing.voiceLine)
            AIDataRow(systemImage: "heart.text.square", title: "Health, calendar and location", detail: sharing.personalDataLine, last: true)
        }
    }
}

private struct AIDataRow: View {
    let systemImage: String
    let title: LocalizedStringKey
    let detail: String
    var last = false

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: systemImage)
                .romeFont(15)
                .foregroundStyle(Palette.fg)
                .frame(width: 30, height: 30)
                .background(Palette.secondaryFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(title).romeFont(17).foregroundStyle(Palette.fg)
                Text(verbatim: detail)
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 12)
            .overlay(alignment: .bottom) {
                if !last { Rectangle().fill(Palette.hair).frame(height: 0.5) }
            }
        }
        .padding(.top, 12)
        .padding(.horizontal, 14)
        .accessibilityElement(children: .combine)
    }
}

/// The text both pages share: what happens, the card, then the terms.
private struct AIDataSharingBody: View {
    let sharing: AIDataSharing

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Your Agent's replies come from an AI model run by another company. To answer you, Rome sends what you share to your Rome, and from there to the companies below.")
                .romeFont(16)
                .foregroundStyle(Palette.sub)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
            AIDataSharingCard(sharing: sharing)
            Text("Your Rome can use \(AIDataSharing.Company.anthropic.name) or \(AIDataSharing.Company.openai.name), as AI Tools shows. Their terms apply. Never sold or used for ads. [Privacy Policy](https://romeos.cc/privacy)")
                .romeFont(14)
                .foregroundStyle(Palette.sub)
                .tint(Palette.primaryText)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
        }
    }
}

/// Shown once after sign-in, before Chat: Chat sends
/// messages to the AI model, so nothing goes until the guardian agrees.
/// The only other way on is to sign out.
struct AIConsentScreen: View {
    let workspace: Workspace
    let onAgree: () -> Void

    @Environment(AppModel.self) private var model
    @State private var confirmSignOut = false

    private var sharing: AIDataSharing {
        .of(workspace.aiModel.status, voice: workspace.voiceInput.info)
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text("AI and your data")
                        .romeFont(28, .bold)
                        .tracking(-0.6)
                        .foregroundStyle(Palette.fg)
                        .padding(.horizontal, SettingsGroup<EmptyView>.textInset)
                        .accessibilityAddTraits(.isHeader)
                    AIDataSharingBody(sharing: sharing)
                }
                .frame(maxWidth: 560)
                .padding(.horizontal, 16)
                .padding(.top, 32)
                .padding(.bottom, 16)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            VStack(spacing: 6) {
                PrimaryButton(title: "Agree and continue", action: onAgree)
                    .accessibilityIdentifier("ai-consent-agree")
                Button { confirmSignOut = true } label: {
                    Text("Sign out")
                        .romeFont(16, .medium)
                        .foregroundStyle(Palette.sub)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressScaleStyle())
            }
            .frame(maxWidth: Metrics.buttonWidth)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 12)
        }
        .background(Palette.bg.ignoresSafeArea())
        .task { await workspace.aiModel.refresh() }
        .task { await workspace.voiceInput.refresh(now: true) }
        .alert("Sign out?", isPresented: $confirmSignOut) {
            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        }
    }
}

/// Settings → AI and your data: the consent page's text, to read again.
struct AIDataSharingScreen: View {
    let workspace: Workspace

    var body: some View {
        ScrollView {
            AIDataSharingBody(sharing: .of(workspace.aiModel.status, voice: workspace.voiceInput.info))
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 32)
        }
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "AI and your data", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task(id: workspace.canManageAITools) {
            if workspace.canManageAITools { await workspace.aiModel.refresh() }
        }
        .task { await workspace.voiceInput.refresh(now: true) }
    }
}
