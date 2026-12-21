import SwiftUI
import WebKit

/// One app or a dashboard page, in a sheet over Chat or Apps: the
/// instance's own page, in a web view that holds only the instance's session
/// and follows the app's look and language.
struct AppWebScreen: View {
    let workspace: Workspace
    let app: InstalledApp
    /// A page of the instance a chat linked to, shown in place of the app's own.
    var pageURL: URL? = nil
    /// A page of the app itself a chat linked to, opened in place of its first.
    var startURL: URL? = nil
    /// Opens the app's app main chat (docs/domains/chats.md#app-main-chat);
    /// nil for a page of the instance, which has none.
    var onChat: ((InstalledApp) -> Void)? = nil
    /// The chat button waits for the app main chat to exist: it turns.
    var chatOpening = false
    /// Puts a comment on text selected in the app into its app main chat
    /// (docs/domains/chats.md#comment), answering whether the chat opened;
    /// nil where Ask Rome is not offered.
    var onAskRome: (@MainActor (InstalledApp, CommentDraft) async -> Bool)? = nil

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
    /// Ask Rome on a selection: the note card is up.
    @State private var askingRome: AskRomeRequest?
    /// The comment the card's Add made, handed over once the card is gone.
    @State private var added: CommentDraft?
    /// The uninstall the menu asks about.
    @State private var confirming: AppUninstallConfirm?
    /// The app's details page, over the app, from its menu.
    @State private var detailsPage: InstancePageLink?
    @State private var settingsPresentation = UUID()
    @State private var settingsPage: SettingsWebPage?

    /// The app's own menu, as the web's: for an app, not a page of the
    /// instance, and never for a visitor.
    private var manages: Bool { pageURL == nil && !workspace.isVisitor }
    /// The app as the list last read it, for its menu; the one opened when
    /// the list does not hold it.
    private var current: InstalledApp { workspace.apps.first { $0.id == app.id } ?? app }

    /// The instance's origin; nil for demo data, which shows a sample page.
    private var origin: URL? { workspace.backend.origin }

    /// An app's page, which shows once the app itself does; a page of the
    /// instance, or demo data, shows once it has loaded.
    private var waitsForApp: Bool { pageURL == nil && origin != nil }

    /// Whether the page is still on its way, by the bar.
    private var settingsSession: SettingsWebPage.Session? {
        guard let origin, let pageURL, SettingsWebPage.contains(pageURL, origin: origin) else { return nil }
        return SettingsWebPage.Session(backend: workspace.backend, origin: origin, appearance: model.appearance.current, aiModel: workspace.aiModel)
    }

    private var loadProgress: Double { settingsPage?.progress ?? progress }
    private var openingFailed: Bool { settingsPage?.failed ?? failed }
    private var loading: Bool { loadProgress < 1 || (waitsForApp && !appShown) }

