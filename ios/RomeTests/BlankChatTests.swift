import Foundation
import Testing
@testable import Rome

/// The blank page the main Chat and a new topic chat open on, and a new
/// topic chat's working folders.
@MainActor
@Suite struct BlankChatTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// Waits for what a slow runner may take longer than `settle` to do.
    private func waitUntil(_ done: () -> Bool) async {
        for _ in 0..<2_000 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(done())
    }

    /// Its picked folders in defaults of its own: another suite's sign-out,
    /// running at the same time, wipes the app's defaults.
    private func workspace(_ backend: FakeBackend, host: String = "test-\(UUID().uuidString)") -> Workspace {
        Workspace(backend: backend, instanceName: "Test", host: host, accountLabel: "Ada Lovelace", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "test"), defaults: UserDefaults(suiteName: "blank-chat-\(UUID().uuidString)")!)
    }

    @Test func theMainChatAndATopicChatHaveTheirOwnHeadline() {
        // Tests run in English.
        #expect(BlankChatCopy.mainHeadline == "What should we get done?")
        #expect(BlankChatCopy.topicHeadline == "What's this topic about?")
    }

    @Test func itGreetsByFirstNameOrWelcomes() {
        #expect(BlankChatCopy.greeting("Ada Lovelace") == "Hi Ada,")
        #expect(BlankChatCopy.greeting("  ") == "Welcome,")
        #expect(BlankChatCopy.greeting(nil) == "Welcome,")
        #expect(BlankChatCopy.greeting("ada@example.com") == "Welcome,")
    }

    @Test func showsOnlyWhileTheChatIsEmpty() {
        #expect(BlankChatPage.shows(loaded: true, rows: []))
        // Still loading: the chat may not be empty.
        #expect(!BlankChatPage.shows(loaded: false, rows: []))
        #expect(!BlankChatPage.shows(loaded: true, rows: [.typing]))
    }

    @Test func goesAwayOnceAMessageIsSent() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        store.start()
        await settle()
        #expect(BlankChatPage.shows(loaded: store.loaded, rows: store.rows))
        store.send("Plan my week")
        #expect(!BlankChatPage.shows(loaded: store.loaded, rows: store.rows))
    }

    @Test func aBlankTopicChatStartsInItsPickedFoldersThenForgetsThem() async {
        let backend = FakeBackend()
        let space = workspace(backend)
        space.newTopicFolders = [.project("website"), .device("mac-1", name: "MacBook", path: "/Users/ada/rome")]
        // Picked twice, kept once.
        space.newTopicFolders = space.newTopicFolders.adding(.project("website"))
        #expect(space.newTopicFolders.count == 2)
        _ = await space.startTopicChat(firstMessage: "Fix the build")
        await settle()
        #expect(backend.calls == ["start in p:website,d:mac-1:/Users/ada/rome", "send topic-1 Fix the build"])
        #expect(space.newTopicFolders.isEmpty)
        // Every instance the app opens takes them: its release is not asked.
        #expect(backend.buildInfoReads == 0)
    }

    /// A sign-out elsewhere in the test run wipes the app's defaults; a
    /// test's workspace keeps its folders in its own.
    @Test func aTestsFoldersOutliveAnotherTestsSignOut() {
        let space = workspace(FakeBackend())
        space.newTopicFolders = [.project("website")]
        NewTopicFolders.removeAll()
        #expect(space.newTopicFolders == [.project("website")])
    }

    @Test func aFailedStartKeepsThePickedFolders() async {
        let backend = FakeBackend()
        backend.startFails = true
        let space = workspace(backend)
        space.newTopicFolders = [.project("website")]
        #expect(await space.startTopicChat(firstMessage: "Fix the build") == nil)
        #expect(space.newTopicFolders == [.project("website")])
    }

    @Test func aBlankTopicChatWithNoFoldersStartsAsBefore() async {
        let backend = FakeBackend()
        let space = workspace(backend)
        _ = await space.startTopicChat(firstMessage: "Hello")
        await settle()
        #expect(backend.calls == ["start", "send topic-1 Hello"])
        // With no folders, the release is not asked.
        #expect(backend.buildInfoReads == 0)
    }

    @Test func pickedFoldersStayOnThisPhoneUntilSignOut() {
        let defaults = UserDefaults(suiteName: "folders-\(UUID())")!
        NewTopicFolders(host: "me.romeos.cc", defaults: defaults).save([.project("website")])
        #expect(NewTopicFolders(host: "me.romeos.cc", defaults: defaults).load() == [.project("website")])
        #expect(NewTopicFolders(host: "team.romeos.cc", defaults: defaults).load().isEmpty)
        NewTopicFolders.removeAll(defaults: defaults)
        #expect(NewTopicFolders(host: "me.romeos.cc", defaults: defaults).load().isEmpty)
    }

    @Test func settingsSaveOnlyWhatChanged() {
        let loaded = ChatSettings(name: "Trip", workingFolders: [.project("website")])
        let update = { (name: String, folders: [WorkingFolder]) in
            ChatSettingsChanges.update(loaded: loaded, main: false, name: name, folders: folders)
        }
        #expect(update("Trip", [.project("website")]).isEmpty)
        #expect(update("Kyoto trip", [.project("website")]) == ChatSettingsUpdate(name: "Kyoto trip"))
        #expect(update("Trip", []) == ChatSettingsUpdate(workingFolders: [], expectedWorkingFolders: [.project("website")]))
        // The main Chat sends no name.
        #expect(ChatSettingsChanges.update(loaded: loaded, main: true, name: "", folders: [.project("website")]).isEmpty)
    }

    @Test func aConflictReadsTheFoldersAgainAndNeverUndoesARename() throws {
        let loaded = ChatSettings(name: "Trip", workingFolders: [.project("website")])
        // Elsewhere: renamed, and a folder added.
        let fresh = ChatSettings(name: "Kyoto trip", workingFolders: [.project("website"), .project("notes")])
        let merged = try #require(ChatSettingsChanges.afterConflict(loaded: loaded, fresh: fresh))
        // The next Save sends no name: the field still holds the name first read.
        #expect(ChatSettingsChanges.update(loaded: merged, main: false, name: "Trip", folders: merged.workingFolders).isEmpty)
        // Nothing changed elsewhere: the refusal is something else, such as an archive.
        #expect(ChatSettingsChanges.afterConflict(loaded: loaded, fresh: loaded) == nil)
    }

    @Test func savingSettingsSendsTheListAsReadAndRenamesTheRow() async throws {
        let backend = FakeBackend()
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Trip", main: false, unread: 0)]
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: [.project("website")])
        let space = workspace(backend)
        space.topics.refresh()
        await settle()
        let loaded = try await space.chatSettings("topic-1")
        _ = try await space.saveChatSettings("topic-1", ChatSettingsUpdate(name: "Kyoto trip", workingFolders: [], expectedWorkingFolders: loaded.workingFolders))
        #expect(backend.calls.last == "save topic-1 name=Kyoto trip folders= expected=p:website")
        #expect(space.topics.chat("topic-1")?.name == "Kyoto trip")
    }

    @Test func aRenameSendsOnlyTheNameAndARefusedOneKeepsTheOldName() async {
        let backend = FakeBackend()
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Trip", main: false, unread: 0)]
        let space = workspace(backend)
        space.topics.refresh()
        await waitUntil { space.topics.chat("topic-1") != nil }
        backend.settingsError = APIError.server(status: 409, message: "archived")
        #expect(await space.renameTopic("topic-1", to: "Kyoto trip") == false)
        #expect(space.topics.chat("topic-1")?.name == "Trip")
        // The drawer is reading its list, with the old name, as the rename goes through.
        backend.duringChatsFetch = {
            #expect(await space.renameTopic("topic-1", to: "Kyoto trip"))
            backend.topicChats[0].name = "Kyoto trip"
            // That read is dropped: the row still holds the new name as the next one starts.
            backend.duringChatsFetch = {
                backend.duringChatsFetch = nil
                #expect(space.topics.chat("topic-1")?.name == "Kyoto trip")
            }
        }
        let fetches = backend.conciergeChatsFetches
        space.topics.refresh()
        await waitUntil { backend.conciergeChatsFetches == fetches + 2 && backend.duringChatsFetch == nil }
        #expect(backend.calls.contains("save topic-1 name=Kyoto trip folders=- expected=- notes=- expectedNotes=- remove=-"))
        #expect(space.topics.chat("topic-1")?.name == "Kyoto trip")
    }

    @Test func aSaveSendsOnlyTheFieldsItHolds() {
        let body = ChatSettingsUpdate(workingFolders: [], expectedWorkingFolders: [.project("site")]).body
        #expect(body == .object(["workingFolders": .array([]), "expectedWorkingFolders": .array([WorkingFolder.project("site").input])]))
    }

    @Test func aFolderNamesItselfByItsLastPart() {
        #expect(WorkingFolder.device("m", name: "Mac", path: "/Users/ada/code/rome").name == "rome")
        #expect(WorkingFolder.device("w", name: "PC", path: "C:\\Users\\ada\\notes").name == "notes")
        #expect(WorkingFolder.project("website").name == "website")
        #expect(WorkingFolderCopy.remove(.device("m", name: "Mac", path: "/a/rome")) == "Remove rome on Mac")
    }

    @Test func theFolderInputIsWhatTheServerChecks() {
        #expect(WorkingFolder.project("website").input == .object(["kind": .string("project"), "path": .string("website")]))
        #expect(WorkingFolder.device("m", name: "Mac", path: "/a").input == .object(["kind": .string("device"), "deviceId": .string("m"), "path": .string("/a")]))
    }

    @Test func aStoredFolderListDecodes() throws {
        let json = #"{"name":"Trip","workingFolders":[{"kind":"project","path":"website"},{"kind":"device","deviceId":"m","deviceName":"Mac","platform":null,"path":"/a"}]}"#
        let settings = try JSONDecoder().decode(ChatSettings.self, from: Data(json.utf8))
        #expect(settings.workingFolders.map(\.id) == ["p:website", "d:m:/a"])
        #expect(settings.workingFolders[1].deviceName == "Mac")
    }

    @Test func aChatsMemoryDecodes() throws {
        let decode = { (json: String) in try JSONDecoder().decode(ChatSettings.self, from: Data(json.utf8)) }
        // A newer instance also sends the file as notes, for older builds: the file wins.
        let now = try decode(#"{"name":"Trip","workingFolders":[],"memory":{"path":"memory/chats/t.md","content":"- Discuss first."},"notes":"- Disc…","decisions":[]}"#)
        #expect(now.memoryText == "- Discuss first.")
        let old = try decode(#"{"name":"Trip","workingFolders":[],"notes":"Be brief.","decisions":[{"id":"d1","text":"Metric","source":"公制","at":"2026-12-03T09:00:00.000Z"}]}"#)
        #expect(old.memoryText == "Be brief.\n\n- Metric")
        #expect(ChatSettings(name: "Trip", workingFolders: []).memoryText.isEmpty)
    }

    @Test func oneEditRightCoversEverySettingAndTheOwnerIsNamed() throws {
        let json = #"{"name":"Trip","workingFolders":[],"notes":"","decisions":[],"canEdit":false,"owner":"Ada"}"#
        let settings = try JSONDecoder().decode(ChatSettings.self, from: Data(json.utf8))
        #expect(settings.owner == "Ada")
        #expect(!settings.editsAll)
        let open = try JSONDecoder().decode(ChatSettings.self, from: Data(#"{"name":"Trip","workingFolders":[],"canEdit":true}"#.utf8))
        #expect(open.editsAll && open.owner == nil)
    }

    @Test func theDefaultProjectIsNoFolderToPick() throws {
        let json = #"{"projects":{"rootPath":"/p","defaultPath":"/p/default","projects":[{"name":"default","path":"/p/default"},{"name":"website","path":"/p/website","displayName":"Website"}]},"devices":null}"#
        let locations = try JSONDecoder().decode(ChatLocations.self, from: Data(json.utf8))
        #expect(locations.pickableProjects.map(\.label) == ["Website"])
        #expect(locations.hasPlaces)
        let none = try JSONDecoder().decode(ChatLocations.self, from: Data(#"{"projects":{"projects":[{"name":"default","path":"/p"}]},"devices":[]}"#.utf8))
        #expect(!none.hasPlaces)
    }
}
