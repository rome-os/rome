import AuthenticationServices
import Foundation
import UIKit

// A connect card's client side, as the web dashboard's `lib/connect-card.ts`
// runs it: read the Concierge's connector list again, start the service's
// connection from the entry it gives now, send the guardian where they
// connect it, then watch the list until the service works. Every service
// difference comes from the entry.

/// A call on this Rome: whether it answered 2xx, and its JSON body.
struct ConnectReply: Sendable {
    let ok: Bool
    let body: JSONValue
}

/// How a connected service stands, and so the one step that fixes it:
/// none, a setting changed on the platform, or a reconnect
/// (docs/design/connections.md).
enum ConnectorStatus: Sendable, Equatable {
    case working
    case needsSetup([NeededSetting])
    case broken

    /// A setting on the platform that stops some or all of what the
    /// connection does.
    struct NeededSetting: Sendable, Equatable {
        /// Which setting, such as `github-app.install`, for wording it here.
        let id: String
        /// The values its wording names, such as `login`.
        var params: [String: String] = [:]
        /// The instance's English wording, for an `id` this app does not know.
        let text: String
        /// The platform's page where it is changed.
        var url: URL? = nil
    }

    /// An older instance's `state`: `working`, `broken`, or nil.
    init?(state: String?) {
        switch state {
        case "working": self = .working
        case "broken": self = .broken
        default: return nil
        }
    }

    /// `status` as the instance sends it; nil for null and for a state this
    /// app does not know.
    init?(json value: JSONValue) {
        switch value["state"]?.string {
        case "working": self = .working
        case "broken": self = .broken
        case "needs-setup":
            self = .needsSetup((value["settings"]?.array ?? []).compactMap { setting in
                guard let id = setting["id"]?.string, let text = setting["text"]?.string else { return nil }
                var params: [String: String] = [:]
                for (key, param) in setting["params"]?.object ?? [:] { params[key] = param.string }
                return NeededSetting(id: id, params: params, text: text, url: setting["url"]?.string.flatMap(URL.init(string:)))
            })
        default: return nil
        }
    }
}

/// One service in `GET /api/concierge/connectors`, as a connect card reads it.
struct ConnectorState: Sendable, Equatable {
    let service: String
    /// `working`, `broken`, or nil when not connected.
    let state: String?
    let account: String?
    let connect: MessagePart.ConnectEntry?
    /// `capabilities.watch`: whether the service delivers what is followed
    /// there. Nil where the entry has none.
    var watch: Watch? = nil
    /// The service's name as people read it. Nil from an older instance.
    var label: String? = nil
    /// Its mark's files.
    var iconURLs: ConnectorIconURLs? = nil
    /// `connection` for Rome's own, `composio` for a Composio toolkit. A
    /// toolkit and a connection may share a service name.
    var origin: String? = nil
    /// The Rome connection's id, for one that exists.
    var connectionId: String? = nil
    /// How the service stands and the one step that fixes it, as the
    /// instance answers it. Nil when not connected. An instance that predates
    /// `status` sends only `state`, which reads as working or broken.
    var status: ConnectorStatus? = nil

    /// A service's watch capability, as a follow row reads it.
    struct Watch: Sendable, Equatable {
        /// `unlocked`, `needs-auth`, `needs-subscription` or `unsupported`.
        var state: String
        /// Unlocked, yet delivering less for now (`degradation`).
        var degraded = false
        /// Each followed target's state there: `active`, `off` or `unavailable`.
        var follows: [String: String] = [:]

        /// Whether it delivers now.
        var ready: Bool { state == "unlocked" && !degraded }
    }

    var working: Bool { state == "working" }
    var broken: Bool { state == "broken" }
    var name: String { label ?? service }
    /// The kind of entry: its origin and its service.
    var kindKey: String { "\(origin ?? "")/\(service)" }
    /// One entry of the list. A kind may hold several accounts, such as two
    /// Telegram bots, so a connection adds its own id.
    var key: String { connectionId.map { "\(kindKey)#\($0)" } ?? kindKey }

