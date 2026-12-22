import OSLog
import WebKit

/// Downloads the files the dashboard's Settings pages run on, so a page opened
/// later finds them in the web view's cache. The instance's
/// `static/settings-preload.html` lists and fetches them. They are the same
/// for everyone, so the page gets no session and shows no account.
///
/// Only a web view can fill a web view's cache, so one loads the page off
/// screen and goes away with it. The files stay in the instance's store on
/// disk, past this launch, until WebKit needs the room or the account signs out.
@MainActor
enum SettingsPreload {
    enum Outcome: String { case done, failed }

    private static let log = Logger(subsystem: "cc.romeos.mobile", category: "SettingsPreload")
    private static let longestWait: Duration = .seconds(60)
    /// The stores filled since launch, each with the release its files came from.
    private static var filled: Set<String> = []

    /// Does nothing when this launch already has the files of `release`. A
    /// download that fails is tried again on the next call.
    static func run(origin: URL, store: WKWebsiteDataStore, release: String) async {
        guard let id = store.identifier else { return }
        let key = "\(id) \(release)"
        guard !filled.contains(key) else { return }
        let outcome = await download(origin: origin, store: store)
        log.notice("Settings files \(outcome?.rawValue ?? "stopped", privacy: .public)")
        if outcome == .done { filled.insert(key) }
    }

    /// What the page's title says once its downloads settle; nil while they run.
    nonisolated static func outcome(title: String?) -> Outcome? {
        switch title {
        case "rome-settings-preload-done": .done
        case "rome-settings-preload-failed": .failed
        default: nil
        }
    }

    /// `static/` is cached for a year by its address, so each read of the list has its own.
    nonisolated static func page(origin: URL, now: Date = .now) -> URL {
        origin.appending(path: "static/settings-preload.html")
            .appending(queryItems: [URLQueryItem(name: "t", value: String(Int(now.timeIntervalSince1970)))])
    }

    private static func download(origin: URL, store: WKWebsiteDataStore) async -> Outcome? {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        let view = WKWebView(frame: .zero, configuration: configuration)
        let gate = ListGate()
        view.navigationDelegate = gate
        defer { view.stopLoading() }
        var request = URLRequest(url: page(origin: origin))
        DevAccess.stamp(&request)
        view.load(request)
        let end = ContinuousClock.now.advanced(by: longestWait)
        while ContinuousClock.now < end, !gate.refused {
            if let outcome = outcome(title: view.title) { return outcome }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return nil }
        }
        return .failed
    }

    /// Stops at an answer that is not the list, such as an older instance's 404.
    private final class ListGate: NSObject, WKNavigationDelegate {
        private(set) var refused = false

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
            refused = (response.response as? HTTPURLResponse)?.statusCode != 200
            return refused ? .cancel : .allow
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            refused = true
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { refused = true }
    }
}
