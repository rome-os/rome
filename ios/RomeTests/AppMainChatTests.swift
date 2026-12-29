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
