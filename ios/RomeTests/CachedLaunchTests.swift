import Foundation
import Testing
@testable import Rome

/// Rome Cloud and the instance for these tests alone, by path; `offline`
/// fails every request as a phone without a network does.
final class LaunchProtocol: URLProtocol, @unchecked Sendable {
    struct State {
        var answers: [String: (Int, String)] = [:]
        var offline = false
        /// A token the instance refuses, as it refuses one past its time.
        var refused: String?
        /// Instance requests that came with the refused token.
        var refusedPaths: [String] = []
        /// Paths answered only after this long.
        var slow: [String: Double] = [:]
    }
    static let state = Guarded(State())

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if let delay = Self.state.slow[request.url?.path() ?? ""] { Thread.sleep(forTimeInterval: delay) }
        if Self.state.offline {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let path = request.url?.path() ?? ""
        if let refused = Self.state.refused, request.value(forHTTPHeaderField: "Cookie")?.hasSuffix("=\(refused)") == true {
            Self.state.withLock { $0.refusedPaths.append(path) }
            let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"error":"unauthorized"}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let (status, body) = Self.state.answers[path] ?? (404, "{}")
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// A launch with the last instance and its session kept opens it at once,
/// and catches up in the background.
/// Suites that write the kept instance (`lastInstanceID`,
/// `lastInstanceRecord`) in the app's defaults run one at a time.
@Suite(.serialized) enum LastInstanceDefaults {}

extension LastInstanceDefaults {
    @MainActor
    @Suite(.serialized) struct CachedLaunchTests {
        private static let keys = ["lastInstanceID", "lastInstanceRecord", "keptIdentity.b"]
        private static let b = CloudInstance(id: "b", name: "B", slug: "b", origin: "https://b.example", status: "running")

        private func iso(_ seconds: TimeInterval) -> String { ISO8601DateFormatter().string(from: Date().addingTimeInterval(seconds)) }

        private func model(session: InstanceSession? = nil, kept: Bool = true, record: CloudInstance = b, others: [InstanceSession] = [], store: MemoryStore = MemoryStore()) -> (AppModel, CloudAuth) {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [LaunchProtocol.self]
            store.set(CloudCredential(accessToken: "phone-token", deviceSessionId: "d1"), for: "cloud.credential")
            if let session { store.set(session, for: record.isVisitor ? "instance.visitorSession.https://b.example" : "instance.session.https://b.example") }
            for other in others { store.set(other, for: "instance.session.\(other.origin)") }
            if kept {
                UserDefaults.standard.set("b", forKey: "lastInstanceID")
                UserDefaults.standard.set(try? JSONEncoder().encode(record), forKey: "lastInstanceRecord")
            }
            let cloud = CloudAuth(origin: URL(string: "https://romeos.cc")!, configuration: configuration, store: store)
            let app = AppModel(cloud: cloud, images: StoredImageCache(), instanceConfiguration: {
                let instance = URLSessionConfiguration.ephemeral
                instance.protocolClasses = [LaunchProtocol.self]
                return instance
            })
            return (app, cloud)
        }

        private var fresh: InstanceSession { InstanceSession(token: "kept", expiresAt: iso(3600), origin: "https://b.example") }

        private func list(_ status: String) {
            LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"\#(status)"}]}"#)
        }

        private func clean(_ body: () async -> Void) async {
            let saved = Self.keys.map { UserDefaults.standard.object(forKey: $0) }
            for key in Self.keys { UserDefaults.standard.removeObject(forKey: key) }
            LaunchProtocol.state.answers = [:]
            LaunchProtocol.state.offline = false
            LaunchProtocol.state.refused = nil
            LaunchProtocol.state.refusedPaths = []
            LaunchProtocol.state.slow = [:]
            await body()
            LaunchProtocol.state.slow = [:]
            LaunchProtocol.state.answers = [:]
            LaunchProtocol.state.offline = false
            LaunchProtocol.state.refused = nil
            LaunchProtocol.state.refusedPaths = []
            for (key, value) in zip(Self.keys, saved) { UserDefaults.standard.set(value, forKey: key) }
        }

        private func eventually(_ condition: () -> Bool) async -> Bool {
            for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
            return condition()
        }

