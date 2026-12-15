import Foundation

// Ask Rome on text selected in an app (docs/domains/chats.md#comment). The
// comment goes into the app's app main chat as a chip, and is sent as part of
// the message's text, the way the dashboard sends one: a block quote that ends
// with a link to the app's page, and its note under it. Its quote is no
// message, so it never goes as a `comments` entry.
enum AppQuote {
    /// Most characters an app quote keeps, as a reply's quote does
    /// (`REPLY_TO_TEXT_MAX_LENGTH`).
    static let maxLength = 1000

    /// `text` trimmed and cut to `maxLength` with an ellipsis; nil when
    /// nothing is left.
    static func text(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return trimmed.count > maxLength ? String(trimmed.prefix(maxLength - 1)) + "…" : trimmed
    }

    /// The comment Ask Rome makes of `text` selected on `page` of `app`, the
    /// page's address as the web view had it; nil when nothing is selected.
    static func comment(text: String, appId: String, name: String, page: URL?) -> CommentDraft? {
        guard let quote = self.text(text) else { return nil }
        let source = CommentDraft.App(appId: appId, name: name, page: self.page(of: page, appId: appId))
        return CommentDraft(quotes: [CommentDraft.Quote(messageId: "", text: quote, author: CommentDraft.App.author, name: name)], note: "", app: source)
    }

    /// The page as the dashboard names it, `/apps/<id>/…` for the web view's
    /// `/full/apps/<id>/…`, with its query. The app's home without one.
    static func page(of url: URL?, appId: String) -> String {
        let home = "/apps/\(component(appId))"
        guard let url, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return home }
        var path = parts.percentEncodedPath
        if path.hasPrefix("/full/apps/") { path.removeFirst("/full".count) }
        guard path.hasPrefix("/apps/") else { return home }
        return path + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")
    }

    /// The app's name and, on a page other than its home, the page's route:
    /// "Mirror · weekly".
    static func label(_ app: CommentDraft.App) -> String {
        let home = "/apps/\(component(app.appId))/"
        let path = app.page.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
        guard path.hasPrefix(home) else { return app.name }
        let route = path.dropFirst(home.count)
            .split(separator: "/")
            .map { String($0).removingPercentEncoding ?? String($0) }
            .joined(separator: "/")
        return route.isEmpty ? app.name : "\(app.name) · \(route)"
    }

    /// A comment from an app's page as Markdown: its quote as a block quote
    /// that ends with a link to the page, and its note under it.
    static func markdown(_ comment: CommentDraft, app: CommentDraft.App) -> String {
        let quote = comment.quotes.map(\.text).joined(separator: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? ">" : "> \($0)" }
            .joined(separator: "\n")
        let title = label(app).replacingOccurrences(of: #"([\[\]\\])"#, with: #"\\$1"#, options: .regularExpression)
        let link = app.page.unicodeScalars.map { scalar in
            scalar == "<" || scalar == ">" || CharacterSet.whitespacesAndNewlines.contains(scalar)
                ? String(scalar).addingPercentEncoding(withAllowedCharacters: []) ?? ""
                : String(scalar)
        }.joined()
        let note = comment.note.trimmingCharacters(in: .whitespacesAndNewlines)
        return ["\(quote)\n> — [\(title)](<\(link)>)", note].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// What a send carries: comments on messages stay comments, and comments
    /// from an app's page go ahead of `text`, each as Markdown.
    static func fold(text: String, comments: [CommentDraft]) -> (text: String, comments: [CommentDraft]) {
        let fromApps = comments.compactMap { comment in comment.app.map { markdown(comment, app: $0) } }
        guard !fromApps.isEmpty else { return (text, comments) }
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return ((fromApps + [typed]).filter { !$0.isEmpty }.joined(separator: "\n\n"), comments.filter { $0.app == nil })
    }

    /// One path segment, as `encodeURIComponent` writes it.
    private static func component(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
    }

    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}
