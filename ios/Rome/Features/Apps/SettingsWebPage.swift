import OSLog
import SwiftUI
import WebKit

/// A workspace's Settings document, attached under Chat until its first opening.
@MainActor
@Observable
final class SettingsWebPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    @MainActor struct Session {
        let backend: RomeBackend
        let origin: URL
        let appearance: Appearance
        let aiModel: AIModelStore
        var language: String { LanguageSync.code(Bundle.main.preferredLocalizations.first) }
        var cookie: HTTPCookie? {
            guard backend.account.isCurrent else { return nil }
            return backend.webSessionCookie()
        }
    }

    private enum Phase { case warming, prepared, routing, presented, direct }
    private static let readyTimeout: Duration = .seconds(12)
    private static let lifetime: Duration = .seconds(60)
    private static let dismissTimeout: Duration = .milliseconds(500)
    private static let log = Logger(subsystem: "cc.romeos.mobile", category: "SettingsWeb")

    private(set) var progress: Double = 0
    private(set) var failed = false
    private(set) var closeRequested = false
    private(set) var shownURL: URL?
    var waitingForPresentation: Bool { phase != .presented && phase != .direct }

    private var phase: Phase?
    @ObservationIgnored private var attempted = false
    @ObservationIgnored private var web: WKWebView?
    @ObservationIgnored private weak var backgroundHost: UIView?
    @ObservationIgnored private weak var sheetHost: UIView?
    @ObservationIgnored private var sheetID: UUID?
    @ObservationIgnored private var presentation: UUID?
    @ObservationIgnored private var target: URL?
    @ObservationIgnored private var session: Session?
    @ObservationIgnored private var preparedCookie: HTTPCookie?
    @ObservationIgnored private var preparedAccountRevision: Int?
    @ObservationIgnored private var document: String?
    @ObservationIgnored private var startedAt: ContinuousClock.Instant?
    @ObservationIgnored private var openedAt: ContinuousClock.Instant?
    @ObservationIgnored private var openMode = "direct"
    @ObservationIgnored private var recovered = false
    @ObservationIgnored private var readiness: Task<Void, Never>?
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var expiration: Task<Void, Never>?
    @ObservationIgnored private var urlWatch: NSKeyValueObservation?
    @ObservationIgnored private var progressWatch: NSKeyValueObservation?

    static func contains(_ url: URL, origin: URL) -> Bool {
        (url.scheme == "http" || url.scheme == "https") && url.user == nil && url.password == nil &&
            AppLinks.staysInApp(url, origin: origin) && (url.path == "/settings" || url.path.hasPrefix("/settings/"))
    }

    func attach(_ host: UIView, presentation id: UUID?) {
        if let id {
            sheetHost = host
            sheetID = id
            if presentation == id { moveWeb(to: host) }
        } else {
            backgroundHost = host
            if presentation == nil { moveWeb(to: host) }
        }
    }

    func prepare(in session: Session) {
        guard !attempted, backgroundHost?.window != nil, let cookie = session.cookie,
              cookie.name == InstanceSession.guardianCookie else { return }
        attempted = true
        self.session = session
        preparedCookie = cookie
        preparedAccountRevision = session.aiModel.accountRevision
        startedAt = .now
        let home = InstancePages.settings(origin: session.origin)
        let url = Self.preloadURL(origin: session.origin)
        let view = makeWeb(in: session, phase: .warming)
        Self.log.notice("preparing General")
        load(url, on: view, session: session, cookie: cookie)
        wait(for: home, on: view, phase: .warming)
        expiration = Task { [weak self] in
            try? await Task.sleep(for: Self.lifetime)
            if !Task.isCancelled { self?.cancelPreload() }
        }
    }

    func open(_ url: URL, in session: Session, presentation id: UUID) {
        guard presentation != id else { return }
        let url = Self.canonical(url, origin: session.origin)
        attempted = true
        expiration?.cancel()
        presentation = id
        target = url
        openedAt = .now
        recovered = false
        if let view = web, (phase == .warming || phase == .prepared),
           self.session?.backend === session.backend, self.session?.origin == session.origin,
           self.session?.appearance == session.appearance, self.session?.language == session.language,
           preparationIsCurrent(in: session),
           let startedAt, startedAt.duration(to: .now) < Self.lifetime {
            openMode = phase == .prepared ? "prepared" : "loading"
            if sheetID == id { moveWeb(to: sheetHost) }
            if phase == .prepared { route(url, from: view) }
        } else {
            openMode = "direct"
            startDirect(url, in: session)
        }
    }

    func cancelPreload() {
        guard presentation == nil else { return }
        reset()
    }

    func close(_ id: UUID) {
        if presentation == id { reset() }
    }

    func finishBeforeDismissal(_ id: UUID) async {
        guard presentation == id, !closeRequested, !waitingForPresentation, let view = web,
              let session, session.backend.account.isCurrent,
              let url = view.url, Self.contains(url, origin: session.origin) else { return }
        let deadline = ContinuousClock.now.advanced(by: Self.dismissTimeout)
        view.evaluateJavaScript("window.dispatchEvent(new Event('rome:host-close-settings'))", completionHandler: nil)
        while web === view, !closeRequested, ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(25)) }
            catch { return }
        }
    }

    func reload(_ id: UUID) {
        guard presentation == id, let session, let url = shownURL ?? target else { return }
        recovered = false
        openMode = "reload"
        openedAt = .now
        startDirect(url, in: session)
    }

    func refreshAITools() {
        guard !waitingForPresentation, !closeRequested, let web, let session, session.backend.account.isCurrent,
              let url = web.url, Self.contains(url, origin: session.origin) else { return }
        web.evaluateJavaScript("window.dispatchEvent(new Event('rome:ai-tools-changed'))", completionHandler: nil)
    }

    func reset() {
        dropWeb()
        session = nil
        presentation = nil
        target = nil
        shownURL = nil
        closeRequested = false
        progress = 0
        failed = false
    }

    private static func canonical(_ url: URL, origin: URL) -> URL {
        var result = URLComponents(url: url, resolvingAgainstBaseURL: false)
        if url.path == "/settings" || url.path == "/settings/" {
            result?.path = InstancePages.settings(origin: origin).path
        }
        if let query = result?.percentEncodedQueryItems, query.contains(where: { $0.name == "romePrerender" }) {
            let visible = query.filter { $0.name != "romePrerender" }
            result?.percentEncodedQueryItems = visible.isEmpty ? nil : visible
        }
        return result?.url ?? url
    }

    private func dropWeb() {
        readiness?.cancel()
        deadline?.cancel()
        expiration?.cancel()
        urlWatch = nil
        progressWatch = nil
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
        phase = nil
        document = nil
        preparedCookie = nil
        preparedAccountRevision = nil
    }

    private func makeWeb(in session: Session, phase: Phase) -> WKWebView {
        let configuration = AppWebView.configuration(dataStore: AppWebStore.store(origin: session.origin, account: session.backend.account),
                                                     theme: AppWebView.themeValue(session.appearance), language: session.language)
        configuration.applicationNameForUserAgent = [configuration.applicationNameForUserAgent, "RomeSettings/1"].compactMap { $0 }.joined(separator: " ")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.overrideUserInterfaceStyle = session.appearance.style
        view.isOpaque = false
        view.backgroundColor = .clear
        view.allowsBackForwardNavigationGestures = false
        web = view
        self.phase = phase
        updateInteraction()
        moveWeb(to: presentation == nil ? backgroundHost : sheetHost)
        urlWatch = view.observe(\.url, options: [.new]) { [weak self] view, _ in
            DispatchQueue.main.async { [weak view] in
                guard let self, let view, self.web === view, self.phase == .presented || self.phase == .direct else { return }
                if let url = view.url, url.fragment == "rome-close-settings", Self.contains(url, origin: session.origin) {
                    self.closeRequested = true
                    return
                }
                self.shownURL = view.url
            }
        }
        progressWatch = view.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
            DispatchQueue.main.async { [weak view] in
                guard let self, let view, self.web === view, self.phase == .direct else { return }
                self.progress = view.estimatedProgress
            }
        }
        return view
    }

    private func moveWeb(to host: UIView?) {
        guard let web, let host, web.superview !== host else { return }
        web.removeFromSuperview()
        web.frame = host.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        host.addSubview(web)
    }

    private func updateInteraction() {
        let interactive = phase == .presented || phase == .direct
        web?.isUserInteractionEnabled = interactive
        web?.accessibilityElementsHidden = !interactive
    }

    private func startDirect(_ url: URL, in session: Session) {
        dropWeb()
        self.session = session
        target = url
        shownURL = nil
        progress = 0
        failed = false
        guard let cookie = session.cookie else { failed = true; return }
        let view = makeWeb(in: session, phase: .direct)
        Self.log.notice("loading Settings mode=\(self.openMode, privacy: .public)")
        load(url, on: view, session: session, cookie: cookie)
    }

    private func load(_ url: URL, on view: WKWebView, session: Session, cookie: HTTPCookie) {
        let request = AppWebView.request(url: url, language: session.language)
        view.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { [weak self, weak view] in
            guard let self, let view, self.web === view else { return }
            guard session.cookie?.value == cookie.value else { self.invalidate(view); return }
            view.load(request)
        }
    }

    private func preparationIsCurrent(in session: Session) -> Bool {
        guard let cookie = session.cookie else { return false }
        return cookie.name == preparedCookie?.name && cookie.value == preparedCookie?.value &&
            session.aiModel.accountRevision == preparedAccountRevision
    }

    private func route(_ url: URL, from view: WKWebView) {
        guard let session, preparationIsCurrent(in: session) else { invalidate(view); return }
        if view.url == url {
            reveal(view)
        } else {
            phase = .routing
            wait(for: url, on: view, phase: .routing, navigationID: UUID().uuidString)
        }
    }

    private func wait(for url: URL, on view: WKWebView, phase expected: Phase, navigationID: String? = nil) {
        readiness?.cancel()
        guard let session else { return }
        let origin = Self.literal(session.origin.absoluteString)
        let path = Self.path(in: url)
        let script = """
        (() => {
          if (location.origin !== new URL(\(origin)).origin) return null;
          if (location.pathname !== '/settings' && !location.pathname.startsWith('/settings/')) return null;
          const path = location.pathname + location.search + location.hash;
          const ready = [...document.querySelectorAll('[data-rome-settings-ready]')]
            .find(element => element.dataset.romeSettingsReady === path && element.parentElement?.getClientRects().length);
          return ready ? [path, String(performance.timeOrigin), document.documentElement.dataset.romeSettingsPrerender ?? '',
            ready.dataset.romeSettingsNavigationId ?? ''] : null;
        })()
        """
        let pendingPresentation = expected == .warming || expected == .routing
        if pendingPresentation { scheduleDeadline(for: view, phase: expected) }
        readiness = Task { [weak self, weak view] in
            let end = ContinuousClock.now.advanced(by: Self.readyTimeout)
            if let navigationID {
                guard !Task.isCancelled, let self, let view, self.web === view, self.phase == expected else { return }
                let id = Self.literal(navigationID)
                let target = Self.literal(path)
                let document = Self.literal(self.document ?? "")
                let navigate = """
                (() => {
                  if (location.origin !== new URL(\(origin)).origin || String(performance.timeOrigin) !== \(document)) return false;
                  if (document.documentElement.dataset.romeSettingsPrerenderRouting !== '1') return false;
                  window.dispatchEvent(new CustomEvent('rome:host-navigate',
                    {detail: {path: \(target), replace: true, settingsNavigationId: \(id)}}));
                  return document.documentElement.dataset.romeSettingsNavigationId === \(id);
                })()
                """
                let accepted = (try? await view.evaluateJavaScript(navigate)) as? Bool
                guard !Task.isCancelled, self.web === view, self.phase == expected else { return }
                if accepted != true { self.invalidate(view); return }
            }
            while !Task.isCancelled, ContinuousClock.now < end {
                guard let self, let view, self.web === view, self.phase == expected else { return }
                if pendingPresentation && !self.preparationIsCurrent(in: session) {
                    self.invalidate(view)
                    return
                }
                if view.window != nil, !view.bounds.isEmpty,
                   let result = (try? await view.evaluateJavaScript(script)) as? [String], result.count == 4,
                   (!pendingPresentation || result[2] == "waiting"),
                   Self.matchesReadyRoute(expected: path, actual: result[0], navigationID: navigationID, readyID: result[3]) {
                    if expected == .routing, result[1] != self.document { self.invalidate(view); return }
                    let snapshot = WKSnapshotConfiguration()
                    snapshot.snapshotWidth = 64
                    snapshot.afterScreenUpdates = true
                    if (try? await view.takeSnapshot(configuration: snapshot)) != nil {
                        guard !Task.isCancelled, self.web === view, self.phase == expected else { return }
                        let confirmed = (try? await view.evaluateJavaScript(script)) as? [String]
                        guard !Task.isCancelled, self.web === view, self.phase == expected else { return }
                        if pendingPresentation && !self.preparationIsCurrent(in: session) {
                            self.invalidate(view)
                            return
                        }
                        if confirmed == result {
                            self.rendered(view, document: result[1], phase: expected)
                            return
                        }
                    }
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func scheduleDeadline(for view: WKWebView, phase expected: Phase) {
        deadline?.cancel()
        deadline = Task { [weak self, weak view] in
            try? await Task.sleep(for: Self.readyTimeout)
            guard !Task.isCancelled, let self, let view, self.phase == expected else { return }
            self.invalidate(view)
        }
    }

    private func rendered(_ view: WKWebView, document: String, phase expected: Phase) {
        self.document = document
        switch expected {
        case .warming:
            deadline?.cancel()
            phase = .prepared
            Self.log.notice("prepared document=\(document, privacy: .public) ms=\(Self.milliseconds(since: self.startedAt))")
            if let target { route(target, from: view) }
        case .routing: reveal(view)
        case .direct:
            Self.log.notice("drawn mode=\(self.openMode, privacy: .public) document=\(document, privacy: .public) ms=\(Self.milliseconds(since: self.openedAt))")
        default: break
        }
    }

    private func reveal(_ view: WKWebView) {
        deadline?.cancel()
        phase = .presented
        shownURL = view.url
        progress = 1
        updateInteraction()
        view.evaluateJavaScript("window.dispatchEvent(new Event('rome:settings-open'))")
        Self.log.notice("presented mode=\(self.openMode, privacy: .public) document=\(self.document ?? "", privacy: .public) ms=\(Self.milliseconds(since: self.openedAt))")
    }

    private func invalidate(_ view: WKWebView, rendererExited: Bool = false) {
        guard web === view else { return }
        if let target, let session {
            if !recovered && (phase != .direct || rendererExited) {
                recovered = true
                openMode = "fallback"
                let lastSettingsURL = shownURL.flatMap { Self.contains($0, origin: session.origin) ? $0 : nil }
                let url = waitingForPresentation ? target : lastSettingsURL ?? target
                startDirect(url, in: session)
            } else {
                dropWeb()
                failed = true
                progress = 1
            }
        } else { cancelPreload() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard self.web === webView, let url = action.request.url, let session, session.backend.account.isCurrent else { return .cancel }
        if waitingForPresentation {
            guard action.targetFrame?.isMainFrame == true else { return .cancel }
            if phase == .warming, action.navigationType != .reload,
               Self.allowsPreload(action.request, origin: session.origin) { return .allow }
            invalidate(webView)
            return .cancel
        }
        if AppLinks.staysInApp(url, origin: session.origin) || action.targetFrame?.isMainFrame == false { return .allow }
        await UIApplication.shared.open(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard web === webView, !waitingForPresentation, let session, let url = action.request.url else { return nil }
        if AppLinks.staysInApp(url, origin: session.origin) { webView.load(action.request) }
        else { UIApplication.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard web === webView, response.isForMainFrame,
              let status = (response.response as? HTTPURLResponse)?.statusCode else { return .allow }
        let directSettings = if phase == .direct, let url = response.response.url, let session {
            Self.contains(url, origin: session.origin)
        } else { false }
        if Self.failsSettingsLoad(status: status, preparing: waitingForPresentation, directSettings: directSettings) {
            invalidate(webView)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard web === webView, phase == .direct else { return }
        progress = 1
        if let url = webView.url { wait(for: url, on: webView, phase: .direct) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { invalidate(webView) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFail: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        invalidate(webView, rendererExited: true)
    }

    private static func preloadURL(origin: URL) -> URL {
        InstancePages.settings(origin: origin).appending(queryItems: [URLQueryItem(name: "romePrerender", value: "1")])
    }

    static func allowsPreload(_ request: URLRequest, origin: URL) -> Bool {
        request.httpMethod == "GET" && request.url == preloadURL(origin: origin)
    }

    static func failsSettingsLoad(status: Int, preparing: Bool, directSettings: Bool) -> Bool {
        (preparing && status >= 400) || (directSettings && (500..<600).contains(status))
    }

    private static func path(in url: URL) -> String {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url.path }
        return components.percentEncodedPath + (components.percentEncodedQuery.map { "?" + $0 } ?? "") + (components.percentEncodedFragment.map { "#" + $0 } ?? "")
    }

    /// The Dashboard keeps the navigation ID through its canonical redirects.
    static func matchesReadyRoute(expected: String, actual: String, navigationID: String?, readyID: String) -> Bool {
        if let navigationID { return readyID == navigationID }
        return actual == expected
    }

    private static func literal(_ value: String) -> String {
        String(decoding: (try? JSONEncoder().encode(value)) ?? Data("null".utf8), as: UTF8.self)
    }

    private static func milliseconds(since start: ContinuousClock.Instant?) -> Int64 {
        guard let start else { return 0 }
        let elapsed = start.duration(to: .now).components
        return elapsed.seconds * 1_000 + elapsed.attoseconds / 1_000_000_000_000_000
    }
}

/// The workspace keeps its Dashboard capability and one preparation attempt.
/// Each visible sheet owns its page until it closes.
@MainActor
@Observable
final class SettingsWebPages {
    typealias CapabilityLoader = @MainActor (URLRequest) async throws -> (Data, URLResponse)

    let preload = SettingsWebPage()
    private(set) var supported = false
    private let loadCapability: CapabilityLoader
    @ObservationIgnored private var capabilityRead: Task<Bool, Never>?
    @ObservationIgnored private var presentations: [UUID: SettingsWebPage] = [:]

    init(loadCapability: @escaping CapabilityLoader = { try await URLSession.shared.data(for: $0) }) {
        self.loadCapability = loadCapability
    }

    func checkSupport(at origin: URL) async -> Bool {
        if let capabilityRead { return await capabilityRead.value }
        let read = Task { [weak self, loadCapability] in
            let answer = await Self.readCapability(at: origin, using: loadCapability)
            guard !Task.isCancelled, let self else { return false }
            if let answer { self.supported = answer }
            else { self.capabilityRead = nil }
            return answer == true
        }
        capabilityRead = read
        return await read.value
    }

    private static func readCapability(at origin: URL, using load: CapabilityLoader) async -> Bool? {
        var request = URLRequest(url: origin.appending(path: "native-settings-prerender.txt"),
                                 cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3)
        request.httpShouldHandleCookies = false
        request.networkServiceType = .background
        guard let (data, response) = try? await load(request),
              let response = response as? HTTPURLResponse, response.url == request.url else { return nil }
        if (200..<300).contains(response.statusCode) {
            return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "rome-settings-prerender-v1"
        }
        if (400..<500).contains(response.statusCode), response.statusCode != 408, response.statusCode != 429 {
            return false
        }
        return nil
    }

    func page(for id: UUID) -> SettingsWebPage {
        if let page = presentations[id] { return page }
        let page = presentations.values.contains(where: { $0 === preload }) ? SettingsWebPage() : preload
        presentations[id] = page
        return page
    }

    func close(_ id: UUID) {
        presentations.removeValue(forKey: id)?.close(id)
    }

    func dismiss(_ id: UUID) async {
        guard let page = presentations[id] else { return }
        await page.finishBeforeDismissal(id)
        if presentations[id] === page { close(id) }
    }

    private func resetCapability() {
        capabilityRead?.cancel()
        capabilityRead = nil
        supported = false
    }

    func refreshSupport(at origin: URL) async {
        preload.cancelPreload()
        resetCapability()
        _ = await checkSupport(at: origin)
    }

    func reset() {
        resetCapability()
        preload.reset()
        for page in presentations.values where page !== preload { page.reset() }
    }
}

/// Only this container belongs to SwiftUI. Moving the web view between hosts
/// leaves its document and navigation delegate intact.
struct SettingsWebHost: UIViewRepresentable {
    let page: SettingsWebPage
    var presentation: UUID?

    func makeUIView(context: Context) -> UIView {
        let host = UIView()
        page.attach(host, presentation: presentation)
        return host
    }

    func updateUIView(_ host: UIView, context: Context) {}
}
