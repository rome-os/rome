import Foundation
import Testing
@testable import Rome

@MainActor
private final class SilentBrowser: ConnectBrowser {
    var opened: [URL] = []
    func open(_ url: URL) { opened.append(url) }
    func close() {}
}

private let oauth = MessagePart.ConnectEntry.romeOAuth(url: "/api/oauth/google/start?reconnect=1", available: true, unavailableReason: nil)
private let toolkit = MessagePart.ConnectEntry.composio(method: "POST", path: "/api/apps/connector/connectors", body: .object(["provider": .string("notion")]), needsLogin: false, login: nil)

@MainActor
private func store(_ backend: FakeBackend, _ browser: SilentBrowser = SilentBrowser()) -> ServiceConnectionsStore {
    let store = ServiceConnectionsStore(backend: backend, browser: browser)
    store.sleep = { _ in }
    return store
}

@Suite @MainActor struct ServiceConnectionsTests {
    /// Connected services, the ones that need the guardian first; Rome's
    /// own by name; Composio's apart, behind More services.
    @Test func listsAttentionFirstAndComposioApart() async {
        let setup = ConnectorStatus.needsSetup([.init(id: "line.use-webhook", text: "Turn on Use webhook")])
        let backend = FakeBackend()
        backend.connectorReads = [[
            ConnectorState(service: "github", state: "working", account: "lin-dev", label: "GitHub", origin: "connection", connectionId: "c-1"),
            ConnectorState(service: "notion", state: nil, connect: toolkit, label: "Notion", origin: "composio"),
            ConnectorState(service: "google", state: "broken", connect: oauth, label: "Google", origin: "connection", connectionId: "c-2"),
            ConnectorState(service: "line", state: "working", label: "LINE", origin: "connection", connectionId: "c-3", status: setup),
            ConnectorState(service: "telegram", state: nil, connect: .dashboard, label: "Telegram", origin: "connection"),
            ConnectorState(service: "linear", state: nil, connect: toolkit, label: "Linear", origin: "composio"),
        ]]
        let store = store(backend)
        await store.load()
        #expect(store.connected.map(\.name) == ["Google", "LINE", "GitHub"])
        #expect(store.available.map(\.name) == ["Telegram"])
        #expect(store.moreServices.map(\.name) == ["Linear", "Notion"])
        #expect(store.service("connection/google#c-2")?.state == .broken)
    }

    /// An own Discord bot is offered no more, and one still connected is
    /// named apart from Rome's Discord app.
    @Test func retiresTheOwnDiscordBot() async {
        let backend = FakeBackend()
        backend.connectorReads = [[
            ConnectorState(service: "discord", state: nil, connect: .dashboard, label: "Discord", origin: "connection"),
            ConnectorState(service: "discord_app", state: nil, connect: oauth, label: "Discord", origin: "connection"),
        ]]
        let store = store(backend)
        await store.load()
        #expect(store.available.map(\.kindKey) == ["connection/discord_app"])
        let connected = ServiceEntry(ConnectorState(service: "discord", state: "working", account: "Mochi", label: "Discord", origin: "connection", connectionId: "c-1"))
        #expect(connected.name == "Discord (legacy)")
    }

