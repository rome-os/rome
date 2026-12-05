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
        backend.buildVersion = UpdateGate.workingFoldersInstanceVersion
        let space = workspace(backend)
        space.newTopicFolders = [.project("website"), .device("mac-1", name: "MacBook", path: "/Users/ada/rome")]
        // Picked twice, kept once.
        space.newTopicFolders = space.newTopicFolders.adding(.project("website"))
        #expect(space.newTopicFolders.count == 2)
        _ = await space.startTopicChat(firstMessage: "Fix the build")
        await settle()
        #expect(backend.calls == ["start in p:website,d:mac-1:/Users/ada/rome", "send topic-1 Fix the build"])
        #expect(space.newTopicFolders.isEmpty)
    }

    @Test func anInstanceBeforeWorkingFoldersStartsWithoutThemAndKeepsThePick() async {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.235"
        let space = workspace(backend)
        space.newTopicFolders = [.project("website")]
        _ = await space.startTopicChat(firstMessage: "Fix the build")
        await settle()
        #expect(backend.calls == ["start", "send topic-1 Fix the build"])
        #expect(space.newTopicFolders == [.project("website")])
    }

    /// A sign-out elsewhere in the test run wipes the app's defaults; a
    /// test's workspace keeps its folders in its own.
    @Test func aTestsFoldersOutliveAnotherTestsSignOut() {
        let space = workspace(FakeBackend())
        space.newTopicFolders = [.project("website")]
        NewTopicFolders.removeAll()
        #expect(space.newTopicFolders == [.project("website")])
    }

    /// The release the workspace keeps decides, without a read of its own.
    @Test func aKeptReleaseStartsInTheFoldersWithoutAsking() async throws {
        let backend = FakeBackend()
        backend.buildVersion = UpdateGate.workingFoldersInstanceVersion
        let space = workspace(backend)
        try await space.release.refresh()
        // It could not be read now.
        backend.buildVersion = nil
        space.newTopicFolders = [.project("website")]
        _ = await space.startTopicChat(firstMessage: "Fix the build")
        await settle()
        #expect(backend.calls == ["start in p:website", "send topic-1 Fix the build"])
        #expect(backend.buildInfoReads == 1)
    }

    /// Unknown whether the instance takes them: no chat starts without them
    /// unsaid. The first bubble says why, and the folders stay picked.
    @Test func anUnreadableReleaseStartsNoChatAndKeepsTheFolders() async {
        let backend = FakeBackend()
        let space = workspace(backend)
        space.newTopicFolders = [.project("website")]
        #expect(await space.startTopicChat(firstMessage: "Fix the build") == nil)
        #expect(backend.calls.isEmpty)
        #expect(space.startFailure != nil)
        #expect(space.newTopicFolders == [.project("website")])
    }

    /// A source run answers no release: it is taken as new enough.
    @Test func aBuildThatIsNotAReleaseStartsInTheFolders() async {
        let backend = FakeBackend()
        backend.buildVersion = "dev"
        let space = workspace(backend)
        space.newTopicFolders = [.project("website")]
        _ = await space.startTopicChat(firstMessage: "Fix the build")
        await settle()
        #expect(backend.calls == ["start in p:website", "send topic-1 Fix the build"])
    }

    @Test func aFailedStartKeepsThePickedFolders() async {
        let backend = FakeBackend()
        backend.buildVersion = UpdateGate.workingFoldersInstanceVersion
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
        let loaded = TopicChatSettings(name: "Trip", workingFolders: [.project("website")])
        #expect(TopicSettingsChanges(loaded: loaded, name: "Trip", folders: [.project("website")]) == TopicSettingsChanges(loaded: loaded, name: "Trip", folders: loaded.workingFolders))
        let renamed = TopicSettingsChanges(loaded: loaded, name: "Kyoto trip", folders: [.project("website")])
        #expect(renamed.name == "Kyoto trip" && renamed.folders == nil)
        let refoldered = TopicSettingsChanges(loaded: loaded, name: "Trip", folders: [])
        #expect(refoldered.name == nil && refoldered.folders == [])
    }

    @Test func savingSettingsSendsTheListAsReadAndRenamesTheRow() async throws {
        let backend = FakeBackend()
        backend.topicChats = [ConciergeChat(id: "topic-1", name: "Trip", main: false, unread: 0)]
        backend.topicSettingsById["topic-1"] = TopicChatSettings(name: "Trip", workingFolders: [.project("website")])
        let space = workspace(backend)
        space.topics.refresh()
        await settle()
        let loaded = try await space.topicSettings("topic-1")
        _ = try await space.saveTopicSettings("topic-1", name: "Kyoto trip", workingFolders: [], expected: loaded.workingFolders)
        #expect(backend.calls.last == "save topic-1 name=Kyoto trip folders= expected=p:website")
        #expect(space.topics.chat("topic-1")?.name == "Kyoto trip")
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
        let settings = try JSONDecoder().decode(TopicChatSettings.self, from: Data(json.utf8))
        #expect(settings.workingFolders.map(\.id) == ["p:website", "d:m:/a"])
        #expect(settings.workingFolders[1].deviceName == "Mac")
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
