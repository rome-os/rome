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
    /// A page that asked for no file this long has them all.
    private static let quiet: Duration = .seconds(5)
    /// The stores filled since launch, each with the release its files came from.
    private static var filled: Set<String> = []

    /// The dashboard marks nothing read, and nobody as there, in a page out of view.
    private static let hidden = #"Object.defineProperty(document, "visibilityState", { get: () => "hidden" });"#
    /// How many files a loaded Settings page has asked for so far; null for
    /// another page, such as the sign-in.
    private static let files = """
    document.readyState === "complete" && location.pathname.startsWith("/settings/")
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
        defer { view.stopLoading() }
        var request = URLRequest(url: page)
        DevAccess.stamp(&request)
        view.load(request)
        let end = ContinuousClock.now.advanced(by: longestLoad)
        var last: Int?
        var since = ContinuousClock.now
        while ContinuousClock.now < end {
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
}