    init(service: String, state: String?, account: String? = nil, connect: MessagePart.ConnectEntry? = nil, watch: Watch? = nil, label: String? = nil, iconURLs: ConnectorIconURLs? = nil, origin: String? = nil, connectionId: String? = nil, status: ConnectorStatus? = nil) {
        self.service = service
        self.state = state
        self.account = account
        self.connect = connect
        self.watch = watch
        self.label = label
        self.iconURLs = iconURLs
        self.origin = origin
        self.connectionId = connectionId
        self.status = status ?? ConnectorStatus(state: state)
    }

    init?(json value: JSONValue) {
        guard let service = value["service"]?.string else { return nil }
        self.service = service
        state = value["state"]?.string
        account = value["account"]?.string
        label = value["label"]?.string
        iconURLs = ConnectorIconURLs(json: value)
        origin = value["origin"]?.string
        connectionId = value["connectionId"]?.string
        connect = value["connect"].flatMap { $0 == .null ? nil : MessagePart.ConnectEntry(json: $0) }
        // A state this app does not know yet reads as `state` says.
        status = value["status"].flatMap(ConnectorStatus.init(json:)) ?? ConnectorStatus(state: state)
        if let watch = value["capabilities"]?["watch"], let state = watch["state"]?.string {
            var follows: [String: String] = [:]
            for follow in watch["follows"]?.array ?? [] {
                if let target = follow["target"]?.string, let state = follow["state"]?.string { follows[target] = state }
            }
            let degradation = watch["degradation"]
            self.watch = Watch(state: state, degraded: degradation != nil && degradation != .null, follows: follows)
        }
    }

    /// A follow row's state. The task list says it (`off`, `active`, or,
    /// from sources Rome read moments before, `unavailable`); the connector
    /// list only adds `unavailable`, when it shows the follow's service cannot
    /// deliver it. It never turns a follow on or off: its read can be older
    /// than the list. As the web reads it (`followStateWith`).
    static func followState(_ follow: TaskListItem.Follow, in connectors: [ConnectorState]?) -> String {
        guard follow.state == "active", let connectors else { return follow.state }
        // A service the list does not name may be one connected since it was read.
        guard let watch = connectors.first(where: { $0.service == follow.source })?.watch else { return follow.state }
        return watch.follows[follow.target] == "unavailable" || !watch.ready ? "unavailable" : follow.state
    }
}

/// What a connect card shows.
enum ConnectPhase: Equatable, Sendable {
    case idle
    case connecting
    case connected(account: String?)
    /// A reason to show, or nil for "Not connected yet".
    case failed(String?)
}

/// Where the guardian finishes connecting: a browser over the app.
@MainActor
protocol ConnectBrowser: AnyObject {
    /// Shows `url`, replacing a page already shown.
    func open(_ url: URL)
    func close()
}

/// The web's timings: a check every 2.5 seconds, about two minutes in all.
enum ConnectTiming {
    static let interval: Duration = .milliseconds(2500)
    static let attempts = 48
    static let signInPoll: Duration = .seconds(1)
}

/// Runs one connect, from a card's tap to Connected or a reason.
@MainActor
struct ConnectRunner {
    let backend: RomeBackend
    let browser: ConnectBrowser
    /// The dashboard's page, for an entry that only the dashboard can start.
    let openDashboard: (URL) -> Void
    /// The instance's web origin, for the dashboard and relative links.
    let origin: URL?
    var sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    var interval = ConnectTiming.interval
    var attempts = ConnectTiming.attempts

    /// Where a connect entry that needs the guardian's own page sends them.
    nonisolated static let settingsConnectionsPath = "/settings/connections"

    enum Failure: Error, Equatable {
        case reason(String)
    }

