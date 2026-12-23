import SwiftUI

/// Settings asked for a Concierge chat: a topic chat's, from its header's
/// "…" or its row in the drawer, or the main Chat's, from its header's "…".
struct ChatSettingsRequest: Identifiable, Equatable {
    let chatId: String
    /// The main Chat, whose name never changes.
    var main = false
    /// An app's main chat, which keeps the app's name.
    var appMain = false
    /// A chat on a connection, which keeps its platform's name.
    var connection: ChatConnection? = nil
    var id: String { chatId }
}

/// A Concierge chat's Settings: its name, its working folders, and its memory
/// file, to read: asking Rome or the dashboard's Memory page changes it
/// (docs/domains/chats.md#chat-memory). The main Chat keeps its name. Changes
/// wait for Save, which sends only what changed; when the folders changed
/// elsewhere meanwhile, they are read again and the guardian is told. One rule covers every setting
/// (docs/domains/chats.md#chat-settings): the instance's `canEdit` says
/// whether the caller edits them, and someone who may not reads them all,
/// with no Save. Another owner's chat names its owner. An instance from before working folders has no
/// settings to read: a topic chat's Settings then renames it only.
struct ChatSettingsSheet: View {
    let workspace: Workspace
    let chatId: String
    var main = false
    /// An app's main chat: its name is the app's, shown, never changed here.
    var appMain = false
    /// A chat on a connection: its name is its platform's, shown, never
    /// changed here.
    var connection: ChatConnection? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var loaded: ChatSettings?
    @State private var name = ""
    @State private var folders: [WorkingFolder] = []
    @State private var picking = false
    @State private var saving = false
    @State private var notice: String?
    @State private var loadFailed = false

    private var canEdit: Bool { loaded?.editsAll ?? true }

    /// The chat keeps its name: the app's, or a chat on a connection's, as the
    /// instance says.
    private var keepsName: Bool { main || appMain || loaded?.fixedName == true }

    var body: some View {
        NavigationStack {
            Form {
                if let loaded {
                    if loaded.owner != nil || !canEdit {
                        ownerSection(loaded.owner)
                    }
                    Section("Name") {
                        if main {
                            // The main Chat keeps its name: shown, never changed.
                            Text("Chat").foregroundStyle(Palette.sub)
                        } else if keepsName || !canEdit {
                            Text(verbatim: name).foregroundStyle(Palette.sub)
                        } else {
                            TextField("Name", text: $name)
                                .submitLabel(.done)
                        }
                    }
                    foldersSection
                    memorySection(loaded.memoryText)
                    if let notice {
                        Section { Text(verbatim: notice).foregroundStyle(Palette.destructive) }
                    }
                } else if loadFailed {
                    Text("Couldn't load this chat's settings.")
                        .foregroundStyle(Palette.sub)
                } else {
                    HStack { Spacer(); Spinner(size: 18, color: Palette.sub); Spacer() }
                        .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                if canEdit {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { save() }
                            .disabled(!canSave)
                    }
                }
            }
            .sheet(isPresented: $picking) {
                WorkingFolderPicker(backend: workspace.backend) { picked in
                    folders = folders.adding(picked)
                }
            }
        }
        .task { await load() }
        // Tied to the sheet's own life: it covers the chat while it is up,
        // however it goes away.
        .onAppear { workspace.chatSettingsShown = true }
        .onDisappear { workspace.chatSettingsShown = false }
    }

    /// Whose chat it is, when it is not the caller's, and why someone who may
    /// not edit it reads it only.
    private func ownerSection(_ owner: String?) -> some View {
        Section {
            if let owner {
                Label {
                    Text("Owner: \(owner)").foregroundStyle(Palette.fg)
                } icon: {
                    Image(systemName: "person").foregroundStyle(Palette.sub)
                }
            }
        } footer: {
            if !canEdit {
                Text("These settings can't be changed from here.")
            }
        }
    }

