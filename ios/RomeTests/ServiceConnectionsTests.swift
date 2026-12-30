import Foundation
import Testing
@testable import Rome

@MainActor
private final class SilentBrowser: ConnectBrowser {
    var opened: [URL] = []
    var closed = 0
    private(set) var isOpen = false
    func open(_ url: URL) { opened.append(url); isOpen = true }
    func close() { closed += 1; isOpen = false; onClose?() }
    var onClose: (() -> Void)?
    /// The guardian closes the page.
    func dismiss() { isOpen = false }
}

@MainActor
private func store(_ backend: FakeBackend, _ browser: SilentBrowser = SilentBrowser()) -> ServiceConnectionsStore {
    let store = ServiceConnectionsStore(backend: backend, makeBrowser: { browser })
    store.sleep = { _ in }
    return store
}

private let working: JSONValue = .object(["state": .string("working")])
private let broken: JSONValue = .object(["state": .string("broken"), "reason": .string("access-refused")])

private let noRepositories: JSONValue = .object([
    "state": .string("needs-setup"),
    "settings": .array([.object(["id": .string("github-app.install"), "text": .string("Install"), "url": .string("https://github.com/apps/rome/installations/new")])]),
])
private let signInPage = "https://accounts.example.com/authorize?state=s"

/// A start that answers a sign-in to open, and the setup to read.
private func signIn(_ cid: String) -> ConnectReply {
    ConnectReply(ok: true, body: .object([
        "cid": .string(cid),
        "state": .object(["status": .string("awaiting-redirect"), "url": .string(signInPage)]),
    ]))
}

private func account(_ id: String, _ handle: String, _ status: JSONValue = working, reconnect: String? = nil) -> JSONValue {
    var fields: [String: JSONValue] = ["id": .string(id), "name": .string(handle), "handle": .string(handle), "status": status]
    if let reconnect { fields["reconnect"] = .object(["start": .string(reconnect)]) }
    return .object(fields)
}

private func kind(_ id: String, _ name: String, origin: String = "rome", status: JSONValue? = nil, connect: JSONValue? = nil, accounts: [JSONValue] = []) -> JSONValue {
    .object([
        "kind": .string(id),
        "name": .string(name),
        "icon": .object(["url": .string("/icons/\(id).svg")]),
        "origin": .string(origin),
        "status": status ?? .null,
        "connect": connect ?? .null,
        "accounts": .array(accounts),
    ])
}

private func list(_ kinds: JSONValue...) -> ConnectReply {
    ConnectReply(ok: true, body: .object(["kinds": .array(kinds)]))
}

private func setup(_ state: [String: JSONValue]) -> ConnectReply {
    ConnectReply(ok: true, body: .object(["state": .object(state)]))
}

@Suite @MainActor struct ServiceConnectionsTests {
    /// Kinds sort into the page's groups from what the instance says, each
    /// in the instance's order: attention first, working ones, Rome's own to
    /// add, and Composio's behind More services.
    @Test func groupsKindsByWhatTheInstanceSays() async {
        let backend = FakeBackend()
        backend.replies["/api/connections"] = [list(
            kind("github", "GitHub", status: working, accounts: [account("c-1", "lin-dev")]),
            kind("telegram", "Telegram", connect: .object(["start": .string("/api/connections/telegram/start")])),
            kind("google", "Google", status: broken, accounts: [account("c-2", "lin@example.com", broken)]),
            kind("notion", "Notion", origin: "composio", connect: .object(["start": .string("/api/connections/composio:notion/start")])),
            kind("discord", "Discord (legacy)", connect: .object(["unavailable": .string("Replaced by the Discord app")])),
            kind("line", "LINE", status: .object(["state": .string("needs-setup"), "settings": .array([])]), accounts: [account("l-1", "Rome Bot")]),
        )]
        let store = store(backend)
        await store.load()
        #expect(store.needAttention.map(\.kind) == ["google", "line"])
        #expect(store.connected.map(\.kind) == ["github"])
        #expect(store.available.map(\.kind) == ["telegram", "discord"])
        #expect(store.moreServices.map(\.kind) == ["notion"])
        #expect(store.kind("discord")?.name == "Discord (legacy)")
        #expect(store.kind("discord")?.connect == .unavailable("Replaced by the Discord app"))
        #expect(store.kind("google")?.accounts.first?.status == .broken(.accessRefused))
    }

    /// A state this app does not know still shows the account, as one that
    /// needs the guardian, rather than dropping it and offering Connect.
    @Test func anUnknownStateNeedsTheGuardian() async {
        let backend = FakeBackend()
        let paused: JSONValue = .object(["state": .string("paused")])
        backend.replies["/api/connections"] = [list(
            kind("line", "LINE", status: paused, accounts: [account("l-1", "Rome Bot", paused)]),
        )]
        let store = store(backend)
        await store.load()
        #expect(store.needAttention.map(\.kind) == ["line"])
        #expect(store.available.isEmpty)
        #expect(store.kind("line")?.accounts.first?.status == .unknown)
        #expect(ConnectionStatus(json: .null) == nil)
    }

