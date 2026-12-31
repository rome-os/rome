import SwiftUI

// A topic chat's working folders (docs/domains/chats.md#working-folder): the
// projects or computer folders the Concierge starts the chat's tasks in.
// A new topic chat picks them on its blank page; once the chat exists, the
// message field's + menu opens them (ChatFolders.swift).

/// The working folders a new topic chat's blank page picked, per instance,
/// kept on this phone until the first message starts the chat with them.
struct NewTopicFolders {
    static let prefix = "newTopicFolders."

    let host: String
    var defaults: UserDefaults = .standard

    func load() -> [WorkingFolder] {
        guard let data = defaults.data(forKey: Self.prefix + host) else { return [] }
        return (try? JSONDecoder().decode([WorkingFolder].self, from: data)) ?? []
    }

    func save(_ folders: [WorkingFolder]) {
        if folders.isEmpty {
            defaults.removeObject(forKey: Self.prefix + host)
        } else {
            defaults.set(try? JSONEncoder().encode(folders), forKey: Self.prefix + host)
        }
    }

    /// Sign-out, or another account: the folders were that account's pick.
    static func removeAll(defaults: UserDefaults = .standard) {
        defaults.removeKeys(prefix: prefix)
    }
}

extension [WorkingFolder] {
    /// The list with `folder` added once, at the end.
    func adding(_ folder: WorkingFolder) -> [WorkingFolder] {
        contains { $0.same(folder) } ? self : self + [folder]
    }
}

/// The words for working folders, kept apart from the views so tests read them.
enum WorkingFolderCopy {
    static var add: String { String(localized: "Add working folder") }
    /// Where Rome's own projects are, the picker's first place.
    static var romeCloud: String { String(localized: "Rome Cloud") }

    /// What the + menu says under Working folders: the first folder's name and
    /// how many more there are, or None. nil until the list is read.
    static func summary(_ folders: [WorkingFolder]?) -> String? {
        guard let folders else { return nil }
        guard let first = folders.first else { return String(localized: "None") }
        let more = folders.count > 1 ? " +\(folders.count - 1)" : ""
        // A system menu wraps a long line: the name is cut, never the count.
        return MenuTitle.oneLine(first.name, width: MenuTitle.width - 30) + more
    }

    /// Where a folder is, under its name in the list. A project inside another
    /// says its path: two of them can have the same name.
    static func place(_ folder: WorkingFolder) -> String {
        if folder.kind == .device { return "\(folder.deviceName ?? "") · \(folder.path)" }
        return folder.path == folder.name ? romeCloud : "\(romeCloud) · \(folder.path)"
    }

    /// What VoiceOver says for a folder's remove button.
    static func remove(_ folder: WorkingFolder) -> String {
        if folder.kind == .device, let device = folder.deviceName {
            return String(localized: "Remove \(folder.name) on \(device)")
        }
        return String(localized: "Remove \(folder.path)")
    }
}

/// A new topic chat's working folders on its blank page: quiet chips, each
/// with its remove button, and a dashed Add. It shows with nothing to pick
/// too, where Add opens on New Project.
struct NewTopicFolderRow: View {
    let workspace: Workspace
    var disabled = false
    @State private var picking = false

    var body: some View {
        let folders = workspace.newTopicFolders
        LeadingFlow(spacing: 8) {
            ForEach(folders) { folder in
                WorkingFolderChip(folder: folder, disabled: disabled) {
                    workspace.newTopicFolders = folders.filter { !$0.same(folder) }
                }
            }
            Button { picking = true } label: {
                Label(WorkingFolderCopy.add, systemImage: "plus")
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
        }
        .sheet(isPresented: $picking) {
            WorkingFolderPicker(backend: workspace.backend) { picked in
                workspace.newTopicFolders = workspace.newTopicFolders.adding(picked)
            }
        }
    }
}

/// One working folder as a quiet chip: a folder icon, its name, the computer
/// as a small tag, and a remove button.
struct WorkingFolderChip: View {
    let folder: WorkingFolder
    var disabled = false
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "folder")
                .romeFont(12, .medium)
                .accessibilityHidden(true)
            Text(verbatim: folder.name)
                .romeFont(13, .medium)
                .lineLimit(1)
                .truncationMode(.middle)
            if folder.kind == .device, let device = folder.deviceName {
                Label(device, systemImage: "laptopcomputer")
                    .labelStyle(.titleAndIcon)
                    .romeFont(11, .medium)
                    .lineLimit(1)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Palette.sub.opacity(0.12), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .romeFont(10, .bold)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .accessibilityLabel(WorkingFolderCopy.remove(folder))
        }
        .foregroundStyle(Palette.sub)
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(minHeight: 30)
        .background(Palette.elevated.opacity(0.7), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .hairline(radius: 8)
    }
}

