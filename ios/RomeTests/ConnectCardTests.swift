import Foundation
import Testing
@testable import Rome

@MainActor
private final class FakeBrowser: ConnectBrowser {
    var opened: [URL] = []
    var closed = 0
    private(set) var isOpen = false
    func open(_ url: URL) { opened.append(url); isOpen = true }
    func close() { closed += 1; isOpen = false }
    /// The guardian closes the page.
    func dismiss() { isOpen = false }
}

@MainActor
private func runner(_ backend: FakeBackend, _ browser: FakeBrowser, dashboard: @escaping (URL) -> Void = { _ in }, attempts: Int = 5) -> ConnectRunner {
    var runner = ConnectRunner(backend: backend, browser: browser, openDashboard: dashboard, origin: URL(string: "https://me.romeos.cc")!)
    runner.sleep = { _ in }
    runner.attempts = attempts
    return runner
}

private let oauth = MessagePart.ConnectEntry.romeOAuth(url: "https://romeos.cc/connect/github", available: true, unavailableReason: nil)
private let composio = MessagePart.ConnectEntry.composio(
    method: "POST", path: "/api/apps/connector/connect", body: .object(["provider": .string("gmail")])
)

@Suite @MainActor struct ConnectRunnerTests {
    /// Rome Cloud's sign-in: open its page, watch the list, then tell Chat.
    @Test func romeOAuthOpensTheSignInAndWaitsForTheService() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [
            [ConnectorState(service: "github", state: nil, connect: oauth)],
            [ConnectorState(service: "github", state: nil, connect: oauth)],
            [ConnectorState(service: "github", state: "working", account: "lin-dev")],
        ]
        let phase = await runner(backend, browser).run(service: "github", chatId: "c-1")
        #expect(phase == .connected(account: "lin-dev"))
        #expect(browser.opened.map(\.absoluteString) == ["https://romeos.cc/connect/github"])
        #expect(browser.closed == 1)
        #expect(backend.connectCalls.isEmpty)
        #expect(backend.notified.map(\.chatId) == ["c-1"])
        #expect(backend.notified.map(\.service) == ["github"])
    }

    /// Composio: one call on the instance, then open the link it answers.
    @Test func composioStartsAndOpensTheLink() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [
            [ConnectorState(service: "gmail", state: nil, connect: composio)],
            [ConnectorState(service: "gmail", state: "working", account: "lin@example.com")],
        ]
        backend.replies = [
            "/api/apps/connector/connect": [ConnectReply(ok: true, body: .object(["authorizationUrl": .string("https://accounts.google.com/o/oauth2/auth?x")]))],
        ]
        let phase = await runner(backend, browser).run(service: "gmail", chatId: "c-1")
        #expect(phase == .connected(account: "lin@example.com"))
        #expect(backend.connectCalls.map(\.path) == ["/api/apps/connector/connect"])
        #expect(backend.connectCalls[0].body == .object(["provider": .string("gmail")]))
        #expect(browser.opened.map(\.host) == ["accounts.google.com"])
    }

    @Test func composioAlreadyConnected() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [[ConnectorState(service: "gmail", state: nil, connect: composio)], [ConnectorState(service: "gmail", state: "working")]]
        backend.replies = ["/api/apps/connector/connect": [ConnectReply(ok: true, body: .object(["alreadyConnected": .bool(true)]))]]
        #expect(await runner(backend, browser).run(service: "gmail", chatId: "c-1") == .connected(account: nil))
        #expect(backend.connectCalls.map(\.path) == ["/api/apps/connector/connect"])
        #expect(browser.opened.isEmpty)
    }

    @Test func aStartThatFailsSaysWhy() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [[ConnectorState(service: "gmail", state: nil, connect: composio)]]
        backend.replies = [
            "/api/apps/connector/connect": [ConnectReply(ok: false, body: .object(["error": .string("composio_failed"), "message": .string("Composio is unavailable")]))],
        ]
        #expect(await runner(backend, browser).run(service: "gmail", chatId: nil) == .failed("Composio is unavailable"))
        #expect(browser.closed == 1)
    }

    /// Only the dashboard can connect it: its Connections page on the instance.
    @Test func dashboardOpensSettingsOnTheWeb() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        var opened: [URL] = []
        backend.connectorReads = [[ConnectorState(service: "telegram", state: nil, connect: .dashboard)]]
        _ = await runner(backend, browser, dashboard: { opened.append($0) }, attempts: 1).run(service: "telegram", chatId: nil)
        #expect(opened.map(\.absoluteString) == ["https://me.romeos.cc/settings/connections"])
        #expect(browser.opened.isEmpty)
    }

    /// Working already when tapped: Connected, and Chat hears of it.
    @Test func alreadyWorkingConnectsAtOnce() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [[ConnectorState(service: "github", state: "working", account: "lin-dev")]]
        #expect(await runner(backend, browser).run(service: "github", chatId: "c-1") == .connected(account: "lin-dev"))
        #expect(browser.opened.isEmpty)
        #expect(backend.notified.count == 1)
    }

    /// The instance's own start: asked with the app's session, so the
    /// instance takes it for a connect, and the page it answers opens.
    @Test func romeOAuthStartsOnTheInstanceWithTheSession() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        let start = MessagePart.ConnectEntry.romeOAuth(url: "/api/oauth/github/start?reconnect=1", available: true, unavailableReason: nil)
        backend.connectorReads = [
            [ConnectorState(service: "github", state: "broken", connect: start)],
            [ConnectorState(service: "github", state: "working", account: "lin-dev")],
        ]
        #expect(await runner(backend, browser).run(service: "github", chatId: nil) == .connected(account: "lin-dev"))
        #expect(backend.oauthStarts.map(\.provider) == ["github"])
        #expect(backend.oauthStarts.map(\.reconnect) == [true])
        #expect(browser.opened.map(\.absoluteString) == ["https://romeos.cc/connections/github/authorize?state=s"])
    }

    /// The instance's own start names the card's chat, and the Rome tells
    /// the Concierge there itself: the card does not.
    @Test func romeOAuthStartNamesTheChatAndLeavesTheTellingToTheRome() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        let start = MessagePart.ConnectEntry.romeOAuth(url: "/api/oauth/google/start", available: true, unavailableReason: nil)
        backend.connectorReads = [
            [ConnectorState(service: "google", state: nil, connect: start)],
            [ConnectorState(service: "google", state: "working", account: "lin@example.com")],
        ]
        #expect(await runner(backend, browser).run(service: "google", chatId: "c-1") == .connected(account: "lin@example.com"))
        #expect(backend.oauthStarts.map(\.chatId) == ["c-1"])
        #expect(backend.notified.isEmpty)
    }

    @Test func romeOAuthStartThatFailsSaysSo() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.oauthRedirect = nil
        let start = MessagePart.ConnectEntry.romeOAuth(url: "/api/oauth/google/start", available: true, unavailableReason: nil)
        backend.connectorReads = [[ConnectorState(service: "google", state: nil, connect: start)]]
        #expect(await runner(backend, browser).run(service: "google", chatId: nil) == .failed("Connection did not start"))
        #expect(browser.opened.isEmpty)
    }

    /// Only the instance's own start goes through the session; a link
    /// elsewhere, such as Shopify's install page, opens as it is.
    @Test func oauthStartIsOnlyTheInstancesOwn() {
        let origin = URL(string: "https://me.romeos.cc")!
        let start = ConnectRunner.oauthStart(URL(string: "https://me.romeos.cc/api/oauth/microsoft/start")!, origin: origin)
        #expect(start?.provider == "microsoft")
        #expect(start?.reconnect == false)
        #expect(ConnectRunner.oauthStart(URL(string: "https://me.romeos.cc/api/oauth/github/start?reconnect=1")!, origin: origin)?.reconnect == true)
        #expect(ConnectRunner.oauthStart(URL(string: "https://apps.shopify.com/rome")!, origin: origin) == nil)
        #expect(ConnectRunner.oauthStart(URL(string: "https://evil.example/api/oauth/github/start")!, origin: origin) == nil)
        #expect(ConnectRunner.oauthStart(URL(string: "https://me.romeos.cc/api/oauth/github/start/more")!, origin: origin) == nil)
        #expect(ConnectRunner.oauthStart(URL(string: "https://me.romeos.cc/api/oauth/github/start")!, origin: nil) == nil)
    }

    /// A toolkit and a connection may share a name: the one asked for is read.
    @Test func readsTheEntryOfTheOriginAsked() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [[
            ConnectorState(service: "discord", state: "working", account: "bot", origin: "connection"),
            ConnectorState(service: "discord", state: nil, connect: .dashboard, origin: "composio"),
        ]]
        #expect(await runner(backend, browser, attempts: 1).run(service: "discord", chatId: nil, origin: "composio") == .failed(nil))
        #expect(await runner(backend, browser).run(service: "discord", chatId: nil, origin: "connection") == .connected(account: "bot"))
    }

    /// Rome Cloud cannot connect it here: the reason, and nothing opens.
    @Test func unavailableShowsTheReason() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        let entry = MessagePart.ConnectEntry.romeOAuth(url: nil, available: false, unavailableReason: "Rome Cloud cannot connect Slack yet")
        backend.connectorReads = [[ConnectorState(service: "slack", state: nil, connect: entry)]]
        #expect(await runner(backend, browser).run(service: "slack", chatId: "c-1") == .failed("Rome Cloud cannot connect Slack yet"))
        #expect(browser.opened.isEmpty)
        #expect(backend.notified.isEmpty)
    }

    /// The guardian never finishes: after the last check, not connected yet, and nobody told.
    @Test func timesOutAfterTheLastCheck() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        backend.connectorReads = [[ConnectorState(service: "github", state: nil, connect: oauth)]]
        #expect(await runner(backend, browser, attempts: 3).run(service: "github", chatId: "c-1") == .failed(nil))
        // One read before starting, then one per check.
        #expect(backend.connectorReadCount == 4)
        #expect(backend.notified.isEmpty)
        #expect(browser.closed == 1)
    }

    @Test func aListThatCannotBeReadSaysSo() async {
        let backend = FakeBackend()
        backend.connectorReads = [nil]
        #expect(await runner(backend, FakeBrowser()).run(service: "github", chatId: nil) == .failed(String(localized: "Could not check the connection")))
    }

    /// A start call answering a script link opens nothing.
    @Test func aScriptLinkNeverOpens() async {
        let backend = FakeBackend()
        let browser = FakeBrowser()
        let entry = MessagePart.ConnectEntry.composio(method: "POST", path: "/api/apps/connector/connect", body: .object([:]))
        backend.connectorReads = [[ConnectorState(service: "x", state: nil, connect: entry)]]
        backend.replies = ["/api/apps/connector/connect": [ConnectReply(ok: true, body: .object(["redirectUrl": .string("javascript:alert(1)")]))]]
        #expect(await runner(backend, browser).run(service: "x", chatId: nil) == .failed(String(localized: "Connection did not start")))
        #expect(browser.opened.isEmpty)
    }

    /// The card opens a link on the card's own check: an already working service shows Connected and tells nobody.
    @Test func aWorkingServiceShowsConnectedOnLoadWithoutTellingChat() async {
        let backend = FakeBackend()
        backend.connectorReads = [[ConnectorState(service: "github", state: "working", account: "lin-dev")]]
        let store = TranscriptStore(sessionId: "c-1", kind: .concierge, backend: backend)
        let part = MessagePart.ConnectCardPart(service: "github", label: "GitHub", connect: oauth)
        await store.checkConnected(part, rowId: "m:0")
        #expect(store.connectPhases["m:0"] == .connected(account: "lin-dev"))
        #expect(backend.notified.isEmpty)
    }
}