    /// The list is read every 30 seconds, and every half second while the
    /// instance is still checking an account, for 30 seconds at most.
    @Test func readsSoonerWhileTheInstanceChecks() async {
        let backend = FakeBackend()
        let checking: JSONValue = .object([
            "id": .string("a-1"), "name": .null, "handle": .null, "status": working, "checking": .bool(true),
        ])
        backend.replies["/api/connections"] = [
            list(kind("github_app", "GitHub", status: working, accounts: [checking])),
            list(kind("github_app", "GitHub", status: working, accounts: [account("a-1", "lin-dev")])),
            list(kind("github_app", "GitHub", status: working, accounts: [checking])),
        ]
        let store = store(backend)
        var clock = ContinuousClock.now
        store.now = { clock }
        #expect(store.nextRead() == ServiceConnectionsStore.refreshInterval)
        await store.load()
        #expect(store.kind("github_app")?.accounts.first?.checking == true)
        #expect(store.nextRead() == ServiceConnectionsStore.checkingInterval)
        clock += .seconds(29)
        #expect(store.nextRead() == ServiceConnectionsStore.checkingInterval)
        clock += .seconds(1)
        #expect(store.nextRead() == ServiceConnectionsStore.refreshInterval)
        await store.load()
        #expect(store.nextRead() == ServiceConnectionsStore.refreshInterval)
        await store.load()
        #expect(store.nextRead() == ServiceConnectionsStore.checkingInterval)
    }

    /// A read made while the list waits 30 seconds, such as a connect's,
    /// that finds an account being checked brings the next read forward.
    @Test func aCheckFoundMeanwhileBringsTheNextReadForward() async {
        let backend = FakeBackend()
        let checking: JSONValue = .object([
            "id": .string("a-1"), "name": .null, "handle": .null, "status": working, "checking": .bool(true),
        ])
        backend.replies["/api/connections"] = [
            list(kind("github_app", "GitHub", connect: .object(["start": .string("/api/connections/github_app/start")]))),
            list(kind("github_app", "GitHub", status: working, accounts: [checking])),
        ]
        let store = store(backend)
        let clock = StepClock()
        store.now = { clock.now }
        store.sleep = { step in
            clock.advance(step)
            // The connect finishes during the first step of the wait.
            if clock.steps == 1 { await store.load() }
        }
        await store.load()
        #expect(store.nextRead() == ServiceConnectionsStore.refreshInterval)
        await store.waitForNextRead()
        #expect(clock.elapsed == ServiceConnectionsStore.checkingInterval)
    }

    /// A reply that comes back after a newer read was shown, as a timed
    /// read overtaken by a connect's, does not put the older list back.
    @Test func anOlderReplyDoesNotOverwriteANewerList() async {
        let backend = FakeBackend()
        backend.replies["/api/connections"] = [
            list(kind("telegram", "Telegram", connect: .object(["start": .string("/api/connections/telegram/start")]))),
            list(kind("telegram", "Telegram", status: working, accounts: [account("t-1", "@rome_bot")])),
        ]
        var release: CheckedContinuation<Void, Never>?
        var held: CheckedContinuation<Void, Never>?
        // The first read takes the older list, then waits until released.
        backend.beforeConnectReply = { call in
            guard call == 1 else { return }
            await withCheckedContinuation { continuation in
                release = continuation
                held?.resume()
            }
        }
        let store = store(backend)
        let older = Task { await store.load(retrying: false) }
        await withCheckedContinuation { continuation in
            if release != nil { continuation.resume() } else { held = continuation }
        }
        await store.load()
        release?.resume()
        await older.value
        #expect(store.kind("telegram")?.accounts.map(\.id) == ["t-1"])
    }

    /// A read on the timer keeps "Could not load" on screen; only a retry
    /// the guardian asks for clears it first.
    @Test func aTimedReadKeepsTheFailureShown() async {
        let backend = FakeBackend()
        backend.replies["/api/connections"] = [ConnectReply(ok: false, body: .object([:]))]
        let store = store(backend)
        await store.load()
        #expect(store.failed)
        await store.load(retrying: false)
        #expect(store.failed)
        backend.replies["/api/connections"] = [list(kind("telegram", "Telegram"))]
        await store.load(retrying: false)
        #expect(!store.failed)
    }

    /// The other ways to a kind, such as GitHub's OAuth, open as pages of
    /// their own.
    @Test func findsAKindAmongOtherWays() async {
        let backend = FakeBackend()
        var github = kind("github", "GitHub", connect: .object(["start": .string("/api/connections/github/start")]))
        if case .object(var fields) = github {
            fields["otherWays"] = .array([kind("github_oauth", "GitHub (OAuth)", connect: .object(["start": .string("/api/connections/github_oauth/start")]))])
            github = .object(fields)
        }
        backend.replies["/api/connections"] = [list(github)]
        let store = store(backend)
        await store.load()
        #expect(store.kind("github_oauth")?.name == "GitHub (OAuth)")
        #expect(store.available.map(\.kind) == ["github"])
    }

    /// A link names a kind, another way to one, or an account by its id. An
    /// account opens its own page only beside others, and never another's.
    @Test func aLinkNamesAKindOrAnAccount() async {
        let backend = FakeBackend()
        var github = kind("github_app", "GitHub", status: working, accounts: [account("g-1", "lin-dev")])
        if case .object(var fields) = github {
            fields["otherWays"] = .array([kind("github", "GitHub (whole account)")])
            github = .object(fields)
        }
        backend.replies["/api/connections"] = [list(
            kind("microsoft", "Outlook", status: broken, accounts: [account("m-1", "lin@example.com"), account("m-2", "work@example.com", broken)]),
            github,
            kind("composio:notion", "Notion", origin: "composio", status: working, accounts: [account("composio:notion", "Lin")])
        )]
        let store = store(backend)
        #expect(store.pageKey(named: "microsoft") == nil, "nothing read yet")
        #expect(await store.load())
        #expect(store.pageKey(named: "microsoft") == "microsoft")
        #expect(store.pageKey(named: "m-2") == "microsoft#m-2")
        #expect(store.pageKey(named: "g-1") == "github_app")
        #expect(store.pageKey(named: "github") == "github_app", "the connected GitHub App, not the whole-account way under it")
        #expect(store.pageKey(named: "composio:notion") == "composio:notion")
        #expect(store.pageKey(named: "gone") == nil)
    }