        /// Offline, the kept instance opens with its kept role, and stays.
        @Test func aCachedLaunchIsReadyWithoutANetwork() async {
            await clean {
                LaunchProtocol.state.offline = true
                KeptIdentity.save(KeptIdentity(guardian: false, name: "Ada", avatarURL: nil), for: "b")
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(app.phase == .ready)
                #expect(app.workspace?.isVisitor == true && app.workspace?.accountLabel == "Ada")
                // The widget files this instance's apps under its id; without
                // it a cached launch never wrote them.
                #expect(app.workspace?.instanceID == "b")
                try? await Task.sleep(for: .milliseconds(200))
                #expect(app.phase == .ready && app.workspace != nil)
            }
        }

        /// A session past its time shows the kept workspace, renews quietly, and
        /// only then starts what needs the session: no request goes out on the
        /// old token, and Chat works with nothing kept to show.
        @Test func anExpiredSessionIsRenewedBeforeTheChatStarts() async {
            await clean {
                list("running")
                LaunchProtocol.state.refused = "old"
                LaunchProtocol.state.answers["/api/concierge/session"] = (200, #"{"id":"main-1","unread":0}"#)
                LaunchProtocol.state.answers["/api/chat/sessions/main-1/messages"] = (200, #"{"messages":[],"hasMore":false}"#)
                LaunchProtocol.state.answers["/api/auth/cloud/native/start"] = (200, #"{"authorization_request":{"client_id":"rome-instance","state":"s"},"origin":"https://b.example"}"#)
                LaunchProtocol.state.answers["/v1/instances/b/authorizations"] = (200, #"{"code":"c","state":"s","iss":"https://romeos.cc"}"#)
                LaunchProtocol.state.answers["/api/auth/cloud/native/complete"] = (200, #"{"cookie_name":"rome_session","session_token":"renewed","expires_at":"\#(iso(7200))","origin":"https://b.example"}"#)
                let (app, cloud) = model(session: InstanceSession(token: "old", expiresAt: iso(-60), origin: "https://b.example"))
                await app.launch(skipSnapshot: true)
                #expect(app.phase == .ready)
                #expect(await eventually { cloud.storedSession(for: Self.b)?.token == "renewed" })
                #expect(await eventually { app.workspace?.mainChatServerID == "main-1" })
                #expect(app.workspace?.conciergeState == .ready)
                #expect(app.phase == .ready)
                #expect(LaunchProtocol.state.refusedPaths.isEmpty, "sent on the old token: \(LaunchProtocol.state.refusedPaths)")
            }
        }

        /// Taken off the kept instance's allow-list while the app was closed:
        /// another running instance opens in its place.
        @Test func accessRevokedAtLaunchOpensAnotherInstance() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"running","role":"visitor"},{"id":"c","name":"C","slug":"c","origin":"https://c.example","status":"running"}]}"#)
                // The visitor sign-in says the dashboard no longer lets this account in.
                LaunchProtocol.state.answers["/api/auth/visitor/native/start"] = (404, #"{"error":"dashboard_not_cloud_email_restricted"}"#)
                var visitorB = Self.b
                visitorB.role = "visitor"
                let (app, _) = model(
                    session: InstanceSession(token: "old", expiresAt: iso(-60), origin: "https://b.example", cookieName: InstanceSession.visitorCookie),
                    record: visitorB,
                    others: [InstanceSession(token: "c-token", expiresAt: iso(3600), origin: "https://c.example")]
                )
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.currentInstanceID == "c" })
            }
        }

        @Test func aFailedKeychainDeleteOffersAnotherSignOut() async {
            await clean {
                let store = MemoryStore()
                store.canClear = false
                let (app, cloud) = model(session: fresh, store: store)
                await app.signOut()
                #expect(app.phase == .signOutFailed)
                #expect(cloud.deviceCredential != nil)
                store.canClear = true
                await app.signOut()
                #expect(app.phase == .signedOut)
                #expect(cloud.deviceCredential == nil)
            }
        }

        /// Signed out while Rome Cloud's list was on its way: the late answer
        /// changes nothing.
        @Test func aSignOutDuringTheCatchUpIsNotUndone() async {
            await clean {
                list("stopped")
                LaunchProtocol.state.slow["/v1/instances"] = 0.3
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                await app.signOut()
                try? await Task.sleep(for: .milliseconds(600))
                #expect(app.phase == .signedOut)
            }
        }

        /// The instance refused the kept session and Rome Cloud says it moved:
        /// it opens on its new origin, not the sign-in page.
        @Test func aMovedInstanceOpensOnItsNewOrigin() async {
            await clean {
                LaunchProtocol.state.answers["/api/auth/cloud/native/start"] = (404, "{}")
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b2.example","status":"running"}]}"#)
                let (app, _) = model(
                    session: InstanceSession(token: "old", expiresAt: iso(-60), origin: "https://b.example"),
                    others: [InstanceSession(token: "b2", expiresAt: iso(3600), origin: "https://b2.example")]
                )
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.webURL?.host() == "b2.example" && app.workspace != nil })
                #expect(await eventually { app.phase == .ready })
            }
        }

        /// Two requests refused at once share one renewal, and both go again
        /// with the new token: the one that joined it too.
        @Test func twoRefusedRequestsBothGoAgainWithTheNewToken() async {
            await clean {
                list("running")
                LaunchProtocol.state.refused = "old"
                LaunchProtocol.state.answers["/api/auth/cloud/native/start"] = (200, #"{"authorization_request":{"client_id":"rome-instance","state":"s"},"origin":"https://b.example"}"#)
                LaunchProtocol.state.answers["/v1/instances/b/authorizations"] = (200, #"{"code":"c","state":"s","iss":"https://romeos.cc"}"#)
                LaunchProtocol.state.answers["/api/auth/cloud/native/complete"] = (200, #"{"cookie_name":"rome_session","session_token":"renewed","expires_at":"\#(iso(7200))","origin":"https://b.example"}"#)
                LaunchProtocol.state.answers["/api/concierge/session"] = (200, #"{"id":"main-1","unread":0}"#)
                LaunchProtocol.state.answers["/api/concierge/chats"] = (200, #"{"chats":[]}"#)
                // Looks fresh here; the instance no longer takes it.
                let (app, _) = model(session: InstanceSession(token: "old", expiresAt: iso(3600), origin: "https://b.example"))
                await app.launch(skipSnapshot: true)
                guard let backend = app.workspace?.backend else { Issue.record("no workspace"); return }
                async let first = try? backend.conciergeSession()
                async let second = try? backend.conciergeChats()
                let (session, chats) = await (first, second)
                #expect(session?.id == "main-1")
                #expect(chats != nil)
            }
        }

        /// A request on a session the instance refuses is sent once more after
        /// the renewal: a send is never left failed by a session about to change.
        @Test func aRefusedRequestGoesAgainAfterRenewal() async {
            await clean {
                LaunchProtocol.state.refused = "old"
                LaunchProtocol.state.answers["/api/concierge/session"] = (200, #"{"id":"main-1","unread":0}"#)
                let box = TokenBox()
                box.token = "old"
                let configuration = URLSessionConfiguration.ephemeral
                configuration.protocolClasses = [LaunchProtocol.self]
                let client = APIClient(origin: URL(string: "https://b.example")!, token: { box.token }, configuration: configuration, renew: {
                    box.token = "new"
                    return true
                })
                let info: ConciergeSessionInfo? = try? await client.get("/concierge/session")
                #expect(info?.id == "main-1")
                #expect(LaunchProtocol.state.refusedPaths == ["/api/concierge/session"])
            }
        }

        /// So does a call kept as built, such as an app's uninstall from its menu.
        @Test func aRefusedExchangeGoesAgainAfterRenewal() async {
            await clean {
                LaunchProtocol.state.refused = "old"
                LaunchProtocol.state.answers["/api/apps/habits"] = (200, "{}")
                let box = TokenBox()
                box.token = "old"
                let configuration = URLSessionConfiguration.ephemeral
                configuration.protocolClasses = [LaunchProtocol.self]
                let client = APIClient(origin: URL(string: "https://b.example")!, token: { box.token }, configuration: configuration, renew: {
                    box.token = "new"
                    return true
                })
                let reply = try? await client.exchange(method: "DELETE", apiPath: "/api/apps/habits", json: .object(["purge": .bool(false)]))
                #expect(reply?.ok == true)
                #expect(LaunchProtocol.state.refusedPaths == ["/api/apps/habits"])
            }
        }

        /// Rome Cloud renamed the kept instance: the name and the kept record follow.
        @Test func theKeptRecordCatchesUp() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"Team B","slug":"b","origin":"https://b.example","status":"running"}]}"#)
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.workspace?.instanceName == "Team B" })
                let kept = UserDefaults.standard.data(forKey: "lastInstanceRecord").flatMap { try? JSONDecoder().decode(CloudInstance.self, from: $0) }
                #expect(kept?.name == "Team B")
            }
        }

        /// Rome Cloud says it stopped: the stopped page replaces the chat.
        @Test func anInstanceStoppedAfterLaunchShowsItsPage() async {
            await clean {
                list("stopped")
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.phase == .stopped(instanceName: "B") })
                #expect(app.workspace == nil)
            }
        }

        /// Below the minimum, the update page covers the chat when the check answers.
        @Test func belowTheMinimumAfterLaunchCoversTheChat() async {
            await clean {
                list("running")
                LaunchProtocol.state.answers["/api/system/upgrade/check"] = (200, #"{"current":{"version":"1.0.1"},"latest":{"version":"9.9.9"},"upgradeAvailable":true}"#)
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(app.phase == .ready)
                #expect(await eventually { app.update.blocking && app.update.belowMinimum })
            }
        }

        /// Rome Cloud no longer knows this phone: back to sign-in.
        @Test func aCloudSignOutAfterLaunchGoesToSignIn() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (401, #"{"error":"unauthorized"}"#)
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.phase == .signedOut })
                #expect(app.workspace == nil)
            }
        }

        /// Nothing kept: the usual path, behind the loading screen.
        @Test func withNothingKeptTheLaunchWaitsForRomeCloud() async {
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: nil, kept: false)
                await app.launch(skipSnapshot: true)
                // Offline with nothing kept: sign-in says what went wrong; no workspace opened.
                #expect(app.workspace == nil)
                #expect(app.phase != .ready)
            }
        }

        /// A push tap for the kept instance opens it at once, then its chat.
        @Test func aPushTapForTheKeptInstanceOpensItsChat() async {
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: fresh)
                await app.openFromPush(PushTarget(instanceId: "b", chatId: "concierge"))
                await app.launch(skipSnapshot: true)
                #expect(app.phase == .ready)
                #expect(await eventually { app.chatRequest.serial == 1 })
            }
        }

        /// A widget tap that launched the app is followed once the kept
        /// instance is open, by the shell of that instance only. Fails before
        /// the fix: the cached launch never routed it.
        @Test func aWidgetTapThatLaunchedTheAppIsFollowed() async {
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: fresh)
                await app.openFromWidget(.newApp)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.widgetRequest != nil })
                #expect(app.takeWidgetLink(for: "other") == nil)
                #expect(app.takeWidgetLink(for: "b") == .newApp)
                #expect(app.widgetRequest == nil)
            }
        }

        @Test func aChatShortcutThatLaunchedTheAppIsFollowed() async {
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: fresh)
                await app.openFromWidget(.chat)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.widgetRequest != nil })
                #expect(app.takeWidgetLink(for: "b") == .chat)
                #expect(app.widgetRequest == nil)
            }
        }

        /// So does a share that launched the app: the list of chats waits for
        /// the shell, and its files with it.
        @Test func aShareThatLaunchedTheAppIsKeptForTheShell() async throws {
            let inbox = ShareInbox(root: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory))
            try inbox.finish(.init(text: "https://example.com", missed: false))
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: fresh)
                await app.openFromWidget(.share, inbox: inbox)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.widgetRequest != nil })
                #expect(app.takeWidgetLink(for: "b") == .share)
                #expect(app.takeShare()?.text == "https://example.com")
                #expect(app.takeShare() == nil)
            }
        }

        /// On a stopped page, a widget tap opens its app's instance, then the
        /// app, as a push tap opens its chat. Fails before the fix: the link
        /// only waited, and nothing showed.
        @Test func aWidgetTapOnAStoppedPageOpensItsInstance() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"running"},{"id":"c","name":"C","slug":"c","origin":"https://c.example","status":"stopped"}]}"#)
                let (app, _) = model(session: fresh)
                await app.openFromPush(PushTarget(instanceId: "c", chatId: "concierge"))
                await app.launch(skipSnapshot: true)
                #expect(app.phase == .stopped(instanceName: "C"))
                await app.openFromWidget(.app(instanceId: "b", appId: "habits"))
                #expect(await eventually { app.widgetRequest != nil })
                #expect(app.currentInstance?.id == "b")
                #expect(app.takeWidgetLink(for: "b") == .app(instanceId: "b", appId: "habits"))
            }
        }

        /// A widget tap whose instance switch failed does not pull the
        /// guardian away from the instance they open next. Fails before the
        /// fix: opening B switched to C again.
        @Test func aTapWhoseSwitchFailedDoesNotFollowTheNextInstance() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"running"},{"id":"c","name":"C","slug":"c","origin":"https://c.example","status":"running"}]}"#)
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.instances.count == 2 })
                // C has no session to open with: its switch fails.
                await app.openFromWidget(.app(instanceId: "c", appId: "habits"))
                #expect(await eventually { app.workspace == nil && app.phase != .ready })
                await app.openInstance(preferring: "b")
                #expect(app.phase == .ready && app.currentInstance?.id == "b")
                try? await Task.sleep(for: .milliseconds(200))
                #expect(app.currentInstance?.id == "b" && app.workspace != nil)
                #expect(app.widgetRequest == nil)
            }
        }

        private var cSession: InstanceSession { InstanceSession(token: "c", expiresAt: iso(3600), origin: "https://c.example") }
        private func listBC() {
            LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"running"},{"id":"c","name":"C","slug":"c","origin":"https://c.example","status":"running"}]}"#)
        }

        /// A tap for C that came while signed out is followed once sign-in has
        /// opened B: the app switches to C and shows the app.
        @Test func aTapQueuedBeforeSignInIsFollowedAfterTheOpen() async {
            await clean {
                listBC()
                let (app, _) = model(session: fresh, kept: false, others: [cSession])
                await app.openFromWidget(.app(instanceId: "c", appId: "habits"))
                // Sign-in opens the first running instance, B.
                await app.openInstance(preferring: nil)
                #expect(await eventually { app.currentInstance?.id == "c" && app.widgetRequest != nil })
                #expect(app.takeWidgetLink(for: "c") == .app(instanceId: "c", appId: "habits"))
            }
        }

        /// A tap for B that came while C was still connecting is followed once
        /// C is open.
        @Test func aTapQueuedWhileConnectingIsFollowedAfterTheOpen() async {
            await clean {
                listBC()
                LaunchProtocol.state.slow["/api/auth/me"] = 0.6
                let (app, _) = model(session: fresh, others: [cSession])
                await app.launch(skipSnapshot: true)
                #expect(await eventually { app.instances.count == 2 })
                guard let c = app.instances.first(where: { $0.id == "c" }) else {
                    Issue.record("C is listed")
                    return
                }
                let switching = Task { await app.switchInstance(to: c) }
                #expect(await eventually { app.currentInstanceID == "c" })
                await app.openFromWidget(.app(instanceId: "b", appId: "habits"))
                await switching.value
                #expect(await eventually { app.currentInstance?.id == "b" && app.widgetRequest != nil })
                #expect(app.takeWidgetLink(for: "b") == .app(instanceId: "b", appId: "habits"))
            }
        }

        /// Two quick taps: the later one is followed, and only once.
        @Test func twoQuickTapsFollowTheLater() async {
            await clean {
                LaunchProtocol.state.offline = true
                let (app, _) = model(session: fresh)
                await app.launch(skipSnapshot: true)
                await app.openFromWidget(.app(instanceId: "b", appId: "habits"))
                await app.openFromWidget(.app(instanceId: "b", appId: "packing"))
                #expect(app.takeWidgetLink(for: "b") == .app(instanceId: "b", appId: "packing"))
                #expect(app.takeWidgetLink(for: "b") == nil)
            }
        }

        /// A push tap for another instance opens that one, not the kept one.
        @Test func aPushTapForAnotherInstanceOpensIt() async {
            await clean {
                LaunchProtocol.state.answers["/v1/instances"] = (200, #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"running"},{"id":"c","name":"C","slug":"c","origin":"https://c.example","status":"stopped"}]}"#)
                let (app, _) = model(session: fresh)
                await app.openFromPush(PushTarget(instanceId: "c", chatId: "concierge"))
                await app.launch(skipSnapshot: true)
                // C is stopped: its page, not B's chat.
                #expect(app.phase == .stopped(instanceName: "C"))
            }
        }
    }
}
