import Foundation
import SwiftUI

/// What the phone needs to know about the instance's apps, kept apart from
/// the screens so it can be tested.
enum AppLinks {
    /// The apps the guardian made or installed: not the ones that ship with
    /// Rome, not those off the dashboard's launcher. The web splits them the same way.
    static func mine(_ apps: [InstalledApp]) -> [InstalledApp] {
        apps.filter { app in
            guard let origin = app.origin, origin != "builtin" else { return false }
            return isInLauncher(app)
        }
    }

    /// The server's `isInLauncher`. An older server leaves it out, and the
    /// app keeps that server's rule: off for `user-skills` and for an app that
    /// sets `hideInLauncher`.
    static func isInLauncher(_ app: InstalledApp) -> Bool {
        app.isInLauncher ?? (app.hideInLauncher != true && app.id != "user-skills")
    }

    /// The app's full-screen page on the instance: its `fullHref`, or
    /// `/full/apps/<id>` built the way the server builds it.
    static func fullURL(origin: URL, app: InstalledApp) -> URL? {
        let path: String
        if let href = app.fullHref, href.hasPrefix("/") {
            path = href
        } else {
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
            guard let segment = app.id.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
            path = "/full/apps/\(segment)"
        }
        return URL(string: APIClient.originString(origin) + path)
    }

