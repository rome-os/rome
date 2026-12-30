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

/// One service in `GET /api/concierge/connectors`, as a connect card reads it.
struct ConnectorState: Sendable, Equatable {
    let service: String
    /// `working`, `broken`, or nil when not connected.
    let state: String?
    let account: String?
    let connect: MessagePart.ConnectEntry?
    /// The service's name as people read it. Nil from an older instance.
    var label: String? = nil
    /// Its mark's files.
    var iconURLs: ConnectorIconURLs? = nil
    /// `connection` for Rome's own, `composio` for a Composio toolkit. A
    /// toolkit and a connection may share a service name.
    var origin: String? = nil
    /// The Rome connection's id, for one that exists.
    var connectionId: String? = nil

    var working: Bool { state == "working" }
    var broken: Bool { state == "broken" }
    var name: String { label ?? service }
    /// The kind of entry: its origin and its service.
    var kindKey: String { "\(origin ?? "")/\(service)" }
    /// One entry of the list. A kind may hold several accounts, such as two
    /// Telegram bots, so a connection adds its own id.
    var key: String { connectionId.map { "\(kindKey)#\($0)" } ?? kindKey }

    init(service: String, state: String?, account: String? = nil, connect: MessagePart.ConnectEntry? = nil, label: String? = nil, iconURLs: ConnectorIconURLs? = nil, origin: String? = nil, connectionId: String? = nil) {
        self.service = service
        self.state = state
        self.account = account
        self.connect = connect
        self.label = label
        self.iconURLs = iconURLs
        self.origin = origin
        self.connectionId = connectionId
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
    /// Whether a page shows: false once the guardian closed it.
    var isOpen: Bool { get }
    /// Shows `url`, replacing a page already shown.
    func open(_ url: URL)
    func close()
}

extension ConnectBrowser {
    /// Waits `interval`, or less once the guardian closes the page. Whether
    /// they closed it: the caller then reads once more, as they may have
    /// finished just before, and stops.
    func closed(within interval: Duration, sleep: (Duration) async -> Void) async -> Bool {
        for _ in 0..<5 {
            if !isOpen { return true }
            await sleep(interval / 5)
            if Task.isCancelled { return false }
        }
        return !isOpen
    }
}

/// The web's timings: a check every 2.5 seconds, about two minutes in all.
enum ConnectTiming {
    static let interval: Duration = .milliseconds(2500)
    static let attempts = 48
    /// About ten minutes to pick repositories on GitHub, or pages on Notion.
    static let installAttempts = 240
    /// Reads after the guardian closes GitHub's page: the instance keeps a
    /// count of no repositories for two seconds.
    static let readsAfterClosing = 2
    /// About half a minute for GitHub to answer while no page shows.
    static let checkingAttempts = 12
}

/// Runs one setup the instance starts, for Settings and a chat's connect card
/// alike: opens its sign-in, reads the setup until it ends, and for Rome's
/// GitHub App keeps the page open until repositories are picked.
@MainActor
struct SetupRunner {
    let backend: RomeBackend
    let browser: ConnectBrowser
    var sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    /// How often the setup is read before the run gives up.
    var attempts = ConnectTiming.attempts

    enum Outcome: Equatable {
        /// `install` is how GitHub's repositories stand; done for any other kind.
        case connected(SetupGrant, install: Install)
        /// A page is open with no setup to read, as Shopify's: the caller
        /// watches the list for the kind.
        case page(kind: String?)
        case failed(String?)
        /// The guardian closed the page, or the setup was cancelled.
        case closed
        /// The setup asks for what only the web shows, such as a form.
        case onTheWeb
    }