/// A card whose entry names a setup runs it, as Settings does.
@Suite @MainActor struct ConnectCardSetupTests {
    private let page = "https://accounts.example.com/authorize?state=s"

    private func entry(_ service: String, state: String? = nil, id: String? = nil, account: String? = nil) -> ConnectorState {
        let start = "/api/connections/\(id ?? service)/start"
        let connect = MessagePart.ConnectEntry.romeOAuth(url: "/api/oauth/\(service)/start", available: true, unavailableReason: nil, start: start)
        return ConnectorState(service: service, state: state, account: account, connect: state == "working" ? nil : connect, connectionId: id)
    }

    private func signIn(_ start: String, done grant: [String: JSONValue], on backend: FakeBackend) {
        backend.replies[start] = [ConnectReply(ok: true, body: .object([
            "cid": .string("s-1"), "state": .object(["status": .string("awaiting-redirect"), "url": .string(page)]),
        ]))]
        backend.replies["/api/setups/s-1"] = [ConnectReply(ok: true, body: .object(["state": .object(["status": .string("done"), "grant": .object(grant)])]))]
    }

    private func accounts(_ kind: String, _ accounts: (id: String, handle: String, picked: Bool)...) -> ConnectReply {
        let entries = accounts.map { each -> JSONValue in
            let needs: JSONValue = .object(["state": .string("needs-setup"), "settings": .array([.object([
                "id": .string("github-app.install"), "text": .string("Install"), "url": .string("https://github.com/apps/rome/installations/new"),
            ])])])
            return .object(["id": .string(each.id), "handle": .string(each.handle), "status": each.picked ? .object(["state": .string("working")]) : needs])
        }
        return ConnectReply(ok: true, body: .object(["kinds": .array([.object(["kind": .string(kind), "name": .string(kind), "accounts": .array(entries)])])]))
    }

