import UIKit
import WebKit

// Ask Rome on text selected in an app's sheet (docs/domains/chats.md#comment):
// first in the edit menu WebKit shows for a selection, as in a bubble. The
// item is only ever added to WebKit's menu, never in place of one of its
// items, and whatever goes wrong (no selection read, no edit group, a page
// that blocks the script) leaves the menu, the scrolling and the taps exactly
// as WebKit has them: Ask Rome just does not show.

/// The app's web view. Everything is WebKit's own but one item in the edit
/// menu of a selection.
final class AskRomeWebView: WKWebView {
    /// What Ask Rome does with the selected text and the page it is on; nil
    /// where the sheet takes no comments, and the menu is WebKit's alone.
    var onAskRome: ((String, URL?) -> Void)?
    /// The text selected in the page, as its script last told it; empty when
    /// nothing is, or when the script never ran.
    var selectedText = ""
    /// Whether the selection script was added to this view's page.
    var readsSelection = false
    /// Whether the script has told anything on the page shown: it runs, and
    /// its word reaches the view.
    var scriptTold = false

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        // Only beside WebKit's own edit group, ahead of it, the way a bubble
        // shows it. Without that group there is no item: nothing else moves.
        guard builder.system == .context, offersAskRome(editMenu: builder.menu(for: .standardEdit)),
              let item = askRomeItem()
        else { return }
        builder.insertSibling(UIMenu(options: .displayInline, children: [item]), beforeMenu: .standardEdit)
    }

    /// Whether the edit menu offers Ask Rome: where the sheet takes comments,
    /// and text is selected, as the script told or as WebKit's Copy shows.
    /// Copy is there at once, while the script's word may still be on its way;
    /// it counts only on a page whose script is known to run.
    func offersAskRome(editMenu: UIMenu?) -> Bool {
        guard onAskRome != nil, let editMenu else { return false }
        if AppQuote.text(selectedText) != nil { return true }
        return scriptTold && editMenu.children.contains { ($0 as? UICommand)?.action == #selector(UIResponderStandardEditActions.copy(_:)) }
    }

    /// The item. It reads the selection again when pressed, and falls back to
    /// what the script last told; with neither, it does nothing.
    func askRomeItem() -> UIAction? {
        guard onAskRome != nil else { return nil }
        return UIAction(title: CommentCopy.askRome, image: UIImage(systemName: "text.bubble")) { [weak self] _ in
            guard let view = self else { return }
            let told = view.selectedText
            Task { @MainActor in
                let now = try? await view.callAsyncJavaScript(AppSelectionScript.readNow, contentWorld: .defaultClient) as? String
                guard let text = now.flatMap(AppQuote.text) ?? AppQuote.text(told) else { return }
                view.onAskRome?(text, view.url)
            }
        }
    }
}

/// Tells the web view what the page has selected. It runs in its own script
/// world, which the page's scripts cannot reach, and only reads.
enum AppSelectionScript {
    /// The message handler's name.
    static let handler = "romeAskRome"

    /// The text selected, cut to a few thousand characters, told when a
    /// selection starts and again once it rests; empty when none is. An app's
    /// own text sits in its shadow root, which `getComposedRanges` reads where
    /// `toString` comes up empty, and a field's selection is read from it.
    static let source = """
    (() => {
      const post = (text) => {
        try { window.webkit.messageHandlers.\(Self.handler).postMessage(text); } catch (e) {}
      };
      const read = () => {
        try {
          // Text selected in a field of the app, which the selection leaves out.
          let active = document.activeElement;
          while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
          if (active && (active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && /^(text|search|url|tel|email)$/i.test(active.type)))
              && typeof active.selectionStart === "number" && active.selectionEnd > active.selectionStart) {
            return active.value.slice(active.selectionStart, active.selectionEnd).slice(0, 4000);
          }
          const selection = document.getSelection();
          if (!selection || selection.rangeCount === 0) return "";
          let text = selection.toString();
          if (!text.trim() && typeof selection.getComposedRanges === "function") {
            const roots = Array.from(document.querySelectorAll("[data-app-id]"))
              .map((host) => host.shadowRoot)
              .filter(Boolean);
            let ranges;
            try { ranges = selection.getComposedRanges({ shadowRoots: roots }); }
            catch (e) { ranges = selection.getComposedRanges(...roots); }
            const composed = ranges && ranges[0];
            if (composed && !composed.collapsed) {
              const range = document.createRange();
              range.setStart(composed.startContainer, composed.startOffset);
              range.setEnd(composed.endContainer, composed.endOffset);
              text = range.toString();
            }
          }
          return text.slice(0, 4000);
        } catch (e) {
          return "";
        }
      };
      window.__romeAskRomeRead = read;
      let timer = 0;
      let last = "";
      const tell = () => {
        const text = read();
        if (text !== last) { last = text; post(text); }
      };
      document.addEventListener("selectionchange", () => {
        clearTimeout(timer);
        // A new selection is told at once, for the menu that comes up with
        // it; a selection being dragged, or a caret moving, once it rests.
        const selection = document.getSelection();
        if (!last && selection && !selection.isCollapsed) tell();
        else timer = setTimeout(tell, 60);
      });
      // The view learns the script runs on this page.
      post("");
    })();
    """

    /// The selection now, read by the script's own function; empty without it.
    static let readNow = "return typeof window.__romeAskRomeRead === \"function\" ? window.__romeAskRomeRead() : \"\";"

    /// Adds the script and its handler to `controller`. The handler tells the
    /// web view set as its `view`.
    @MainActor static func install(in controller: WKUserContentController) -> AppSelectionHandler {
        let handler = AppSelectionHandler()
        controller.add(handler, contentWorld: .defaultClient, name: Self.handler)
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
        return handler
    }

    /// Takes them out again, as the sheet closes.
    @MainActor static func remove(from controller: WKUserContentController) {
        controller.removeScriptMessageHandler(forName: handler, contentWorld: .defaultClient)
    }
}

/// Hands the script's text to the web view. Held by the content controller,
/// so it holds the view weakly.
@MainActor
final class AppSelectionHandler: NSObject, WKScriptMessageHandler {
    weak var view: AskRomeWebView?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        view?.scriptTold = true
        view?.selectedText = message.body as? String ?? ""
    }
}
