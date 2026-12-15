import Foundation
import Testing
import WebKit
@testable import Rome

/// The sheet's loading bar waits for the app itself, which the page mounts
/// after its own load.
@MainActor
@Suite(.serialized) struct AppShownScriptTests {
    /// Loads `html` with the script and answers whether the page said its
    /// app shows within `wait` after the page's own load. The waits are long
    /// because the whole suite shares the main actor in CI, which delays
    /// both the load and the message; a page that shows ends the wait early.
    private func shown(_ html: String, wait: Duration = .seconds(30)) async -> Bool {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        var told = false
        AppShownScript.install(in: configuration.userContentController) { told = true }
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: configuration)
        let loaded = PageLoad()
        view.navigationDelegate = loaded
        view.loadHTMLString(html, baseURL: URL(string: "https://rome.example/full/apps/notes"))
        // A first web view in the run starts its web process: allow for it.
        let start = ContinuousClock.now
        while !loaded.finished && ContinuousClock.now < start + .seconds(60) {
            try? await Task.sleep(for: .milliseconds(20))
        }
        let deadline = ContinuousClock.now + wait
        while !told && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
        AppShownScript.remove(from: configuration.userContentController)
        return loaded.finished && told
    }

    /// A page as the dashboard draws an app's: `main`, the host, its shadow
    /// root, and the app's first element added after `delay` ms, or never.
    private func appPage(mountAfter delay: Int?) -> String {
        let mount = delay.map { "setTimeout(() => root.append(document.createElement('div')), \($0));" } ?? ""
        return """
        <html><body><div id="root"><main><div data-app-id="notes"></div></main></div>
        <script>
          const root = document.createElement('div');
          root.id = 'root';
          document.querySelector('[data-app-id]').attachShadow({ mode: 'open' }).append(root);
          \(mount)
        </script></body></html>
        """
    }

    @Test func theAppShowsOnceItHasMounted() async {
        #expect(await shown(appPage(mountAfter: 300)))
    }

    @Test func aPageThatOnlyHoldsTheAppsPlaceIsNotShownYet() async {
        #expect(await !shown(appPage(mountAfter: nil), wait: .seconds(1)))
    }

    @Test func aPageInTheAppsPlaceShowsAtOnce() async {
        // An error or an access panel: the page's main, with no app in it.
        #expect(await shown("<html><body><div id='root'><main><p>Could not load</p></main></div></body></html>"))
    }
}

/// Says when a page has loaded.
@MainActor
private final class PageLoad: NSObject, WKNavigationDelegate {
    var finished = false

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished = true
    }
}