    var body: some View {
        VStack(spacing: 0) {
            header
            ZStack(alignment: .top) {
                if let pageURL, let settingsSession {
                    ZStack {
                        if let settingsPage {
                            SettingsWebHost(page: settingsPage, presentation: settingsPresentation)
                        }
                        if settingsPage?.waitingForPresentation != false {
                            Palette.secondaryPage.accessibilityHidden(true)
                        }
                    }
                    .task {
                        guard !Task.isCancelled else { return }
                        let page = workspace.settingsWeb.page(for: settingsPresentation)
                        page.open(pageURL, in: settingsSession, presentation: settingsPresentation)
                        settingsPage = page
                    }
                    .onDisappear {
                        guard settingsPage != nil else { return }
                        let presentation = settingsPresentation
                        settingsPage = nil
                        Task {
                            await workspace.settingsWeb.dismiss(presentation)
                            guard model.workspace === workspace, !model.sessionExpired else { return }
                            await workspace.refreshAfterWebSettings()
                        }
                    }
                    .onChange(of: settingsPage?.closeRequested) { _, close in
                        if close == true { dismiss() }
                    }
                    .onChange(of: settingsSession.aiModel.accountRevision) {
                        settingsPage?.refreshAITools()
                    }
                } else {
                    AppWebView(
                        url: origin.flatMap { pageURL ?? startURL ?? AppLinks.fullURL(origin: $0, app: app) },
                        demoHTML: pageURL == nil ? DemoApp.html : DemoApp.dashboardHTML,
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
                        onAskRome: askRome
                    )
                    .opacity(failed ? 0 : 1)
                }
                if !openingFailed && loading {
                    // A thin bar while it loads, held short of the end until
                    // the app itself shows.
                    GeometryReader { geometry in
                        Rectangle()
                            .fill(Palette.primary)
                            .frame(width: geometry.size.width * max(0.05, min(loadProgress, 0.9)), height: 2)
                    }
                    .frame(height: 2)
                    .animation(.easeOut(duration: 0.2), value: loadProgress)
                }
                if openingFailed {
                    CenteredMessage(title: "Could not open the app", detail: "Check the network and try again", actionTitle: "Try again") {
                        reloadPage()
                    }
                    .frame(maxHeight: .infinity)
                }
            }
            .appActionsHost(store: workspace.appActions, confirming: $confirming) { action in
                // The app is gone: nothing is left to show.
                if action.confirms { dismiss() }
            }
        }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        // The chat opens only once the card is gone, so the two never move at once.
        .sheet(item: $askingRome, onDismiss: handOver) { request in
            AskRomeCard(request: request, save: { added = $0 })
        }
        // Apps keeps the apps last opened from this phone at its top, and
        // the widget fills its spare spots with them.
        .task(id: app.id) {
            guard pageURL == nil else { return }
            RecentApps(host: workspace.host, account: workspace.backend.account).record(app.id)
            WidgetShelf.shared.recordOpen(appId: app.id, instanceId: workspace.instanceID)
            // The menu goes by the app as the server now says it is.
            if manages { await workspace.appActions.refresh(apps: true) }
        }
        .sheet(item: $detailsPage, onDismiss: {
            // Access, publish and remix change the app there.
            Task { await workspace.appActions.refresh(apps: true) }
        }) { page in
            InstancePageScreen(workspace: workspace, url: page.url)
                .modifier(WebSheetPresentation())
        }
    }

    private func reloadPage() {
        if let settingsPage { settingsPage.reload(settingsPresentation) }
        else {
            failed = false
            reloads += 1
        }
    }

    /// An entry of the app's menu: a write here, or the details page, where
    /// the web's dialog for it is.
    private func run(_ action: AppAction) {
        let app = current
        if action.opensDetails {
            guard let origin, let url = AppLinks.detailsURL(origin: origin, appId: app.id) else { return }
            detailsPage = InstancePageLink(url: url)
        } else if action.confirms {
            confirming = AppUninstallConfirm(app: app, erase: action == .uninstallAndErase)
        } else {
            Task {
                let done = await workspace.appActions.perform(action, on: app)
                // A new release, or the app turned on or off: the page shows it.
                if done, action.changesApp {
                    failed = false
                    reloads += 1
                }
            }
        }
    }

    /// The card's Add, once the card is gone: the comment goes to the app's
    /// app main chat. If that chat cannot be opened, the card comes back with
    /// the note.
    private func handOver() {
        guard let comment = added, let onAskRome else { return }
        added = nil
        Task {
            if await !onAskRome(app, comment) {
                askingRome = AskRomeRequest(comment: comment, editing: false)
            }
        }
    }

    /// Ask Rome on text selected in the app: the note card opens. Only an
    /// app's own sheet offers it, where its chat button is.
    private var askRome: ((String, URL?) -> Void)? {
        guard onAskRome != nil, pageURL == nil else { return nil }
        let app = app
        return { text, page in
            askingRome = AppQuote.comment(text: text, appId: app.id, name: app.name, page: page).map { AskRomeRequest(comment: $0, editing: false) }
        }
    }

    /// What Open in Safari opens: the page shown now, else the page the sheet
    /// opened at (a linked page, or an app's detail page), else the app.
    static func safariURL(shown: URL?, page: URL?, start: URL?, web: URL, app: InstalledApp) -> URL? {
        shown ?? page ?? start ?? AppLinks.fullURL(origin: web, app: app)
    }

