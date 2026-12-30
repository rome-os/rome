import SwiftUI
import WebKit

/// An app a chat linked to or is with, in a sheet over the chat: the app's own full page
/// on the instance, in a web view that holds only the instance's session and
/// follows the app's look and language. It shows that app alone: no list of
/// apps, and nothing to make, install or manage one.
struct AppWebScreen: View {
    let workspace: Workspace
    let app: InstalledApp
    /// A page of the app itself a chat linked to, opened in place of its first.
    var startURL: URL? = nil
    /// The page moved off the app, to this page of the instance: the shell
    /// closes the sheet and opens it.
    var onLeave: @MainActor (URL, NewChatStart) -> Void = { _, _ in }

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var progress: Double = 0
    /// An app's page shows the app itself, not only the page that mounts it
    /// (`AppShownScript`).
    @State private var appShown = false
    @State private var failed = false
    @State private var reloads = 0
    /// The page the web view shows now, followed as the app moves within it.
    @State private var shownURL: URL?

    /// The instance's origin; nil for demo data, which shows a sample page.
    private var origin: URL? { workspace.backend.origin }

    /// The page shows once the app itself does; demo data, once it has loaded.
    private var waitsForApp: Bool { origin != nil }

    /// Whether the page is still on its way, by the bar.
    private var loading: Bool { progress < 1 || (waitsForApp && !appShown) }

    var body: some View {
        VStack(spacing: 0) {
            header
            ZStack(alignment: .top) {
                AppWebView(
                    url: origin.flatMap { startURL ?? AppLinks.fullURL(origin: $0, app: app) },
                    app: app,
                    origin: origin,
                    dataStore: { AppWebStore.store(origin: origin, account: workspace.backend.account) },
                    waitsForApp: waitsForApp,
                    cookie: workspace.backend.webSessionCookie(),
                    theme: AppWebView.themeValue(model.appearance.current),
                    style: model.appearance.current.style,
                    language: LanguageSync.code(Bundle.main.preferredLocalizations.first),
                    reloads: reloads,
                    progress: $progress,
                    appShown: $appShown,
                    failed: $failed,
                    shownURL: $shownURL,
                    onLeave: onLeave
                )
                .opacity(failed ? 0 : 1)
                if !failed && loading {
                    // A thin bar while it loads, held short of the end until
                    // the app itself shows.
                    GeometryReader { geometry in
                        Rectangle()
                            .fill(Palette.primary)
                            .frame(width: geometry.size.width * max(0.05, min(progress, 0.9)), height: 2)
                    }
                    .frame(height: 2)
                    .animation(.easeOut(duration: 0.2), value: progress)
                }
                if failed {
                    CenteredMessage(title: "Could not open the app", detail: "Check the network and try again", actionTitle: "Try again") {
                        failed = false
                        reloads += 1
                    }
                    .frame(maxHeight: .infinity)
                }
            }
        }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
    }

    /// What Open in Safari opens: the page shown now, else the page the sheet
    /// opened at, else the app.
    static func safariURL(shown: URL?, start: URL?, web: URL, app: InstalledApp) -> URL? {
        shown ?? start ?? AppLinks.fullURL(origin: web, app: app)
    }

    private var header: some View {
        HStack {
            GlassCircleButton(accessibilityLabel: "Close", action: { dismiss() }) {
                Image(systemName: "xmark").romeFont(15, .semibold)
            }
            PlainHeaderTitle(title: Text(verbatim: app.name), size: PlainHeaderTitle.secondarySize)
            Menu {
                Button { failed = false; reloads += 1 } label: {
                    Label("Reload", systemImage: "arrow.clockwise")
                }
                if let web = model.webURL, let url = Self.safariURL(shown: shownURL, start: startURL, web: web, app: app) {
                    Button { openURL(url) } label: {
                        Label("Open in Safari", systemImage: "safari")
                    }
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
        // Clear of the sheet's round top corners.
        .padding(.top, 14)
        .padding(.bottom, 6)
    }
}

/// Opens an app of the instance in a sheet from the bottom, as every
/// second-level page opens (DESIGN.md 12). Only its close button closes it:
/// an app may use a vertical drag itself, so a drag down never does, and the
/// sheet shows no grabber. The large detent only, since a web page is too
/// cramped at half height; on iPad it is the system's page sheet.
private struct AppSheet: ViewModifier {
    let workspace: Workspace
    @Binding var app: InstalledApp?
    let start: URL?
    let onLeave: @MainActor (URL, NewChatStart) -> Void

    func body(content: Content) -> some View {
        content.sheet(item: $app) { app in
            AppWebScreen(workspace: workspace, app: app, startURL: start, onLeave: onLeave)
                .id(app.id)
                .presentationDetents([.large])
                .presentationDragIndicator(.hidden)
                .interactiveDismissDisabled()
                .presentationBackground(Palette.secondaryPage)
                .modifier(PageSizing())
        }
    }
}

/// A page sheet on iPad, with room for the app's layout.
private struct PageSizing: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.presentationSizing(.page)
        } else {
            content
        }
    }
}

