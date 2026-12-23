import SwiftUI

/// Picks the chat for what another app shared.
struct SendToScreen: View {
    enum Target: Equatable {
        case newChat, main
        case topic(String)
    }

    let workspace: Workspace
    /// The open Rome's name, when the account has several.
    let rome: String?
    let onPick: (Target) -> Void
    let onClose: () -> Void

    @State private var query = ""
    @FocusState private var focused: Bool

    /// The chats that take a message: one on a connection only reads here.
    static func chats(_ all: [ConciergeChat], matching query: String) -> [ConciergeChat] {
        all.filter { $0.connection == nil && matches(TopicChatsStore.title($0), query) }
    }

    static func matches(_ name: String, _ query: String) -> Bool {
        let query = query.trimmingCharacters(in: .whitespaces)
        return query.isEmpty || name.localizedCaseInsensitiveContains(query)
    }

    var body: some View {
        let topics = workspace.topics
        let searching = !query.trimmingCharacters(in: .whitespaces).isEmpty
        let main = Self.matches(String(localized: "Chat"), query)
        let chats = Self.chats(topics.chats, matching: query)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                if !searching {
                    DrawerItem(title: "New chat", selected: false, action: { onPick(.newChat) }) { Image(systemName: "plus") }
                }
                if main {
                    DrawerItem(title: "Chat", selected: false, action: { onPick(.main) }) { Image(systemName: "bubble.left") }
                }
                if !searching, !chats.isEmpty {
                    Rectangle().fill(Palette.hair).frame(height: 0.5).padding(.horizontal, 12).padding(.top, 14)
                    Text("Topic chats")
                        .romeFont(13, .semibold)
                        .foregroundStyle(Palette.sub)
                        .padding(.horizontal, 12)
                        .padding(.top, 14)
                        .padding(.bottom, 6)
                        .accessibilityAddTraits(.isHeader)
                }
                ForEach(chats) { chat in
                    TopicItem(chat: chat, selected: false, pinned: topics.isPinned(chat.id), showsUnread: false, ground: Palette.bg, app: chat.appId.map { workspace.installedApp($0, name: chat.appMain == true ? chat.name : nil) }, backend: workspace.backend) {
                        onPick(.topic(chat.id))
                    }
                }
                if !topics.loaded {
                    Spinner(size: 20, color: Palette.sub).frame(maxWidth: .infinity).padding(.top, 24)
                } else if searching, !main, chats.isEmpty {
                    Text("No matching chats")
                        .romeFont(17)
                        .foregroundStyle(Palette.sub)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 48)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 24)
            .readableColumn()
        }
        .scrollDismissesKeyboard(.immediately)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 8) {
                HStack {
                    GlassCircleButton(accessibilityLabel: "Close", action: onClose) {
                        Image(systemName: "xmark").romeFont(16, .semibold)
                    }
                    PlainHeaderTitle(title: rome.map { Text("Send to \($0)") } ?? Text("Send to"), size: PlainHeaderTitle.secondarySize)
                    Color.clear.frame(width: 44, height: 44)
                }
                .padding(.horizontal, 12)
                .padding(.top, 4)
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").romeFont(16, .medium)
                    TextField("Search", text: $query)
                        .romeFont(17)
                        .foregroundStyle(Palette.fg)
                        .focused($focused)
                        .submitLabel(.search)
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                            .accessibilityLabel("Clear")
                    }
                }
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, 14)
                .frame(height: 42)
                .background(Palette.drawerField, in: Capsule())
                .contentShape(Capsule())
                .onTapGesture { focused = true }
                .padding(.horizontal, 16)
                .readableColumn()
            }
            .padding(.bottom, 10)
            .background(Palette.bg)
        }
        .background(Palette.bg.ignoresSafeArea())
        // The drawer's list may be hours old.
        .onAppear { topics.refresh() }
    }
}
