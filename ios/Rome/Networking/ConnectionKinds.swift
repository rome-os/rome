import Foundation

// `GET /api/connections` as the Connections screen reads it: one entry per
// kind, with its accounts inside, and every rule already answered by the
// instance (`packages/api-types/src/connection-kinds.ts`). The app draws what it reads and
// works out no state, name or offer of its own.

/// One kind of connection, drawn as one row: "Telegram", "Gmail".
struct ConnectionKind: Identifiable, Equatable, Sendable {
    /// Who holds the access: Rome, or the guardian's Composio account.
    enum Origin: String, Sendable { case rome, composio }

    /// The kind's id, such as `telegram` or `composio:gmail`.
    let kind: String
    let name: String
    let iconURLs: ConnectorIconURLs
    let origin: Origin
    /// The account that most needs the guardian; nil with no account.
    let status: ConnectionStatus?
    /// How to connect a new account; nil when none can be added.
    let connect: ConnectAction?
    /// Other kinds that reach the same accounts, such as GitHub's whole
    /// account next to Rome's GitHub App.
    let otherWays: [ConnectionKind]
    let accounts: [ConnectionAccount]
    /// What a connection of the kind lets the agent do, in the language the
    /// request named; nil from an instance that predates it, or for a kind
    /// it says nothing of.
    let about: ConnectionAbout?
    /// Whether accounts of the kind are connected and managed on the web,
    /// as the instance says when this app cannot finish connecting one
    /// (`finishesOn`, `web` or `computer` alike): the app then neither
    /// connects, reconnects nor disconnects one, and says to do it in a
    /// browser. False for every other kind, and from an instance that
    /// predates it.
    let managedOnTheWeb: Bool
    /// Whether connecting or reconnecting one also needs a device apart from
    /// this phone (`finishesOn: "computer"`), as WhatsApp's QR code, which
    /// WhatsApp on this phone scans. Managing one works in this phone's
    /// browser.
    let needsAComputer: Bool

    var id: String { kind }

    init(kind: String, name: String, iconURLs: ConnectorIconURLs = ConnectorIconURLs(light: nil), origin: Origin = .rome, status: ConnectionStatus? = nil, connect: ConnectAction? = nil, otherWays: [ConnectionKind] = [], accounts: [ConnectionAccount] = [], about: ConnectionAbout? = nil, managedOnTheWeb: Bool = false, needsAComputer: Bool = false) {
        self.kind = kind
        self.name = name
        self.iconURLs = iconURLs
        self.origin = origin
        self.status = status
        self.connect = connect
        self.otherWays = otherWays
        self.accounts = accounts
        self.about = about
        self.managedOnTheWeb = managedOnTheWeb
        self.needsAComputer = needsAComputer
    }

    init?(json value: JSONValue) {
        guard let kind = value["kind"]?.string, let name = value["name"]?.string else { return nil }
        self.kind = kind
        self.name = name
        let icon = value["icon"]
        iconURLs = ConnectorIconURLs(light: icon?["url"]?.string, dark: icon?["darkUrl"]?.string)
        origin = value["origin"]?.string.flatMap(Origin.init(rawValue:)) ?? .rome
        status = value["status"].flatMap(ConnectionStatus.init(json:))
        connect = value["connect"].flatMap(ConnectAction.init(json:))
        otherWays = (value["otherWays"]?.array ?? []).compactMap(ConnectionKind.init(json:))
        accounts = (value["accounts"]?.array ?? []).compactMap(ConnectionAccount.init(json:))
        about = value["about"].flatMap(ConnectionAbout.init(json:))
        // A value this app does not know reads as no mark.
        let finishesOn = value["finishesOn"]?.string
        managedOnTheWeb = finishesOn == "web" || finishesOn == "computer"
        needsAComputer = finishesOn == "computer"
    }
}

/// What a kind lets the agent do, as the instance writes it in the app's
/// language: a few lines, and a note on how the access is given and taken
/// back where the kind has one.
struct ConnectionAbout: Equatable, Sendable {
    let lines: [String]
    var note: String? = nil

    /// Nil without a line.
    init?(json value: JSONValue) {
        let lines = (value["lines"]?.array ?? []).compactMap(\.string)
        guard !lines.isEmpty else { return nil }
        self.lines = lines
        note = value["note"]?.string
    }

    init(lines: [String], note: String? = nil) {
        self.lines = lines
        self.note = note
    }
}