extension View {
    /// The app set in `app` rises in a sheet over this view. `start` is a page
    /// of the app to open in place of its first. `onLeave` takes the page of
    /// the instance the app moved on to, which the sheet does not show, and
    /// what it hands to a new chat.
    func appSheet(workspace: Workspace, app: Binding<InstalledApp?>, start: URL? = nil, onLeave: @escaping @MainActor (URL, NewChatStart) -> Void) -> some View {
        modifier(AppSheet(workspace: workspace, app: app, start: start, onLeave: onLeave))
    }
}

#if DEBUG
/// Snapshot runs only: a sheet drawn in place, since Mac Catalyst cannot
/// capture a system sheet. The page behind is black, as under a large sheet.
struct SheetStandIn<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black.ignoresSafeArea()
            content()
                .clipShape(UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous))
                .padding(.top, 64)
        }
        .ignoresSafeArea()
    }
}
#endif

/// The web view itself. Its store is the instance's (`AppWebStore`), with the
/// instance's session cookie, held in memory only, and nothing of another
/// site's. It stays on `app`'s own pages: a link to any other site opens in
/// Safari, and another page of the instance (a chat, the dashboard with its
/// list of apps and the store) is for `onLeave`.
struct AppWebView: UIViewRepresentable {
    /// Nil for demo data, which shows `demoHTML` instead.
    let url: URL?
    var demoHTML = DemoApp.html
    let app: InstalledApp
    let origin: URL?
    /// The store the view keeps its data in, read once, as the view is made.
    var dataStore: @MainActor () -> WKWebsiteDataStore = { .nonPersistent() }
    /// An app's page: `appShown` waits for the app itself. Any other page
    /// shows once it has loaded.
    var waitsForApp = false
    let cookie: HTTPCookie?
    /// `light`, `dark` or `system`, as the dashboard stores it.
    let theme: String
    let style: UIUserInterfaceStyle
    /// `en` or `zh-CN`, as the dashboard names it.
    let language: String
    let reloads: Int
    @Binding var progress: Double
    var appShown: Binding<Bool> = .constant(true)
    @Binding var failed: Bool
    /// The page shown now; demo data shows none.
    var shownURL: Binding<URL?> = .constant(nil)
    /// The page moved off the app, by a load or by the dashboard's own router,
    /// to this page of the instance, with what it hands to a new chat.
    var onLeave: @MainActor (URL, NewChatStart) -> Void = { _, _ in }

    /// Whether the view may show `url`: a page of the app on the instance.
    func holds(_ url: URL) -> Bool {
        guard let origin else { return true }
        return AppLinks.staysInApp(url, origin: origin) && AppLinks.isPage(url, of: app)
    }

    /// Whether the view lets `url` load, in the page or in a frame of it,
    /// which holds less (`AppLinks.mayFrame`).
    func allows(_ url: URL, inFrame: Bool) -> Bool {
        guard inFrame, let origin else { return holds(url) }
        return AppLinks.mayFrame(url, origin: origin)
    }

    static func themeValue(_ appearance: Appearance) -> String {
        switch appearance {
        case .automatic: return "system"
        case .light: return "light"
        case .dark: return "dark"
        }
    }

