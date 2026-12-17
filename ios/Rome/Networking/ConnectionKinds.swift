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
    /// Where accounts of the kind are connected and managed, when the
    /// instance says this app cannot (`finishesOn`): the app then neither
    /// connects nor disconnects one. Nil for every other kind, and from an
    /// instance that predates it.
    let managedElsewhere: Elsewhere?

    /// Where a kind this app cannot connect is managed.
    enum Elsewhere: String, Sendable {
        /// The dashboard, which this app opens.
        case web
        /// The dashboard on a device apart from this phone.
        case computer
    }

    var id: String { kind }

    init(kind: String, name: String, iconURLs: ConnectorIconURLs = ConnectorIconURLs(light: nil), origin: Origin = .rome, status: ConnectionStatus? = nil, connect: ConnectAction? = nil, otherWays: [ConnectionKind] = [], accounts: [ConnectionAccount] = [], about: ConnectionAbout? = nil, managedElsewhere: Elsewhere? = nil) {
        self.kind = kind
        self.name = name
        self.iconURLs = iconURLs
        self.origin = origin
        self.status = status
        self.connect = connect
        self.otherWays = otherWays
        self.accounts = accounts
        self.about = about
        self.managedElsewhere = managedElsewhere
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
        managedElsewhere = value["finishesOn"]?.string.flatMap(Elsewhere.init(rawValue:))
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

    init(id: String, name: String? = nil, handle: String? = nil, status: ConnectionStatus = .working, reconnect: ConnectAction? = nil, checking: Bool = false, about: ConnectionAbout? = nil) {
        self.id = id
        self.name = name
        self.handle = handle
        self.status = status
        self.reconnect = reconnect
        self.checking = checking
        self.about = about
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
    }

    /// How a person tells it apart: its handle, else its name.
    var label: String? { handle ?? name }
}

/// How a connection stands, and so the one step that fixes it: none, a
/// setting changed on the platform, or a reconnect (docs/design/connections.md).
enum ConnectionStatus: Equatable, Sendable {
    case working
    case needsSetup([NeededSetting])
    case broken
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

    var needsAttention: Bool { self != .working }

    /// Nil for null; `unknown` for a state this app does not know, so an
    /// account in it still shows.
    init?(json value: JSONValue) {
        guard let state = value["state"]?.string else { return nil }
        switch state {
        case "working": self = .working
        case "broken": self = .broken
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

/// How to connect or reconnect: a setup to start, one only the web
/// finishes, or why this Rome cannot.
enum ConnectAction: Equatable, Sendable {
    /// The path to POST to start the setup.
    case start(String)
    /// Only the dashboard finishes it, as a setup that asks for a form or
    /// shows a QR code (`finishesOn: "web"`): the app opens the dashboard's
    /// page and starts nothing. An instance that predates it answers `start`.
    case onTheWeb
    /// Only the dashboard on a device apart from this phone finishes it, as
    /// a QR code WhatsApp on this phone must scan (`finishesOn: "computer"`):
    /// the app says to use a computer and starts nothing.
    case onAComputer
    case unavailable(String)

    init?(json value: JSONValue) {
        if let path = value["start"]?.string {
            switch value["finishesOn"]?.string {
            case "web": self = .onTheWeb
            case "computer": self = .onAComputer
            default: self = .start(path)
            }
        } else if let reason = value["unavailable"]?.string {
            self = .unavailable(reason)
        } else {
            return nil
        }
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
    /// The account is connected; a reconnect that wrote a new account says
    /// which one it ended.
    case done(connectionId: String?, ended: String?)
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
        case "done": self = .done(connectionId: value?["grant"]?["connectionId"]?.string, ended: value?["grant"]?["ended"]?.string)
        case "failed": self = .failed(value?["reason"]?.string)
        case "cancelled": self = .cancelled
        default: self = .failed(nil)
        }
    }
}