    /// Whether a page of the instance belongs in the sheet of `app`: the app's
    /// own full page and what is under it, what the instance's API serves it
    /// (a download, a sign-in it starts), and the sign-in page an expired
    /// session lands on. Not the dashboard, whose sidebar leads to the list
    /// of apps and the store.
    static func isPage(_ url: URL, of app: InstalledApp) -> Bool {
        guard ["http", "https"].contains(url.scheme?.lowercased()) else { return true }
        let path = url.path(percentEncoded: true)
        if path == "/login" || path.hasPrefix("/api/") { return true }
        if let home = app.fullHref, path == home || path.hasPrefix(home + "/") { return true }
        let parts = path.split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }
        return parts.count >= 3 && parts[0] == "full" && parts[1] == "apps" && parts[2] == app.id
    }

    /// `url` as a page of `app`'s own full page, when it names the page the
    /// dashboard shows that app on: `/apps/<id>/…`, the link apps make to
    /// themselves. Nil for anything else.
    static func ownPage(_ url: URL, of app: InstalledApp, origin: URL) -> URL? {
        guard case .app(let id, let start) = chatLink(url, origin: origin, apps: [app]), id == app.id else { return nil }
        return start ?? fullURL(origin: origin, app: app)
    }

    /// Whether `url` is the dashboard's blank chat, which an app opens to hand
    /// a message over (`NewChatScript`).
    static func isNewChat(_ url: URL, origin: URL) -> Bool {
        staysInApp(url, origin: origin) && ["/chat", "/chat/"].contains(url.path(percentEncoded: true))
    }

    /// Whether a frame inside an app's page may show `url`: another site, or
    /// what the instance's API or an app's files serve. No page of the
    /// dashboard, not the app's own either: its router could move on to any
    /// other page with no load and no new address for the view to see.
    static func mayFrame(_ url: URL, origin: URL) -> Bool {
        guard ["http", "https"].contains(url.scheme?.lowercased()), staysInApp(url, origin: origin) else { return true }
        let path = url.path(percentEncoded: true)
        return path.hasPrefix("/app-assets/") || path.hasPrefix("/api/")
    }

    /// Where a link in chat text goes.
    enum ChatLink: Equatable {
        /// One of the instance's apps, in its sheet. `start` is the app's own
        /// page the link names, when it names one past the app's first.
        case app(id: String, start: URL? = nil)
        /// A chat by its server id: the main Chat, a topic chat or a task
        /// chat. `page` is the link on the instance, for a chat the app does
        /// not open.
        case chat(id: String, page: URL?)
        /// A file of the instance, opened on the phone.
        case file(LinkedFile)
        /// A file on the instance's disk that no route serves.
        case unopenableFile
        /// Settings → Connections, the app's own: the list, or with `service`
        /// the page of what the link names after it, a kind or an account by
        /// its id. `page` is the link on the instance.
        case connections(service: String?, page: URL?)
        /// Any other page of the instance, the dashboard's: Safari.
        case page(URL)
        /// Another site: Safari.
        case external
        /// `mailto:`, `tel:` and the like: the system.
        case system
    }

    /// Classifies a link the Concierge wrote. A relative link, as Markdown
    /// gives `/apps/<id>`, is on the instance. `/apps/<id>`, `/full/apps/<id>`
    /// and an app's own `fullHref` name that app, and anything after the id
    /// names a page of it. `/chat/<id>` names a chat, `/message` the main
    /// Chat, and
    /// `/settings/connections/<id>` a connection. `/projects/…` and
    /// `/memory/…` files and `/api/assets/…` are files to download. A path on
    /// the instance's disk, absolute or `file://`, is the project or memory
    /// file it names, else a file the phone cannot open.
    static func chatLink(_ url: URL, origin: URL?, apps: [InstalledApp]) -> ChatLink {
        let page: URL?
        let path: String
        let tail: String
        switch url.scheme?.lowercased() {
        case nil:
            let components = URLComponents(string: url.relativeString)
            page = origin.flatMap { URL(string: url.relativeString, relativeTo: $0)?.absoluteURL }
            path = components?.percentEncodedPath ?? url.relativeString
            tail = (components?.percentEncodedQuery.map { "?" + $0 } ?? "") + (components?.percentEncodedFragment.map { "#" + $0 } ?? "")
        case "http", "https":
            guard let origin, staysInApp(url, origin: origin) else { return .external }
            page = url
            path = url.path(percentEncoded: true)
            tail = (url.query(percentEncoded: true).map { "?" + $0 } ?? "") + (url.fragment(percentEncoded: true).map { "#" + $0 } ?? "")
        case "file":
            return diskFile(url.path(percentEncoded: false), origin: origin).map(ChatLink.file) ?? .unopenableFile
        default:
            return .system
        }
        if let named = app(path: path, apps: apps) {
            let (id, rest) = named
            let place = (rest.isEmpty ? "" : "/" + rest) + tail
            let start = place.isEmpty ? nil : origin.flatMap { origin in
                id.addingPercentEncoding(withAllowedCharacters: segmentAllowed).flatMap {
                    URL(string: APIClient.originString(origin) + "/full/apps/\($0)" + place)
                }
            }
            return .app(id: id, start: start)
        }
        let decoded = path.removingPercentEncoding ?? path
        let parts = decoded.split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        if parts.count == 2, parts[0] == "chat", !parts[1].isEmpty {
            return .chat(id: parts[1], page: page)
        }
        if parts == ["message"] { return .chat(id: conciergeChatID, page: page) }
        if let settings = connections(path: path, page: page) { return settings }
        if let file = routeFile(decoded, origin: origin) ?? diskFile(decoded, origin: origin) { return .file(file) }
        if let first = parts.first, diskRoots.contains(first) { return .unopenableFile }
        return page.map(ChatLink.page) ?? .system
    }

    private static let segmentAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    /// What a path under Settings → Connections names; nil when it is none.
    /// App keys are not a connection: they moved to the web's Advanced tab.
    private static func connections(path: String, page: URL?) -> ChatLink? {
        let parts = path.split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }
        guard parts.count == 2 || parts.count == 3, parts[0] == "settings", parts[1] == "connections" else { return nil }
        guard parts.count == 3 else { return .connections(service: nil, page: page) }
        return parts[2] == "app-keys" ? nil : .connections(service: parts[2], page: page)
    }

    /// The first folder of a path that is on a disk, never a page of the
    /// dashboard: a link under one that names no project or memory file
    /// cannot be opened.
    private static let diskRoots: Set<String> = [
        "Users", "home", "root", "tmp", "private", "var", "opt", "mnt", "srv", "Volumes", "workspace", "etc", "usr",
    ]

    /// The app a path on the instance opens, if any, and the rest of the path
    /// after its id, percent-encoded: a page of the app.
    private static func app(path: String, apps: [InstalledApp]) -> (String, String)? {
        let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
        if let app = apps.first(where: { $0.fullHref.map { $0 == trimmed || $0 == path } ?? false }) { return (app.id, "") }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        let at: Int
        if parts.count >= 2, parts[0] == "apps" {
            at = 1
        } else if parts.count >= 3, parts[0] == "full", parts[1] == "apps" {
            at = 2
        } else {
            return nil
        }
        guard let id = parts[at].removingPercentEncoding, !id.isEmpty else { return nil }
        return (id, parts[(at + 1)...].joined(separator: "/"))
    }

    /// A file a route of the instance serves: a path under `/projects/` or
    /// `/memory/`, which `/resolve` later tells from a folder, and
    /// `/api/assets/<file>`. `path` is percent-decoded.
    private static func routeFile(_ path: String, origin: URL?) -> LinkedFile? {
        for folder in ["projects", "memory"] where path.hasPrefix("/\(folder)/") {
            let logical = String(path.dropFirst()).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard logical.count > folder.count else { return nil }
            let name = (logical as NSString).lastPathComponent
            let encoded = logical.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? logical
            return LinkedFile(
                apiPath: "/\(folder)/download",
                query: "path=" + APIClient.strictQueryValue(logical),
                name: name,
                logicalPath: logical,
                page: origin.flatMap { URL(string: APIClient.originString($0) + "/" + encoded) }
            )
        }
        let name = (path as NSString).lastPathComponent
        if path.hasPrefix("/api/assets/"), !path.dropFirst("/api/assets/".count).contains("/"),
           name.range(of: #"\.[A-Za-z0-9]{1,8}$"#, options: .regularExpression) != nil {
            guard let encoded = name.addingPercentEncoding(withAllowedCharacters: segmentAllowed) else { return nil }
            return LinkedFile(apiPath: "/assets/" + encoded, query: nil, name: name)
        }
        return nil
    }

    /// The project or memory path a path on the instance's disk names: one in
    /// `.rome/<profile>/projects/` or `.rome/<profile>/memory/`, where an
    /// instance keeps them unless it was set up with other folders.
    private static func diskFile(_ path: String, origin: URL?) -> LinkedFile? {
        let parts = path.split(separator: "/").map(String.init)
        guard let rome = parts.firstIndex(of: ".rome"), rome + 3 < parts.count,
              ["projects", "memory"].contains(parts[rome + 2]) else { return nil }
        return routeFile("/" + parts[(rome + 2)...].joined(separator: "/"), origin: origin)
    }

    /// Whether a link stays in the app's web view: only the instance's own
    /// origin, which alone gets the session cookie. Anything else opens in Safari.
    static func staysInApp(_ url: URL, origin: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "about", "blob", "data": return true
        case "http", "https":
            func port(_ url: URL) -> Int? { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
            return url.scheme?.lowercased() == origin.scheme?.lowercased()
                && url.host()?.lowercased() == origin.host()?.lowercased()
                && port(url) == port(origin)
        default: return false
        }
    }
}

