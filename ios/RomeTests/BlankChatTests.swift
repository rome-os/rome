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
        let loaded = ChatSettings(name: "Trip", workingFolders: [.project("website")], notes: "Discuss first.", decisions: [], canChangeInstructions: true)
        let update = { (name: String, folders: [WorkingFolder], notes: String, removed: [String]) in
            ChatSettingsChanges.update(loaded: loaded, main: false, name: name, folders: folders, notes: notes, removed: removed)
        }
        #expect(update("Trip", [.project("website")], "Discuss first.  ", []).isEmpty)
        #expect(update("Kyoto trip", [.project("website")], "Discuss first.", []) == ChatSettingsUpdate(name: "Kyoto trip"))
        #expect(update("Trip", [], "Discuss first.", []) == ChatSettingsUpdate(workingFolders: [], expectedWorkingFolders: [.project("website")]))
        // Notes go with the notes as read, so a change made meanwhile is refused.
        #expect(update("Trip", [.project("website")], " Tell me less. ", ["d1"]) == ChatSettingsUpdate(notes: "Tell me less.", expectedNotes: "Discuss first.", removeDecisions: ["d1"]))
    }

    @Test func theMainChatSendsNoNameAndAnotherMemberNoInstructions() {
        let main = ChatSettings(name: "Main chat", workingFolders: [], notes: "", decisions: [], canChangeInstructions: true)
        #expect(ChatSettingsChanges.update(loaded: main, main: true, name: "", folders: [], notes: "Be brief.", removed: []) == ChatSettingsUpdate(notes: "Be brief.", expectedNotes: ""))
        var other = main
        other.canChangeInstructions = false
        #expect(ChatSettingsChanges.update(loaded: other, main: true, name: "", folders: [.project("site")], notes: "Be brief.", removed: ["d1"]) == ChatSettingsUpdate(workingFolders: [.project("site")], expectedWorkingFolders: []))
        // An instance before instructions sends none.
        let old = ChatSettings(name: "Trip", workingFolders: [])
        #expect(ChatSettingsChanges.update(loaded: old, main: false, name: "Trip", folders: [], notes: "Be brief.", removed: []).isEmpty)
    }

    @Test func decisionsShowNewestFirstWithTheirDay() throws {
        let decisions = [
            ChatDecision(id: "old", text: "Metric", source: "公制", at: "2025-11-28T09:00:00.000Z"),
            ChatDecision(id: "new", text: "Merge", source: "CI 绿了就合", at: "2026-12-03T09:00:00.000Z"),
        ]
        #expect(ChatSettingsChanges.shown(decisions, removed: []).map(\.id) == ["new", "old"])
        #expect(ChatSettingsChanges.shown(decisions, removed: ["new"]).map(\.id) == ["old"])
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-05T00:00:00Z"))
        #expect(ChatSettingsChanges.date("2026-12-03T09:00:00.000Z", now: now, calendar: calendar) == "Dec 3")
        #expect(ChatSettingsChanges.date("2025-11-28T09:00:00.000Z", now: now, calendar: calendar) == "Nov 28, 2025")
    }

    @Test func aConflictReadsAgainOnlyWhatChangedAndNeverUndoesARename() throws {
        let loaded = ChatSettings(name: "Trip", workingFolders: [.project("website")], notes: "Discuss first.", decisions: [], canChangeInstructions: true)
        // Elsewhere: renamed, and the notes changed. Here: a folder removed, the notes edited.
        let fresh = ChatSettings(name: "Kyoto trip", workingFolders: [.project("website")], notes: "Tell me less.", decisions: [], canChangeInstructions: true)
        let merged = try #require(ChatSettingsChanges.afterConflict(loaded: loaded, fresh: fresh, folders: [], notes: "Mine."))
        #expect(merged.folders.isEmpty)
        #expect(merged.notes == "Tell me less.")
        // The next Save sends no name: the field still holds the name first read.
        let next = ChatSettingsChanges.update(loaded: merged.loaded, main: false, name: "Trip", folders: merged.folders, notes: merged.notes, removed: [])
        #expect(next == ChatSettingsUpdate(workingFolders: [], expectedWorkingFolders: [.project("website")]))
        // Nothing changed elsewhere: the refusal is something else, such as an archive.
        #expect(ChatSettingsChanges.afterConflict(loaded: loaded, fresh: loaded, folders: [], notes: "Mine.") == nil)
    }

    @Test func notesCountAsTheServerCountsThem() {
        #expect(ChatSettingsChanges.length("  👍🏽 ok \n") == 5)
        #expect(ChatSettingsChanges.count(1850) == "1,850 / 2,000")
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
        #expect(backend.calls.last == "save topic-1 name=Kyoto trip folders= expected=p:website notes=- expectedNotes=- remove=-")
        #expect(space.topics.chat("topic-1")?.name == "Kyoto trip")
    }

    @Test func aSaveSendsOnlyTheFieldsItHolds() {
        let body = ChatSettingsUpdate(notes: "Be brief.", expectedNotes: "", removeDecisions: ["d1"]).body
        #expect(body == .object(["notes": .string("Be brief."), "expectedNotes": .string(""), "removeDecisions": .array([.string("d1")])]))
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

    @Test func aChatsInstructionsDecode() throws {
        let json = #"{"name":"Main chat","workingFolders":[],"notes":"Be brief.","decisions":[{"id":"d1","text":"Metric","source":"公制","scope":"authorization","at":"2026-12-03T09:00:00.000Z"}],"canChangeInstructions":false}"#
        let settings = try JSONDecoder().decode(ChatSettings.self, from: Data(json.utf8))
        #expect(settings.notes == "Be brief.")
        #expect(settings.decisions?.first?.scope == "authorization")
        #expect(settings.canChangeInstructions == false)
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
