import AuthenticationServices
import SwiftUI

/// Board 1: sign in with Google, Microsoft or Apple, the choices of Rome
/// Cloud's own sign-in page, then open an instance on our own.
struct LoginView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var showDebugMenu = false
    /// The sign-in running is Apple's, so no browser button shows progress.
    @State private var signingInWithApple = false
    /// The browser sign-in running: its button shows progress.
    @State private var signingInWith: CloudSignInEntry?
    /// Sign out asks first, as it does in Settings: it ends this phone's
    /// session and erases what the app keeps on it.
    @State private var confirmSignOut = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase

    /// How often a Rome being set up is looked up again, while its page shows.
    static let setupCheckEvery: Duration = .seconds(5)

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                // Large text: the page scrolls, and the button keeps its own room.
                ScrollView {
                    VStack(spacing: 20) {
                        Mascot(alive: settingUp, blinks: true).frame(width: 64)
                        center
                    }
                    .padding(.horizontal, 24)
                    .padding(.top, 48)
                    .padding(.bottom, 24)
                    .frame(maxWidth: .infinity)
                }
                .background(Palette.bg.ignoresSafeArea())
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    bottom
                        .frame(maxWidth: Metrics.buttonWidth)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 20)
                        .padding(.top, 12)
                        .padding(.bottom, 18)
                        .background(Palette.bg)
                }
            } else {
                ZStack {
                    Palette.bg
                    // Where the launch and opening screens draw it, so the logo never moves.
                    Mascot(alive: settingUp, blinks: true)
                        .frame(width: Mascot.width)
                        .overlay(alignment: .top) {
                            center
                                .frame(width: 320)
                                .fixedSize(horizontal: false, vertical: true)
                                .offset(y: Mascot.width * Mascot.viewBox.height / Mascot.viewBox.width + 20)
                        }
                }
                .ignoresSafeArea()
                .overlay(alignment: .bottom) {
                    bottom
                        .frame(maxWidth: Metrics.buttonWidth)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 18)
                }
            }
        }
        // Signed in with no Rome to open: Settings is out of reach, so the
        // account's way out sits in the corner, away from the page's action.
        .overlay(alignment: .topTrailing) {
            if model.phase.waitsOnAnInstance {
                accountMenu
                    .padding(.horizontal, 12)
                    .padding(.top, 4)
                    .transition(.opacity)
            }
        }
        .animation(.spring(response: 0.4, dampingFraction: 0.9), value: model.phase)
        .animation(.easeOut(duration: 0.2), value: model.signInError)
        // An alert, not an action sheet: on current iOS an action sheet opens
        // as a popover at the button and drops Cancel.
        .alert("Sign out?", isPresented: $confirmSignOut) {
            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        }
        // Only on this page, and only in the foreground: Rome Cloud's list
        // again every few seconds, with no opening screen. A Rome that runs
        // now opens.
        .task(id: checksSetup) {
            guard checksSetup else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.setupCheckEvery)
                guard !Task.isCancelled else { return }
                await model.checkQuietly()
            }
        }
        #if DEBUG
        .confirmationDialog("Debug", isPresented: $showDebugMenu) {
            Button("Open demo data") { model.openDemo() }
        }
        #endif
    }

    /// Rome Cloud is setting up the Rome this page waits on.
    private var settingUp: Bool {
        if case .settingUp = model.phase { return true }
        return false
    }

    private var checksSetup: Bool { settingUp && scenePhase == .active }

    @ViewBuilder
    private var center: some View {
        switch model.phase {
        case .signOutFailed:
            Text("Could not finish signing out on this phone")
                .romeFont(20, .semibold)
                .multilineTextAlignment(.center)
        case .stopped where model.update.waitingInstanceID != nil:
            // Down for the upgrade this phone started in the background.
            VStack(spacing: 6) {
                Text("Your Rome is updating")
                    .romeFont(20, .semibold)
                Text("It opens here once the update finishes.")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
            }
            .multilineTextAlignment(.center)
            .transition(.opacity)
        case .settingUp:
            VStack(spacing: 6) {
                Text("Setting up your Rome")
                    .romeFont(20, .semibold)
                Text("It opens here once it is ready.")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                ProgressView()
                    .padding(.top, 14)
            }
            .multilineTextAlignment(.center)
            .transition(.opacity)
        case .setupFailed:
            VStack(spacing: 6) {
                Text("Could not set up your Rome")
                    .romeFont(20, .semibold)
                Text("Try again in Rome Cloud.")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
            }
            .multilineTextAlignment(.center)
            .transition(.opacity)
        case .stopped, .noInstance:
            VStack(spacing: 6) {
                Text(model.phase == .noInstance ? "No Rome to open yet" : "Your Rome is stopped")
                    .romeFont(20, .semibold)
                Text(model.phase == .noInstance ? "Create one in Rome Cloud, then open it here." : "Start it in Rome Cloud, then open it here.")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
            }
            .multilineTextAlignment(.center)
            .transition(.opacity)
        default:
            VStack(spacing: 6) {
                Text(verbatim: "Rome")
                    .romeFont(22, .medium)
                    .tracking(-0.4)
                    .onLongPressGesture(minimumDuration: 1.2) {
                        #if DEBUG
                        showDebugMenu = true
                        #endif
                    }
                Text("Sign in to open your Rome")
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
            }
            .multilineTextAlignment(.center)
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private var bottom: some View {
        VStack(spacing: 14) {
            switch model.phase {
            case .signOutFailed:
                SecondaryButton(title: "Try again") { Task { await model.signOut() } }
            case .signedOut, .signingIn:
                if let error = model.signInError {
                    HStack(spacing: 6) {
                        AlertGlyph(size: 14)
                        Text(error).romeFont(14)
                    }
                    .foregroundStyle(Palette.destructive)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Palette.dangerSoft, in: Capsule())
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
                }
                ForEach(Self.signedOutActions(browserSignIn: model.browserSignIn), id: \.self) { action in
                    switch action {
                    case .signIn:
                        // Rome Cloud's sign-in page offers the same three, in
                        // this order. Google and Microsoft open their own page.
                        ForEach(CloudLoginProvider.allCases, id: \.self) { provider in
                            ProviderButton(
                                provider: provider,
                                loading: model.phase == .signingIn && signingInWith == .provider(provider),
                                disabled: model.phase == .signingIn && signingInWith != .provider(provider)
                            ) {
                                signIn(with: .provider(provider))
                            }
                        }
                        // App Store Review Guideline 4.8: Apple is offered as
                        // an equal, the same size. It signs in on the phone.
                        SignInWithAppleButton(.continue) { request in
                            request.requestedScopes = [.fullName, .email]
                        } onCompletion: { result in
                            signInWithApple(result)
                        }
                        // White in both schemes, outlined here as the others
                        // are: the system outline does not follow a capsule.
                        .signInWithAppleButtonStyle(.white)
                        .frame(height: ProviderButton.height(for: typeSize))
                        .clipShape(Capsule())
                        .overlay { ProviderButton.outline(colorScheme) }
                        .disabled(model.phase == .signingIn)
                        .opacity(model.phase == .signingIn ? (signingInWithApple ? 0.85 : 0.4) : 1)
                        reviewSignInLink
                    case .openInBrowser:
                        PrimaryButton(title: "Open in browser") { if let site = model.browserSignIn { openURL(site) } }
                    case .tryAgain:
                        SecondaryButton(title: "Try again") { Task { await model.retry() } }
                    case .signOut:
                        signOutButton
                    }
                }
            case .stopped, .noInstance, .settingUp, .setupFailed:
                // Why the list is short now: taken off a Rome's allow-list.
                if let error = model.signInError {
                    HStack(spacing: 6) {
                        AlertGlyph(size: 14)
                        Text(error).romeFont(14)
                    }
                    .foregroundStyle(Palette.destructive)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Palette.dangerSoft, in: Capsule())
                }
                switch model.phase {
                // It opens by itself: nothing to try again.
                case .settingUp: EmptyView()
                case .setupFailed: SecondaryButton(title: "Open Rome Cloud") { openRomeCloud() }
                default: SecondaryButton(title: "Try again") { Task { await model.retry() } }
                }
            default:
                EmptyView()
            }
        }
    }

    enum SignedOutAction: Hashable { case signIn, openInBrowser, tryAgain, signOut }

    /// The buttons under a signed-out screen. Signed in to Rome Cloud but
    /// refused by the Rome (not_owner): one browser sign-in, then again, or
    /// sign out to use another account.
    static func signedOutActions(browserSignIn: URL?) -> [SignedOutAction] {
        browserSignIn == nil ? [.signIn] : [.openInBrowser, .tryAgain, .signOut]
    }

    /// The dashboard, in the browser session the sign-in used, so it opens
    /// signed in. Coming back looks the Rome up again.
    private func openRomeCloud() {
        Task {
            // The page never calls back: the guardian closes it either way.
            _ = try? await webAuthenticationSession.authenticate(
                using: CloudPages.dashboard(origin: model.cloud.origin),
                callbackURLScheme: CloudAuth.callbackScheme,
                preferredBrowserSession: .shared
            )
            await model.checkQuietly()
        }
    }

    private var accountMenu: some View {
        Menu {
            Button { confirmSignOut = true } label: {
                Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right")
            }
            Button(role: .destructive) { AccountDeletion.openPage(webAuthenticationSession, model: model) } label: {
                Label("Delete account", systemImage: "trash")
            }
            .accessibilityHint("Opens your Rome Cloud account page")
        } label: {
            Image(systemName: "ellipsis")
                .romeFont(17, .semibold)
                .foregroundStyle(Palette.fg)
                .frame(width: 44, height: 44)
                .glassSurface(Circle(), interactive: true)
        }
        .accessibilityLabel("More")
    }

    /// The App Review account's way in: an email and password on Rome Cloud,
    /// since a provider's risk check can ask a reviewer for a code they never
    /// get. Small and quiet, so it never reads as a fourth choice.
    private var reviewSignInLink: some View {
        Button { signIn(with: .review) } label: {
            Text("App Review sign-in")
                .romeFont(13)
                .foregroundStyle(Palette.sub)
                .frame(minHeight: 44)
                .padding(.horizontal, 12)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.phase == .signingIn)
        .opacity(model.phase == .signingIn && signingInWith != .review ? 0.4 : 1)
    }

    private var signOutButton: some View {
        Button("Sign out") { confirmSignOut = true }
            .romeFont(17)
            .foregroundStyle(Palette.sub)
            .frame(minHeight: 44)
    }

    /// The shared browser session, so a Google or Microsoft account the
    /// guardian already has in Safari is offered instead of an empty form.
    /// The provider asks which account each time, and Rome Cloud's authorize
    /// page names the one signing in. The App Review entry opens Rome Cloud's
    /// review sign-in instead of a provider, and ends the same way.
    private func signIn(with entry: CloudSignInEntry) {
        let start = model.beginSignIn(with: entry)
        signingInWith = entry
        Task {
            defer { signingInWith = nil }
            await authenticate(start.request, at: start.url)
        }
    }

    private func authenticate(_ request: CloudSignInRequest, at url: URL) async {
        let result: Result<URL, Error>
        do {
            let callback = try await webAuthenticationSession.authenticate(
                using: url,
                callbackURLScheme: request.callbackScheme,
                preferredBrowserSession: .shared
            )
            result = .success(callback)
        } catch {
            result = .failure(error)
        }
        await model.finishSignIn(request, callback: result)
    }

    /// Apple's sheet signs in on the phone and hands Rome Cloud a one-time
    /// code. A new Apple Account then picks its Rome address in the browser,
    /// which ends as the Rome Cloud sign-in does.
    private func signInWithApple(_ result: Result<ASAuthorization, Error>) {
        switch result {
        case .success(let authorization):
            guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let data = credential.authorizationCode,
                  let code = String(data: data, encoding: .utf8)
            else {
                model.appleSignInFailed(canceled: false)
                return
            }
            signingInWithApple = true
            Task {
                defer { signingInWithApple = false }
                guard let signUp = await model.signInWithApple(
                    code: code,
                    givenName: credential.fullName?.givenName,
                    familyName: credential.fullName?.familyName
                ) else { return }
                await authenticate(signUp.request, at: signUp.url)
            }
        case .failure(let error):
            model.appleSignInFailed(canceled: (error as? ASAuthorizationError)?.code == .canceled)
        }
    }
}