    /// Starts the setup at `path`, of a connection of `kind`. With `chatId`,
    /// the instance tells that chat once it is connected: a setup already
    /// running tells the chat it was started from, so this starts a new one.
    func run(_ path: String, kind: String, chatId: String? = nil) async -> Outcome {
        let notStarted = Outcome.failed(String(localized: "Connection did not start"))
        guard let apiPath = ConnectRunner.apiPath(path) else { return .failed(String(localized: "This connection cannot start here")) }
        var body: [String: JSONValue] = ["returnOrigin": backend.origin.map { .string($0.absoluteString) } ?? .null]
        if let chatId {
            body["chatId"] = .string(chatId)
            body["force"] = .bool(true)
        }
        guard let started = try? await backend.connectCall(method: "POST", apiPath: apiPath, body: .object(body)) else { return notStarted }
        guard started.ok else { return started.body["error"]?.string.map { .failed($0) } ?? notStarted }
        var step = SetupStep(state: started.body["state"])
        guard let cid = started.body["cid"]?.string else {
            switch step {
            case .done(let grant): return .connected(grant, install: .done)
            case .failed(let reason): return .failed(reason)
            case .openPage(let page):
                guard let url = ConnectRunner.webURL(page, origin: backend.origin) else { return notStarted }
                browser.open(url)
                return .page(kind: started.body["connectionKind"]?.string)
            default: return notStarted
            }
        }
        var opened: String?
        for attempt in 0...attempts {
            if let end = await outcome(of: step, kind: kind) { return end }
            if case .openPage(let page) = step, page != opened {
                guard let url = ConnectRunner.webURL(page, origin: backend.origin) else { return notStarted }
                browser.open(url)
                opened = page
            }
            guard attempt < attempts, !Task.isCancelled else { break }
            if opened == nil {
                await sleep(ConnectTiming.interval)
            } else if await browser.closed(within: ConnectTiming.interval, sleep: sleep) {
                let last = await lastStep(cid)
                if let last, let end = await outcome(of: last, kind: kind) { return end }
                await drop(cid, at: last, chatId: chatId)
                return .closed
            }
            if Task.isCancelled { return .closed }
            if let read = try? await read(cid) { step = read }
        }
        if Task.isCancelled { return .closed }
        await drop(cid, at: step, chatId: chatId)
        return .failed(nil)
    }

    /// Ends a chat's setup left before signing in: one that Settings took up
    /// later would tell that chat.
    private func drop(_ cid: String, at step: SetupStep?, chatId: String?) async {
        guard chatId != nil, case .openPage = step else { return }
        _ = try? await backend.connectCall(method: "POST", apiPath: "\(Self.path(cid))/cancel", body: nil)
    }

    private static func path(_ cid: String) -> String { "/api/setups/\(ServiceConnectionsStore.segment(cid))" }

    /// The setup's step now, or nil for one the instance does not answer.
    private func read(_ cid: String) async throws -> SetupStep? {
        let reply = try await backend.connectCall(method: "GET", apiPath: Self.path(cid), body: nil)
        return reply.ok ? SetupStep(state: reply.body["state"]) : nil
    }

    /// Where the setup stands once the guardian closed its page. They may have
    /// finished just before, so one the instance still works on is read a
    /// little longer. Nil when it cannot be read.
    private func lastStep(_ cid: String) async -> SetupStep? {
        var unread = 0
        for _ in 0..<ConnectTiming.checkingAttempts {
            do {
                let step = try await read(cid)
                if step != .wait { return step }
            } catch {
                unread += 1
                if unread > ConnectTiming.readsAfterClosing { return nil }
            }
            if Task.isCancelled { return nil }
            await sleep(ConnectTiming.interval)
        }
        return nil
    }

    /// What a step ends the run with; nil while it goes on.
    private func outcome(of step: SetupStep, kind: String) async -> Outcome? {
        switch step {
        case .done(let grant):
            // Another account than the one asked for is said first: its
            // repositories are a step of their own.
            guard kind == ConnectRunner.gitHubApp, grant.insteadOf == nil, let id = grant.connectionId else { return .connected(grant, install: .done) }
            return .connected(grant, install: await waitForInstall(id))
        case .failed(let reason): return .failed(reason)
        case .cancelled: return .closed
        case .onTheWeb: return .onTheWeb
        case .openPage, .wait: return nil
        }
    }

    /// Waits until the account of Rome's GitHub App has repositories, and
    /// answers how it stood last. The sign-in page goes on to GitHub's by itself; with
    /// `opensPage`, no page shows yet and this opens GitHub's.
    func waitForInstall(_ id: String, opensPage: Bool = false) async -> Install {
        var shows = !opensPage
        var closed = shows && !browser.isOpen
        var readsLeft = ConnectTiming.readsAfterClosing
        var last = Install.unread
        for attempt in 0..<ConnectTiming.installAttempts {
            last = await install(of: id)
            switch last {
            case .done, .lost: return last
            case .needed(let url?) where !shows:
                browser.open(url)
                shows = true
            case .needed, .checking, .unread: break
            }
            if Task.isCancelled { return last }
            if closed {
                guard readsLeft > 0 else { return last }
                readsLeft -= 1
                await sleep(ConnectTiming.interval)
            } else if shows {
                closed = await browser.closed(within: ConnectTiming.interval, sleep: sleep)
            } else {
                guard attempt < ConnectTiming.checkingAttempts else { return last }
                await sleep(ConnectTiming.interval)
            }
        }
        return last
    }

