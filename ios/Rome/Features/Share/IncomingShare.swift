import Foundation

/// What another app shared, or the text a Rome app wrote for a new chat, on
/// its way into a chat's composer. Its files are
/// this app's own, and gone with the last use of it: closing the list of
/// chats drops them.
final class IncomingShare: Identifiable, Sendable {
    let files: [URL]
    let text: String
    /// Something in the share could not be read.
    let missed: Bool
    /// Written by a Rome app for a chat of its own: nothing else goes in it.
    let startsChat: Bool
    /// Nil for a text alone.
    private let folder: URL?

    /// The text a Rome app wrote for a new chat.
    init(newChatText text: String) {
        files = []
        self.text = text
        missed = false
        startsChat = true
        folder = nil
    }

    /// Takes the share out of the inbox; nil when there is none, as when
    /// another app opened the link.
    init?(from inbox: ShareInbox) {
        let manager = FileManager.default
        let folder = AttachedFile.folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        guard let data = try? Data(contentsOf: inbox.root.appending(path: ShareInbox.noteName)),
              let note = try? JSONDecoder().decode(ShareInbox.Note.self, from: data),
              (try? manager.createDirectory(at: AttachedFile.folder, withIntermediateDirectories: true)) != nil,
              (try? manager.moveItem(at: inbox.root, to: folder)) != nil
        else {
            inbox.clear()
            return nil
        }
        let places = ((try? manager.contentsOfDirectory(atPath: folder.path(percentEncoded: false))) ?? []).compactMap(Int.init).sorted()
        files = places.compactMap { place in
            try? manager.contentsOfDirectory(at: folder.appending(path: "\(place)"), includingPropertiesForKeys: nil).first
        }
        text = note.text
        missed = note.missed
        startsChat = false
        self.folder = folder
    }

    deinit { if let folder { try? FileManager.default.removeItem(at: folder) } }
}

extension IncomingShare: Equatable {
    static func == (lhs: IncomingShare, rhs: IncomingShare) -> Bool { lhs === rhs }
}