    private var foldersSection: some View {
        Section {
            ForEach(folders) { folder in
                HStack(spacing: 10) {
                    Image(systemName: "folder").foregroundStyle(Palette.sub).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: folder.name).foregroundStyle(Palette.fg)
                        Text(verbatim: folder.kind == .device ? "\(folder.deviceName ?? "") · \(folder.path)" : folder.path)
                            .romeFont(12)
                            .foregroundStyle(Palette.sub)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer(minLength: 0)
                    if canEdit {
                        Button {
                            folders.removeAll { $0.same(folder) }
                        } label: {
                            Image(systemName: "minus.circle.fill").foregroundStyle(Palette.destructive)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(WorkingFolderCopy.remove(folder))
                    }
                }
            }
            if canEdit {
                Button {
                    picking = true
                } label: {
                    Label(WorkingFolderCopy.add, systemImage: "plus")
                }
            }
        } header: {
            Text("Working folders")
        } footer: {
            Text("Rome starts this chat's tasks in one of these folders.")
        }
    }

    /// What the chat's memory file holds, read only.
    private func memorySection(_ text: String) -> some View {
        Section {
            if text.isEmpty {
                Text("Nothing saved for this chat yet.").foregroundStyle(Palette.sub)
            } else {
                Text(verbatim: text)
                    .foregroundStyle(Palette.fg)
                    .textSelection(.enabled)
            }
        } header: {
            Text("Memory")
        } footer: {
            Text("Rome follows this in this chat and its tasks. To change it, tell Rome in the chat.")
        }
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var update: ChatSettingsUpdate? {
        // An app main chat keeps its name as the main Chat does: none is sent.
        loaded.map { ChatSettingsChanges.update(loaded: $0, main: keepsName, name: trimmedName, folders: folders) }
    }

    private var canSave: Bool {
        guard let update, !saving, keepsName || !trimmedName.isEmpty else { return false }
        return !update.isEmpty
    }

    private func load() async {
        do {
            show(try await workspace.chatSettings(chatId))
        } catch {
            loadFailed = true
        }
    }

    private func show(_ settings: ChatSettings) {
        loaded = settings
        name = settings.name
        folders = settings.workingFolders
    }

    private func save() {
        guard let update, let loaded else { return }
        saving = true
        notice = nil
        Task {
            defer { saving = false }
            do {
                _ = try await workspace.saveChatSettings(chatId, update)
                dismiss()
            } catch APIError.server(409, let message) {
                // The folders changed elsewhere, as the Concierge may change
                // them, or the chat cannot change now (archived):
                // read them again to tell which.
                if let fresh = try? await workspace.chatSettings(chatId),
                   let merged = ChatSettingsChanges.afterConflict(loaded: loaded, fresh: fresh) {
                    notice = String(localized: "These settings changed meanwhile. Check them and save again.")
                    self.loaded = merged
                    folders = merged.workingFolders
                } else {
                    notice = message.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "Couldn't save. Try again")
                }
            } catch APIError.server(_, let message?) where !message.isEmpty {
                notice = message
            } catch {
                notice = String(localized: "Couldn't save. Try again")
            }
        }
    }
}

/// What Settings saves, apart from the sheet so tests reach it.
enum ChatSettingsChanges {
    /// After a 409: the settings to show, when the folders changed elsewhere, or
    /// nil when they did not (the chat cannot change now, such as archived).
    /// The name keeps the baseline it was read with, so a rename made
    /// elsewhere is never undone by the next Save.
    static func afterConflict(loaded: ChatSettings, fresh: ChatSettings) -> ChatSettings? {
        guard fresh.workingFolders.map(\.id) != loaded.workingFolders.map(\.id) else { return nil }
        var next = fresh
        next.name = loaded.name
        return next
    }

    /// Only the fields that changed: a topic chat's name, and the folders with
    /// the list as read.
    static func update(loaded: ChatSettings, main: Bool, name: String, folders: [WorkingFolder]) -> ChatSettingsUpdate {
        var update = ChatSettingsUpdate()
        if !main, name != loaded.name { update.name = name }
        if folders.map(\.id) != loaded.workingFolders.map(\.id) {
            update.workingFolders = folders
            update.expectedWorkingFolders = loaded.workingFolders
        }
        return update
    }
}
