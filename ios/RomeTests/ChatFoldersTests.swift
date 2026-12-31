import Foundation
import Testing
@testable import Rome

/// A chat's working folders, as the message field's + menu names them and the
/// list it opens changes them.
@MainActor
@Suite struct ChatFoldersTests {
    private let site = WorkingFolder.project("site")
    private let notes = WorkingFolder.project("notes")
    private let blog = WorkingFolder.project("blog")

    private func folders(_ list: [WorkingFolder], _ backend: FakeBackend) async -> ChatFolders {
        backend.chatSettingsById["topic-1"] = ChatSettings(name: "Trip", workingFolders: list)
        let folders = ChatFolders(chatId: "topic-1", backend: backend)
        await folders.read()
        return folders
    }

    private func saves(_ backend: FakeBackend) -> [String] { backend.calls.filter { $0.hasPrefix("save") } }

    private func waitForSaves(_ count: Int, _ backend: FakeBackend) async {
        for _ in 0..<200 where saves(backend).count < count { try? await Task.sleep(for: .milliseconds(10)) }
        try? await Task.sleep(for: .milliseconds(30))
    }

    @Test func theMenuNamesTheFirstFolderAndCountsTheOthers() {
        #expect(WorkingFolderCopy.summary(nil) == nil)
        #expect(WorkingFolderCopy.summary([]) == "None")
        #expect(WorkingFolderCopy.summary([site]) == "site")
        #expect(WorkingFolderCopy.summary([site, notes, blog]) == "site +2")
        let long = WorkingFolderCopy.summary([.project(String(repeating: "long-name-", count: 9)), notes])
        #expect(long?.hasSuffix("… +1") == true)
    }

    /// Quick taps show at once, and are saved in order, each on the list the
    /// one before left.
    @Test func eachChangeIsSavedInTurn() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        folders.change(.add(notes))
        folders.change(.remove(site))
        #expect(folders.folders == [notes])
        await waitForSaves(2, backend)
        #expect(saves(backend) == [
            "save topic-1 name=- folders=p:site,p:notes expected=p:site",
            "save topic-1 name=- folders=p:notes expected=p:site,p:notes",
        ])
        #expect(folders.folders == [notes])
    }

    @Test func aChangeKeepsAFolderAddedElsewhereMeanwhile() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        backend.chatSettingsById["topic-1"]?.workingFolders = [site, blog]
        backend.settingsError = APIError.server(status: 409, message: "changed")
        folders.change(.add(notes))
        await waitForSaves(2, backend)
        #expect(backend.chatSettingsById["topic-1"]?.workingFolders == [site, blog, notes])
        #expect(folders.folders == [site, blog, notes])
        #expect(folders.failure == nil)
    }

    /// The open list says why; closed, the chat does.
    @Test func aRefusedChangeIsTakenBackAndSaysWhy() async {
        let backend = FakeBackend()
        let folders = await folders([site], backend)
        var said: [String] = []
        folders.say = { said.append($0) }
        folders.opened()
        backend.settingsError = APIError.server(status: 400, message: "The computer is offline")
        folders.change(.add(notes))
        await waitForSaves(1, backend)
        #expect(folders.folders == [site])
        #expect(folders.failure == "The computer is offline")
        #expect(said.isEmpty)
        folders.closed()
        backend.settingsError = APIError.network
        folders.change(.remove(site))
        await waitForSaves(2, backend)
        #expect(folders.folders == [site])
        #expect(said == ["Couldn't save. Try again"])
    }
}
