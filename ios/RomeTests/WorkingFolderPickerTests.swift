import Foundation
import Testing
@testable import Rome

/// What the working folder picker lists in a computer's folder.
@Suite struct WorkingFolderPickerTests {
    private let home = DeviceFolderListing(
        path: "/Users/ada",
        parent: "/Users",
        entries: [
            .init(name: ".config", type: "dir", hidden: true),
            .init(name: "code", type: "dir", hidden: false),
            .init(name: "Desktop", type: "dir", hidden: false),
            .init(name: ".zshrc", type: "file", hidden: true),
        ],
        truncated: false
    )

    @Test func hidesDotFoldersUntilASearchMatchesOne() {
        #expect(home.folders(matching: "") == ["code", "Desktop"])
        #expect(home.folders(matching: ".") == [".config"])
        #expect(home.folders(matching: "CO") == [".config", "code"])
    }

    @Test func countsADotNameAsHiddenWhenAnOlderRomeSendsNoMark() {
        let older = DeviceFolderListing(path: "/Users/ada", parent: "/Users", entries: [.init(name: ".ssh", type: "dir"), .init(name: "notes", type: "dir")], truncated: nil)
        #expect(older.folders(matching: "") == ["notes"])
        #expect(older.folders(matching: "ss") == [".ssh"])
    }

    @Test func searchesNamesOnEveryLevelTheSameWay() {
        #expect(WorkingFolderSearch.matches("MacBook Pro", ""))
        #expect(WorkingFolderSearch.matches("MacBook Pro", " book "))
        #expect(!WorkingFolderSearch.matches("Rome Cloud", "mac"))
    }

    @Test func decodesTheHiddenMark() throws {
        let json = #"{"path":"/Users/ada","parent":"/Users","entries":[{"name":".cache","type":"dir","hidden":true},{"name":"code","type":"dir","hidden":false}],"truncated":false}"#
        let listing = try JSONDecoder().decode(DeviceFolderListing.self, from: Data(json.utf8))
        #expect(listing.entries.map(\.isHidden) == [true, false])
    }
}