/// A level of the working folder picker past its first one.
enum FolderPickerRoute: Hashable {
    /// Rome Cloud's projects.
    case rome
    /// A folder on a computer; a nil path is the computer's own start, its home folder.
    case device(ChatLocations.Device, path: String?)
}

/// Picks one working folder, as the web's picker does: it starts at Rome
/// Cloud and each computer, then lists Rome Cloud's projects or a computer's
/// folders a level at a time. With no computer it lists the projects at
/// once, and with no project either it opens on New Project. The default
/// project is no folder, so it is not offered.
struct WorkingFolderPicker: View {
    let backend: RomeBackend
    /// The levels it opens on; the snapshot pass shows each one.
    var initialRoutes: [FolderPickerRoute] = []
    let onPick: (WorkingFolder) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var locations: ChatLocations?
    @State private var failed = false
    @State private var routes: [FolderPickerRoute] = []
    @State private var search = ""

    var body: some View {
        NavigationStack(path: $routes) {
            first
                .navigationTitle(WorkingFolderCopy.add)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                }
                .navigationDestination(for: FolderPickerRoute.self) { route in
                    switch route {
                    case .rome:
                        ProjectPickerList(backend: backend, locations: $locations, onPick: pick)
                            .navigationTitle("Rome Cloud")
                            .navigationBarTitleDisplayMode(.inline)
                    case .device(let device, let path):
                        DeviceFolderBrowser(backend: backend, device: device, path: path, onOpen: { routes.append(.device(device, path: $0)) }) { picked in
                            pick(.device(device.id, name: device.name, path: picked))
                        }
                    }
                }
        }
        .task {
            routes = initialRoutes
            do { locations = try await backend.chatLocations() } catch { failed = true }
        }
    }

    private func pick(_ folder: WorkingFolder) {
        onPick(folder)
        dismiss()
    }

    @ViewBuilder private var first: some View {
        if let locations, (locations.devices ?? []).isEmpty {
            // Nothing but Rome Cloud: its projects are the first level.
            ProjectPickerList(backend: backend, locations: $locations, startNaming: !locations.hasPlaces, onPick: pick)
        } else {
            List {
                if let locations {
                    let devices = (locations.devices ?? []).filter { WorkingFolderSearch.matches($0.name, search) }
                    let romeShown = WorkingFolderSearch.matches(WorkingFolderCopy.romeCloud, search)
                    if romeShown {
                        NavigationLink(value: FolderPickerRoute.rome) {
                            Label("Rome Cloud", systemImage: "cloud")
                                .foregroundStyle(Palette.fg)
                        }
                    }
                    ForEach(devices) { device in
                        NavigationLink(value: FolderPickerRoute.device(device, path: nil)) {
                            Label(device.name, systemImage: "laptopcomputer")
                                .foregroundStyle(Palette.fg)
                        }
                    }
                    if !romeShown && devices.isEmpty {
                        Text("Nothing matches “\(search)”.")
                            .foregroundStyle(Palette.sub)
                    }
                } else if failed {
                    Text("Couldn't load the places to pick from.")
                        .foregroundStyle(Palette.sub)
                } else {
                    HStack { Spacer(); Spinner(size: 18, color: Palette.sub); Spacer() }
                        .listRowBackground(Color.clear)
                }
            }
            .contentMargins(.top, 8, for: .scrollContent)
            .listSectionSpacing(.compact)
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search Rome Cloud and computers"))
        }
    }
}

