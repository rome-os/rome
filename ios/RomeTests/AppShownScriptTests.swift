import Foundation
import Testing
import WebKit
@testable import Rome

/// The sheet's loading bar waits for the app itself, which the page mounts
/// after its own load. The tests wait for the page's events, not for a time:
/// in CI the whole suite shares the main actor, which can hold a load or a
/// message back for a minute. There, the first web view of a test process
/// can also never finish its load, while a fresh one does.
@MainActor
@Suite(.serialized, .timeLimit(.minutes(5))) struct AppShownScriptTests {
    /// A page as the dashboard draws an app's: `main`, the host and its
    /// shadow root, with the app's mount still empty.
    private let appPage = """
    <html><body><div id="root"><main><div data-app-id="notes"></div></main></div>
    <script>
      const mount = document.createElement('div');
      mount.id = 'root';
      document.querySelector('[data-app-id]').attachShadow({ mode: 'open' }).append(mount);
    </script></body></html>
    """

    /// A web view with the script that has loaded `html`; a fresh one when
    /// a load does not finish in 20 s.
    private func load(_ html: String) async throws -> (WKWebView, PageEvents) {
        var attempt = 0
        while true {
            attempt += 1
            let (view, events) = open(html)
            let start = ContinuousClock.now
            while !events.finished && (attempt == 3 || ContinuousClock.now < start + .seconds(20)) {
                try await Task.sleep(for: .milliseconds(50))
            }
            if events.finished { return (view, events) }
            AppShownScript.remove(from: view.configuration.userContentController)
        }
    }

    /// A web view with the script, loading `html`.
    private func open(_ html: String) -> (WKWebView, PageEvents) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let events = PageEvents()
        AppShownScript.install(in: configuration.userContentController) { [weak events] in events?.shown() }
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: configuration)
        view.navigationDelegate = events
        view.loadHTMLString(html, baseURL: URL(string: "https://rome.example/full/apps/notes"))
        return (view, events)
    }

    @Test func theAppShowsOnceItHasMounted() async throws {
        // Mount in the page after load. Waiting for the main actor to ask WebKit
        // to mount can outlast the script's observer on a busy simulator.
        let (view, events) = try await load(appPage + """
        <script>
          window.addEventListener('load', () => {
            const root = document.querySelector('[data-app-id]').shadowRoot.getElementById('root');
            root.append(document.createElement('div'));
          });
        </script>
        """)
        try await events.shownToView()
        #expect(events.told)
        AppShownScript.remove(from: view.configuration.userContentController)
    }

    @Test func aPageThatOnlyHoldsTheAppsPlaceIsNotShownYet() async throws {
        let (view, events) = try await load(appPage)
        try await Task.sleep(for: .seconds(1))

        #expect(!events.told)
        AppShownScript.remove(from: view.configuration.userContentController)
    }

    @Test func aPageInTheAppsPlaceShowsAtOnce() async throws {
        // An error or an access panel: the page's main, with no app in it.
        let (view, events) = try await load("<html><body><div id='root'><main><p>Could not load</p></main></div></body></html>")

        try await events.shownToView()
        #expect(events.told)
        AppShownScript.remove(from: view.configuration.userContentController)
    }
}

/// What a test page has done: loaded, and said its app shows.
@MainActor
private final class PageEvents: NSObject, WKNavigationDelegate {
    private(set) var finished = false
    private(set) var told = false

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished = true
    }

    func shown() {
        told = true
    }

    func shownToView() async throws {
        while !told { try await Task.sleep(for: .milliseconds(50)) }
    }
}
