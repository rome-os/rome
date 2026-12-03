import SwiftUI

/// One member of the team: their email, and whether they have signed in.
struct TeamMember: Identifiable, Hashable, Sendable {
    let email: String
    /// Whether they have signed in at least once; nil when the instance
    /// cannot say.
    let signedIn: Bool?

    var id: String { email }

    static func list(_ team: TeamMembers) -> [TeamMember] {
        let joined = team.joined.map { Set($0) }
        return team.cloudEmailAccess.map { email in TeamMember(email: email, signedIn: joined?.contains(email)) }
    }
}

/// The people this Rome was shared with, as Settings › Team on the web lists
/// them. Here they can only be removed; inviting stays on the web. Contract:
/// docs/design/access.md.
@Observable
@MainActor
final class TeamStore {
    /// The members, in the instance's order; nil until they load.
    private(set) var members: [TeamMember]?
    private(set) var failed = false
    /// The member being removed, until the instance answers.
    private(set) var removing: String?
    /// The member the instance refused to remove, until the next removal.
    private(set) var removeFailed: String?

    @ObservationIgnored private let backend: RomeBackend

    init(backend: RomeBackend) {
        self.backend = backend
    }

    func load() async {
        failed = false
        do {
            members = TeamMember.list(try await backend.team())
        } catch {
            if members == nil { failed = true }
        }
    }

    /// Removes one member on the instance, then reads the team again, so the
    /// page shows what the instance holds: someone who joined meanwhile
    /// appears, and a member the instance kept stays.
    func remove(_ member: TeamMember) async {
        guard removing == nil else { return }
        removing = member.email
        removeFailed = nil
        do {
            try await backend.removeMember(email: member.email)
            members?.removeAll { $0.id == member.id }
        } catch {
            removeFailed = member.email
        }
        // Busy until the page shows what the instance holds, so a second
        // removal never races this reload.
        await load()
        removing = nil
    }
}

/// The Settings row that opens Team.
struct TeamRow: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            SettingsRow(systemImage: "person.2", title: "Team", last: true) {
                Image(systemName: "chevron.right")
                    .romeFont(13, .semibold)
                    .foregroundStyle(Palette.sub)
            }
        }
        .buttonStyle(RowPressStyle())
    }
}

/// Settings' Team page: every member, each with Remove behind a confirmation,
/// as on the web. A page pushed in Settings, like Shared links.
struct TeamScreen: View {
    @State private var store: TeamStore
    /// The member whose removal waits for a confirmation.
    @State private var confirming: TeamMember?

    init(backend: RomeBackend) {
        _store = State(initialValue: TeamStore(backend: backend))
    }

    var body: some View {
        VStack(spacing: 0) {
            if let members = store.members {
                if members.isEmpty {
                    empty
                } else {
                    list(members)
                }
            } else if store.failed {
                failed
            } else {
                Spacer()
                Spinner(size: 20, color: Palette.sub)
                Spacer()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .softTopScrollEdge()
        .floatingTopBar { PageHeader(title: "Team", inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .task { await store.load() }
        // An alert, not an action sheet, as Sign out: on current iOS an action
        // sheet opens as a popover at the button and drops Cancel.
        .alert(
            confirming.map { Text("Remove \($0.email)?") } ?? Text(verbatim: ""),
            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
            presenting: confirming
        ) { member in
            Button("Remove", role: .destructive) { Task { await store.remove(member) } }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("They lose access to this Rome at once. Every pending invite link ends too, so send new ones to anyone still invited.")
        }
    }

    private func list(_ members: [TeamMember]) -> some View {
        List {
            if let email = store.removeFailed {
                Text("Couldn't remove \(email).")
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.destructive)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            Section {
                ForEach(members) { member in
                    TeamMemberRow(member: member, removing: store.removing == member.email, busy: store.removing != nil) {
                        confirming = member
                    }
                    .listRowBackground(Palette.elevated)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 8))
                }
            } header: {
                // As Settings' own group headers.
                Text("Members")
                    .romeFont(13, .medium)
                    .foregroundStyle(Palette.sub)
                    .textCase(nil)
            } footer: {
                Text("Everyone on the team can see and do everything in this Rome, including inviting and removing members.")
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
            }
        }
        .listStyle(.insetGrouped)
        // Right under the header: the grouped list's own top margin is far
        // taller.
        .contentMargins(.top, 4, for: .scrollContent)
        .listSectionSpacing(.compact)
        .scrollContentBackground(.hidden)
        .animation(.easeOut(duration: 0.2), value: members)
    }

    private var empty: some View {
        VStack(spacing: 8) {
            Spacer()
            Image(systemName: "person.2")
                .romeFont(22, .semibold)
                .foregroundStyle(Palette.sub)
                .frame(width: 52, height: 52)
                .background(Palette.fillStrong, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            Text("No one else yet")
                .romeFont(17, .semibold)
                .padding(.top, 6)
            Text("People you invite to this Rome show here.")
                .romeFont(15)
                .foregroundStyle(Palette.sub)
                .multilineTextAlignment(.center)
            Spacer()
            Spacer()
        }
        .padding(.horizontal, 32)
    }

    private var failed: some View {
        VStack(spacing: 12) {
            Spacer()
            Text("Couldn't load the team.")
                .romeFont(15)
                .foregroundStyle(Palette.sub)
            Button("Try again") { Task { await store.load() } }
                .romeFont(15, .semibold)
                .foregroundStyle(Palette.primaryText)
            Spacer()
            Spacer()
        }
    }
}

/// One member: their initial, their email, a line when they have not signed
/// in yet, and a menu with Remove.
private struct TeamMemberRow: View {
    let member: TeamMember
    /// This member is being removed.
    let removing: Bool
    /// Some member is being removed: no second removal starts meanwhile.
    let busy: Bool
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            InitialAvatar(text: member.email, size: 32)
            VStack(alignment: .leading, spacing: 2) {
                // An email keeps its start and its domain.
                Text(verbatim: member.email)
                    .romeFont(16, .medium)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                // Only who has not signed in yet is marked, as the web's
                // warning pill marks them.
                if member.signedIn == false {
                    Text("Not signed in yet")
                        .romeFont(13)
                        .foregroundStyle(Palette.sub)
                        .lineLimit(1)
                }
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
            if removing {
                Spinner(size: 16, color: Palette.sub)
                    .frame(width: 44, height: 44)
            } else {
                Menu {
                    Button(role: .destructive, action: onRemove) {
                        Label("Remove", systemImage: "person.badge.minus")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .romeFont(15, .semibold)
                        .foregroundStyle(Palette.sub)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .disabled(busy)
                .accessibilityLabel(Text("Actions for \(member.email)"))
            }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
