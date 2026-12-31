import SwiftUI

/// A Concierge chat's working folders, for the message field's + menu and the
/// list it opens. Each change is stored as it is made, one at a time, on the
/// list as the server has it, so a folder added elsewhere meanwhile stays.
@MainActor
@Observable
final class ChatFolders {
    enum Edit {
        case add(WorkingFolder)
        case remove(WorkingFolder)

        func made(on list: [WorkingFolder]) -> [WorkingFolder] {
            switch self {
            case .add(let folder): list.adding(folder)
            case .remove(let folder): list.filter { !$0.same(folder) }
            }
        }
    }

    let chatId: String
    @ObservationIgnored private let backend: RomeBackend
    /// Says why a change was not saved while the list is closed.
    @ObservationIgnored var say: (String) -> Void = { _ in }
    /// Runs a save in its turn among the chat's messages, each of whose turns
    /// reads the list. The save answers whether it was stored.
    @ObservationIgnored var queue: (@escaping () async -> Bool) -> Void = { _ in }

    /// The folders as the server last had them; nil until they are read.
    private var stored: [WorkingFolder]?
    /// Changes not stored yet, oldest first.
    private var edits: [Edit] = []
    private(set) var canEdit = true
    /// The first read failed, so there is nothing to show.
    private(set) var readFailed = false
    /// Why the last change was not saved, for the open list.
    private(set) var failure: String?
    /// The list is open.
    @ObservationIgnored private var open = false
    /// Counts changes: a read that began before one would undo it.
    @ObservationIgnored private var changes = 0
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// The list may have changed since the last read began.
    @ObservationIgnored private var stale = false

    init(chatId: String, backend: RomeBackend) {
        self.chatId = chatId
        self.backend = backend
    }

    /// The list with the changes on their way; nil until it is first read.
    var folders: [WorkingFolder]? {
        stored.map { edits.reduce($0) { list, edit in edit.made(on: list) } }
    }

    /// A change is not stored yet.
    var saving: Bool { !edits.isEmpty }

    /// Reads the list, one read at a time: asked again meanwhile, it is read
    /// once more, and with changes on their way, once they are stored.
    func read() async {
        stale = true
        guard edits.isEmpty else { return }
        if reading == nil {
            reading = Task {
                while stale, edits.isEmpty {
                    stale = false
                    await fetch()
                }
                reading = nil
            }
        }
        await reading?.value
    }

    /// A failed read keeps what shows.
    private func fetch() async {
        let before = changes
        do {
            let settings = try await backend.chatSettings(chatId: chatId)
            guard before == changes else {
                stale = true
                return
            }
            stored = settings.workingFolders
            canEdit = settings.editsAll
            readFailed = false
        } catch {
            readFailed = stored == nil
        }
    }

    /// Reads the list again once something may have changed it, such as Rome
    /// in a turn; a list nothing has asked for yet is left alone.
    func readAgain() async {
        if stored != nil || readFailed || reading != nil { await read() }
    }

    func opened() {
        open = true
        failure = nil
    }

    func closed() { open = false }

    func change(_ edit: Edit) {
        guard stored != nil else { return }
        changes += 1
        failure = nil
        edits.append(edit)
        queue { [self] in
            let isStored = await store(edit)
            changes += 1
            edits.removeFirst()
            if stale { Task { await read() } }
            return isStored
        }
    }

    /// How often one change is made again on a list someone else keeps changing.
    private static let tries = 3

    /// Whether the list on the server has the change.
    private func store(_ edit: Edit) async -> Bool {
        for attempt in 1...Self.tries {
            guard let before = stored else { return false }
            let next = edit.made(on: before)
            // It is so already.
            if next.map(\.id) == before.map(\.id) { return true }
            do {
                stored = try await backend.updateChatSettings(
                    chatId: chatId,
                    ChatSettingsUpdate(workingFolders: next, expectedWorkingFolders: before)
                ).workingFolders
                return true
            } catch {
                // Someone changed the list meanwhile, or the answer was lost.
                if let fresh = try? await backend.chatSettings(chatId: chatId) { stored = fresh.workingFolders }
                let list = stored ?? []
                if edit.made(on: list).map(\.id) == list.map(\.id) { return true }
                if case APIError.server(409, _) = error, list.map(\.id) != before.map(\.id), attempt < Self.tries { continue }
                fail(error)
                return false
            }
        }
        return false
    }

    private func fail(_ error: Error) {
        var text = String(localized: "Couldn't save. Try again")
        if case APIError.server(_, let message?) = error, !message.isEmpty { text = message }
        if open { failure = text } else { say(text) }
    }
}

/// The list Working folders in the + menu opens: the chat's folders, each with
/// its remove button, and Add working folder. No Save: each change is stored
/// as it is made.
struct WorkingFoldersSheet: View {
    let workspace: Workspace
    let folders: ChatFolders
    @Environment(\.dismiss) private var dismiss
    @State private var picking = false

    var body: some View {
        NavigationStack {
            Form {
                if let list = folders.folders {
                    Section {
                        ForEach(list) { row($0) }
                        if folders.canEdit {
                            Button {
                                picking = true
                            } label: {
                                Label(WorkingFolderCopy.add, systemImage: "plus")
                            }
                        }
                    } footer: {
                        Text("Rome starts this chat's tasks in a folder listed here.")
                    }
                    .listRowBackground(Palette.secondaryCard)
                    if let failure = folders.failure {
                        Section { Text(verbatim: failure).foregroundStyle(Palette.destructive) }
                            .listRowBackground(Palette.secondaryCard)
                    }
                } else if folders.readFailed {
                    Text("Couldn't load this chat's folders.")
                        .foregroundStyle(Palette.sub)
                } else {
                    HStack { Spacer(); Spinner(size: 18, color: Palette.sub); Spacer() }
                        .listRowBackground(Color.clear)
                }
            }
            .scrollContentBackground(.hidden)
            .animation(.default, value: folders.folders)
            .navigationTitle("Working folders")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }.tint(Palette.fg)
                }
            }
            .sheet(isPresented: $picking) {
                WorkingFolderPicker(backend: workspace.backend) { folders.change(.add($0)) }
            }
        }
        .presentationDetents([.medium, .large])
        // Opaque: at medium height the system sheet is glass, and the chat showed through.
        .presentationBackground(Palette.secondaryPage)
        .task { await folders.read() }
        // Tied to the sheet's own life: it covers the chat while it is up,
        // however it goes away.
        .onAppear {
            workspace.workingFoldersShown = true
            folders.opened()
        }
        .onDisappear {
            workspace.workingFoldersShown = false
            folders.closed()
        }
    }

    private func row(_ folder: WorkingFolder) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "folder").foregroundStyle(Palette.sub).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: folder.name).foregroundStyle(Palette.fg)
                Text(verbatim: WorkingFolderCopy.place(folder))
                    .romeFont(12)
                    .foregroundStyle(Palette.sub)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 0)
            if folders.canEdit {
                Button {
                    folders.change(.remove(folder))
                } label: {
                    Image(systemName: "minus.circle.fill")
                        .foregroundStyle(Palette.destructive)
                        .frame(width: 44, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, -12)
                .accessibilityLabel(WorkingFolderCopy.remove(folder))
            }
        }
    }
}