    /// The instance's `status` decides the state. An older instance's
    /// `state` stands in where it sends none, or one this app does not know.
    @Test func readsTheStatusTheInstanceAnswers() throws {
        func read(_ json: String) throws -> ConnectorState? {
            ConnectorState(json: try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        }
        let setup = try read(#"{"service":"github_app","state":"working","status":{"state":"needs-setup","settings":[{"id":"github-app.permissions.organization","params":{"login":"acme"},"text":"Approve","url":"https://github.com/organizations/acme/settings/installations/1"}]}}"#)
        #expect(setup?.status == .needsSetup([.init(id: "github-app.permissions.organization", params: ["login": "acme"], text: "Approve", url: URL(string: "https://github.com/organizations/acme/settings/installations/1"))]))
        #expect(try read(#"{"service":"feishu","state":"broken","status":{"state":"broken","reason":"account-unknown"}}"#)?.status == .broken)
        #expect(try read(#"{"service":"feishu","state":"working"}"#)?.status == .working)
        #expect(try read(#"{"service":"feishu","state":"working","status":{"state":"paused"}}"#)?.status == .working)
        #expect(try read(#"{"service":"feishu","state":null,"status":null}"#)?.status == nil)
    }

    /// A sign-in in the sheet connects here; a bot or a pairing is set up on the web.
    @Test func connectsHereOnlyThroughASignIn() {
        #expect(ServiceEntry(ConnectorState(service: "google", state: nil, connect: oauth)).connectsHere)
        #expect(ServiceEntry(ConnectorState(service: "notion", state: nil, connect: toolkit)).connectsHere)
        #expect(!ServiceEntry(ConnectorState(service: "telegram", state: nil, connect: .dashboard)).connectsHere)
        let unavailable = ServiceEntry(ConnectorState(service: "slack", state: nil, connect: .romeOAuth(url: nil, available: false, unavailableReason: "Not on this Rome")))
        #expect(!unavailable.connectsHere)
        #expect(unavailable.unavailableReason == "Not on this Rome")
    }

    /// A Rome connection gives up its grant, as the web's Disconnect does,
    /// and a warning from the instance stays on the page.
    @Test func disconnectsAConnectionByItsGrant() async {
        let backend = FakeBackend()
        backend.connectorReads = [
            [ConnectorState(service: "github", state: "working", label: "GitHub", origin: "connection", connectionId: "c-1")],
            [ConnectorState(service: "github", state: nil, connect: oauth, label: "GitHub", origin: "connection")],
        ]
        backend.replies = [
            "/api/connections/c-1": [ConnectReply(ok: true, body: .object(["connection": .object(["grants": .object(["oauth": .string("authorized")])])]))],
            "/api/connections/c-1/grants/oauth": [ConnectReply(ok: true, body: .object(["ok": .bool(true), "warning": .string("Remove Rome on GitHub too.")]))],
        ]
        let store = store(backend)
        await store.load()
        await store.disconnect("connection/github#c-1")
        #expect(backend.connectCalls.map(\.method) == ["GET", "DELETE"])
        #expect(backend.connectCalls.map(\.path) == ["/api/connections/c-1", "/api/connections/c-1/grants/oauth"])
        #expect(store.notes["connection/github#c-1"] == "Remove Rome on GitHub too.")
        #expect(store.service("connection/github#c-1")?.isConnected == false)
    }

    /// A Composio toolkit leaves the Composio account.
    @Test func disconnectsAToolkitThroughTheConnectorApp() async {
        let backend = FakeBackend()
        backend.connectorReads = [[ConnectorState(service: "notion", state: "working", label: "Notion", origin: "composio")]]
        backend.replies = ["/api/apps/connector/connectors/notion": [ConnectReply(ok: false, body: .object(["message": .string("Composio did not answer")]))]]
        let store = store(backend)
        await store.load()
        await store.disconnect("composio/notion")
        #expect(backend.connectCalls.map(\.method) == ["DELETE"])
        #expect(backend.connectCalls.map(\.path) == ["/api/apps/connector/connectors/notion"])
        #expect(store.notes["composio/notion"] == "Composio did not answer")
    }

    /// Connect runs until the list says it works, then leaves no phase: the
    /// page reads Connected from the list.
    @Test func connectReloadsTheListOnceItWorks() async {
        let backend = FakeBackend()
        backend.origin = URL(string: "https://me.romeos.cc")
        let browser = SilentBrowser()
        backend.connectorReads = [
            [ConnectorState(service: "google", state: "broken", connect: oauth, label: "Google", origin: "connection", connectionId: "c-2")],
            [ConnectorState(service: "google", state: "broken", connect: oauth, label: "Google", origin: "connection", connectionId: "c-2")],
            [ConnectorState(service: "google", state: "working", account: "lin@example.com", label: "Google", origin: "connection", connectionId: "c-2")],
        ]
        let store = store(backend, browser)
        await store.load()
        store.connect("connection/google#c-2")
        #expect(store.phases["connection/google#c-2"] == .connecting)
        for _ in 0..<200 where store.phases["connection/google#c-2"] != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.phases["connection/google#c-2"] == nil)
        #expect(store.service("connection/google#c-2")?.state == .working)
        #expect(backend.oauthStarts.map(\.reconnect) == [true])
        #expect(browser.opened.count == 1)
    }

    /// Two bots of one kind are two entries: each row opens its own page,
    /// and Disconnect ends the one the guardian opened.
    @Test func twoAccountsOfOneKindStayApart() async {
        let backend = FakeBackend()
        backend.connectorReads = [[
            ConnectorState(service: "telegram", state: "working", account: "@first_bot", connect: nil, label: "Telegram bot", origin: "connection", connectionId: "t-1"),
            ConnectorState(service: "telegram", state: "working", account: "@second_bot", connect: nil, label: "Telegram bot", origin: "connection", connectionId: "t-2"),
        ]]
        backend.replies = [
            "/api/connections/t-2": [ConnectReply(ok: true, body: .object(["connection": .object(["grants": .object(["bot": .string("authorized")])])]))],
            "/api/connections/t-2/grants/bot": [ConnectReply(ok: false, body: .object(["error": .string("Unknown grant.")]))],
        ]
        let store = store(backend)
        await store.load()
        #expect(Set(store.connected.map(\.key)).count == 2)
        #expect(store.service("connection/telegram#t-2")?.account == "@second_bot")
        await store.disconnect("connection/telegram#t-2")
        #expect(backend.connectCalls.map(\.path) == ["/api/connections/t-2", "/api/connections/t-2/grants/bot"])
        #expect(store.notes["connection/telegram#t-2"] == "Unknown grant.")
    }

    /// A page keeps its service when its key changes: a connect gives the
    /// placeholder an id, a disconnect takes it away.
    @Test func aPageFindsItsServiceAfterTheKeyChanges() async {
        let backend = FakeBackend()
        backend.connectorReads = [
            [ConnectorState(service: "google", state: "working", account: "lin@example.com", origin: "connection", connectionId: "c-9")],
            [ConnectorState(service: "google", state: nil, connect: oauth, origin: "connection")],
        ]
        let store = store(backend)
        await store.load()
        #expect(store.service("connection/google")?.connectionId == "c-9")
        await store.load()
        #expect(store.service("connection/google#c-9")?.isConnected == false)
    }

    /// A reconnect to another account makes a new connection: the page
    /// follows it instead of going blank.
    @Test func aReconnectThatMakesANewConnectionKeepsThePage() async {
        let backend = FakeBackend()
        backend.origin = URL(string: "https://me.romeos.cc")
        backend.connectorReads = [
            [ConnectorState(service: "google", state: "broken", connect: oauth, origin: "connection", connectionId: "c-old")],
            [ConnectorState(service: "google", state: "broken", connect: oauth, origin: "connection", connectionId: "c-old")],
            [ConnectorState(service: "google", state: "working", account: "new@example.com", origin: "connection", connectionId: "c-new")],
        ]
        let store = store(backend)
        await store.load()
        store.connect("connection/google#c-old")
        for _ in 0..<200 where store.phases["connection/google#c-old"] != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.service("connection/google#c-old")?.account == "new@example.com")
    }