    /// A failed read says so with an older list still shown, so a link's
    /// account is not looked up in it.
    @Test func aFailedReadSaysSoOverAnOlderList() async {
        let backend = FakeBackend()
        backend.replies["/api/connections"] = [list(kind("google", "Gmail")), ConnectReply(ok: false, body: .object([:]))]
        let store = store(backend)
        #expect(await store.load())
        #expect(await !store.load())
        #expect(store.kinds?.count == 1)
    }

    /// An instance without the list shows the failure, not an empty page.
    @Test func aMissingListFails() async {
        let backend = FakeBackend()
        backend.replies["/api/connections"] = [ConnectReply(ok: false, body: .object(["error": .string("Not found")]))]
        let store = store(backend)
        await store.load()
        #expect(store.kinds == nil)
        #expect(store.failed)
    }

    /// A needs-setup status carries what to change, each with its link.
    @Test func readsNeededSettings() {
        let status = ConnectionStatus(json: .object([
            "state": .string("needs-setup"),
            "settings": .array([.object([
                "id": .string("line.webhook"),
                "params": .object(["bot": .string("Rome Bot")]),
                "text": .string("Turn on the webhook"),
                "url": .string("https://developers.line.biz/console/"),
            ])]),
        ]))
        guard case .needsSetup(let settings) = status else {
            Issue.record("expected needs-setup")
            return
        }
        #expect(settings.map(\.id) == ["line.webhook"])
        #expect(settings.first?.params["bot"] == "Rome Bot")
        #expect(settings.first?.url?.host() == "developers.line.biz")
        #expect(status?.needsAttention == true)
        #expect(ConnectionStatus(json: working)?.needsAttention == false)
    }

    /// What a kind does comes from the instance, the account's own lines
    /// where they name it; an older instance sends none.
    @Test func readsWhatAKindDoes() {
        let about: JSONValue = .object([
            "lines": .array([.string("Reply when people message this account"), .string("Start a task")]),
            "note": .string("Disconnect anytime."),
        ])
        let entry: JSONValue = .object([
            "kind": .string("telegram"),
            "name": .string("Telegram"),
            "about": about,
            "accounts": .array([.object([
                "id": .string("c1"),
                "handle": .string("@bot"),
                "status": working,
                "about": .object(["lines": .array([.string("Reply when people message @bot")])]),
            ])]),
        ])
        let telegram = ConnectionKind(json: entry)
        #expect(telegram?.about == ConnectionAbout(lines: ["Reply when people message this account", "Start a task"], note: "Disconnect anytime."))
        #expect(telegram?.accounts.first?.about?.lines == ["Reply when people message @bot"])
        #expect(ConnectionKind(json: kind("github", "GitHub"))?.about == nil)
        #expect(ConnectionAbout(json: .object(["lines": .array([])])) == nil)
    }