    enum Install: Equatable {
        case done
        /// The account is gone, or needs a new sign-in.
        case lost
        /// The instance is still asking GitHub.
        case checking
        case needed(URL?)
        /// The list could not be read.
        case unread
    }

    /// How the account's install stands now.
    func install(of id: String) async -> Install {
        guard let accounts = await accounts() else { return .unread }
        guard let account = accounts.first(where: { $0.id == id }) else { return .lost }
        if account.checking { return .checking }
        if account.status.isBroken || account.status == .unknown { return .lost }
        return account.pendingInstall.map { .needed($0.url) } ?? .done
    }

    /// What to say when a reconnect signed in to another account than the one
    /// asked for; nil when it did not.
    func otherAccountNotice(_ grant: SetupGrant) async -> String? {
        guard let asked = grant.insteadOf, let reached = grant.connectionId else { return nil }
        let accounts = await accounts() ?? []
        let name = { (id: String) in accounts.first { $0.id == id }?.label }
        guard let other = name(reached), let account = name(asked) else {
            return String(localized: "Connected to another account instead. The one you chose was not reconnected.")
        }
        return String(localized: "Connected to \(other) instead. \(account) was not reconnected.")
    }

    /// Every account the instance lists, or nil when it cannot be read.
    private func accounts() async -> [ConnectionAccount]? {
        guard let reply = try? await backend.connectCall(method: "GET", apiPath: "/api/connections", body: nil), reply.ok,
              let list = reply.body["kinds"]?.array else { return nil }
        let kinds = list.compactMap(ConnectionKind.init(json:))
        return (kinds + kinds.flatMap(\.otherWays)).flatMap(\.accounts)
    }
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