    /// Disconnecting one of two bots leaves no placeholder: the page still
    /// shows that bot as ended, with what the instance said.
    @Test func disconnectingOneOfTwoAccountsKeepsItsPage() async {
        let backend = FakeBackend()
        let second = ConnectorState(service: "telegram", state: "working", account: "@second_bot", origin: "connection", connectionId: "t-2")
        let first = ConnectorState(service: "telegram", state: "working", account: "@first_bot", origin: "connection", connectionId: "t-1")
        backend.connectorReads = [[first, second], [first]]
        backend.replies = [
            "/api/connections/t-2": [ConnectReply(ok: true, body: .object(["connection": .object(["grants": .object(["bot": .string("authorized")])])]))],
            "/api/connections/t-2/grants/bot": [ConnectReply(ok: true, body: .object(["warning": .string("Remove Rome in Telegram too.")]))],
        ]
        let store = store(backend)
        await store.load()
        await store.disconnect("connection/telegram#t-2")
        let page = store.service("connection/telegram#t-2")
        #expect(page?.connectionId == "t-2")
        #expect(page?.isConnected == false)
        #expect(page?.connectsHere == false)
        #expect(store.notes["connection/telegram#t-2"] == "Remove Rome in Telegram too.")
        #expect(store.connected.map(\.key) == ["connection/telegram#t-1"])
    }

