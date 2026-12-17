import SwiftUI

/// Settings asked for a Concierge chat: a topic chat's, from its header's
/// "…" or its row in the drawer, or the main Chat's, from its header's "…".
struct ChatSettingsRequest: Identifiable, Equatable {
    let chatId: String
    /// The main Chat, whose name never changes.
    var main = false
    /// An app's main chat, which keeps the app's name.
    var appMain = false
    /// A chat on a connection, which keeps its platform's name, and whose
    /// settings everyone in it shares.
    var connection: ChatConnection? = nil
    var id: String { chatId }
}

/// A Concierge chat's Settings: its name, its working folders, and its
/// instructions, the guardian's own notes and the decisions the Concierge
/// recorded (docs/domains/chats.md#chat-instructions). The main Chat keeps its
/// name. Changes wait for Save, which sends only what changed; when the
/// folders or the notes changed elsewhere meanwhile, they are read again and
/// the guardian is told. One rule covers every setting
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
    /// changed here, and its settings are everyone's in it.
    var connection: ChatConnection? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var loaded: ChatSettings?
    @State private var name = ""
    @State private var folders: [WorkingFolder] = []
    @State private var notes = ""
    /// Decisions taken out here, which go on Save.
    @State private var removed: [String] = []
    @State private var picking = false
    @State private var saving = false
    @State private var notice: String?
    @State private var loadFailed = false

    /// The caller edits the settings; an older instance says so for the
    /// instructions alone.
    private var canEdit: Bool { loaded?.editsAll ?? true }
    private var canChange: Bool { loaded?.editsInstructions ?? true }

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
                            Text("Main chat").foregroundStyle(Palette.sub)
                        } else if keepsName || !canEdit {
                            Text(verbatim: name).foregroundStyle(Palette.sub)
                        } else {
                            TextField("Name", text: $name)
                                .submitLabel(.done)
                        }
                    }
                    if let connection {
                        Section {
                            Text("Everyone in this \(connection.platformName.isEmpty ? String(localized: "chat") : connection.platformName) chat shares these settings.")
                                .romeFont(13)
                                .foregroundStyle(Palette.sub)
                        }
                    }
                    foldersSection
                    notesSection
                    decisionsSection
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
                Text("Only the chat's owner changes these settings.")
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

    private var notesSection: some View {
        let length = ChatSettingsChanges.length(notes)
        return Section {
            TextField("Check with me before changing code.", text: $notes, axis: .vertical)
                .lineLimit(4...)
                .disabled(!canChange)
                .foregroundStyle(canChange ? Palette.fg : Palette.sub)
        } header: {
            // The Instructions group, as on the web: the guardian's own notes
            // here, and what the chat saved in the section below.
            // Instructions takes the same header as Name and Working
            // folders; its two parts sit under it a size smaller.
            VStack(alignment: .leading, spacing: 10) {
                Text("Instructions")
                    .accessibilityAddTraits(.isHeader)
                Text("Your instructions")
                    .modifier(InstructionsPartHeader())
            }
        } footer: {
            // An older instance refuses only the instructions; a newer one
            // says it once, at the top.
            if !canChange && canEdit {
                Text("Only the chat's owner changes these.")
            } else if length > ChatSettingsChanges.countFrom {
                HStack(alignment: .top) {
                    if length > ChatSettingsChanges.notesMax {
                        Text("Keep it under 2,000 characters.").foregroundStyle(Palette.destructive)
                    }
                    Spacer(minLength: 8)
                    Text(verbatim: ChatSettingsChanges.count(length)).monospacedDigit()
                }
            }
        }
    }

    private var shownDecisions: [ChatDecision] {
        ChatSettingsChanges.shown(loaded?.decisions ?? [], removed: removed)
    }

    private var decisionsSection: some View {
        let shown = shownDecisions
        return Section {
            ForEach(shown) { decision in
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: decision.text).foregroundStyle(Palette.fg)
                        Text(verbatim: "“\(decision.source)” · \(ChatSettingsChanges.date(decision.at))")
                            .romeFont(12)
                            .foregroundStyle(Palette.sub)
                    }
                    Spacer(minLength: 0)
                    if canChange {
                        Button {
                            removed.append(decision.id)
                        } label: {
                            Image(systemName: "minus.circle.fill").foregroundStyle(Palette.destructive)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(String(localized: "Remove “\(decision.text)”"))
                    }
                }
            }
            .onDelete(perform: canChange ? { offsets in removed += offsets.map { shown[$0].id } } : nil)
        } header: {
            Text("Saved from this chat")
                .modifier(InstructionsPartHeader())
        } footer: {
            // With none, the section is only its header and this footer: no
            // empty card that reads as a decision.
            if shown.isEmpty {
                Text("Decisions you hand over in this chat show up here.")
            } else if shown.count >= ChatSettingsChanges.decisionsMax {
                Text("This chat keeps 20. Remove one to make room.")
            }
        }
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var update: ChatSettingsUpdate? {
        // An app main chat keeps its name as the main Chat does: none is sent.
        loaded.map { ChatSettingsChanges.update(loaded: $0, main: keepsName, name: trimmedName, folders: folders, notes: notes, removed: removed) }
    }

    private var canSave: Bool {
        guard let update, !saving, keepsName || !trimmedName.isEmpty else { return false }
        return !update.isEmpty && ChatSettingsChanges.length(notes) <= ChatSettingsChanges.notesMax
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
        notes = settings.notes ?? ""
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
                // The folders or the notes changed elsewhere, as the Concierge
                // may change them, or the chat cannot change now (archived):
                // read them again to tell which.
                if let fresh = try? await workspace.chatSettings(chatId),
                   let merged = ChatSettingsChanges.afterConflict(loaded: loaded, fresh: fresh, folders: folders, notes: notes) {
                    notice = String(localized: "These settings changed meanwhile. Check them and save again.")
                    self.loaded = merged.loaded
                    folders = merged.folders
                    notes = merged.notes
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

/// The header of a part of Instructions: a size smaller than a section's
/// header, so it reads as under Instructions.
private struct InstructionsPartHeader: ViewModifier {
    func body(content: Content) -> some View {
        content.romeFont(13, .medium)
    }
}

/// What Settings saves and shows, apart from the sheet so tests reach it.
enum ChatSettingsChanges {
    /// The longest notes a chat keeps, as the server counts them.
    static let notesMax = 2000
    /// From this many characters the notes show their count.
    static let countFrom = 1800
    /// The most decisions a chat keeps.
    static let decisionsMax = 20

    /// Characters as the server counts them: Unicode scalars, after trimming.
    static func length(_ notes: String) -> Int {
        notes.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count
    }

    /// "1,850 / 2,000", in the phone's number format.
    static func count(_ length: Int) -> String {
        "\(length.formatted()) / \(notesMax.formatted())"
    }

    /// Newest first, without the ones taken out.
    static func shown(_ decisions: [ChatDecision], removed: [String]) -> [ChatDecision] {
        decisions.filter { !removed.contains($0.id) }.sorted { $0.at > $1.at }
    }

    /// When a decision was recorded: "Dec 3" this year, "Dec 3, 2025" before,
    /// in the app's language as the transcript's days are.
    static func date(_ at: String, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date = RomeDate.parse(at) else { return "" }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return RelativeTime.day(date, withYear: !sameYear, calendar: calendar)
    }

    /// After a 409: the settings to show, when the folders or the notes
    /// changed elsewhere, or nil when they did not (the chat cannot change
    /// now, such as archived). Only what changed elsewhere is read again; the
    /// guardian's other edits stay. The name keeps the baseline it was read
    /// with, so a rename made elsewhere is never undone by the next Save.
    static func afterConflict(loaded: ChatSettings, fresh: ChatSettings, folders: [WorkingFolder], notes: String) -> (loaded: ChatSettings, folders: [WorkingFolder], notes: String)? {
        let foldersChanged = fresh.workingFolders.map(\.id) != loaded.workingFolders.map(\.id)
        let notesChanged = (fresh.notes ?? "") != (loaded.notes ?? "")
        guard foldersChanged || notesChanged else { return nil }
        var next = fresh
        next.name = loaded.name
        return (next, foldersChanged ? fresh.workingFolders : folders, notesChanged ? fresh.notes ?? "" : notes)
    }

    /// Only the fields that changed: a topic chat's name, the folders with
    /// the list as read, the notes with the notes as read, and the decisions
    /// taken out. Instructions go only when the caller changes them.
    static func update(loaded: ChatSettings, main: Bool, name: String, folders: [WorkingFolder], notes: String, removed: [String]) -> ChatSettingsUpdate {
        var update = ChatSettingsUpdate()
        if !main, name != loaded.name { update.name = name }
        if folders.map(\.id) != loaded.workingFolders.map(\.id) {
            update.workingFolders = folders
            update.expectedWorkingFolders = loaded.workingFolders
        }
        guard loaded.editsInstructions, let read = loaded.notes else { return update }
        let trimmed = notes.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed != read {
            update.notes = trimmed
            update.expectedNotes = read
        }
        if !removed.isEmpty { update.removeDecisions = removed }
        return update
    }
}
