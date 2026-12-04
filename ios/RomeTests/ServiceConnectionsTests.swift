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
    /// Connected services, the broken ones first; the rest by name.
    @Test func listsBrokenFirstAndTheRestByName() async {
        let backend = FakeBackend()
        backend.connectorReads = [[
            ConnectorState(service: "github", state: "working", account: "lin-dev", label: "GitHub", origin: "connection", connectionId: "c-1"),
            ConnectorState(service: "notion", state: nil, connect: toolkit, label: "Notion", origin: "composio"),
            ConnectorState(service: "google", state: "broken", connect: oauth, label: "Google", origin: "connection", connectionId: "c-2"),
            ConnectorState(service: "linear", state: nil, connect: toolkit, label: "Linear", origin: "composio"),
        ]]
        let store = store(backend)
        await store.load()
        #expect(store.connected.map(\.name) == ["Google", "GitHub"])
        #expect(store.available.map(\.name) == ["Linear", "Notion"])
        #expect(store.service("connection/google")?.state == .broken)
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
        await store.disconnect("connection/github")
        #expect(backend.connectCalls.map(\.method) == ["GET", "DELETE"])
        #expect(backend.connectCalls.map(\.path) == ["/api/connections/c-1", "/api/connections/c-1/grants/oauth"])
        #expect(store.notes["connection/github"] == "Remove Rome on GitHub too.")
        #expect(store.service("connection/github")?.isConnected == false)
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
        store.connect("connection/google")
        #expect(store.phases["connection/google"] == .connecting)
        for _ in 0..<200 where store.phases["connection/google"] != nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.phases["connection/google"] == nil)
        #expect(store.service("connection/google")?.state == .working)
        #expect(backend.oauthStarts.map(\.reconnect) == [true])
        #expect(browser.opened.count == 1)
    }
}
