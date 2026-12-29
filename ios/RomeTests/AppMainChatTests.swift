import Foundation
import Testing
@testable import Rome

/// App chats on the phone (docs/domains/chats.md#app-main-chat): made on the
/// web, listed among the Concierge chats, and named by their app.
@MainActor
@Suite struct AppMainChatTests {
    private func workspace(_ backend: FakeBackend) -> Workspace {
        Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "app-main-\(UUID().uuidString)/Drafts"), instance: "t"))
    }

    /// The header and the Agent page it opens show the same app, or none.
    @Test func anAppChatGoesByItsAppElsewhereTheAgent() {
        let workspace = workspace(FakeBackend())
        #expect(workspace.chatApp(conciergeChatID) == nil)
        #expect(workspace.chatApp(nil) == nil)

        workspace.topics.add(ConciergeChat(id: "app-main-weather", name: "Weather", main: false, unread: 0, appId: "weather", appMain: true))
        #expect(workspace.chatApp("app-main-weather")?.id == "weather")
        #expect(workspace.chatApp("app-main-weather")?.name == "Weather")

        workspace.topics.add(ConciergeChat(id: "topic-1", name: "Today's list", main: false, unread: 0, appId: "notes"))
        #expect(workspace.chatApp("topic-1")?.id == "notes")

        workspace.topics.add(ConciergeChat(id: "topic-2", name: "Hi", main: false, unread: 0))
        #expect(workspace.chatApp("topic-2") == nil)
        #expect(workspace.chatApp("unknown") == nil)
    }

    /// Only an app chat's avatar opens its app, while the app has a page.
    /// Elsewhere, and for a stopped app, the avatar opens the Agent page.
    @Test func onlyAnAppChatsAvatarOpensItsApp() async {
        let workspace = workspace(FakeBackend())
        #expect(workspace.headerApp(conciergeChatID) == nil)
        #expect(workspace.headerApp(nil) == nil)

        workspace.topics.add(ConciergeChat(id: "app-main-weather", name: "Weather", main: false, unread: 0, appId: "weather", appMain: true))
        workspace.topics.add(ConciergeChat(id: "topic-1", name: "Today's list", main: false, unread: 0, appId: "notes"))
        workspace.topics.add(ConciergeChat(id: "topic-2", name: "Hi", main: false, unread: 0))
        // Not in the apps list, as before its first read: opened at its page.
        #expect(workspace.headerApp("app-main-weather")?.id == "weather")
        #expect(workspace.headerApp("topic-1")?.id == "notes")
        #expect(workspace.headerApp("topic-2") == nil)

        await workspace.shelve([
            InstalledApp(id: "weather", displayName: "Weather", fullHref: nil),
            InstalledApp(id: "notes", displayName: "Notes", fullHref: "/full/apps/notes"),
        ])
        #expect(workspace.headerApp("app-main-weather") == nil)
        #expect(workspace.headerApp("topic-1")?.id == "notes")
    }

    /// The list holds every app the instance has, so a stopped one that ships
    /// with Rome is known as stopped, and it is read again after a reconnect.
    /// A member of the team reads it too.
    @Test(arguments: [true, false]) func theAppsListHoldsEveryAppAndFollowsAReconnect(guardian: Bool) async {
        let backend = FakeBackend()
        backend.identity = .success(AccountIdentity(name: "Lin", isGuardian: guardian))
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Browser", main: false, unread: 0, appId: "browser-automation")]
        backend.appList = [InstalledApp(id: "browser-automation", fullHref: nil, origin: "builtin", status: "stopped")]
        let workspace = workspace(backend)
        await workspace.start()
        defer { workspace.stop() }
        for _ in 0..<1000 where workspace.apps.isEmpty || workspace.chatApp("topic-1") == nil { await Task.yield() }
        #expect(workspace.chatApp("topic-1")?.id == "browser-automation")
        #expect(workspace.apps.map(\.id) == ["browser-automation"])
        #expect(workspace.headerApp("topic-1") == nil)

        backend.appList = [InstalledApp(id: "browser-automation", fullHref: "/full/apps/browser-automation", origin: "builtin", status: "running")]
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        for _ in 0..<1000 where workspace.headerApp("topic-1") == nil { await Task.yield() }
        #expect(workspace.headerApp("topic-1")?.fullHref == "/full/apps/browser-automation")
    }

    @Test func anAppMainChatsBlankPageNamesItsApp() {
        #expect(BlankChatCopy.appMainHeadline("Weather") == "What should we do with Weather?")
    }

    @Test func anAppChatReadsItsApp() throws {
        let json = #"{"id":"t","name":"Rain","main":false,"appId":"weather"}"#
        let chat = try JSONDecoder().decode(ConciergeChat.self, from: Data(json.utf8))
        #expect(chat.appId == "weather")
        #expect(chat.appMain == nil)
    }
}
