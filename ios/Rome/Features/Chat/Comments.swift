import SwiftUI

// Comments on selected text (docs/domains/chats.md#comment): Ask Rome on a
// selection opens a note card, Add puts the comment beside the reply bar as a
// chip, and the next send carries it. The sent message shows each comment at
// the top of its bubble.

/// The note card asked for: a new comment from Ask Rome, or a chip's own.
struct AskRomeRequest: Identifiable, Equatable {
    var comment: CommentDraft
    /// A chip opened it: Save and Delete instead of Add.
    let editing: Bool
    var id: UUID { comment.id }
}

/// The words for comments, kept apart from the views so tests read them.
enum CommentCopy {
    static var askRome: String { String(localized: "Ask Rome") }
    static var placeholder: String { String(localized: "Ask Rome about this…") }
    static var noNote: String { String(localized: "No comment, just the quote") }

    /// What a chip shows: the note, else the first quote's line, after the
    /// app's name for text selected in an app.
    static func chip(_ comment: CommentDraft) -> String {
        let note = comment.note.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = !note.isEmpty ? note : comment.quotes.first.map { MessagePart.ReplyQuote(messageId: $0.messageId, author: $0.author, name: $0.name, text: $0.text).line } ?? noNote
        return comment.app.map { "\($0.name) · \(text)" } ?? text
    }

    /// A quote's line, an automation's or an app's named first.
    static func quoteLine(_ quote: MessagePart.ReplyQuote) -> String {
        if quote.author == "automated" { return "\(quote.name ?? String(localized: "Automation")) · \(quote.line)" }
        if quote.author == CommentDraft.App.author, let name = quote.name { return "\(name) · \(quote.line)" }
        return quote.line
    }
}

/// The comments waiting for the next send, as chips above the composer: a
/// tap opens one's card, ✕ drops it.
struct CommentChips: View {
    let store: TranscriptStore

    var body: some View {
        if !store.comments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(store.comments) { comment in
                        HStack(spacing: 6) {
                            Button { store.editComment(comment.id) } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "text.bubble")
                                        .romeFont(12)
                                        .accessibilityHidden(true)
                                    Text(verbatim: CommentCopy.chip(comment))
                                        .romeFont(13)
                                        .lineLimit(1)
                                        .frame(maxWidth: 180, alignment: .leading)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(Text("Edit comment"))
                            .accessibilityValue(Text(verbatim: CommentCopy.chip(comment)))
                            Button { store.removeComment(comment.id) } label: {
                                Image(systemName: "xmark")
                                    .romeFont(11, .semibold)
                                    .frame(width: 26, height: 26)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(PressScaleStyle())
                            .accessibilityLabel(Text("Remove comment"))
                        }
                        .foregroundStyle(Palette.sub)
                        .padding(.leading, 12)
                        .padding(.trailing, 2)
                        .frame(minHeight: 34)
                        .glassSurface(Capsule(), frost: Frost.composer)
                    }
                }
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

/// The note card: the quotes, a note field, and Add, or Save and Delete for
/// a comment already in the composer.
struct AskRomeCard: View {
    let request: AskRomeRequest
    /// Add, or Done on a chip's card, with the note as written.
    let save: @MainActor (CommentDraft) -> Void
    /// Delete on a chip's card.
    var remove: @MainActor (UUID) -> Void = { _ in }
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    CommentQuotes(quotes: request.comment.part.quotes, lines: 4, tone: .card)
                    TextField(CommentCopy.placeholder, text: $note, axis: .vertical)
                        .romeFont(16)
                        .lineLimit(3...8)
                        .focused($focused)
                        .padding(12)
                        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .hairline(radius: 12)
                    if request.editing {
                        Button(role: .destructive) {
                            remove(request.comment.id)
                            dismiss()
                        } label: {
                            Label("Remove comment", systemImage: "trash")
                                .romeFont(15)
                        }
                    }
                }
                .padding(20)
            }
            .navigationTitle(request.editing ? String(localized: "Edit comment") : CommentCopy.askRome)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(request.editing ? String(localized: "Done") : String(localized: "Add")) {
                        var comment = request.comment
                        comment.note = note.trimmingCharacters(in: .whitespacesAndNewlines)
                        save(comment)
                        dismiss()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            note = request.comment.note
            focused = true
        }
    }
}

/// The quotes of a comment, one block per message, each a muted bar-led
/// quote cut to `lines` lines.
struct CommentQuotes: View {
    enum Tone { case sent, card }

    let quotes: [MessagePart.ReplyQuote]
    var lines = 3
    var tone: Tone = .sent

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(quotes.enumerated()), id: \.offset) { _, quote in
                Text(verbatim: CommentCopy.quoteLine(quote))
                    .romeFont(13)
                    .lineLimit(lines)
                    .foregroundStyle(tone == .sent ? Palette.onPrimary.opacity(0.82) : Palette.sub)
                    .padding(.leading, 8)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(tone == .sent ? Palette.onPrimary.opacity(0.4) : Palette.sub.opacity(0.4))
                            .frame(width: 2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// The comments a sent message carries, at the top of its bubble: each
/// one's quotes, then its note after a speech bubble.
struct SentComments: View {
    let comments: [MessagePart.CommentPart]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(comments.enumerated()), id: \.offset) { _, comment in
                VStack(alignment: .leading, spacing: 4) {
                    CommentQuotes(quotes: comment.quotes)
                    if !comment.note.isEmpty {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            Image(systemName: "text.bubble")
                                .romeFont(12)
                                .opacity(0.8)
                                .accessibilityHidden(true)
                            Text(verbatim: comment.note)
                                .romeFont(15)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .foregroundStyle(Palette.onPrimary)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// The message a selection's Ask Rome comments on. Equal while the message
/// and its chat are, so it never redraws a row.
struct AskRomeTarget: Equatable {
    let messageId: String
    let store: TranscriptStore

    nonisolated static func == (lhs: AskRomeTarget, rhs: AskRomeTarget) -> Bool {
        lhs.messageId == rhs.messageId && lhs.store === rhs.store
    }

    @MainActor func ask(_ text: String) { store.askRome(messageId: messageId, text: text) }
}

extension EnvironmentValues {
    /// Ask Rome on text selected in the bubble's message; nil where a
    /// selection takes no comment.
    @Entry var askRome: AskRomeTarget? = nil
}

extension View {
    /// The note card, once Ask Rome or a chip asks for it.
    func askRomeCard(_ store: TranscriptStore?) -> some View {
        modifier(AskRomeCardModifier(store: store))
    }
}

private struct AskRomeCardModifier: ViewModifier {
    let store: TranscriptStore?

    func body(content: Content) -> some View {
        if let store {
            @Bindable var store = store
            content.sheet(item: $store.askingRome) { request in
                AskRomeCard(request: request, save: { store.saveComment($0) }, remove: { store.removeComment($0) })
            }
        } else {
            content
        }
    }
}
