import Foundation
import UniformTypeIdentifiers

// Shared by the app and its share extension: what another app shares, on its
// way from the extension to the app, in the App Group container.

/// One share. Each file sits in a folder named by its place, under its own
/// name; `share.json`, written last, marks the share as whole.
struct ShareInbox: Sendable {
    struct Note: Codable, Equatable {
        /// The shared text and links, a line each.
        var text: String
        /// Something in the share could not be read, such as a folder.
        var missed: Bool
    }

    let root: URL

    /// Nil where the build has no App Group (Mac Catalyst, tests).
    static var shared: ShareInbox? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "RomeAppGroup") as? String, !group.isEmpty,
              let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { return nil }
        return ShareInbox(root: root.appending(path: "Share", directoryHint: .isDirectory))
    }

    static let noteName = "share.json"

    /// `rome` for Release, `rome-dev` for Debug: each build on one phone gets its own links.
    static let schemes: Set<String> = ["rome", "rome-dev"]

    /// `<scheme>://share`, which the share extension opens the app at. The
    /// app takes no other link of its own.
    static func isLink(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), schemes.contains(scheme) else { return false }
        return url.host == "share" && url.path.isEmpty
    }

    func clear() { try? FileManager.default.removeItem(at: root) }

    /// Keeps a copy of a file the share lends only for now.
    func add(_ file: URL, at index: Int) throws {
        let folder = root.appending(path: "\(index)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try FileManager.default.copyItem(at: file, to: folder.appending(path: file.lastPathComponent))
    }

    func finish(_ note: Note) throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try JSONEncoder().encode(note).write(to: root.appending(path: Self.noteName), options: .atomic)
    }

    /// What one shared item is taken as, by the types it offers.
    enum Content: Equatable {
        case file(UTType)
        case link
        case text

        /// Nil for one with nothing to take, such as a folder.
        init?(_ types: [UTType]) {
            let file = types.first { $0.conforms(to: .image) } ?? types.first { $0.conforms(to: .movie) }
                ?? types.first { $0.conforms(to: .data) && !$0.conforms(to: .url) }
            // A file, a text file too, comes with its address; a web picture
            // comes with the page's. Either is the file.
            if let file, types.contains(where: { $0.conforms(to: .fileURL) }) || file.conforms(to: .image) || file.conforms(to: .movie) {
                self = .file(file)
            } else if types.contains(where: { $0.conforms(to: .url) && !$0.conforms(to: .fileURL) }) {
                self = .link
            } else if types.contains(where: { $0.conforms(to: .plainText) }) {
                self = .text
            } else if let file {
                self = .file(file)
            } else {
                return nil
            }
        }
    }
}
