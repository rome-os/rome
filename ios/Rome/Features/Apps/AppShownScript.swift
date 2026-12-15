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
    /// Changes to the page and to the app's shadow root are watched as they
    /// happen; a slow poll catches a shadow root attached without a change
    /// to the page. Both stop once the app shows, or a while past the bar's
    /// own wait, which counts from the load.
    static let source = """
    (() => {
      let done = false;
      const watched = new WeakSet();
      const check = () => {
        if (done) return;
        const app = document.querySelector("[data-app-id]");
        if (app) {
          const root = app.shadowRoot;
          if (root && !watched.has(root)) {
            watched.add(root);
            observer.observe(root, { childList: true, subtree: true });
          }
          const mount = root && root.getElementById("root");
          if (!mount || !mount.firstElementChild) return;
        } else if (!document.querySelector("main")) {
          return;
        }
        stop();
        try { window.webkit.messageHandlers.\(Self.handler).postMessage(true); } catch (e) {}
      };
      const observer = new MutationObserver(check);
      const timer = setInterval(check, 100);
      const limit = setTimeout(() => stop(), \(Int(Self.longestWait.components.seconds) * 2000));
      const stop = () => {
        done = true;
        observer.disconnect();
        clearInterval(timer);
        clearTimeout(limit);
      };
      observer.observe(document, { childList: true, subtree: true });
      check();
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
