import OSLog
import WebKit

/// Loads the dashboard's Settings once, out of sight, so the files it runs on
/// are in the web view's cache when the guardian opens it. A page asks for
/// some of them only as it draws, so each loads as if opened, until it asks
/// for no more, and is then thrown away.
///
/// Only the files stay: the next open reads the accounts and the rest of the
/// data itself. They stay in the instance's store on disk, past this launch,
/// until WebKit needs the room or the account signs out.
@MainActor
enum SettingsPreload {
    private static let log = Logger(subsystem: "cc.romeos.mobile", category: "SettingsPreload")
    private static let longestLoad: Duration = .seconds(60)
    /// A drawn page that loaded no file this long has them all.
    private static let quiet: Duration = .seconds(5)
    /// The stores filled since launch, each with the release its files came from.
    private static var filled: Set<String> = []

    /// For a page nobody sees: the dashboard marks nothing read and nobody as
    /// there in a page out of view, and counts no visit without its runtime
    /// config, which holds the analytics ID alone.
    private static let hidden = """
    Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
    Object.defineProperty(window, "__ROME_RUNTIME_CONFIG__", { get: () => undefined, set: () => {} });
    """
    /// How many files a drawn Settings page has loaded so far. Null until its
    /// section and fonts show, since a file still on its way is not counted,
    /// and for another page, such as the sign-in.
    private static let files = """
    document.querySelector('[role="dialog"] [data-slot="page"]') && document.fonts.status === "loaded"
      ? performance.getEntriesByType("resource").filter((entry) => !entry.name.includes("/api/")).length
      : null
    """

    /// Does nothing when this launch already loaded `release`. A load that
    /// fails is tried again on the next call.
    static func run(origin: URL, store: WKWebsiteDataStore, cookie: HTTPCookie?, release: String) async {
        guard let cookie, let id = store.identifier else { return }
        let key = "\(id) \(release)"
        guard !filled.contains(key) else { return }
        await store.httpCookieStore.setCookie(cookie)
        for page in [InstancePages.settings(origin: origin), InstancePages.gitHubSettings(origin: origin)] {
            guard await load(page, store: store) else {
                log.notice("Settings files not loaded")
                return
            }
        }
        log.notice("Settings files loaded")
        filled.insert(key)
    }

    private static func load(_ page: URL, store: WKWebsiteDataStore) async -> Bool {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.applicationNameForUserAgent = InstancePages.applicationName(
            webKitDefault: configuration.applicationNameForUserAgent,
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        )
        configuration.userContentController.addUserScript(
            WKUserScript(source: hidden, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        // A page with no size lays nothing out, and asks for no font.
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: configuration)
        let gate = Gate(origin: page)
        view.navigationDelegate = gate
        defer { view.stopLoading() }
        var request = URLRequest(url: page)
        DevAccess.stamp(&request)
        view.load(request)
        let end = ContinuousClock.now.advanced(by: longestLoad)
        var last: Int?
        var since = ContinuousClock.now
        while ContinuousClock.now < end, !gate.left {
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return false }
            let now = (try? await view.evaluateJavaScript(files)) as? Int
            if now == nil || now != last {
                last = now
                since = .now
            } else if since.duration(to: .now) >= quiet {
                return true
            }
        }
        return false
    }

    /// Keeps the page on its instance: one that landed on the sign-in heads
    /// for Rome Cloud by itself.
    private final class Gate: NSObject, WKNavigationDelegate {
        let origin: URL
        private(set) var left = false

        init(origin: URL) { self.origin = origin }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame != false, let url = action.request.url,
                  !AppLinks.staysInApp(url, origin: origin) else { return .allow }
            left = true
            return .cancel
        }
    }
}