/// A file a chat links to, downloaded with the session.
struct LinkedFile: Hashable, Sendable {
    /// The path after `/api` that serves it.
    let apiPath: String
    /// The request's query, percent-encoded.
    let query: String?
    /// Its file name, as Quick Look and the share sheet show it.
    let name: String
    /// A project or memory path, `projects/…` or `memory/…`, which may name
    /// a folder: `/<its folder>/resolve` says which before it is downloaded.
    var logicalPath: String? = nil
    /// The dashboard's page for it, which a folder opens.
    var page: URL? = nil
    /// What it previews as, when the server said; else its name says.
    var kind: FileKind? = nil

    var previewKind: FileKind { kind ?? FileKind(name: name) }
}

/// What a linked project or memory path names on the instance.
enum LinkedFileKind: Sendable {
    case file, folder, missing
}

/// Text put into a composer that may already hold a draft: what another app shared.
enum ComposerPrefill {
    /// The draft stays and the prompt goes after it on a new line; an empty
    /// draft gives way to the prompt. A draft already ending with the prompt,
    /// as after a second tap, stays as it is.
    static func merged(draft: String, prompt: String) -> String {
        let kept = draft.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression)
        if kept.isEmpty { return prompt }
        let wanted = prompt.trimmingCharacters(in: .whitespaces)
        if kept.hasSuffix(wanted) { return draft }
        return kept + "\n" + prompt
    }
}