    /// Starts connecting `service` and waits until it works. Tells Chat in
    /// `chatId` once it does, so it goes on without the guardian typing.
    /// `origin` picks between a connection and a toolkit of the same name.
    func run(service: String, chatId: String?, origin entryOrigin: String? = nil) async -> ConnectPhase {
        defer { browser.close() }
        let readConnector = { await self.readConnector(service, origin: entryOrigin) }
        do {
            guard let fresh = await readConnector() else {
                return .failed(String(localized: "Could not check the connection"))
            }
            if fresh.working {
                await tell(chatId, service)
                return .connected(account: fresh.account)
            }
            // The saved entry only draws the card: a sign-in done since must not be undone.
            let connectedAlready = try await start(fresh.connect ?? .dashboard)
            if connectedAlready {
                await tell(chatId, service)
                return .connected(account: await readConnector()?.account)
            }
            for _ in 0..<attempts {
                await sleep(interval)
                if Task.isCancelled { return .idle }
                if let now = await readConnector(), now.working {
                    await tell(chatId, service)
                    return .connected(account: now.account)
                }
            }
            return .failed(nil)
        } catch Failure.reason(let reason) {
            return .failed(reason)
        } catch {
            return .failed(nil)
        }
    }

    /// The connector list's entry for `service` now, from `origin` when it
    /// is named, or nil when the list cannot be read or has none.
    func readConnector(_ service: String, origin: String? = nil) async -> ConnectorState? {
        guard let list = try? await backend.connectors() else { return nil }
        return list.first { $0.service == service && (origin == nil || $0.origin == origin) }
    }

    /// Sends the guardian where they connect. True when the service turns out
    /// connected already.
    private func start(_ entry: MessagePart.ConnectEntry) async throws -> Bool {
        switch entry {
        case .romeOAuth(let url, let available, let reason):
            guard available, let link = Self.webURL(url, origin: origin) else {
                throw Failure.reason(reason ?? String(localized: "Cannot be connected here"))
            }
            // The instance's own start, asked with this app's session: opened
            // in the sign-in sheet it would come with no session, and the
            // instance would take it for a sign-in to Rome, not a connect.
            if let start = Self.oauthStart(link, origin: origin) {
                let redirect: String
                do {
                    redirect = try await backend.startOAuth(provider: start.provider, reconnect: start.reconnect)
                } catch {
                    throw Failure.reason(String(localized: "Connection did not start"))
                }
                guard let page = Self.webURL(redirect, origin: origin) else {
                    throw Failure.reason(String(localized: "Connection did not start"))
                }
                browser.open(page)
                return false
            }
            browser.open(link)
            return false
        case .composio(let method, let path, let body, let needsLogin, let login):
            if needsLogin {
                guard let login else { throw Failure.reason(String(localized: "This sign-in cannot start here")) }
                try await signIn(method: login.method, path: login.path)
            }
            guard let apiPath = Self.apiPath(path) else {
                throw Failure.reason(String(localized: "This connection cannot start here"))
            }
            let started = try await backend.connectCall(method: method, apiPath: apiPath, body: body)
            if started.body["alreadyConnected"]?.bool == true { return true }
            guard started.ok, let link = Self.linkOf(started.body, origin: origin) else {
                throw Failure.reason(Self.errorOf(started.body, fallback: String(localized: "Connection did not start")))
            }
            browser.open(link)
            return false
        case .dashboard:
            if let origin { openDashboard(origin.appending(path: String(Self.settingsConnectionsPath.dropFirst()))) }
            return false
        }
    }

    /// Signs in to the service's broker first. The sign-in answers a link and a
    /// key; the completion call waits for the guardian to finish, so it is asked
    /// again while it says they have not.
    private func signIn(method: String, path: String) async throws {
        guard let start = Self.apiPath(path) else { throw Failure.reason(String(localized: "This sign-in cannot start here")) }
        let started = try await backend.connectCall(method: method, apiPath: start, body: nil)
        guard started.ok, let link = Self.linkOf(started.body, origin: origin) else {
            throw Failure.reason(Self.errorOf(started.body, fallback: String(localized: "Sign-in did not start")))
        }
        browser.open(link)
        guard let cliKey = started.body["cliKey"]?.string else { return }
        let complete = start.hasSuffix("/start") ? String(start.dropLast("/start".count)) + "/complete" : start
        // As long as the whole wait for the service, as on the web.
        let rounds = Int((Double(attempts) * interval.seconds) / max(ConnectTiming.signInPoll.seconds, 0.001))
        for _ in 0..<max(rounds, 1) {
            if Task.isCancelled { throw CancellationError() }
            let done = try await backend.connectCall(method: "POST", apiPath: complete, body: .object(["cliKey": .string(cliKey)]))
            if done.ok { return }
            guard done.body["error"]?.string == "login_not_authorized" else {
                throw Failure.reason(Self.errorOf(done.body, fallback: String(localized: "Sign-in failed")))
            }
            await sleep(ConnectTiming.signInPoll)
        }
        throw Failure.reason(String(localized: "Sign-in timed out"))
    }