    /// A sign-in opens in the sheet, the setup is read until done, and the
    /// list reloads with the new account.
    @Test func connectFollowsASignInUntilDone() async {
        let backend = FakeBackend()
        let start = "/api/connections/google/start"
        backend.replies = [
            "/api/connections": [
                list(kind("google", "Google", connect: .object(["start": .string(start)]))),
                list(kind("google", "Google", status: working, accounts: [account("c-9", "lin@example.com")])),
            ],
            start: [ConnectReply(ok: true, body: .object([
                "cid": .string("setup-1"),
                "state": .object(["status": .string("awaiting-redirect"), "url": .string("https://accounts.example.com/authorize?state=s")]),
            ]))],
            "/api/setups/setup-1": [
                setup(["status": .string("awaiting-redirect"), "url": .string("https://accounts.example.com/authorize?state=s")]),
                setup(["status": .string("done")]),
            ],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        await store.load()
        store.start(store.kind("google")?.connect, for: "google")
        for _ in 0..<200 where store.phases["google"] != nil { await Task.yield() }
        #expect(store.phases["google"] == nil)
        #expect(browser.opened.map(\.absoluteString) == ["https://accounts.example.com/authorize?state=s"])
        #expect(browser.closed >= 1)
        #expect(store.connected.map(\.kind) == ["google"])
        #expect(backend.connectCalls.filter { $0.method == "POST" }.map(\.path) == [start])
    }

    /// A start that answers a page but no setup, as Shopify's does, opens
    /// the page and reads the list until the kind has an account.
    @Test func aStartWithoutASetupWaitsForTheAccount() async {
        let backend = FakeBackend()
        let start = "/api/connections/shopify/start"
        backend.replies = [
            "/api/connections": [
                list(kind("shopify", "Shopify", connect: .object(["start": .string(start)]))),
                list(kind("shopify", "Shopify", connect: .object(["start": .string(start)]))),
                list(kind("shopify", "Shopify", status: working, accounts: [account("s-1", "rome-store")])),
            ],
            start: [ConnectReply(ok: true, body: .object([
                "connectionKind": .string("shopify"),
                "state": .object(["status": .string("awaiting-redirect"), "url": .string("https://shopify.example.com/install")]),
            ]))],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        await store.load()
        store.start(store.kind("shopify")?.connect, for: "shopify")
        for _ in 0..<200 where store.phases["shopify"] != nil { await Task.yield() }
        #expect(store.phases["shopify"] == nil)
        #expect(browser.opened.map(\.absoluteString) == ["https://shopify.example.com/install"])
        #expect(store.connected.map(\.kind) == ["shopify"])
        #expect(!backend.connectCalls.contains { $0.path.hasPrefix("/api/setups/") })
    }

    /// A setup that asks for a form, such as a bot token, is finished on the
    /// web, and nothing opens here.
    @Test func aFormSendsTheGuardianToTheWeb() async {
        let backend = FakeBackend()
        let start = "/api/connections/telegram/start"
        backend.replies = [
            "/api/connections": [list(kind("telegram", "Telegram", connect: .object(["start": .string(start)])))],
            start: [ConnectReply(ok: true, body: .object([
                "cid": .string("setup-2"),
                "state": .object(["status": .string("awaiting-input"), "form": .object([:])]),
            ]))],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        await store.load()
        store.start(store.kind("telegram")?.connect, for: "telegram")
        for _ in 0..<200 where store.phases["telegram"] == .connecting { await Task.yield() }
        for _ in 0..<200 where store.onTheWeb.isEmpty { await Task.yield() }
        #expect(store.phases["telegram"] == nil)
        #expect(store.onTheWeb == ["telegram"])
        #expect(browser.opened.isEmpty)
        #expect(!backend.connectCalls.contains { $0.path.hasPrefix("/api/setups/") })
    }

    /// A start the instance refuses says why.
    @Test func aRefusedStartSaysWhy() async {
        let backend = FakeBackend()
        let start = "/api/connections/slack/start"
        backend.replies = [
            "/api/connections": [list(kind("slack", "Slack", connect: .object(["start": .string(start)])))],
            start: [ConnectReply(ok: false, body: .object(["error": .string("Slack is not set up on this Rome")]))],
        ]
        let store = store(backend)
        await store.load()
        store.start(store.kind("slack")?.connect, for: "slack")
        for _ in 0..<200 where store.phases["slack"] == .connecting { await Task.yield() }
        #expect(store.phases["slack"] == .failed("Slack is not set up on this Rome"))
    }

    /// A kind the instance marks as connected on the web or a computer
    /// reads alike, as managed on the web; a value this app does not know
    /// reads as no mark.
    @Test func readsWhereAKindIsConnected() async {
        let backend = FakeBackend()
        let start: (String) -> JSONValue = { .object(["start": .string("/api/connections/\($0)/start")]) }
        var telegram = kind("telegram", "Telegram bot", connect: start("telegram"))
        var whatsapp = kind("whatsapp", "WhatsApp", connect: start("whatsapp"))
        var slack = kind("slack_app", "Slack", connect: start("slack_app"))
        if case .object(var fields) = telegram { fields["finishesOn"] = .string("web"); telegram = .object(fields) }
        if case .object(var fields) = whatsapp { fields["finishesOn"] = .string("computer"); whatsapp = .object(fields) }
        if case .object(var fields) = slack { fields["finishesOn"] = .string("desk"); slack = .object(fields) }
        backend.replies["/api/connections"] = [list(telegram, whatsapp, slack)]
        let store = store(backend)
        await store.load()
        #expect(store.kind("telegram")?.managedOnTheWeb == true)
        #expect(store.kind("whatsapp")?.managedOnTheWeb == true)
        #expect(store.kind("telegram")?.needsAComputer == false)
        #expect(store.kind("whatsapp")?.needsAComputer == true)
        #expect(store.kind("slack_app")?.managedOnTheWeb == false)
        #expect(store.kind("slack_app")?.needsAComputer == false)
        #expect(store.kind("telegram")?.connect == .start("/api/connections/telegram/start"))
    }

    /// A kind the instance says this app cannot connect is managed where it
    /// is connected, an account kept with no connect left to mark included.
    @Test func readsWhereAKindIsManaged() async {
        let backend = FakeBackend()
        var line = kind("line", "LINE", status: working, accounts: [account("l-1", "Rome Bot")])
        var shopify = kind("shopify", "Shopify", status: working, accounts: [account("s-1", "acme.myshopify.com")])
        if case .object(var fields) = line { fields["finishesOn"] = .string("web"); line = .object(fields) }
        if case .object(var fields) = shopify { fields["finishesOn"] = .string("computer"); shopify = .object(fields) }
        backend.replies["/api/connections"] = [list(
            line,
            shopify,
            kind("google", "Gmail", status: working, accounts: [account("g-1", "lin@example.com")]),
        )]
        let store = store(backend)
        await store.load()
        #expect(store.kind("line")?.connect == nil)
        #expect(store.kind("line")?.managedOnTheWeb == true)
        #expect(store.kind("shopify")?.managedOnTheWeb == true)
        #expect(store.kind("google")?.managedOnTheWeb == false)
    }

    /// Rome's Discord bot is told apart by the servers it is in, as the
    /// instance names them, not by the bot's own name; a community with no
    /// name is skipped, and an instance that sends none leaves the name.
    @Test func aDiscordBotIsNamedByItsServers() async {
        let backend = FakeBackend()
        guard case .object(var bot) = account("d-1", "Rome") else { return }
        bot["communities"] = .array([
            .object(["id": .string("1"), "name": .string("Rome Lab")]),
            .object(["id": .string("2"), "name": .string("")]),
            .object(["id": .string("3"), "name": .string("华尔街")]),
        ])
        backend.replies["/api/connections"] = [list(
            kind("discord_app", "Discord", status: working, accounts: [.object(bot)]),
            kind("telegram", "Telegram", status: working, accounts: [account("t-1", "@rome_bot")]),
        )]
        let store = store(backend)
        await store.load()
        let discord = store.kind("discord_app")?.accounts.first
        #expect(discord?.communities.map(\.name) == ["Rome Lab", "华尔街"])
        #expect(discord?.label == "Rome Lab, 华尔街")
        #expect(store.kind("telegram")?.accounts.first?.label == "@rome_bot")
    }

    /// Rome's Discord bot in no server needs adding to one, which its
    /// dashboard page does: the setting names no page of Discord's.
    @Test func aDiscordBotInNoServerNeedsSetup() async {
        let backend = FakeBackend()
        let setup: JSONValue = .object([
            "state": .string("needs-setup"),
            "settings": .array([.object([
                "id": .string("discord-app.add-to-server"),
                "params": .object([:]),
                "text": .string("Add Rome to a server you manage"),
                "url": .null,
            ])]),
        ])
        backend.replies["/api/connections"] = [list(
            kind("discord_app", "Discord", status: setup, accounts: [account("d-1", "Rome", setup)]),
        )]
        let store = store(backend)
        await store.load()
        #expect(store.needAttention.map(\.kind) == ["discord_app"])
        guard case .needsSetup(let settings) = store.kind("discord_app")?.accounts.first?.status else {
            Issue.record("Discord should need setup")
            return
        }
        #expect(settings.map(\.id) == ["discord-app.add-to-server"])
        #expect(settings.first?.url == nil)
    }

    /// A kind that can't be added starts nothing.
    @Test func anUnavailableConnectStartsNothing() async {
        let backend = FakeBackend()
        let store = store(backend)
        store.start(.unavailable("Replaced by the Discord app"), for: "discord")
        #expect(store.phases["discord"] == nil)
        #expect(backend.connectCalls.isEmpty)
    }

    /// A broken account reconnects under its own page key, apart from its
    /// kind's Connect.
    @Test func reconnectRunsUnderTheAccount() async {
        let backend = FakeBackend()
        let reconnect = "/api/connections/c-2/start"
        backend.replies = [
            "/api/connections": [
                list(kind("google", "Google", status: broken, accounts: [account("c-2", "lin@example.com", broken, reconnect: reconnect)])),
                list(kind("google", "Google", status: working, accounts: [account("c-2", "lin@example.com")])),
            ],
            reconnect: [ConnectReply(ok: true, body: .object(["cid": .string("setup-3"), "state": .object(["status": .string("done")])]))],
        ]
        let store = store(backend)
        await store.load()
        let lin = store.kind("google")?.accounts.first
        #expect(lin?.reconnect == .start(reconnect))
        store.start(lin?.reconnect, for: "google#c-2")
        #expect(store.phases["google#c-2"] == .connecting)
        #expect(store.phases["google"] == nil)
        for _ in 0..<200 where store.phases["google#c-2"] != nil { await Task.yield() }
        #expect(store.kind("google")?.status == .working)
    }

    /// A reconnect that writes a new account says which it ended, and a
    /// page on the old account follows to the new one.
    @Test func reconnectToAnotherAccountFollowsTheNewOne() async {
        let backend = FakeBackend()
        let reconnect = "/api/connections/c-old/start"
        backend.replies = [
            "/api/connections": [
                list(kind("google", "Google", status: broken, accounts: [account("c-old", "old@example.com", broken, reconnect: reconnect)])),
                list(kind("google", "Google", status: working, accounts: [account("c-new", "new@example.com")])),
            ],
            reconnect: [ConnectReply(ok: true, body: .object([
                "cid": .string("setup-4"),
                "state": .object(["status": .string("done"), "grant": .object(["connectionId": .string("c-new"), "ended": .string("c-old")])]),
            ]))],
        ]
        let store = store(backend)
        await store.load()
        store.start(store.kind("google")?.accounts.first?.reconnect, for: "google#c-old")
        for _ in 0..<200 where store.phases["google#c-old"] != nil { await Task.yield() }
        #expect(store.current("c-old") == "c-new")
        #expect(store.kind("google")?.accounts.first { $0.id == store.current("c-old") }?.label == "new@example.com")
    }

    /// Closing the sheet just after a reconnect finished still records the
    /// account it replaced: the setup is read once more before stopping.
    @Test func closingTheSheetAfterAReconnectStillFollowsTheNewAccount() async {
        let backend = FakeBackend()
        let reconnect = "/api/connections/c-old/start"
        backend.replies = [
            "/api/connections": [
                list(kind("google", "Google", status: broken, accounts: [account("c-old", "old@example.com", broken, reconnect: reconnect)])),
                list(kind("google", "Google", status: working, accounts: [account("c-new", "new@example.com")])),
            ],
            reconnect: [signIn("setup-5")],
            "/api/setups/setup-5": [setup(["status": .string("done"), "grant": .object(["connectionId": .string("c-new"), "ended": .string("c-old")])])],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        store.sleep = { _ in await browser.dismiss() }
        await store.load()
        store.start(store.kind("google")?.accounts.first?.reconnect, for: "google#c-old")
        for _ in 0..<200 where store.phases["google#c-old"] != nil { await Task.yield() }
        #expect(store.current("c-old") == "c-new")
        #expect(store.phases["google#c-old"] == nil)
    }

    /// Closing the sheet before signing in stops at once, with no failure.
    @Test func closingTheSheetStopsConnecting() async {
        let backend = FakeBackend()
        let start = "/api/connections/google/start"
        backend.replies = [
            "/api/connections": [list(kind("google", "Google", connect: .object(["start": .string(start)])))],
            start: [signIn("setup-6")],
            "/api/setups/setup-6": [setup(["status": .string("awaiting-redirect"), "url": .string(signInPage)])],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        store.sleep = { _ in await browser.dismiss() }
        await store.load()
        store.start(store.kind("google")?.connect, for: "google")
        for _ in 0..<200 where store.phases["google"] != nil { await Task.yield() }
        #expect(store.phases["google"] == nil)
        #expect(backend.connectCalls.filter { $0.path == "/api/setups/setup-6" }.count == 1)
        #expect(browser.opened.count == 1)
    }

    /// GitHub's sheet stays open after the sign-in, while its repositories are
    /// picked, and closes once the instance says some are.
    @Test func gitHubKeepsTheSheetUntilRepositoriesArePicked() async {
        let backend = FakeBackend()
        let start = "/api/connections/github_app/start"
        let checking: JSONValue = .object(["id": .string("g-1"), "status": working, "checking": .bool(true)])
        backend.replies = [
            "/api/connections": [
                list(kind("github_app", "GitHub", connect: .object(["start": .string(start)]))),
                list(kind("github_app", "GitHub", status: working, accounts: [checking])),
                list(kind("github_app", "GitHub", status: noRepositories, accounts: [account("g-1", "lin-dev", noRepositories)])),
                list(kind("github_app", "GitHub", status: working, accounts: [account("g-1", "lin-dev")])),
            ],
            start: [signIn("setup-7")],
            "/api/setups/setup-7": [setup(["status": .string("done"), "grant": .object(["connectionId": .string("g-1")])])],
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        var readsWhenClosed: Int?
        browser.onClose = { readsWhenClosed = readsWhenClosed ?? backend.connectCalls.filter { $0.path == "/api/connections" }.count }
        await store.load()
        store.start(store.kind("github_app")?.connect, for: "github_app")
        for _ in 0..<400 where store.phases["github_app"] != nil { await Task.yield() }
        #expect(store.phases["github_app"] == nil)
        #expect(readsWhenClosed == 4)
        #expect(browser.opened.map(\.absoluteString) == [signInPage], "the page goes on to GitHub's by itself")
        #expect(store.connected.map(\.kind) == ["github_app"])
    }

    /// A reconnect that signed in to another account names both.
    @Test func reconnectToAnotherAccountSaysSo() async {
        let backend = FakeBackend()
        let reconnect = "/api/connections/m-1/start"
        backend.replies = [
            "/api/connections": [
                list(kind("microsoft", "Outlook", status: broken, accounts: [account("m-1", "lin@example.com", broken, reconnect: reconnect)])),
                list(kind("microsoft", "Outlook", status: broken, accounts: [account("m-1", "lin@example.com", broken), account("m-2", "work@example.com")])),
            ],
            reconnect: [signIn("setup-8")],
            "/api/setups/setup-8": [setup(["status": .string("done"), "grant": .object(["connectionId": .string("m-2"), "insteadOf": .string("m-1")])])],
        ]
        let store = store(backend)
        await store.load()
        store.start(store.kind("microsoft")?.accounts.first?.reconnect, for: "microsoft#m-1")
        for _ in 0..<200 where store.phases["microsoft#m-1"] != nil { await Task.yield() }
        #expect(store.otherAccount["microsoft#m-1"] == String(localized: "Connected to \("work@example.com") instead. \("lin@example.com") was not reconnected."))
        #expect(store.current("m-1") == "m-1")
        store.dismissOtherAccount("microsoft#m-1")
        #expect(store.otherAccount.isEmpty)
    }

    /// What Rome reaches comes from the instance, each owner's part in words.
    @Test func readsWhatRomeReaches() {
        let part = { (owner: String?, chosen: JSONValue) -> JSONValue in
            .object(["owner": owner.map(JSONValue.string) ?? .null, "chosen": chosen])
        }
        let named = { (names: [String], more: JSONValue) -> JSONValue in
            .object(["names": .array(names.map(JSONValue.string)), "more": more])
        }
        let reach = AccountReach(json: .object([
            "of": .string("repositories"),
            "parts": .array([
                part("ada", named(["site", "api"], .number(3))), part("acme", .string("all")),
                part("rome", .object(["names": .null, "more": .null])), part("lin", named(["notes"], .number(0))),
            ]),
            "change": .object(["url": .string("https://github.com/apps/rome-os/installations/new")]),
        ]))
        #expect(reach?.parts.map(\.owner) == ["ada", "acme", "rome", "lin"])
        #expect(reach?.parts.map { reach!.words($0) } == ["site, api and 3 more", "All repositories", "Selected repositories", "notes"])
        #expect(reach?.change == .page(URL(string: "https://github.com/apps/rome-os/installations/new")!))

        let pages = AccountReach(json: .object([
            "of": .string("pages"),
            "parts": .array([part(nil, named(["Roadmap", ""], .null)), part(nil, named([], .number(0)))]),
            "change": .object(["start": .string("/api/connections/n-1/start")]),
        ]))
        #expect(pages?.parts.map { pages!.words($0) } == ["Roadmap, Untitled page and more", "No pages shared with Rome"])
        #expect(pages?.change == .signIn("/api/connections/n-1/start"))
        #expect(AccountReach(json: .object(["of": .string("calendars")])) == nil)
    }

    /// A page opened for a setting closes itself once the instance says it is
    /// done, however often the account is still being checked before.
    @Test func aSettingsPageClosesOnceItIsDone() async throws {
        let backend = FakeBackend()
        let checking: JSONValue = .object(["id": .string("g-1"), "status": working, "checking": .bool(true)])
        backend.replies["/api/connections"] = [
            list(kind("github_app", "GitHub", status: noRepositories, accounts: [account("g-1", "lin-dev", noRepositories)])),
            list(kind("github_app", "GitHub", status: working, accounts: [checking])),
            list(kind("github_app", "GitHub", status: working, accounts: [account("g-1", "lin-dev")])),
        ]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        await store.load()
        let before = try #require(store.kind("github_app")?.accounts.first)
        let setting = try #require(before.pendingInstall)
        let page = try #require(setting.url)
        store.openPage(page, for: before, setting: setting)
        #expect(browser.opened == [page])
        for _ in 0..<400 where browser.isOpen { await Task.yield() }
        #expect(!browser.isOpen)
        #expect(backend.connectCalls.count == 3)
    }

    /// An account may wait on two approvals and have repositories to choose at
    /// once: only the approval opened closes its page, and nothing the choices.
    @Test func onlyItsOwnSettingClosesAPage() async throws {
        let backend = FakeBackend()
        let waiting = { (logins: [String], names: [String]) -> ConnectReply in
            let settings = logins.map { login -> JSONValue in
                .object(["id": .string("github-app.permissions.organization"), "params": .object(["login": .string(login)]), "text": .string("Approve"), "url": .string("https://github.com/\(login)")])
            }
            let status: JSONValue = .object(["state": .string("needs-setup"), "settings": .array(settings)])
            let reach: JSONValue = .object(["of": .string("repositories"), "parts": .array([.object(["chosen": .object(["names": .array(names.map(JSONValue.string)), "more": .number(0)])])])])
            return list(kind("github_app", "GitHub", status: status, accounts: [.object(["id": .string("g-1"), "handle": .string("lin-dev"), "status": status, "reach": reach])]))
        }
        let browser = SilentBrowser()
        let store = store(backend, browser)
        store.sleep = { _ in await Task.yield() }
        backend.replies["/api/connections"] = [waiting(["acme", "rome"], ["site"])]
        await store.load()
        let before = try #require(store.kind("github_app")?.accounts.first)
        guard case .needsSetup(let settings) = before.status, let acme = settings.first, let page = acme.url else { Issue.record("no settings"); return }

        // Another owner's approval, and other repositories.
        backend.replies["/api/connections"] = [waiting(["acme"], ["site", "api"])]
        store.openPage(page, for: before, setting: acme)
        for _ in 0..<100 { await Task.yield() }
        #expect(browser.isOpen)
        backend.replies["/api/connections"] = [waiting([], ["site", "api"])]
        for _ in 0..<400 where browser.isOpen { await Task.yield() }
        #expect(!browser.isOpen)

        store.openPage(page, for: before)
        for _ in 0..<100 { await Task.yield() }
        #expect(browser.isOpen)
        browser.dismiss()
    }

    /// Choosing Notion's pages, by signing in again, may take minutes, and
    /// running out of them leaves the account connected with nothing to say.
    @Test func choosingPagesTakesItsTime() async throws {
        let backend = FakeBackend()
        let path = "/api/connections/n-1/start"
        backend.replies = [
            "/api/connections": [list(kind("notion", "Notion", status: working, accounts: [account("n-1", "Lin")]))],
            path: [signIn("setup-9")],
            "/api/setups/setup-9": [setup(["status": .string("awaiting-redirect"), "url": .string(signInPage)])],
        ]
        let store = store(backend)
        store.sleep = { _ in await Task.yield() }
        await store.load()
        let before = try #require(store.kind("notion")?.accounts.first)
        store.start(.start(path), for: "notion#n-1", choosingFor: before)
        for _ in 0..<20_000 where store.phases["notion#n-1"] == .connecting { await Task.yield() }
        #expect(store.phases["notion#n-1"] == nil)
        #expect(backend.connectCalls.filter { $0.path == "/api/setups/setup-9" }.count == ConnectTiming.installAttempts)
    }

    /// A page of choices is the guardian's to close, and the list is read
    /// until it shows what they chose.
    @Test func aPageOfChoicesStaysUntilClosed() async throws {
        let backend = FakeBackend()
        let reaching = { (names: [String]) -> JSONValue in
            guard case .object(var fields) = account("g-1", "lin-dev") else { return .null }
            fields["reach"] = .object(["of": .string("repositories"), "parts": .array([.object(["chosen": .object(["names": .array(names.map(JSONValue.string)), "more": .number(0)])])])])
            return list(kind("github_app", "GitHub", status: working, accounts: [.object(fields)])).body
        }
        let old = ConnectReply(ok: true, body: reaching(["rome"])), new = ConnectReply(ok: true, body: reaching(["rome", "habits"]))
        backend.replies["/api/connections"] = [old, old, new]
        let browser = SilentBrowser()
        let store = store(backend, browser)
        await store.load()
        let before = try #require(store.kind("github_app")?.accounts.first)
        store.sleep = { _ in await Task.yield() }
        store.openPage(URL(string: "https://github.com/x")!, for: before)
        for _ in 0..<50 { await Task.yield() }
        #expect(browser.isOpen)
        #expect(backend.connectCalls.count == 1)
        browser.dismiss()
        for _ in 0..<400 where store.kind("github_app")?.accounts.first?.reach == before.reach { await Task.yield() }
        #expect(store.kind("github_app")?.accounts.first?.reach?.parts.first?.names == ["rome", "habits"])
    }

    /// A broken account says why, and an unknown reason or none still says
    /// it needs reconnecting.
    @Test func aBrokenAccountSaysWhy() {
        let status = { (reason: String?) in
            ConnectionStatus(json: .object(["state": .string("broken"), "reason": reason.map(JSONValue.string) ?? .null]))
        }
        #expect(status("access-refused") == .broken(.accessRefused))
        #expect(status("account-unknown") == .broken(.accountUnknown))
        #expect(status("permission-missing") == .broken(.permissionMissing))
        #expect(status("later") == .broken(.other))
        #expect(status(nil)?.words == String(localized: "Needs reconnecting"))
    }

    /// Disconnect ends the account by its id, a Composio service's too, and
    /// a warning from the instance stays on the page.
    @Test func disconnectsByAccountId() async {
        let backend = FakeBackend()
        backend.replies = [
            "/api/connections": [
                list(kind("notion", "Notion", origin: "composio", status: working, accounts: [account("composio:notion", "Notion")])),
                list(kind("notion", "Notion", origin: "composio")),
            ],
            "/api/connections/composio:notion": [ConnectReply(ok: true, body: .object(["ok": .bool(true), "warning": .string("Remove Rome on Notion too.")]))],
        ]
        let store = store(backend)
        await store.load()
        guard let notion = store.kind("notion")?.accounts.first else {
            Issue.record("expected an account")
            return
        }
        let ended = await store.disconnect(notion, from: "composio:notion")
        #expect(ended)
        #expect(backend.connectCalls.filter { $0.method == "DELETE" }.map(\.path) == ["/api/connections/composio:notion"])
        // The account left the list; its page still says what the platform keeps.
        #expect(store.kind("notion")?.accounts.isEmpty == true)
        #expect(store.afterDisconnect["composio:notion"] == "Remove Rome on Notion too.")
        #expect(store.moreServices.map(\.kind) == ["notion"])
        #expect(store.disconnecting.isEmpty)
    }

    /// A page with nothing left after a disconnect goes back: an account's
    /// page, or a retired kind's page once the kind left the list. A listed
    /// kind's own page stays, to offer Connect again.
    @Test func leavesAPageWithNothingLeft() async {
        let backend = FakeBackend()
        backend.replies = [
            "/api/connections": [
                list(
                    kind("discord-bot", "Discord (legacy)", status: working, accounts: [account("c-old", "old-bot")]),
                    kind("github", "GitHub", status: working, connect: .object(["start": .string("/api/connections/github/start")]), accounts: [account("c-1", "lin-dev")])
                ),
                list(kind("github", "GitHub", status: working, connect: .object(["start": .string("/api/connections/github/start")]), accounts: [account("c-1", "lin-dev")])),
                list(kind("github", "GitHub", connect: .object(["start": .string("/api/connections/github/start")]))),
            ],
            "/api/connections/c-old": [ConnectReply(ok: true, body: .object(["ok": .bool(true)]))],
            "/api/connections/c-1": [ConnectReply(ok: true, body: .object(["ok": .bool(true)]))],
        ]
        let store = store(backend)
        await store.load()
        // The retired kind left the list with its last account.
        #expect(await store.disconnect(store.kind("discord-bot")!.accounts[0], from: "discord-bot"))
        #expect(store.kind("discord-bot") == nil)
        #expect(store.leavesPage("discord-bot"))
        // GitHub stays listed: its own page stays, an account's page goes.
        #expect(await store.disconnect(store.kind("github")!.accounts[0], from: "github"))
        #expect(!store.leavesPage("github"))
        #expect(store.leavesPage("github#c-1"))
    }

    /// A refused disconnect says why.
    @Test func aRefusedDisconnectSaysWhy() async {
        let backend = FakeBackend()
        backend.replies = [
            "/api/connections": [list(kind("github", "GitHub", status: working, accounts: [account("c-1", "lin-dev")]))],
            "/api/connections/c-1": [ConnectReply(ok: false, body: .object(["message": .string("Only the guardian can disconnect")]))],
        ]
        let store = store(backend)
        await store.load()
        let ended = await store.disconnect(store.kind("github")!.accounts[0], from: "github")
        #expect(!ended)
        #expect(store.notes["c-1"] == "Only the guardian can disconnect")
    }

    /// A setup's state reads as the phone's next step.
    @Test func readsSetupSteps() {
        #expect(SetupStep(state: .object(["status": .string("awaiting-redirect"), "url": .string("/oauth")])) == .openPage("/oauth"))
        #expect(SetupStep(state: .object(["status": .string("presenting"), "view": .object(["progress": .bool(true)])])) == .wait)
        #expect(SetupStep(state: .object(["status": .string("presenting"), "view": .object(["qr": .string("x")])])) == .onTheWeb)
        let browserSignIn: JSONValue = .object([
            "progress": .bool(true),
            "links": .array([.object(["label": .string("Open Rome's browser"), "url": .string("/desktop")])]),
        ])
        #expect(SetupStep(state: .object(["status": .string("presenting"), "view": browserSignIn])) == .onTheWeb)
        #expect(SetupStep(state: .object(["status": .string("failed"), "reason": .string("Denied")])) == .failed("Denied"))
        #expect(SetupStep(state: .object(["status": .string("cancelled")])) == .cancelled)
        // Slack's install: one page to approve on, then core waits.
        let slackApproval: JSONValue = .object([
            "progress": .bool(true),
            "links": .array([.object(["label": .string("Open Slack"), "url": .string("https://slack.com/oauth/v2/authorize?x=1")])]),
        ])
        #expect(SetupStep(state: .object(["status": .string("presenting"), "view": slackApproval])) == .openPage("https://slack.com/oauth/v2/authorize?x=1"))
        #expect(SetupStep(state: .object(["status": .string("unknown")])) == .failed(nil))
    }

    /// A device row's dot: none until connected, then on, off, or attention.
    @Test func deviceRowDots() {
        #expect(ConnectionRowValue.dot(connected: false, live: true, sync: nil) == nil)
        #expect(ConnectionRowValue.dot(connected: true, live: true, sync: nil) == .on)
        #expect(ConnectionRowValue.dot(connected: true, live: false, sync: .off) == .off)
        #expect(ConnectionRowValue.dot(connected: true, live: false, sync: .synced(.now)) == .on)
        #expect(ConnectionRowValue.dot(connected: true, live: true, sync: .needsSignIn) == .attention)
    }
}

/// A clock the tests move by hand, as the store's waits step it.
private final class StepClock: @unchecked Sendable {
    private let start = ContinuousClock.now
    private(set) var elapsed: Duration = .zero
    private(set) var steps = 0
    var now: ContinuousClock.Instant { start + elapsed }

    func advance(_ step: Duration) {
        elapsed += step
        steps += 1
    }
}
