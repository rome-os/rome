import SwiftUI

/// What the main Chat and a topic chat show before their first message, the
/// web's blank page on a phone: the mascot, a hello and the chat's headline,
/// resting on the composer. `below` holds a new topic chat's working folders.
struct BlankChatGreeting<Below: View>: View {
    let headline: String
    /// Who is signed in, as their account names them.
    let name: String?
    @ViewBuilder var below: Below

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Spacer(minLength: 0)
            MascotMark(ink: Palette.fg, screen: Palette.bg)
                .frame(width: 36)
                .accessibilityHidden(true)
            Text(verbatim: BlankChatCopy.greeting(name))
                .romeFont(26, design: .serif)
                .foregroundStyle(Palette.sub)
                .padding(.top, 18)
            Text(verbatim: headline)
                .romeFont(34, design: .serif)
                .tracking(-0.6)
                .foregroundStyle(Palette.fg)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            below
                .padding(.top, 20)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension BlankChatGreeting where Below == EmptyView {
    init(headline: String, name: String?) {
        self.init(headline: headline, name: name) { EmptyView() }
    }
}

/// When a chat shows the blank page: only once a read showed it empty, a
/// message being sent counting as something in it, so never under a
/// failed load.
enum BlankChatPage {
    static func shows(loaded: Bool, empty: Bool) -> Bool { loaded && empty }

    static func shows(loaded: Bool, rows: [TranscriptRow]) -> Bool { shows(loaded: loaded, empty: rows.isEmpty) }
}

/// The blank page's words, kept apart from the view so tests read them.
enum BlankChatCopy {
    static var mainHeadline: String { String(localized: "What should we get done?") }
    static var topicHeadline: String { String(localized: "What's this topic about?") }

    /// "Hi Ada," by the first word of the account's name, or "Welcome," when
    /// it has none, or only an email address.
    static func greeting(_ name: String?) -> String {
        let first = name?.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isWhitespace).first.map(String.init)
        guard let first, !first.isEmpty, !first.contains("@") else { return String(localized: "Welcome,") }
        return String(localized: "Hi \(first),")
    }
}
