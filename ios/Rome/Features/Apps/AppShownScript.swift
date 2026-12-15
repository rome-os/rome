import WebKit

/// Tells the web view when an app's page shows the app. The page loads in
/// two steps: the dashboard's scripts, which end the page's own load, then the
/// app, which the dashboard mounts in its shadow root a moment later. The
/// sheet's loading bar waits for the second.
enum AppShownScript {
    /// The message handler's name.
    static let handler = "romeAppShown"

    /// How long the bar waits for the app after the page loaded, for a page
    /// that never says, such as an older instance's or a sign-in page.
    static let longestWait: Duration = .seconds(10)

    /// Shown once the app has mounted (its shadow root holds its first
    /// element), or once the page shows something else in its place, such as
    /// an error or an access panel: the page's `main` without an app in it.
    static let source = """
    (() => {
      const shown = () => {
        const app = document.querySelector("[data-app-id]");
        if (app) {
          const mount = app.shadowRoot && app.shadowRoot.getElementById("root");
          return !!(mount && mount.firstElementChild);
        }
        return !!document.querySelector("main");
      };
      const tell = () => {
        try { window.webkit.messageHandlers.\(Self.handler).postMessage(true); } catch (e) {}
      };
      if (shown()) { tell(); return; }
      // Watched a while past the bar's own wait, which counts from the load.
      const until = Date.now() + \(Int(Self.longestWait.components.seconds) * 2000);
      const timer = setInterval(() => {
        if (shown()) { clearInterval(timer); tell(); }
        else if (Date.now() > until) clearInterval(timer);
      }, 50);
    })();
    """

    /// Adds the script and its handler to `controller`; `onShown` runs on
    /// the main actor each time a page says it shows its app.
    @MainActor static func install(in controller: WKUserContentController, onShown: @escaping @MainActor () -> Void) {
        controller.add(AppShownHandler(onShown: onShown), contentWorld: .defaultClient, name: Self.handler)
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
    }

    /// Takes the handler out again, as the sheet closes.
    @MainActor static func remove(from controller: WKUserContentController) {
        controller.removeScriptMessageHandler(forName: handler, contentWorld: .defaultClient)
    }
}

/// Held by the content controller, so it holds nothing of the view.
@MainActor
final class AppShownHandler: NSObject, WKScriptMessageHandler {
    let onShown: @MainActor () -> Void

    init(onShown: @escaping @MainActor () -> Void) {
        self.onShown = onShown
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        onShown()
    }
}