    /// Set before the page runs, so it opens in the app's look and language.
    static func settingsScript(theme: String, language: String) -> String {
        """
        try {
          localStorage.setItem("rome-theme", "\(theme)");
          localStorage.setItem("rome.lang", "\(language)");
        } catch (e) {}
        """
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore()
        configuration.applicationNameForUserAgent = InstancePages.applicationName(
            webKitDefault: configuration.applicationNameForUserAgent,
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        )
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.settingsScript(theme: theme, language: language),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        let coordinator = context.coordinator
        NewChatScript.install(in: configuration.userContentController) { [weak coordinator] in coordinator?.newChat = $0 }
        if waitsForApp {
            AppShownScript.install(in: configuration.userContentController) { [weak coordinator] in coordinator?.appShown() }
        }
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.overrideUserInterfaceStyle = style
        view.isOpaque = false
        view.backgroundColor = .clear
        view.allowsBackForwardNavigationGestures = false
        context.coordinator.observe(view)
        context.coordinator.reloads = reloads
        load(view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        view.overrideUserInterfaceStyle = style
        if context.coordinator.reloads != reloads {
            context.coordinator.reloads = reloads
            if view.url == nil { load(view) } else { view.reload() }
        }
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        if coordinator.parent.waitsForApp { AppShownScript.remove(from: view.configuration.userContentController) }
        NewChatScript.remove(from: view.configuration.userContentController)
        coordinator.stopWaiting()
    }

    fileprivate func request(_ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        DevAccess.stamp(&request)
        request.setValue(language == "zh-CN" ? "zh-CN,zh;q=0.9" : "en", forHTTPHeaderField: "Accept-Language")
        return request
    }

    private func load(_ view: WKWebView) {
        guard let url else {
            view.loadHTMLString(demoHTML, baseURL: nil)
            return
        }
        let request = request(url)
        if let cookie {
            view.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { view.load(request) }
        } else {
            view.load(request)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: AppWebView
        var reloads = 0
        /// The page moved off the app: the sheet is closing.
        private var left = false
        /// What the page's latest move hands to a new chat (`NewChatScript`).
        var newChat = NewChatStart()
        private var progressWatch: NSKeyValueObservation?
        private var urlWatch: NSKeyValueObservation?
        /// Ends the wait for an app that never says it shows.
        private var waitEnd: Task<Void, Never>?

        init(_ parent: AppWebView) { self.parent = parent }

        /// The page says its app shows.
        @MainActor func appShown() {
            stopWaiting()
            parent.appShown.wrappedValue = true
        }

        func stopWaiting() {
            waitEnd?.cancel()
            waitEnd = nil
        }

        func observe(_ view: WKWebView) {
            progressWatch = view.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                let value = view.estimatedProgress
                DispatchQueue.main.async { self?.parent.progress = value }
            }
            // `url` changes on a load and on the app's own history moves, so
            // Open in Safari follows the page an app shows without reloading.
            urlWatch = view.observe(\.url, options: [.new]) { [weak self] view, _ in
                // Demo data loads an inline page: no URL to open.
                guard let url = view.url, url.scheme == "http" || url.scheme == "https" else { return }
                DispatchQueue.main.async { self?.shows(url, in: view) }
            }
        }

        /// The page's address changed, by a load or by its own history move.
        @MainActor func shows(_ url: URL, in view: WKWebView) {
            guard !left else { return }
            if parent.holds(url) { parent.shownURL.wrappedValue = url } else { leave(to: url, in: view) }
        }

        /// `url` is no page the view holds. The app's own page on the
        /// dashboard shows here, as the app alone; another page of the
        /// instance ends the sheet; another site opens in Safari, over it.
        @MainActor private func leave(to url: URL, in view: WKWebView) {
            guard !left else { return }
            guard let origin = parent.origin, AppLinks.staysInApp(url, origin: origin) else {
                UIApplication.shared.open(url)
                return
            }
            if let own = AppLinks.ownPage(url, of: parent.app, origin: origin) {
                view.load(parent.request(own))
                return
            }
            left = true
            parent.onLeave(url, newChat)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .allow }
            // A frame of another site never sees the cookie, the instance's alone.
            let inFrame = action.targetFrame?.isMainFrame == false
            if parent.allows(url, inFrame: inFrame) { return .allow }
            if !inFrame { leave(to: url, in: webView) }
            return .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            // A link that asks for a new window: the app's own stay here.
            if let url = action.request.url {
                if parent.holds(url) {
                    webView.load(action.request)
                } else {
                    leave(to: url, in: webView)
                }
            }
            return nil
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            // A new page has not shown its app yet.
            if parent.waitsForApp {
                stopWaiting()
                parent.appShown.wrappedValue = false
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            parent.progress = 1
            guard parent.waitsForApp, !parent.appShown.wrappedValue, waitEnd == nil else { return }
            waitEnd = Task { @MainActor [weak self] in
                try? await Task.sleep(for: AppShownScript.longestWait)
                guard !Task.isCancelled else { return }
                self?.appShown()
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        private func fail(_ error: Error) {
            // A link sent to Safari cancels its navigation: not a failure.
            if (error as NSError).code == NSURLErrorCancelled { return }
            parent.failed = true
            parent.progress = 1
        }
    }
}

/// Demo data's stand-in for an app's page.
enum DemoApp {
    static let html = """
    <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
    :root { color-scheme: light dark; --bg:#F4F3EF; --card:#fff; --fg:#1A130F; --sub:#7A6857; --accent:#D86F4C; }
    @media (prefers-color-scheme: dark) { :root { --bg:#0B0907; --card:#191513; --fg:#F4F3EF; --sub:#B0A294; } }
    body { margin:0; padding:20px; background:var(--bg); color:var(--fg); font:16px -apple-system, system-ui; }
    h1 { font-size:24px; margin:8px 0 4px; } p { color:var(--sub); margin:0 0 18px; }
    .row { display:flex; align-items:center; gap:12px; background:var(--card); border-radius:14px; padding:14px 16px; margin-bottom:10px; }
    .dot { width:22px; height:22px; border-radius:11px; border:2px solid var(--accent); }
    .done .dot { background:var(--accent); } .days { margin-left:auto; color:var(--sub); font-size:14px; }
    </style></head><body>
    <h1>Habits</h1><p>Three days in a row. Keep going.</p>
    <div class="row done"><div class="dot"></div>Read 20 pages<span class="days">5 days</span></div>
    <div class="row done"><div class="dot"></div>Walk 6,000 steps<span class="days">3 days</span></div>
    <div class="row"><div class="dot"></div>No phone after 23:00<span class="days">1 day</span></div>
    </body></html>
    """
}