/// A browser sign-in's button, drawn as Sign in with Apple's beside it: white,
/// outlined on a light page, with the provider's own mark.
private struct ProviderButton: View {
    let provider: CloudLoginProvider
    var loading = false
    var disabled = false
    let action: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Sign in with Apple sizes its title from its height and ignores the
    /// text size, so the height grows with the text size instead: Apple's
    /// recommended 44 pt holds a 17 pt title, as the app's other buttons
    /// have. It never goes below 44 pt, the smallest tap target, and stops
    /// at the app's 54 pt button height, the room the page keeps for three
    /// buttons above the mascot's caption.
    static func height(for typeSize: DynamicTypeSize) -> CGFloat {
        ScaledFont.scaled(44, for: followed(typeSize))
    }

    /// From the default text size (44 pt) to the one that reaches 54 pt.
    private static let sizes: ClosedRange<DynamicTypeSize> = .large ... .xxLarge

    private static func followed(_ typeSize: DynamicTypeSize) -> DynamicTypeSize {
        min(max(typeSize, sizes.lowerBound), sizes.upperBound)
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Group {
                    if loading {
                        Spinner(size: 16, lineWidth: 2.2, color: .black, trackOpacity: 0.2)
                    } else {
                        Image(decorative: provider.mark).resizable().scaledToFit()
                    }
                }
                .frame(width: markSize, height: markSize)
                // Sign in with Apple's title at this height.
                Text(provider.title)
                    .romeFont(17, .medium)
                    .dynamicTypeSize(Self.sizes)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
            .foregroundStyle(.black)
            .frame(maxWidth: .infinity)
            .frame(height: Self.height(for: typeSize))
            .background(.white, in: Capsule())
            .overlay { Self.outline(colorScheme) }
            .opacity(loading ? 0.85 : (disabled ? 0.4 : 1))
            .contentShape(Capsule())
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .disabled(loading || disabled)
        .sensoryFeedback(.impact(weight: .medium), trigger: loading)
    }