    private var header: some View {
        HStack {
            GlassCircleButton(accessibilityLabel: "Close", action: { dismiss() }) {
                Image(systemName: "xmark").romeFont(15, .semibold)
            }
            PlainHeaderTitle(title: Text(verbatim: app.name), size: PlainHeaderTitle.secondarySize)
            if let onChat, pageURL == nil {
                GlassCircleButton(accessibilityLabel: "Chat with \(app.name)", action: { onChat(app) }) {
                    if chatOpening {
                        Spinner(size: 16, lineWidth: 2, color: Palette.sub, trackOpacity: 0.3)
                    } else {
                        Image(systemName: "bubble.left").romeFont(16, .semibold)
                    }
                }
                .accessibilityIdentifier("app-chat")
            }
            Menu {
                // The app's own entries, as the web's app menu has them; the
                // page's below, after a divider.
                if manages {
                    AppActionsMenu(app: current, store: workspace.appActions, onAction: run)
                }
                Section {
                    Button(action: reloadPage) {
                        Label("Reload", systemImage: "arrow.clockwise")
                    }
                    if let web = model.webURL, let url = Self.safariURL(shown: settingsPage?.shownURL ?? shownURL, page: pageURL, start: startURL, web: web, app: app) {
                        Button { openURL(url) } label: {
                            Label("Open in Safari", systemImage: "safari")
                        }
                    }
                }
            } label: {
                Group {
                    // A write from the menu runs on this app.
                    if workspace.appActions.acting?.appId == app.id {
                        Spinner(size: 16, lineWidth: 2, color: Palette.sub, trackOpacity: 0.3)
                    } else {
                        Image(systemName: "ellipsis")
                            .romeFont(17, .semibold)
                            .foregroundStyle(Palette.fg)
                    }
                }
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

/// A page of the instance, as its sheet shows it.
struct InstancePageScreen: View {
    let workspace: Workspace
    let url: URL

    var body: some View {
        AppWebScreen(workspace: workspace, app: InstalledApp(id: url.absoluteString, displayName: workspace.instanceName), pageURL: url)
            .id(url)
    }
}

/// Opens the instance's pages from inside `content` in a sheet: the large
/// detent only, since a web page is too cramped at half height, with the
/// grabber. A drag down closes it once the page is scrolled to its top;
/// before that it scrolls the page. On iPad it is the system's page sheet.
private struct InstancePageSheet: ViewModifier {
    let workspace: Workspace
    @Binding var url: URL?

    private struct Page: Identifiable {
        let url: URL
        var id: URL { url }
    }

    func body(content: Content) -> some View {
        content
            .environment(\.openInstancePage, OpenInstancePageAction { url = $0 })
            .sheet(item: Binding(get: { url.map(Page.init) }, set: { url = $0?.url })) { page in
                InstancePageScreen(workspace: workspace, url: page.url)
                    .modifier(WebSheetPresentation())
            }
    }
}

/// Opens an app of the instance in a sheet from the bottom, as every
/// second-level page opens (DESIGN.md 12). Only its close button closes it:
/// an app may use a vertical drag itself, so a drag down never does, and the
/// sheet shows no grabber.
private struct AppSheet: ViewModifier {
    let workspace: Workspace
    @Binding var app: InstalledApp?
    let start: URL?

    func body(content: Content) -> some View {
        content.sheet(item: $app) { app in
            AppWebScreen(workspace: workspace, app: app, startURL: start)
                .id(app.id)
                .modifier(WebSheetPresentation(dragToClose: false))
        }
    }
}

/// An app's or a dashboard page's sheet: the large detent only, with the
/// grabber where a drag down closes it.
struct WebSheetPresentation: ViewModifier {
    var dragToClose = true

    func body(content: Content) -> some View {
        content
            .presentationDetents([.large])
            .presentationDragIndicator(dragToClose ? .visible : .hidden)
            .interactiveDismissDisabled(!dragToClose)
            .presentationBackground(Palette.secondaryPage)
            .modifier(PageSizing())
    }
}

/// A page sheet on iPad, with room for the dashboard's layout.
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
    /// The instance's pages opened from inside this view rise in a sheet.
    func instancePageSheet(workspace: Workspace, url: Binding<URL?>) -> some View {
        modifier(InstancePageSheet(workspace: workspace, url: url))
    }

    /// The app set in `app` rises in a sheet over this view, with no chat
    /// button: the main stack's app sheet, which has one, is the shell's own.
    /// `start` is a page of the app to open in place of its first.
    func appSheet(workspace: Workspace, app: Binding<InstalledApp?>, start: URL? = nil) -> some View {
        modifier(AppSheet(workspace: workspace, app: app, start: start))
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
/// site's; a link to any other site opens in Safari.
struct AppWebView: UIViewRepresentable {
    /// Nil for demo data, which shows `demoHTML` instead.
    let url: URL?
    var demoHTML = DemoApp.html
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
    /// Ask Rome on text selected in the page, with the page it is on; nil
    /// where the edit menu is WebKit's alone.
    var onAskRome: ((String, URL?) -> Void)? = nil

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

    static func configuration(dataStore: WKWebsiteDataStore, theme: String, language: String) -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        configuration.applicationNameForUserAgent = InstancePages.applicationName(
            webKitDefault: configuration.applicationNameForUserAgent,
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        )
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.settingsScript(theme: theme, language: language),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        return configuration
    }

    static func request(url: URL, language: String) -> URLRequest {
        var request = URLRequest(url: url)
        DevAccess.stamp(&request)
        request.setValue(language == "zh-CN" ? "zh-CN,zh;q=0.9" : "en", forHTTPHeaderField: "Accept-Language")
        return request
    }

    func makeUIView(context: Context) -> AskRomeWebView {
        let configuration = Self.configuration(dataStore: dataStore(), theme: theme, language: language)
        // Only a sheet that offers Ask Rome reads the selection at all.
        let selection = onAskRome == nil ? nil : AppSelectionScript.install(in: configuration.userContentController)
        if waitsForApp {
            let coordinator = context.coordinator
            AppShownScript.install(in: configuration.userContentController) { [weak coordinator] in coordinator?.appShown() }
        }
        let view = AskRomeWebView(frame: .zero, configuration: configuration)
        selection?.view = view
        view.readsSelection = selection != nil
        view.onAskRome = onAskRome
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

    func updateUIView(_ view: AskRomeWebView, context: Context) {
        context.coordinator.parent = self
        view.overrideUserInterfaceStyle = style
        // Without the script nothing is ever selected, so it stays off.
        view.onAskRome = view.readsSelection ? onAskRome : nil
        if context.coordinator.reloads != reloads {
            context.coordinator.reloads = reloads
            if view.url == nil { load(view) } else { view.reload() }
        }
    }

    static func dismantleUIView(_ view: AskRomeWebView, coordinator: Coordinator) {
        view.onAskRome = nil
        if view.readsSelection { AppSelectionScript.remove(from: view.configuration.userContentController) }
        if coordinator.parent.waitsForApp { AppShownScript.remove(from: view.configuration.userContentController) }
        coordinator.stopWaiting()
    }

    private func load(_ view: WKWebView) {
        guard let url else {
            view.loadHTMLString(demoHTML, baseURL: nil)
            return
        }
        let request = Self.request(url: url, language: language)
        if let cookie {
            view.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { view.load(request) }
        } else {
            view.load(request)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: AppWebView
        var reloads = 0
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
                DispatchQueue.main.async { self?.parent.shownURL.wrappedValue = url }
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url, let origin = parent.origin else { return .allow }
            if AppLinks.staysInApp(url, origin: origin) { return .allow }
            // Another site, in a frame of the page: the cookie is the
            // instance's alone, so a frame elsewhere never sees it.
            if action.targetFrame?.isMainFrame == false { return .allow }
            await UIApplication.shared.open(url)
            return .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            // A link that asks for a new window: the instance's own stay here.
            if let url = action.request.url {
                if let origin = parent.origin, AppLinks.staysInApp(url, origin: origin) {
                    webView.load(action.request)
                } else {
                    UIApplication.shared.open(url)
                }
            }
            return nil
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            // A new page has nothing selected yet, and its script has not told.
            if let view = webView as? AskRomeWebView {
                view.selectedText = ""
                view.scriptTold = false
            }
            // Nor has it shown its app yet.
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

    /// Demo data's stand-in for a dashboard page.
    static let dashboardHTML = """
    <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
    :root { color-scheme: light dark; --bg:#F4F3EF; --card:#fff; --fg:#1A130F; --sub:#7A6857; }
    @media (prefers-color-scheme: dark) { :root { --bg:#0B0907; --card:#191513; --fg:#F4F3EF; --sub:#B0A294; } }
    body { margin:0; padding:20px; background:var(--bg); color:var(--fg); font:16px -apple-system, system-ui; }
    h1 { font-size:24px; margin:8px 0 4px; } p { color:var(--sub); margin:0 0 18px; }
    .card { background:var(--card); border-radius:14px; padding:14px 16px; margin-bottom:10px; }
    </style></head><body>
    <h1>Rome</h1><p>The dashboard opens here, signed in.</p>
    <div class="card">Chat</div><div class="card">Routines</div><div class="card">Connections</div>
    </body></html>
    """
}
