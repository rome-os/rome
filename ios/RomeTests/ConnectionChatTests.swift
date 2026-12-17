import Foundation
import Testing
@testable import Rome

/// A chat on a connection, such as a Discord channel the Concierge answers:
/// listed among the topic chats, read only, its settings kept by the
/// instance's rules (docs/domains/chats.md#chat-on-a-connection).
@Suite struct ConnectionChatTests {
    @Test func aChatOnAConnectionIsReadFromItsRow() throws {
        let json = #"{"id":"channel:discord_app:301","name":"plans","main":false,"unread":0,"connection":{"platform":"discord","iconUrl":"/service-icons/brand-discord.png?v=1","place":"plans","reachable":true}}"#
        let chat = try JSONDecoder().decode(ConciergeChat.self, from: Data(json.utf8))
        #expect(chat.connection?.platformName == "Discord")
        #expect(chat.connection?.placeLine == "Discord · plans")
        #expect(chat.connection?.reachable == true)
        #expect(chat.connection?.iconURLs.light == "/service-icons/brand-discord.png?v=1")
        // A DM names its platform alone, and a row from an older instance has none.
        let dm = ChatConnection(platform: "discord", place: "ann", direct: true, reachable: false)
        #expect(dm.placeLine == "Discord")
        let plain = try JSONDecoder().decode(ConciergeChat.self, from: Data(#"{"id":"t","name":"Trips","main":false}"#.utf8))
        #expect(plain.connection == nil)
        #expect(plain.channels == nil)
        // The instance says it is in the Channels group.
        let grouped = try JSONDecoder().decode(ConciergeChat.self, from: Data(#"{"id":"c","name":"plans","main":false,"channels":true,"connection":{"reachable":true}}"#.utf8))
        #expect(grouped.channels == true)
    }

    /// Its menus offer Settings and Pin: it is never archived or deleted,
    /// since its platform keeps it.
    @Test func aChatOnAConnectionsMenuOffersSettingsAndPin() {
        #expect(TopicHeaderMenu(blank: false, archived: false, onConnection: true).items == [.settings, .pin])
    }

    /// Its Settings keep its name when the instance says so, and a save sends none.
    @Test func itsSettingsKeepItsName() throws {
        let json = #"{"name":"plans","workingFolders":[],"notes":"","decisions":[],"canChangeInstructions":true,"fixedName":true}"#
        let settings = try JSONDecoder().decode(ChatSettings.self, from: Data(json.utf8))
        #expect(settings.fixedName == true)
        let update = ChatSettingsChanges.update(loaded: settings, main: settings.fixedName == true, name: "Renamed", folders: [], notes: "Tell me less.", removed: [])
        #expect(update.name == nil)
        #expect(update.notes == "Tell me less.")
    }
}
