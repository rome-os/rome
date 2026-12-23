import SwiftUI

/// The picked turns' files in one row over Create link: how many go with the
/// link, their names, and how many cannot. A tap opens the list. Nothing
/// shows when the turns link to no file.
struct ShareFilesRow: View {
    @Bindable var share: ChatShareFlow

    var body: some View {
        if share.filesFailed {
            row(icon: "exclamationmark.triangle", action: share.listFiles) {
                Text("Couldn't check the files")
            } detail: {
                Text("A link made now carries none.")
            } trailing: {
                Text("Try again").romeFont(14, .medium).foregroundStyle(Palette.primary)
            }
        } else if !share.files.isEmpty {
            row(icon: "doc.on.doc") {
                share.showingFiles = true
            } title: {
                Text("\(share.includedFiles.count) files go with the link")
            } detail: {
                detail
            } trailing: {
                Image(systemName: "chevron.up")
                    .romeFont(12, .semibold)
                    .foregroundStyle(Palette.sub)
            }
            .accessibilityIdentifier("share-files")
            .sheet(isPresented: $share.showingFiles) {
                ShareFilesSheet(share: share)
                    .presentationDetents([.medium, .large])
                    .presentationBackground(Palette.sheet)
            }
        }
    }

    @ViewBuilder private var detail: some View {
        if share.refusedFiles > 0 {
            Text("\(share.refusedFiles) can't be shared")
        } else if !share.includedFiles.isEmpty {
            Text(verbatim: share.includedFiles.map(\.name).formatted(.list(type: .and)))
        }
    }

    private func row(
        icon: String, action: @escaping () -> Void,
        @ViewBuilder title: () -> some View, @ViewBuilder detail: () -> some View, @ViewBuilder trailing: () -> some View
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .romeFont(16)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    title().romeFont(15, .medium).foregroundStyle(Palette.fg)
                    detail().romeFont(13).foregroundStyle(Palette.sub)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                trailing()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressScaleStyle(scale: 0.98))
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), interactive: true)
    }
}

/// The picked turns' files: the ones that can go with the link, each with its
/// check, then the ones that cannot, with why.
struct ShareFilesSheet: View {
    let share: ChatShareFlow
    @Environment(\.dismiss) private var dismiss

    private var ordered: [ChatShareFile] {
        share.files.filter { $0.reason == nil } + share.files.filter { $0.reason != nil }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Files").romeFont(24, .bold).tracking(-0.6)
                        .accessibilityAddTraits(.isHeader)
                    Spacer()
                    SheetCloseButton { dismiss() }
                }
                VStack(spacing: 0) {
                    ForEach(ordered) { file in
                        if file.id != ordered.first?.id {
                            Divider().padding(.leading, 50)
                        }
                        ShareFileRow(file: file, hint: share.files.sameNameHint(file), included: share.isIncluded(file)) {
                            share.toggle(file)
                        }
                    }
                }
                .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .hairline(radius: 16)
                Text("Anyone with the link can open a copy of each file as it is now.")
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
                    .padding(.horizontal, 16)
            }
            .padding(20)
        }
    }
}

extension [ChatShareFile] {
    /// What tells `file` from others of its name, as on the web: a project
    /// file's folder, else its place among them. Nil when its name is its own.
    func sameNameHint(_ file: ChatShareFile) -> String? {
        let same = filter { $0.name == file.name }
        guard same.count > 1, let place = same.firstIndex(where: { $0.id == file.id }) else { return nil }
        let parts = (file.link ?? "").split(separator: "/")
        if parts.count > 2, parts[0] == "projects" {
            return parts[1..<(parts.count - 1)].joined(separator: "/")
        }
        return String(localized: "No. \(place + 1)")
    }
}

private struct ShareFileRow: View {
    let file: ChatShareFile
    let hint: String?
    let included: Bool
    let toggle: () -> Void

    var body: some View {
        if let reason = file.reason {
            content(detail: Text(Self.explanation(reason)), muted: true)
                .accessibilityElement(children: .combine)
        } else {
            Button(action: toggle) {
                content(detail: file.size.map { Text($0.formatted(.byteCount(style: .file))) }, muted: false)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(included ? [.isSelected] : [])
        }
    }

    private func content(detail: Text?, muted: Bool) -> some View {
        HStack(spacing: 12) {
            Image(systemName: ChatOutputType(name: file.name, kind: file.previewKind).symbol)
                .romeFont(16)
                .foregroundStyle(Palette.sub)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: file.name)
                    .romeFont(16)
                    .foregroundStyle(muted ? Palette.sub : Palette.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let detail {
                    (hint.map { Text(verbatim: "\($0) · ") + detail } ?? detail)
                        .romeFont(13).foregroundStyle(Palette.sub)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !muted {
                ShareCheckCircle(on: included).accessibilityHidden(true)
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.vertical, 10)
    }

    /// Why a file cannot go with a link, in the web's words.
    static func explanation(_ reason: String) -> LocalizedStringKey {
        switch reason {
        case "memory": return "In Rome's memory, which is never shared"
        case "unknown_source": return "Rome can't tell which file this is a copy of"
        case "missing": return "The file is gone"
        case "too_large": return "Larger than 100 MB"
        case "on_connection": return "Files in this chat can't be shared"
        case "outside_projects": return "Leads outside the projects folder"
        case "sensitive": return "May hold passwords or keys"
        case "folder": return "A folder can't go with the link"
        case "not_on_rome": return "Not in Rome's project files, such as a file on your computer"
        default: return "This file can't be shared"
        }
    }
}
