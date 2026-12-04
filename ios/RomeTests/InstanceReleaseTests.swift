import Foundation
import Testing
@testable import Rome

/// The release the open instance runs: read from its own `/build-info`, kept
/// on this phone, and read again when the instance may have changed.
@MainActor
@Suite struct InstanceReleaseTests {
    private func defaults() -> UserDefaults { UserDefaults(suiteName: "InstanceReleaseTests-\(UUID().uuidString)")! }

    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func anAnswerReadsAsAReleaseOrNot() {
        #expect(InstanceRelease.Answer("1.1.238") == .release("1.1.238"))
        #expect(InstanceRelease.Answer(" v1.1.238 ").version == "v1.1.238")
        // A source run answers no version, or one that is not a release.
        #expect(InstanceRelease.Answer(nil) == .unversioned)
        #expect(InstanceRelease.Answer("") == .unversioned)
        #expect(InstanceRelease.Answer("dev") == .unversioned)
        // Kept and read back as the same answer.
        #expect(InstanceRelease.Answer(InstanceRelease.Answer("1.1.238").kept) == .release("1.1.238"))
        #expect(InstanceRelease.Answer(InstanceRelease.Answer.unversioned.kept) == .unversioned)
    }

    @Test func aFeatureGoesByItsOwnRelease() {
        let minimum = UpdateGate.workingFoldersInstanceVersion
        // Settings came in 1.1.235, a start in picked folders in 1.1.236.
        #expect(!InstanceRelease.Answer("1.1.235").supports(minimum))
        #expect(InstanceRelease.Answer("1.1.236").supports(minimum))
        #expect(InstanceRelease.Answer("v1.2.0").supports(minimum))
        // A build that is not a release is never held against the instance.
        #expect(InstanceRelease.Answer.unversioned.supports(minimum))
    }

    @Test func itIsReadOnceThenKeptOnThisPhone() async throws {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.238"
        let defaults = defaults()
        let release = InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults)
        #expect(release.answer == nil)
        #expect(try await release.supports(UpdateGate.workingFoldersInstanceVersion))
        #expect(try await release.supports(UpdateGate.shareLinksInstanceVersion))
        #expect(backend.buildInfoReads == 1)