    /// The kind whose sign-in is not the whole connect: Rome's GitHub App
    /// reaches nothing until repositories are picked.
    nonisolated static let gitHubApp = "github_app"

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
                if service == Self.gitHubApp, let id = fresh.connectionId,
                   let left = Self.left(await setups.waitForInstall(id, opensPage: true)) { return left }
                await tell(chatId, service)
                return .connected(account: fresh.account)
            }
            // The saved entry only draws the card: a sign-in done since must not be undone.
            if case .romeOAuth(_, true, _, let path?) = fresh.connect {
                return await runSetup(path, for: fresh, chatId: chatId)
            }
            let started = try await start(fresh.connect ?? .dashboard, chatId: chatId)
            if started.connected {
                await tell(chatId, service)
                return .connected(account: await readConnector()?.account)
            }
            // The Rome tells the chat of a connect its own start carried the chat on.
            return await watch(service, origin: entryOrigin, chatId: started.romeTells ? nil : chatId)
        } catch Failure.reason(let reason) {
            return .failed(reason)
        } catch {
            return .failed(nil)
        }
    }

    private var setups: SetupRunner { SetupRunner(backend: backend, browser: browser, sleep: sleep) }

    /// What a card shows while GitHub's repositories are not picked; nil once
    /// they are.
    private static func left(_ install: SetupRunner.Install) -> ConnectPhase? {
        switch install {
        case .done: return nil
        case .lost: return .failed(nil)
        case .needed: return .failed(String(localized: "Pick repositories on GitHub to finish"))
        case .checking, .unread: return .failed(String(localized: "Could not check the connection"))
        }
    }

    /// Runs the entry's setup, as Settings does. The instance tells the chat
    /// its start named, of GitHub once repositories are picked.
    private func runSetup(_ path: String, for entry: ConnectorState, chatId: String?) async -> ConnectPhase {
        switch await setups.run(path, kind: entry.service, chatId: chatId) {
        case .connected(let grant, let install):
            // Its page may be on the other account's repositories already.
            browser.close()
            if let notice = await setups.otherAccountNotice(grant) { return .failed(notice) }
            if let left = Self.left(install) { return left }
            return .connected(account: await readConnector(entry.service, origin: entry.origin, connectionId: grant.connectionId)?.account)
        case .page:
            return await watch(entry.service, origin: entry.origin, connectionId: entry.broken ? entry.connectionId : nil, chatId: chatId)
        case .failed(let reason): return .failed(reason)
        case .closed: return .idle
        case .onTheWeb: return .failed(String(localized: "Finish connecting in Settings → Connections on the web, from a computer."))
        }
    }

    /// Reads the list until the service works, then tells `chatId`. Stops
    /// soon after the guardian closes the page, when one was opened.
    private func watch(_ service: String, origin: String?, connectionId: String? = nil, chatId: String?) async -> ConnectPhase {
        let shows = browser.isOpen
        var closed = false
        var readsLeft = ConnectTiming.readsAfterClosing
        for _ in 0..<attempts {
            if shows, !closed {
                closed = await browser.closed(within: interval, sleep: sleep)
            } else {
                await sleep(interval)
            }
            if Task.isCancelled { return .idle }
            if let now = await readConnector(service, origin: origin, connectionId: connectionId), now.working {
                await tell(chatId, service)
                return .connected(account: now.account)
            }
            if closed {
                guard readsLeft > 0 else { return .idle }
                readsLeft -= 1
            }
        }
        return .failed(nil)
    }

    /// The connector list's entry for `service` now, from `origin` and for
    /// the account `connectionId` when they are named, or nil when the list
    /// cannot be read or has none.
    func readConnector(_ service: String, origin: String? = nil, connectionId: String? = nil) async -> ConnectorState? {
        guard let list = try? await backend.connectors() else { return nil }
        return list.first {
            $0.service == service && (origin == nil || $0.origin == origin) && (connectionId == nil || $0.connectionId == connectionId)
        }
    }

    /// Sends the guardian where they connect. `connected` when the service
    /// turns out connected already; `romeTells` when the start named the
    /// card's chat, so the Rome tells the Concierge there itself.
    private func start(_ entry: MessagePart.ConnectEntry, chatId: String?) async throws -> (connected: Bool, romeTells: Bool) {
        switch entry {
        case .romeOAuth(let url, let available, let reason, _):
            guard available, let link = Self.webURL(url, origin: origin) else {
                throw Failure.reason(reason ?? String(localized: "Cannot be connected here"))
            }
            // The instance's own start, asked with this app's session: opened
            // in the sign-in sheet it would come with no session, and the
            // instance would take it for a sign-in to Rome, not a connect.
            if let start = Self.oauthStart(link, origin: origin) {
                let redirect: String
                do {
                    redirect = try await backend.startOAuth(provider: start.provider, reconnect: start.reconnect, chatId: chatId)
                } catch {
                    throw Failure.reason(String(localized: "Connection did not start"))
                }
                guard let page = Self.webURL(redirect, origin: origin) else {
                    throw Failure.reason(String(localized: "Connection did not start"))
                }
                browser.open(page)
                return (false, chatId != nil)
            }
            browser.open(link)
            return (false, false)
        case .composio(let method, let path, let body):
            guard let apiPath = Self.apiPath(path) else {
                throw Failure.reason(String(localized: "This connection cannot start here"))
            }
            let started = try await backend.connectCall(method: method, apiPath: apiPath, body: body)
            if started.body["alreadyConnected"]?.bool == true { return (true, false) }
            guard started.ok, let link = Self.linkOf(started.body, origin: origin) else {
                throw Failure.reason(Self.errorOf(started.body, fallback: String(localized: "Connection did not start")))
            }
            browser.open(link)
            return (false, false)
        case .dashboard:
            if let origin { openDashboard(origin.appending(path: String(Self.settingsConnectionsPath.dropFirst()))) }
            return (false, false)
        }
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
        let raw = body["authorizationUrl"]?.string ?? body["redirectUrl"]?.string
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

    var isOpen: Bool { shown != nil }

    func open(_ url: URL) {
        close()
        let mark = UUID()
        // The flows end on Rome Cloud's or the service's own page, not on a link
        // back to the app: the card watches the connector list and closes this.
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { [weak self] _, _ in
            Task { @MainActor in
                guard let self, self.shown == mark else { return }
                self.shown = nil
                self.session = nil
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
