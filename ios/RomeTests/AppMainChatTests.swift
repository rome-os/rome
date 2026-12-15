import Foundation
import Testing
@testable import Rome

/// App chats on the phone, as on the web (docs/domains/chats.md#app-main-chat):
/// an app's chat button opens its app main chat, and a new topic chat's blank
/// page picks the app it is with.
@MainActor
@Suite struct AppMainChatTests {
    private func workspace(_ backend: FakeBackend) -> Workspace {
        Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "app-main-\(UUID().uuidString)/Drafts"), instance: "t"))
    }

    @Test func theChatButtonOpensOneAppMainChatAndListsIt() async {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        let id = await workspace.openAppMainChat("weather")
        #expect(id == "app-main-weather")
        #expect(workspace.topicChat("app-main-weather")?.appMain == true)
        // Opened again, it is the same chat.
        #expect(await workspace.openAppMainChat("weather") == id)
        #expect(backend.topicChats.filter { $0.appMain == true }.count == 1)
    }

    /// Listed once, the chat button opens it with no request and no wait.
    @Test func aListedAppMainChatOpensWithNoRequest() async {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        #expect(workspace.listedAppMainChat("weather") == nil)
        let id = await workspace.openAppMainChat("weather")
        #expect(workspace.listedAppMainChat("weather") == id)
        // Another app's, or a topic chat with the app, is not it.
        #expect(workspace.listedAppMainChat("notes") == nil)
    }

    @Test func aPickedAppStartsTheTopicChatAsAnAppChatOnce() async {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        workspace.newTopicApp = InstalledApp(id: "weather", displayName: "Weather")
        let id = await workspace.startTopicChat(firstMessage: "Rain tomorrow?")
        #expect(backend.calls.contains("start with weather"))
        #expect(workspace.topicChat(id ?? "")?.appId == "weather")
        // The next blank page starts with no app.
        #expect(workspace.newTopicApp == nil)
    }

    /// The header and the Agent page it opens show the same app, or none.
    @Test func anAppChatGoesByItsAppElsewhereTheAgent() async throws {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        #expect(workspace.chatApp(conciergeChatID) == nil)
        #expect(workspace.chatApp(nil) == nil)

        let main = try #require(await workspace.openAppMainChat("weather"))
        #expect(workspace.chatApp(main)?.id == "weather")
        #expect(workspace.chatApp(main)?.name == workspace.topicChat(main)?.name)

        workspace.newTopicApp = InstalledApp(id: "notes", displayName: "Notes")
        #expect(workspace.chatApp(nil)?.name == "Notes")
        let withApp = try #require(await workspace.startTopicChat(firstMessage: "Today's list"))
        #expect(workspace.chatApp(withApp)?.id == "notes")

        let plain = try #require(await workspace.startTopicChat(firstMessage: "Hi"))
        #expect(workspace.chatApp(plain) == nil)
        #expect(workspace.chatApp("unknown") == nil)
    }

    /// Only an app chat's avatar opens its app: its app main chat and a topic
    /// with it, while the app has a page. Elsewhere the avatar opens the
    /// Agent page: the main Chat, a plain topic chat, a blank page with an
    /// app picked, and an app that is stopped.
    @Test func onlyAnAppChatsAvatarOpensItsApp() async throws {
        let backend = FakeBackend()
        let workspace = workspace(backend)
        #expect(workspace.headerApp(conciergeChatID) == nil)

        let main = try #require(await workspace.openAppMainChat("weather"))
        // Not in the apps list, as an app that ships with Rome: opened at its page.
        #expect(workspace.headerApp(main)?.id == "weather")

        workspace.newTopicApp = InstalledApp(id: "notes", displayName: "Notes")
        #expect(workspace.headerApp(nil) == nil)
        let withApp = try #require(await workspace.startTopicChat(firstMessage: "Today's list"))
        #expect(workspace.headerApp(withApp)?.id == "notes")

        let plain = try #require(await workspace.startTopicChat(firstMessage: "Hi"))
        #expect(workspace.headerApp(plain) == nil)

        // Stopped, the app has no page: the Agent page, as before.
        await workspace.shelve([
            InstalledApp(id: "weather", displayName: "Weather", fullHref: nil),
            InstalledApp(id: "notes", displayName: "Notes", fullHref: "/full/apps/notes"),
        ])
        #expect(workspace.headerApp(main) == nil)
        #expect(workspace.headerApp(withApp)?.id == "notes")
    }

    @Test func chooseAppOffersRunningAppsWithAPageTheOnesOpenedLastFirst() {
        let apps = [
            InstalledApp(id: "notes", displayName: "Notes", fullHref: "/full/apps/notes"),
            InstalledApp(id: "weather", displayName: "Weather", fullHref: "/full/apps/weather"),
            InstalledApp(id: "atlas", displayName: "Atlas", fullHref: "/full/apps/atlas"),
            // Not running, or no page: nothing to open beside the chat.
            InstalledApp(id: "reading", displayName: "Reading log", fullHref: nil),
            InstalledApp(id: "hidden", displayName: "Hidden", fullHref: "/full/apps/hidden", hideInLauncher: true),
        ]
        #expect(NewTopicAppCopy.offered(apps, recent: ["weather"]).map(\.id) == ["weather", "atlas", "notes"])
        #expect(NewTopicAppCopy.offered(apps, recent: [], search: "no").map(\.id) == ["notes"])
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