    /// The guardian closes the sheet right after switching accounts: the
    /// page still follows the new connection.
    @Test func closingTheSheetAfterAReconnectKeepsThePage() async {
        let backend = FakeBackend()
        backend.origin = URL(string: "https://me.romeos.cc")
        let browser = SilentBrowser()
        let old = ConnectorState(service: "google", state: "broken", connect: oauth, origin: "connection", connectionId: "c-old")
        backend.connectorReads = [[old], [old], [old], [ConnectorState(service: "google", state: "working", account: "new@example.com", origin: "connection", connectionId: "c-new")]]
        let store = ServiceConnectionsStore(backend: backend, browser: browser)
        store.sleep = { _ in try? await Task.sleep(for: .seconds(60)) }
        await store.load()
        store.connect("connection/google#c-old")
        for _ in 0..<200 where browser.opened.isEmpty {
            try? await Task.sleep(for: .milliseconds(10))
        }
        backend.connectorReads = [[ConnectorState(service: "google", state: "working", account: "new@example.com", origin: "connection", connectionId: "c-new")]]
        backend.connectorReadCount = 0
        store.debugSheetClosed()
        for _ in 0..<200 where store.service("connection/google#c-old")?.account != "new@example.com" {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.service("connection/google#c-old")?.account == "new@example.com")
        #expect(store.phases["connection/google#c-old"] == nil)
    }

    /// A device row's dot: none until connected, then on, off, or attention.
    @Test func deviceRowDots() {
        #expect(ConnectionRowValue.dot(connected: false, live: true, sync: nil) == nil)
        #expect(ConnectionRowValue.dot(connected: true, live: true, sync: nil) == .on)
        #expect(ConnectionRowValue.dot(connected: true, live: false, sync: .off) == .off)
        #expect(ConnectionRowValue.dot(connected: true, live: false, sync: .synced(.now)) == .on)
        #expect(ConnectionRowValue.dot(connected: true, live: true, sync: .needsSignIn) == .attention)
    }

    /// Two bots of one kind read apart by their accounts; a lone account
    /// shows its name alone.
    @Test func twinAccountsShowTheirAccount() async {
        let backend = FakeBackend()
        backend.connectorReads = [[
            ConnectorState(service: "telegram", state: "working", account: "@first_bot", label: "Telegram bot", origin: "connection", connectionId: "t-1"),
            ConnectorState(service: "telegram", state: "broken", account: "@second_bot", label: "Telegram bot", origin: "connection", connectionId: "t-2"),
            ConnectorState(service: "github", state: "working", account: "lin-dev", label: "GitHub", origin: "connection", connectionId: "g-1"),
        ]]
        let store = store(backend)
        await store.load()
        #expect(store.connected.map { store.title(of: $0) } == ["Telegram bot · @second_bot", "Telegram bot · @first_bot", "GitHub"])
    }
}
