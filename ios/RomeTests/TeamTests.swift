import Foundation
import Testing
@testable import Rome

/// Settings › Team: the members as the instance lists them, and removing one.
@MainActor
struct TeamTests {
    @Test func membersCarryWhetherTheySignedIn() async {
        let backend = FakeBackend()
        backend.teamMembers = TeamMembers(cloudEmailAccess: ["a@x.com", "b@x.com"], joined: ["a@x.com"])
        let team = TeamStore(backend: backend)
        await team.load()
        #expect(team.members == [TeamMember(email: "a@x.com", signedIn: true), TeamMember(email: "b@x.com", signedIn: false)])
    }

    /// An instance before invite links sends no `joined`: the page then says
    /// nothing about signing in.
    @Test func anOlderInstanceSaysNothingAboutSigningIn() throws {
        let json = Data(#"{"cloudEmailAccess":["a@x.com"]}"#.utf8)
        let team = try JSONDecoder().decode(TeamMembers.self, from: json)
        #expect(TeamMember.list(team) == [TeamMember(email: "a@x.com", signedIn: nil)])
    }

    @Test func aFailedLoadSaysSoUntilALoadWorks() async {
        let backend = FakeBackend()
        backend.teamError = .network
        let team = TeamStore(backend: backend)
        await team.load()
        #expect(team.failed && team.members == nil)
        backend.teamError = nil
        await team.load()
        #expect(!team.failed && team.members?.isEmpty == true)
    }

    /// The page reads the team again after a removal, so someone who joined
    /// meanwhile shows.
    @Test func removeDropsTheMemberAndReadsTheTeamAgain() async {
        let backend = FakeBackend()
        backend.teamMembers = TeamMembers(cloudEmailAccess: ["a@x.com", "b@x.com"], joined: ["a@x.com", "b@x.com"])
        let team = TeamStore(backend: backend)
        await team.load()
        backend.duringRemoveMember = {
            #expect(team.removing == "a@x.com")
            backend.teamMembers.cloudEmailAccess.append("c@x.com")
        }
        await team.remove(team.members![0])
        #expect(backend.removedMembers == ["a@x.com"])
        #expect(team.members?.map(\.email) == ["b@x.com", "c@x.com"])
        #expect(team.removing == nil && team.removeFailed == nil)
    }

    @Test func aRefusedRemovalKeepsTheMemberAndSaysSo() async {
        let backend = FakeBackend()
        backend.teamMembers = TeamMembers(cloudEmailAccess: ["a@x.com"], joined: ["a@x.com"])
        backend.removeMemberError = .network
        let team = TeamStore(backend: backend)
        await team.load()
        await team.remove(team.members![0])
        #expect(team.members?.map(\.email) == ["a@x.com"])
        #expect(team.removeFailed == "a@x.com")
        #expect(team.removing == nil)
    }
}
