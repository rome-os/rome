import WebKit

/// What an app hands to the new chat it opens. The agent it may name is left
/// out: a new chat on the phone is always with Rome.
struct NewChatStart: Equatable, Sendable {
    /// The composer's text.
    var text = ""
    /// The project to work in, by its name in the projects folder.
    var projectPath: String?

    init() {}

    /// A picked skill goes first, as the command the server reads there.
    init(draft: String, skill: String, projectPath: String) {
        text = skill.isEmpty ? draft : "/\(skill) " + draft
        self.projectPath = projectPath.isEmpty ? nil : projectPath
    }
}

/// Tells the web view what an app put in the new chat it is about to open
/// (`navigateRome({ path: "chat/new", draft, … })`). The page says it only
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
          window.webkit.messageHandlers.\(Self.handler).postMessage({
            draft: text(state?.draft), skill: text(state?.skill), projectPath: text(state?.projectPath),
          });
        } catch (e) {}
      };
      window.addEventListener(type, (event) => tell(event.detail), true);
      window.addEventListener("message", (event) => {
        if (event.origin === location.origin && event.data?.type === type) tell(event.data.detail);
      }, true);
    })();
    """

    /// Adds the script and its handler to `controller`. `onStart` gets what
    /// the page's latest move hands over.
    @MainActor static func install(in controller: WKUserContentController, onStart: @escaping @MainActor (NewChatStart) -> Void) {
        controller.add(NewChatHandler(onStart: onStart), contentWorld: .page, name: Self.handler)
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
    let onStart: @MainActor (NewChatStart) -> Void

    init(onStart: @escaping @MainActor (NewChatStart) -> Void) {
        self.onStart = onStart
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // Any frame can post here, another site's too: only the app's page,
        // which passes on what its own frames send, is heard.
        guard message.frameInfo.isMainFrame, let told = message.body as? [String: String] else { return }
        onStart(NewChatStart(draft: told["draft"] ?? "", skill: told["skill"] ?? "", projectPath: told["projectPath"] ?? ""))
    }
}