/// Matching a search against a name, the same way at every level.
enum WorkingFolderSearch {
    static func matches(_ name: String, _ query: String) -> Bool {
        let query = query.trimmingCharacters(in: .whitespaces)
        return query.isEmpty || name.localizedCaseInsensitiveContains(query)
    }
}

/// Rome Cloud's projects, searchable, with New Project, which creates one
/// and picks it.
private struct ProjectPickerList: View {
    let backend: RomeBackend
    @Binding var locations: ChatLocations?
    /// Asks for a new project's name as it opens: there is nothing to pick.
    var startNaming = false
    let onPick: (WorkingFolder) -> Void
    @State private var search = ""
    @State private var naming = false
    @State private var name = ""
    @State private var creating = false
    @State private var failure: String?

    var body: some View {
        List {
            if let failure {
                Text(verbatim: failure)
                    .foregroundStyle(Palette.destructive)
            }
            if let locations {
                let projects = locations.pickableProjects.filter { WorkingFolderSearch.matches($0.label, search) }
                ForEach(projects, id: \.name) { project in
                    Button {
                        onPick(.project(project.name))
                    } label: {
                        Label(project.label, systemImage: "folder")
                            .foregroundStyle(Palette.fg)
                    }
                }
                if projects.isEmpty {
                    Text(search.isEmpty ? String(localized: "No projects yet.") : String(localized: "No projects match “\(search)”."))
                        .foregroundStyle(Palette.sub)
                }
            }
        }
        .contentMargins(.top, 8, for: .scrollContent)
        .listSectionSpacing(.compact)
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search projects"))
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    name = ""
                    naming = true
                } label: {
                    if creating {
                        Spinner(size: 16, color: Palette.sub)
                    } else {
                        Label("New project", systemImage: "plus")
                    }
                }
                .disabled(creating)
            }
        }
        .alert("New project", isPresented: $naming) {
            TextField("Project name", text: $name)
            Button("Cancel", role: .cancel) {}
            Button("Create") { create() }
        }
        .task {
            if startNaming {
                name = ""
                naming = true
            }
        }
    }

    private func create() {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        creating = true
        failure = nil
        Task {
            defer { creating = false }
            do {
                let project = try await backend.createProject(name: trimmed)
                locations?.projects.projects.append(project)
                onPick(.project(project.name))
            } catch APIError.server(_, let message?) where !message.isEmpty {
                failure = message
            } catch {
                failure = String(localized: "Couldn't create the project.")
            }
        }
    }
}

/// One folder on a computer: its subfolders, each opening the next level,
/// and its parent when it has one (a computer opens at its home folder).
/// Hidden folders show only when a search matches them. Use This Folder
/// stays at the bottom; New Folder creates one here and opens it.
private struct DeviceFolderBrowser: View {
    let backend: RomeBackend
    let device: ChatLocations.Device
    let path: String?
    /// Pushes another folder of this computer.
    let onOpen: (String) -> Void
    let onPick: (String) -> Void
    @State private var listing: DeviceFolderListing?
    @State private var failure: String?
    @State private var search = ""
    @State private var naming = false
    @State private var name = ""
    @State private var creating = false
    @State private var createFailure: String?