    private var markSize: CGFloat { ScaledFont.scaled(17, for: Self.followed(typeSize)) }

    /// Google's outline for its white button, softer than black.
    private static let stroke = Color(red: 0x74 / 255, green: 0x77 / 255, blue: 0x75 / 255)

    /// The white button's outline, on a light page only.
    @ViewBuilder
    static func outline(_ scheme: ColorScheme) -> some View {
        if scheme == .light {
            Capsule().strokeBorder(stroke, lineWidth: 1).allowsHitTesting(false)
        }
    }
}

private extension CloudLoginProvider {
    var title: LocalizedStringKey {
        switch self {
        case .google: "Continue with Google"
        case .microsoft: "Continue with Microsoft"
        }
    }

    /// The provider's own logo, in its colors.
    var mark: String {
        switch self {
        case .google: "GoogleMark"
        case .microsoft: "MicrosoftMark"
        }
    }
}

/// The filled primary capsule (54 pt) with a soft coral glow.
struct PrimaryButton: View {
    let title: LocalizedStringKey
    var loadingTitle: LocalizedStringKey? = nil
    var loading = false
    var disabled = false
    /// Inside a card: the card scale's button, not the page's.
    var inCard = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if loading {
                    Spinner(size: 18, lineWidth: 2.4, color: .white, trackOpacity: 0.35)
                }
                Text(loading ? (loadingTitle ?? title) : title)
                    .romeFont(inCard ? CardScale.buttonFont : 17, inCard ? .medium : .semibold)
                    .tracking(-0.3)
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .frame(height: inCard ? CardScale.buttonHeight : 54)
            .background(Palette.primary, in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 0.5).blendMode(.overlay))
            .shadow(color: Palette.primary.opacity(0.45), radius: 10, x: 0, y: 6)
            .opacity(loading ? 0.85 : (disabled ? 0.4 : 1))
            .contentShape(Capsule())
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .disabled(loading || disabled)
        .sensoryFeedback(.impact(weight: .medium), trigger: loading)
    }
}

/// The neutral filled capsule (54 pt).
struct SecondaryButton: View {
    let title: LocalizedStringKey
    var loading = false
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if loading { Spinner(size: 18, lineWidth: 2.4, color: Palette.sub) }
                Text(title)
                    .romeFont(17, .semibold)
            }
            .foregroundStyle(Palette.fg)
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(Palette.fill, in: Capsule())
            .opacity(disabled ? 0.4 : 1)
            .contentShape(Capsule())
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .disabled(loading || disabled)
    }
}