/// One account a kind reaches: a Telegram bot, a Gmail address.
struct ConnectionAccount: Identifiable, Equatable, Sendable {
    /// The connection's id, which Disconnect names.
    let id: String
    let name: String?
    let handle: String?
    let status: ConnectionStatus
    /// What fixes a broken account; nil otherwise.
    let reconnect: ConnectAction?
    /// The instance is still asking the platform how the account stands, so
    /// its status may change within seconds.
    let checking: Bool
    /// What the account lets the agent do, for a kind whose lines name the
    /// account ("Reply when people message @rome_bot"); nil for every other.
    let about: ConnectionAbout?
    /// The communities the account is in, such as the Discord servers Rome's
    /// bot was added to, in the instance's order; empty for a kind that has
    /// none, and from an instance that predates them.
    let communities: [Community]
    /// What Rome reaches of the account, for a kind whose guardian limits it;
    /// nil for every other, and from an instance that predates it.
    let reach: AccountReach?

    /// A Discord server or the like, as its platform names it now.
    struct Community: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
    }

    init(id: String, name: String? = nil, handle: String? = nil, status: ConnectionStatus = .working, reconnect: ConnectAction? = nil, checking: Bool = false, about: ConnectionAbout? = nil, communities: [Community] = [], reach: AccountReach? = nil) {
        self.id = id
        self.name = name
        self.handle = handle
        self.status = status
        self.reconnect = reconnect
        self.checking = checking
        self.about = about
        self.communities = communities
        self.reach = reach
    }

    init?(json value: JSONValue) {
        guard let id = value["id"]?.string, let status = value["status"].flatMap(ConnectionStatus.init(json:)) else { return nil }
        self.id = id
        name = value["name"]?.string
        handle = value["handle"]?.string
        self.status = status
        reconnect = value["reconnect"].flatMap(ConnectAction.init(json:))
        checking = value["checking"]?.bool ?? false
        about = value["about"].flatMap(ConnectionAbout.init(json:))
        communities = (value["communities"]?.array ?? []).compactMap { community in
            guard let id = community["id"]?.string, let name = community["name"]?.string, !name.isEmpty else { return nil }
            return Community(id: id, name: name)
        }
        reach = value["reach"].flatMap(AccountReach.init(json:))
    }

    /// The step left once GitHub's sign-in is done: picking the repositories
    /// Rome's GitHub App may reach. Nil once some are picked.
    var pendingInstall: ConnectionStatus.NeededSetting? {
        guard case .needsSetup(let settings) = status else { return nil }
        return settings.first { $0.id == "github-app.install" }
    }

    /// How a person tells it apart: the communities it is in, else its
    /// handle, else its name. Rome's Discord bot is told apart by its
    /// servers, not by the bot's own name, which is the same on every Rome.
    var label: String? {
        if !communities.isEmpty { return communities.map(\.name).joined(separator: ", ") }
        return handle ?? name
    }
}

/// The part of an account Rome reaches: GitHub's repositories, Notion's pages.
struct AccountReach: Equatable, Sendable {
    enum Of: String, Sendable { case repositories, pages }

    /// What one owner, such as a GitHub organization, lets Rome reach.
    struct Part: Equatable, Sendable {
        /// Named only when there are several.
        var owner: String?
        var all = false
        /// The first few names; nil when the service named none.
        var names: [String]?
        /// How many more; nil when there are more but not counted.
        var more: Int?
    }

    enum Change: Equatable, Sendable {
        /// The service's own page.
        case page(URL)
        /// Signing in again, by the setup at this path.
        case signIn(String)
    }

    let of: Of
    let parts: [Part]
    let change: Change?

    init(of: Of, parts: [Part] = [], change: Change? = nil) {
        self.of = of
        self.parts = parts
        self.change = change
    }

    /// Nil for a reach this app does not know.
    init?(json value: JSONValue) {
        guard let of = value["of"]?.string.flatMap(Of.init(rawValue:)) else { return nil }
        self.of = of
        parts = (value["parts"]?.array ?? []).map { part in
            let chosen = part["chosen"]
            return Part(
                owner: part["owner"]?.string,
                all: chosen?.string == "all",
                names: chosen?["names"]?.array?.compactMap(\.string),
                more: chosen?["more"]?.number.map(Int.init)
            )
        }
        if let url = ConnectRunner.webURL(value["change"]?["url"]?.string, origin: nil) {
            change = .page(url)
        } else {
            change = value["change"]?["start"]?.string.map(Change.signIn)
        }
    }
}

/// How a connection stands, and so the one step that fixes it: none, a
/// setting changed on the platform, or a reconnect (docs/design/connections.md).
enum ConnectionStatus: Equatable, Sendable {
    case working
    case needsSetup([NeededSetting])
    case broken(BrokenReason)
    /// A state a newer instance answers that this app does not know. It
    /// needs the guardian, as every state but working does, and the web
    /// says what to do.
    case unknown