        // The next launch shows it before any read, and another instance does not.
        let next = InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults)
        #expect(next.answer == .release("1.1.238"))
        #expect(InstanceRelease(backend: backend, host: "team.romeos.cc", defaults: defaults).answer == nil)
        // A feature waits for one read on this launch, then goes by it.
        #expect(try await next.supports(UpdateGate.workingFoldersInstanceVersion))
        #expect(try await next.supports(UpdateGate.workingFoldersInstanceVersion))
        #expect(backend.buildInfoReads == 2)

        InstanceRelease.removeAll(defaults: defaults)
        #expect(InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults).answer == nil)
    }

    /// A kept release below a feature's may be from before an update: it is
    /// asked again before the feature is refused.
    @Test func aKeptReleaseBelowAFeatureIsAskedAgain() async throws {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.235"
        let release = InstanceRelease(backend: backend, host: nil)
        #expect(try await release.supports(UpdateGate.workingFoldersInstanceVersion) == false)
        #expect(backend.buildInfoReads == 1)
        backend.buildVersion = "1.1.236"
        #expect(try await release.supports(UpdateGate.workingFoldersInstanceVersion))
        #expect(backend.buildInfoReads == 2)
        #expect(release.answer == .release("1.1.236"))
    }

    /// The instance was rolled back while the app was closed, or while the
    /// socket was away: a kept or earlier answer that allowed a feature does
    /// not allow it now. Read again, it refuses; unreadable, it throws.
    @Test func aKeptOrEarlierReleaseAllowsNothingUntilReadAgain() async throws {
        let defaults = defaults()
        let backend = FakeBackend()
        backend.buildVersion = "1.1.238"
        try await InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults).refresh()

        backend.buildVersion = "1.1.235"
        let kept = InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults)
        #expect(try await kept.supports(UpdateGate.workingFoldersInstanceVersion) == false)

        backend.buildVersion = nil
        let unreadable = InstanceRelease(backend: backend, host: "me.romeos.cc", defaults: defaults)
        await #expect(throws: APIError.self) { try await unreadable.supports(UpdateGate.workingFoldersInstanceVersion) }

        // The same on a reconnect: the answer read before it no longer counts.
        backend.buildVersion = "1.1.238"
        let release = InstanceRelease(backend: backend, host: nil)
        #expect(try await release.supports(UpdateGate.workingFoldersInstanceVersion))
        release.expire()
        backend.buildVersion = nil
        await #expect(throws: APIError.self) { try await release.supports(UpdateGate.workingFoldersInstanceVersion) }
        #expect(release.answer == .release("1.1.238"), "still shown")
    }

    /// A read that started before the socket came back answers for the
    /// connection before: the check reads again on this one.
    @Test func aReadFromBeforeAReconnectIsReadAgain() async throws {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.238"
        backend.buildInfoDelay = .milliseconds(50)
        let release = InstanceRelease(backend: backend, host: nil)
        async let allowed = release.supports(UpdateGate.workingFoldersInstanceVersion)
        try await Task.sleep(for: .milliseconds(10))
        // Rolled back while that read was out.
        backend.buildVersion = "1.1.235"
        release.expire()
        #expect(try await allowed == false)
        #expect(release.answer == .release("1.1.235"))
        #expect(backend.buildInfoReads == 2)
    }

    @Test func aFailedReadKeepsTheLastAnswerAndThrows() async throws {
        let backend = FakeBackend()
        let release = InstanceRelease(backend: backend, host: nil)
        await #expect(throws: APIError.self) { try await release.supports(UpdateGate.workingFoldersInstanceVersion) }
        #expect(release.answer == nil)

        backend.buildVersion = "1.1.238"
        try await release.refresh()
        backend.buildVersion = nil
        await #expect(throws: APIError.self) { try await release.refresh() }
        #expect(release.answer == .release("1.1.238"))
    }

    @Test func readsAskedTogetherShareOneRequest() async throws {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.238"
        backend.buildInfoDelay = .milliseconds(50)
        let release = InstanceRelease(backend: backend, host: nil)
        async let first = release.refresh()
        async let second = release.refresh()
        #expect(try await [first, second] == [.release("1.1.238"), .release("1.1.238")])
        #expect(backend.buildInfoReads == 1)
    }

    /// The workspace reads it when the instance opens, and again each time
    /// the live socket is back: a restart, and so an update made anywhere.
    @Test func theWorkspaceReadsItAgainOnEachReconnect() async {
        let backend = FakeBackend()
        backend.buildVersion = "1.1.238"
        let space = Workspace(backend: backend, instanceName: "Test", host: "test-\(UUID().uuidString)", accountLabel: "Ada", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "test"))
        await space.start()
        await settle()
        #expect(space.release.answer == .release("1.1.238"))
        let reads = backend.buildInfoReads

        backend.buildVersion = "1.1.240"
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(backend.buildInfoReads == reads + 1)
        #expect(space.release.answer == .release("1.1.240"))
        space.stop()
    }
}

/// The instance's settings the app shows, the Concierge's name and whether AI
/// tool usage shows, read together once, not by each screen.
@MainActor
@Suite struct InstanceSettingsTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func oneReadGivesTheNameAndTheUsageSetting() {
        let read = InstanceSettings(json: .object(["agentName": .string("Milo"), "showAiToolUsage": .bool(false)]))
        #expect(read == InstanceSettings(agentName: "Milo", showsAIToolUsage: false))
        // Usage shows unless it was turned off.
        #expect(InstanceSettings(json: .object([:])).showsAIToolUsage)
    }

    @Test func theWorkspaceReadsThemOnOpenAndOnEachReconnectOnly() async {
        let backend = FakeBackend()
        backend.instanceSettingsAnswer = InstanceSettings(agentName: "Milo", showsAIToolUsage: false)
        let space = Workspace(backend: backend, instanceName: "Test", host: "test-\(UUID().uuidString)", accountLabel: "Ada", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-tests-\(UUID().uuidString)/Drafts"), instance: "test"))
        await space.start()
        await settle()
        #expect(backend.settingsReads == 1)
        #expect(space.agentName == "Milo")
        #expect(!space.aiModel.showsUsage)

        // Settings' AI rows read the accounts, not the settings again.
        await space.aiModel.refresh()
        #expect(backend.settingsReads == 1)

        backend.instanceSettingsAnswer = InstanceSettings(agentName: "Rex", showsAIToolUsage: true)
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(backend.settingsReads == 2)
        #expect(space.agentName == "Rex" && space.aiModel.showsUsage)

        // A read that fails keeps what is shown.
        backend.instanceSettingsAnswer = nil
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(space.agentName == "Rex")
        space.stop()
    }
}