    private func startBody(_ backend: FakeBackend) -> JSONValue? { backend.connectCalls.first { $0.method == "POST" }?.body }

    /// The instance tells the chat its start named, so the card does not.
    @Test func runsTheSetupAndLeavesTheTellingToTheRome() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("google")], [entry("google", state: "working", id: "c-1", account: "lin@example.com")]]
        signIn("/api/connections/google/start", done: ["connectionId": .string("c-1")], on: backend)
        backend.replies["/api/connections"] = [accounts("google", ("c-1", "lin@example.com", true))]
        let browser = FakeBrowser()
        #expect(await runner(backend, browser).run(service: "google", chatId: "c") == .connected(account: "lin@example.com"))
        #expect(browser.opened.map(\.absoluteString) == [page])
        #expect(startBody(backend)?["chatId"]?.string == "c")
        #expect(startBody(backend)?["force"]?.bool == true, "a setup started elsewhere would tell another chat")
        #expect(backend.oauthStarts.isEmpty && backend.notified.isEmpty)
    }

    /// GitHub counts as connected only once repositories are picked, when the
    /// instance tells the chat.
    @Test func gitHubConnectsOnceRepositoriesArePicked() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app")], [entry("github_app", state: "working", id: "g-1", account: "lin-dev")]]
        signIn("/api/connections/github_app/start", done: ["connectionId": .string("g-1")], on: backend)
        backend.replies["/api/connections"] = [
            accounts("github_app", ("g-1", "lin-dev", false)), accounts("github_app", ("g-1", "lin-dev", true)),
        ]
        let browser = FakeBrowser()
        #expect(await runner(backend, browser).run(service: "github_app", chatId: "c") == .connected(account: "lin-dev"))
        #expect(startBody(backend)?["chatId"]?.string == "c")
        #expect(backend.connectCalls.filter { $0.path == "/api/connections" }.count == 2)
        #expect(backend.notified.isEmpty)
        #expect(browser.opened.count == 1)
    }

    /// Closed with no repository picked: not connected, and Chat is not told.
    /// The next tap opens GitHub's page, with no second sign-in.
    @Test func gitHubLeftHalfwayGoesOnFromItsPage() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app")], [entry("github_app", state: "working", id: "g-1", account: "lin-dev")]]
        signIn("/api/connections/github_app/start", done: ["connectionId": .string("g-1")], on: backend)
        backend.replies["/api/connections"] = [accounts("github_app", ("g-1", "lin-dev", false))]
        let browser = FakeBrowser()
        var card = runner(backend, browser)
        card.sleep = { _ in await browser.dismiss() }
        #expect(await card.run(service: "github_app", chatId: "c") == .failed(String(localized: "Pick repositories on GitHub to finish")))
        #expect(backend.notified.isEmpty)

        backend.replies["/api/connections"] = [
            accounts("github_app", ("g-1", "lin-dev", false)), accounts("github_app", ("g-1", "lin-dev", true)),
        ]
        #expect(await runner(backend, browser).run(service: "github_app", chatId: "c") == .connected(account: "lin-dev"))
        #expect(browser.opened.last?.host() == "github.com")
        #expect(backend.notified.count == 1)
        #expect(backend.connectCalls.filter { $0.method == "POST" }.count == 1)
    }

    /// The instance may still answer the count from before the guardian picked
    /// repositories and closed the page.
    @Test func gitHubClosedRightAfterPickingStillConnects() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app")], [entry("github_app", state: "working", id: "g-1", account: "lin-dev")]]
        signIn("/api/connections/github_app/start", done: ["connectionId": .string("g-1")], on: backend)
        backend.replies["/api/connections"] = [
            accounts("github_app", ("g-1", "lin-dev", false)), accounts("github_app", ("g-1", "lin-dev", true)),
        ]
        let browser = FakeBrowser()
        var card = runner(backend, browser)
        card.sleep = { _ in await browser.dismiss() }
        #expect(await card.run(service: "github_app", chatId: "c") == .connected(account: "lin-dev"))
    }

    /// Only GitHub has repositories to wait for: a list that cannot be read
    /// holds no other service back.
    @Test func anotherServiceConnectsWithNoListToRead() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("google")], [entry("google", state: "working", id: "c-1", account: "lin@example.com")]]
        signIn("/api/connections/google/start", done: ["connectionId": .string("c-1")], on: backend)
        #expect(await runner(backend, FakeBrowser()).run(service: "google", chatId: "c") == .connected(account: "lin@example.com"))
        #expect(!backend.connectCalls.contains { $0.path == "/api/connections" })
    }

    /// An opened chat's card does not say Connected with no repository picked.
    @Test func gitHubWithNoRepositoriesKeepsItsButton() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app", state: "working", id: "g-1")]]
        backend.replies["/api/connections"] = [
            accounts("github_app", ("g-1", "lin-dev", false)), accounts("github_app", ("g-1", "lin-dev", true)),
        ]
        let store = TranscriptStore(sessionId: "c-1", kind: .concierge, backend: backend)
        let part = MessagePart.ConnectCardPart(service: "github_app", label: "GitHub", connect: .dashboard)
        await store.checkConnected(part, rowId: "m:0")
        #expect(store.connectPhases["m:0"] == nil)
        await store.checkConnected(part, rowId: "m:0")
        #expect(store.connectPhases["m:0"] == .connected(account: nil))
    }

    /// Said before that account's repositories are picked.
    @Test func gitHubReconnectedToAnotherAccountSaysSoFirst() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app", state: "broken", id: "g-1", account: "lin-dev")]]
        signIn("/api/connections/g-1/start", done: ["connectionId": .string("g-2"), "insteadOf": .string("g-1")], on: backend)
        backend.replies["/api/connections"] = [accounts("github_app", ("g-1", "lin-dev", true), ("g-2", "work", false))]
        let browser = FakeBrowser()
        var openAtList: Bool?
        backend.beforeConnectReply = { _ in
            if backend.connectCalls.last?.path == "/api/connections" { openAtList = browser.isOpen }
        }
        #expect(await runner(backend, browser).run(service: "github_app", chatId: nil)
            == .failed(String(localized: "Connected to \("work") instead. \("lin-dev") was not reconnected.")))
        #expect(backend.connectCalls.filter { $0.path == "/api/connections" }.count == 1)
        #expect(openAtList == false)
    }

    @Test func aReconnectToAnotherAccountSaysSo() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("microsoft", state: "broken", id: "m-1", account: "lin@example.com")]]
        signIn("/api/connections/m-1/start", done: ["connectionId": .string("m-2"), "insteadOf": .string("m-1")], on: backend)
        backend.replies["/api/connections"] = [accounts("microsoft", ("m-1", "lin@example.com", true), ("m-2", "work@example.com", true))]
        #expect(await runner(backend, FakeBrowser()).run(service: "microsoft", chatId: nil)
            == .failed(String(localized: "Connected to \("work@example.com") instead. \("lin@example.com") was not reconnected.")))
    }

    /// Closing the sign-in stops the card at once, for the next tap.
    @Test func closingTheSignInStopsTheCard() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("google")]]
        signIn("/api/connections/google/start", done: [:], on: backend)
        backend.replies["/api/setups/s-1"] = [ConnectReply(ok: true, body: .object(["state": .object(["status": .string("awaiting-redirect"), "url": .string(page)])]))]
        let browser = FakeBrowser()
        var card = runner(backend, browser)
        card.sleep = { _ in await browser.dismiss() }
        #expect(await card.run(service: "google", chatId: "c") == .idle)
        #expect(backend.connectCalls.filter { $0.path == "/api/setups/s-1" }.count == 1)
        #expect(backend.connectCalls.last?.path == "/api/setups/s-1/cancel", "Settings would take it up, and wake this chat")
    }

    /// Closed right after signing in, while the instance still finishes.
    @Test func closingWhileTheInstanceFinishesStillConnects() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("google")], [entry("google", state: "working", id: "c-1", account: "lin@example.com")]]
        signIn("/api/connections/google/start", done: ["connectionId": .string("c-1")], on: backend)
        let finishing = ConnectReply(ok: true, body: .object(["state": .object(["status": .string("presenting"), "view": .object(["progress": .bool(true)])])]))
        backend.replies["/api/setups/s-1"] = [finishing, finishing] + (backend.replies["/api/setups/s-1"] ?? [])
        let browser = FakeBrowser()
        var card = runner(backend, browser)
        card.sleep = { _ in await browser.dismiss() }
        #expect(await card.run(service: "google", chatId: "c") == .connected(account: "lin@example.com"))
    }

    /// An account that went away meanwhile is not connected.
    @Test func gitHubDisconnectedMeanwhileIsNotConnected() async {
        let backend = FakeBackend()
        backend.connectorReads = [[entry("github_app")]]
        signIn("/api/connections/github_app/start", done: ["connectionId": .string("g-1")], on: backend)
        backend.replies["/api/connections"] = [accounts("github_app", ("g-1", "lin-dev", false)), accounts("github_app")]
        #expect(await runner(backend, FakeBrowser()).run(service: "github_app", chatId: "c") == .failed(nil))
    }

    @Test func readsTheSetupFromTheEntry() {
        let read = MessagePart.ConnectEntry(json: .object(["kind": .string("rome_oauth"), "available": .bool(true), "start": .string("/api/connections/google/start")]))
        #expect(read == .romeOAuth(url: nil, available: true, unavailableReason: nil, start: "/api/connections/google/start"))
    }
}