    /// A setting on the platform that stops some or all of what the
    /// connection does.
    struct NeededSetting: Equatable, Sendable {
        /// Which setting, such as `github-app.install`, for wording it here.
        let id: String
        var params: [String: String] = [:]
        /// The instance's English wording, for an `id` this app does not know.
        let text: String
        /// The platform's page where it is changed.
        var url: URL? = nil
    }

    /// Why only reconnecting fixes a broken account.
    enum BrokenReason: String, Sendable {
        case accessRefused = "access-refused"
        case accountUnknown = "account-unknown"
        case permissionMissing = "permission-missing"
        /// A reason this app does not know, or none from an older instance.
        case other
    }

    var needsAttention: Bool { self != .working }

    /// Whether `setting` is still to be changed, of all the account waits on.
    func waits(on setting: NeededSetting) -> Bool {
        guard case .needsSetup(let settings) = self else { return false }
        return settings.contains { $0.id == setting.id && $0.params == setting.params }
    }

    var isBroken: Bool {
        if case .broken = self { return true }
        return false
    }

    /// Nil for null; `unknown` for a state this app does not know, so an
    /// account in it still shows.
    init?(json value: JSONValue) {
        guard let state = value["state"]?.string else { return nil }
        switch state {
        case "working": self = .working
        case "broken": self = .broken(value["reason"]?.string.flatMap(BrokenReason.init(rawValue:)) ?? .other)
        case "needs-setup":
            self = .needsSetup((value["settings"]?.array ?? []).compactMap { setting in
                guard let id = setting["id"]?.string, let text = setting["text"]?.string else { return nil }
                var params: [String: String] = [:]
                for (key, param) in setting["params"]?.object ?? [:] { params[key] = param.string }
                return NeededSetting(id: id, params: params, text: text, url: setting["url"]?.string.flatMap(URL.init(string:)))
            })
        default: self = .unknown
        }
    }
}

/// How to connect or reconnect: a setup to start, or why this Rome cannot.
enum ConnectAction: Equatable, Sendable {
    /// The path to POST to start the setup.
    case start(String)
    case unavailable(String)

    init?(json value: JSONValue) {
        if let path = value["start"]?.string {
            self = .start(path)
        } else if let reason = value["unavailable"]?.string {
            self = .unavailable(reason)
        } else {
            return nil
        }
    }
}

/// The account a finished setup connected.
struct SetupGrant: Equatable, Sendable {
    let connectionId: String?
    /// The account a reconnect replaced with this one.
    let ended: String?
    /// The account a reconnect asked for when the sign-in reached another:
    /// that one is as it was.
    let insteadOf: String?

    init(json value: JSONValue?) {
        connectionId = value?["connectionId"]?.string
        ended = value?["ended"]?.string
        insteadOf = value?["insteadOf"]?.string
    }
}

/// What a setup asks next, as `GET /api/setups/:cid` answers it.
enum SetupStep: Equatable, Sendable {
    /// Open this page: a sign-in or an install. It may be relative to the
    /// instance.
    case openPage(String)
    /// The setup works on its own; ask again.
    case wait
    /// It asks for a form or shows a view that only the web draws.
    case onTheWeb
    case done(SetupGrant)
    case failed(String?)
    case cancelled

    init(state value: JSONValue?) {
        switch value?["status"]?.string {
        case "awaiting-redirect":
            self = value?["url"]?.string.map(SetupStep.openPage) ?? .failed(nil)
        case "presenting":
            // A working view still waits on the guardian when it gives them
            // something to open, follow or scan, such as signing in to
            // LinkedIn in Rome's browser.
            // A view that only offers one page on the web to approve on, as
            // Slack's install does, opens it here and keeps waiting.
            let view = value?["view"]
            let links = view?["links"]?.array ?? []
            let steps = view?["steps"]?.array ?? []
            let qr = view?["qr"]?.string != nil
            let working = view?["progress"]?.bool == true
            if working, steps.isEmpty, !qr, links.isEmpty {
                self = .wait
            } else if working, steps.isEmpty, !qr, links.count == 1,
                      let url = links[0]["url"]?.string, url.lowercased().hasPrefix("https://") {
                self = .openPage(url)
            } else {
                self = .onTheWeb
            }
        case "awaiting-input": self = .onTheWeb
        case "done": self = .done(SetupGrant(json: value?["grant"]))
        case "failed": self = .failed(value?["reason"]?.string)
        case "cancelled": self = .cancelled
        default: self = .failed(nil)
        }
    }
}