    private func tell(_ chatId: String?, _ service: String) async {
        guard let chatId else { return }
        await backend.notifyServiceConnected(chatId: chatId, service: service)
    }

    // MARK: Rules

    /// A link the card may open: a web address on http or https, never a
    /// script. A relative one is on the instance.
    nonisolated static func webURL(_ value: String?, origin: URL?) -> URL? {
        guard let value, !value.isEmpty else { return nil }
        let url = URL(string: value).flatMap { $0.scheme == nil ? origin.flatMap { origin in URL(string: value, relativeTo: origin)?.absoluteURL } : $0 }
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http", url.host() != nil else { return nil }
        return url
    }

    /// The instance's own OAuth start (`/api/oauth/<provider>/start`), with
    /// whether it reconnects, or nil for a link elsewhere, such as Shopify's.
    nonisolated static func oauthStart(_ link: URL, origin: URL?) -> (provider: String, reconnect: Bool)? {
        guard let origin, link.host() == origin.host(), link.port == origin.port else { return nil }
        let parts = link.path().split(separator: "/")
        guard parts.count == 4, parts[0] == "api", parts[1] == "oauth", parts[3] == "start" else { return nil }
        let provider = String(parts[2])
        guard !provider.isEmpty, provider.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }) else { return nil }
        let query = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return (provider, query.contains { $0.name == "reconnect" && $0.value == "1" })
    }

    /// A path on this Rome's own API, the only place a card calls.
    nonisolated static func apiPath(_ value: String?) -> String? {
        guard let value, value.hasPrefix("/api/"), !value.contains(".."), !value.contains("//"), !value.contains("\\") else { return nil }
        return value
    }

    /// The link a start call answers: the connector app says `authorizationUrl`, the entry's contract `redirectUrl`.
    nonisolated static func linkOf(_ body: JSONValue, origin: URL?) -> URL? {
        let raw = body["authorizationUrl"]?.string ?? body["redirectUrl"]?.string ?? body["loginUrl"]?.string
        return webURL(raw, origin: origin)
    }

    nonisolated static func errorOf(_ body: JSONValue, fallback: String) -> String {
        if let message = body["message"]?.string, !message.isEmpty { return message }
        return fallback
    }
}

private extension Duration {
    var seconds: Double {
        let parts = components
        return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
    }
}

/// The system's web sign-in sheet over the app. Not ephemeral, so a sign-in
/// the guardian already has in Safari (Google, GitHub) is reused. It never
/// carries the instance's session: only Rome Cloud's or the service's pages.
@MainActor
final class WebSignInBrowser: NSObject, ConnectBrowser, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    /// The open sheet's mark, so a sheet the app already replaced or closed
    /// reports nothing.
    private var shown: UUID?
    /// The guardian closed the sheet themselves. Not called when the app
    /// closes it or opens the next page.
    var onCancel: (() -> Void)?

    func open(_ url: URL) {
        close()
        let mark = UUID()
        // The flows end on Rome Cloud's or the service's own page, not on a link
        // back to the app: the card watches the connector list and closes this.
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { [weak self] _, error in
            guard (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin else { return }
            Task { @MainActor in
                guard let self, self.shown == mark else { return }
                self.shown = nil
                self.session = nil
                self.onCancel?()
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        self.session = session
        shown = mark
        session.start()
    }

    func close() {
        let session = session
        self.session = nil
        shown = nil
        session?.cancel()
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap(\.windows)
                .first { $0.isKeyWindow } ?? ASPresentationAnchor()
        }
    }
}
