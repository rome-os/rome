import WebKit

/// Tells the web view what an app put in the new chat it is about to open
/// (`navigateRome({ path: "chat/new", draft, skill })`). The page says it only
/// in the event it sends the dashboard, never in the address it moves to.
enum NewChatScript {
    /// The message handler's name.
    static let handler = "romeNewChat"

    /// Runs in the page's own world, since an event's detail does not reach
    /// another. A frame of the page sends the event as a message.
    static let source = """
    (() => {
      const type = "rome:host-navigate";
      const tell = (detail) => {
        const text = (value) => (typeof value === "string" ? value : "");
        const state = detail?.path === "/chat" ? detail.state : null;
        try {
          window.webkit.messageHandlers.\(Self.handler).postMessage({ draft: text(state?.draft), skill: text(state?.skill) });
        } catch (e) {}
      };
      window.addEventListener(type, (event) => tell(event.detail), true);
      window.addEventListener("message", (event) => {
        if (event.origin === location.origin && event.data?.type === type) tell(event.data.detail);
      }, true);
    })();
    """

    /// The composer's text for a message with a skill picked: the skill as the
    /// command a message starts with, which the server reads.
    static func text(draft: String, skill: String) -> String {
        skill.isEmpty ? draft : "/\(skill) " + draft
    }

    /// Adds the script and its handler to `controller`. `onText` gets what the
    /// page's latest move hands over, empty when it is nothing.
    @MainActor static func install(in controller: WKUserContentController, onText: @escaping @MainActor (String) -> Void) {
        controller.add(NewChatHandler(onText: onText), contentWorld: .page, name: Self.handler)
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
    }

    /// Takes the handler out again, as the sheet closes.
    @MainActor static func remove(from controller: WKUserContentController) {
        controller.removeScriptMessageHandler(forName: handler, contentWorld: .page)
    }
}

/// Held by the content controller, so it holds nothing of the view.
@MainActor
private final class NewChatHandler: NSObject, WKScriptMessageHandler {
    let onText: @MainActor (String) -> Void

    init(onText: @escaping @MainActor (String) -> Void) {
        self.onText = onText
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let told = message.body as? [String: String]
        onText(NewChatScript.text(draft: told?["draft"] ?? "", skill: told?["skill"] ?? ""))
    }
}
