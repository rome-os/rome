import SwiftUI

// The app a new topic chat is with (docs/domains/chats.md#app-chat), picked
// on its blank page beside its working folders, as the web's Choose app.
// Its first message starts it as an app chat with that app.

/// The words for choosing an app, kept apart from the views so tests read them.
enum NewTopicAppCopy {
    static var choose: String { String(localized: "Choose app") }
    static var search: String { String(localized: "Search apps") }
    static var none: String { String(localized: "No apps with a page") }

    /// What VoiceOver says for the chosen app's remove button.
    static func remove(_ app: String) -> String { String(localized: "Remove \(app)") }

    /// The apps Choose app offers: running, with a page, and shown in the
    /// launcher, the ones opened last on this phone first, then by name,
    /// filtered by `search`.
    static func offered(_ apps: [InstalledApp], recent: [String], search: String = "") -> [InstalledApp] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        let rank = Dictionary(recent.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return apps
            .filter { $0.fullHref != nil && AppLinks.isInLauncher($0) }
            .filter { query.isEmpty || $0.name.lowercased().contains(query) || $0.id.lowercased().contains(query) }
            .sorted { a, b in
                let ra = rank[a.id] ?? Int.max, rb = rank[b.id] ?? Int.max
                return ra != rb ? ra < rb : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
    }
}

/// The chosen app as a quiet chip whose × makes the draft a plain topic chat
/// again, or a dashed Choose app that opens the list.
struct NewTopicAppChip: View {
    let workspace: Workspace
    var disabled = false
    @State private var picking = false

    var body: some View {
        Group {
            if let app = workspace.newTopicApp {
                HStack(spacing: 6) {
                    AppIcon(app: app, backend: workspace.backend, size: 16)
                    Text(verbatim: app.name)
                        .romeFont(13, .medium)
                        .lineLimit(1)
                    Button { workspace.newTopicApp = nil } label: {
                        Image(systemName: "xmark")
                            .romeFont(10, .bold)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(disabled)
                    .accessibilityLabel(NewTopicAppCopy.remove(app.name))
                }
                .foregroundStyle(Palette.sub)
                .padding(.leading, 8)
                .padding(.trailing, 4)
                .frame(minHeight: 30)
                .background(Palette.elevated.opacity(0.7), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .hairline(radius: 8)
                .accessibilityIdentifier("new-topic-app")
            } else {
                Button { picking = true } label: {
                    Label(NewTopicAppCopy.choose, systemImage: "plus")
                        .labelStyle(.titleAndIcon)
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.sub)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 30)
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Palette.sub.opacity(0.4), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressScaleStyle())
                .disabled(disabled)
                .accessibilityIdentifier("choose-app")
            }
        }
        .sheet(isPresented: $picking) {
            AppPickerSheet(workspace: workspace) { picked in
                workspace.newTopicApp = picked
            }
        }
    }
}

/// The apps a new topic chat can be with, searchable, the ones opened last first.
struct AppPickerSheet: View {
    let workspace: Workspace
    let onPick: (InstalledApp) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var apps: [InstalledApp]?
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List {
                if let apps {
                    let offered = NewTopicAppCopy.offered(apps, recent: RecentApps(host: workspace.host).ids(), search: search)
                    if offered.isEmpty {
                        Text(verbatim: NewTopicAppCopy.none)
                            .foregroundStyle(Palette.sub)
                    }
                    ForEach(offered) { app in
                        Button {
                            onPick(app)
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                AppIcon(app: app, backend: workspace.backend, size: 28)
                                Text(verbatim: app.name)
                                    .romeFont(16)
                                    .foregroundStyle(Palette.fg)
                                    .lineLimit(1)
                            }
                        }
                    }
                } else {
                    Spinner(size: 18, color: Palette.sub).frame(maxWidth: .infinity)
                }
            }
            .searchable(text: $search, prompt: Text(verbatim: NewTopicAppCopy.search))
            .navigationTitle(NewTopicAppCopy.choose)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .task {
            apps = workspace.appsCache
            if let fresh = try? await workspace.backend.apps() {
                apps = fresh
                // The chat it starts is listed with its app's glyph.
                workspace.keepMarks(fresh)
            }
            if apps == nil { apps = [] }
        }
    }
}
