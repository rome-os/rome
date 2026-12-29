import Foundation
import SwiftUI
import Testing
import WebKit
@testable import Rome

/// An app that starts a chat says its message only in the event it sends the
/// dashboard, whose router then moves the page to `/chat`.
@MainActor
@Suite(.serialized, .timeLimit(.minutes(5))) struct NewChatScriptTests {
    /// The page moves on as the dashboard does: the event, then the address,
    /// whose history state the dashboard clears at once.
    private func handedOver(_ state: String) async throws -> (URL, NewChatStart) {
        let html = """
        <html><body><main></main><script>
          addEventListener("rome:host-navigate", (e) => {
            history.pushState({ usr: e.detail.state }, "", e.detail.path);
            history.replaceState(null, "", e.detail.path);
          });
          addEventListener("load", () => dispatchEvent(new CustomEvent("rome:host-navigate", { detail: { path: "/chat", state: \(state) } })));
        </script></body></html>
        """
        let origin = URL(string: "https://rome.example")!
        // The first web view of a test process can never finish its load.
        while true {
            var left: (URL, NewChatStart)?
            let page = AppWebView(
                url: nil, app: InstalledApp(id: "notes"), origin: origin, cookie: nil, theme: "system", style: .light,
                language: "en", reloads: 0, progress: .constant(0), failed: .constant(false), onLeave: { left = ($0, $1) }
            )
            let coordinator = page.makeCoordinator()
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            NewChatScript.install(in: configuration.userContentController) { [weak coordinator] in coordinator?.newChat = $0 }
            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: configuration)
            coordinator.observe(view)
            view.loadHTMLString(html, baseURL: origin.appending(path: "full/apps/notes"))
            let start = ContinuousClock.now
            while left == nil, ContinuousClock.now < start + .seconds(20) { try await Task.sleep(for: .milliseconds(50)) }
            NewChatScript.remove(from: configuration.userContentController)
            if let left { return left }
        }
    }

    @Test func whatTheAppHandsOverGoesWithTheNewChat() async throws {
        let (url, start) = try await handedOver(#"{ draft: "Import this one", skill: "skills:import-skill", projectPath: "site" }"#)
        #expect(url.path() == "/chat")
        #expect(start.text == "/skills:import-skill Import this one")
        #expect(start.projectPath == "site")
        #expect(try await handedOver("undefined").1 == NewChatStart())
    }
}