@Suite struct ConnectRulesTests {
    private let origin = URL(string: "https://me.romeos.cc")!

    /// Only plain /api/ paths on the instance; the session cookie never leaves it.
    @Test func callsStayOnTheInstance() {
        #expect(ConnectRunner.apiPath("/api/apps/connector/connect") == "/api/apps/connector/connect")
        for bad in ["https://evil.example/api/x", "/apps/x", "/api/../auth/logout", "//evil.example/api/x", nil] {
            #expect(ConnectRunner.apiPath(bad) == nil)
        }
        #expect(APIClient.instanceURL(origin: origin, apiPath: "/api/apps/connector/connect")?.absoluteString == "https://me.romeos.cc/api/apps/connector/connect")
        #expect(APIClient.instanceURL(origin: origin, apiPath: "https://evil.example/api/x") == nil)
        #expect(APIClient.instanceURL(origin: origin, apiPath: "/api//evil.example") == nil)
        #expect(APIClient.instanceURL(origin: origin, apiPath: "/api/x?redirect=1") == nil)
    }

    /// Links open only on http or https; a relative one is on the instance.
    @Test func linksAreWebAddresses() {
        #expect(ConnectRunner.webURL("https://accounts.google.com/x", origin: origin)?.host == "accounts.google.com")
        #expect(ConnectRunner.webURL("/settings/connections", origin: origin)?.absoluteString == "https://me.romeos.cc/settings/connections")
        for bad in ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "rome://app/x", ""] {
            #expect(ConnectRunner.webURL(bad, origin: origin) == nil)
        }
        // authorizationUrl, then redirectUrl, as the web reads them.
        #expect(ConnectRunner.linkOf(.object(["redirectUrl": .string("https://b.example"), "authorizationUrl": .string("https://a.example")]), origin: origin)?.host == "a.example")
    }

    @Test func readsEveryEntryKind() throws {
        let card = MessagePart.parse(#"[{"type":"connect_card","service":"gmail","label":"Gmail","icon":"glyph:gmail","connect":{"kind":"composio","method":"POST","path":"/api/apps/connector/connect","body":{"provider":"gmail"},"needsLogin":true,"login":{"method":"POST","path":"/api/apps/connector/login/start"}}}]"#)
        guard case .connectCard(let part) = try #require(card.first) else { Issue.record("not a connect card"); return }
        #expect(part.service == "gmail" && part.label == "Gmail")
        // A card saved while Composio had a sign-in still reads; the sign-in fields are ignored.
        guard case .composio(_, let path, _) = part.connect else { Issue.record("not composio"); return }
        #expect(path == "/api/apps/connector/connect")
        // A card with no mark, and an unknown kind: the dashboard's way in.
        let old = MessagePart.parse(#"[{"type":"connect_card","service":"x","label":"X","connect":{"kind":"later"}}]"#)
        guard case .connectCard(let oldPart) = try #require(old.first) else { Issue.record("not a connect card"); return }
        #expect(oldPart.iconURLs == nil && oldPart.connect == .dashboard)
    }

    /// A card carries its mark's files where the instance gives them; a null
    /// `iconUrl` is a service with no mark.
    @Test func readsTheMarksFiles() throws {
        let card = MessagePart.parse(#"[{"type":"connect_card","service":"github","label":"GitHub","icon":"brand:github","iconUrl":"/service-icons/brand-github.png?v=1","iconDarkUrl":"/service-icons/brand-github-dark.png?v=2","connect":{"kind":"dashboard"}}]"#)
        guard case .connectCard(let part) = try #require(card.first) else { Issue.record("not a connect card"); return }
        #expect(part.iconURLs == ConnectorIconURLs(light: "/service-icons/brand-github.png?v=1", dark: "/service-icons/brand-github-dark.png?v=2"))
        let none = MessagePart.parse(#"[{"type":"connect_card","service":"x","label":"X","icon":null,"iconUrl":null,"connect":{"kind":"dashboard"}}]"#)
        guard case .connectCard(let nonePart) = try #require(none.first) else { Issue.record("not a connect card"); return }
        #expect(nonePart.iconURLs == ConnectorIconURLs(light: nil))

        let entry = ConnectorState(json: .object([
            "service": .string("telegram"), "iconUrl": .string("/service-icons/brand-telegram.png?v=3"),
        ]))
        #expect(entry?.iconURLs == ConnectorIconURLs(light: "/service-icons/brand-telegram.png?v=3"))
        #expect(ConnectorState(json: .object(["service": .string("telegram")]))?.iconURLs == nil)
    }

    /// Dark mode takes the dark file where there is one, else the light one.
    @Test func marksFileFollowsTheColorScheme() {
        let both = ConnectorIconURLs(light: "/l.png", dark: "/d.png")
        #expect(both.url(for: .light) == "/l.png" && both.url(for: .dark) == "/d.png")
        let one = ConnectorIconURLs(light: "/l.png")
        #expect(one.url(for: .dark) == "/l.png")
        #expect(ConnectorIconURLs(light: nil).url(for: .dark) == nil)
    }

    /// A mark's file is fetched only from the instance's own origin, outside `/api`.
    @Test func marksFilesStayOnTheInstance() {
        #expect(APIClient.publicFileURL(origin: origin, path: "/service-icons/brand-github.png?v=1")?.absoluteString == "https://me.romeos.cc/service-icons/brand-github.png?v=1")
        for bad in ["https://evil.example/x.png", "//evil.example/x.png", "x.png", "/api/auth/logout", "@evil.example/x.png"] {
            #expect(APIClient.publicFileURL(origin: origin, path: bad) == nil)
        }
    }
}