    var body: some View {
        List {
            if let listing {
                if let createFailure {
                    Text(verbatim: createFailure)
                        .foregroundStyle(Palette.destructive)
                }
                Section {
                    if let parent = listing.parent, search.isEmpty {
                        Button {
                            onOpen(parent)
                        } label: {
                            Label(Self.title(parent), systemImage: "arrow.turn.left.up")
                                .foregroundStyle(Palette.fg)
                        }
                        .accessibilityHint(Text("Parent folder"))
                    }
                    let folders = listing.folders(matching: search)
                    ForEach(folders, id: \.self) { name in
                        NavigationLink(value: FolderPickerRoute.device(device, path: Self.join(listing.path, name))) {
                            Label(name, systemImage: "folder")
                                .foregroundStyle(Palette.fg)
                        }
                    }
                    if folders.isEmpty {
                        Text(search.isEmpty ? String(localized: "No folders here.") : String(localized: "No folders match “\(search)”."))
                            .foregroundStyle(Palette.sub)
                    }
                } header: {
                    Text(verbatim: listing.path)
                        .textCase(nil)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            } else if let failure {
                Text(verbatim: failure)
                    .foregroundStyle(Palette.sub)
            } else {
                HStack { Spacer(); Spinner(size: 18, color: Palette.sub); Spacer() }
                    .listRowBackground(Color.clear)
            }
        }
        .contentMargins(.top, 4, for: .scrollContent)
        .listSectionSpacing(.compact)
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search this folder"))
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let listing {
                PrimaryButton(title: "Use this folder") { onPick(listing.path) }
                    .frame(maxWidth: Metrics.buttonWidth)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 20)
                    .padding(.top, 12)
                    .padding(.bottom, 8)
                    .background(.bar)
            }
        }
        .navigationTitle(listing.map { Self.title($0.path) } ?? device.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    name = ""
                    naming = true
                } label: {
                    if creating {
                        Spinner(size: 16, color: Palette.sub)
                    } else {
                        Label("New folder", systemImage: "folder.badge.plus")
                    }
                }
                .disabled(listing == nil || creating)
            }
        }
        .alert("New folder", isPresented: $naming) {
            TextField("Folder name", text: $name)
            Button("Cancel", role: .cancel) {}
            Button("Create") { create() }
        }
        .task {
            do {
                listing = try await backend.deviceFolder(deviceId: device.id, path: path)
            } catch {
                failure = Self.failureText(error)
            }
        }
    }

    private func create() {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let listing, !trimmed.isEmpty else { return }
        creating = true
        createFailure = nil
        Task {
            defer { creating = false }
            do {
                let created = try await backend.createDeviceFolder(deviceId: device.id, parent: listing.path, name: trimmed)
                onOpen(created)
                // Back here, the new folder is in the list.
                if let fresh = try? await backend.deviceFolder(deviceId: device.id, path: listing.path) { self.listing = fresh }
            } catch {
                createFailure = Self.createFailureText(error)
            }
        }
    }

    /// The path's last part, or the path itself at a root.
    static func title(_ path: String) -> String {
        WorkingFolder(kind: .device, path: path).name
    }

    /// A child path, with the separator the device's path uses.
    static func join(_ parent: String, _ name: String) -> String {
        let separator = parent.contains("\\") && !parent.contains("/") ? "\\" : "/"
        return parent.hasSuffix(separator) ? parent + name : parent + separator + name
    }

    static func failureText(_ error: Error) -> String {
        if case APIError.server(_, let code?) = error, code == "offline" {
            return String(localized: "This computer is offline.")
        }
        return String(localized: "Couldn't open this folder.")
    }

    static func createFailureText(_ error: Error) -> String {
        guard case APIError.server(_, let code?) = error else {
            return String(localized: "Couldn't create the folder.")
        }
        switch code {
        case "already_exists": return String(localized: "Something with this name is already here.")
        case "invalid_name": return String(localized: "A folder name can't contain / or \\.")
        case "upgrade_required": return String(localized: "Update rome-node on this computer to create folders.")
        case "offline": return String(localized: "This computer is offline.")
        case "permission_denied": return String(localized: "This computer's user can't create folders here.")
        default: return String(localized: "Couldn't create the folder.")
        }
    }
}

/// Lays its views out in lines from the leading edge, wrapping where the
/// width runs out.
private struct LeadingFlow: Layout {
    var spacing: CGFloat

    private func place(_ sizes: [CGSize], width: CGFloat) -> (points: [CGPoint], size: CGSize) {
        var points: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var lineHeight: CGFloat = 0
        var widest: CGFloat = 0
        for size in sizes {
            if x > 0, x + size.width > width {
                x = 0
                y += lineHeight + spacing
                lineHeight = 0
            }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            lineHeight = max(lineHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (points, CGSize(width: widest, height: y + lineHeight))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let sizes = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)) }
        return place(sizes, width: width).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = subviews.map { $0.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)) }
        let points = place(sizes, width: bounds.width).points
        for (index, subview) in subviews.enumerated() {
            subview.place(at: CGPoint(x: bounds.minX + points[index].x, y: bounds.minY + points[index].y), proposal: ProposedViewSize(sizes[index]))
        }
    }
}
