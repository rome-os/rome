import SwiftUI

/// A reply the guardian reports from its long-press menu (App Review
/// guideline 1.2). It goes out as feedback, the channel Settings' Send
/// feedback uses, so it lands in the Rome team's triage with no new service.
struct ReportTarget: Identifiable, Equatable {
    let chatId: String
    let messageId: String
    let text: String

    var id: String { messageId }

    /// The server caps feedback at 4,000 characters (`FEEDBACK_BODY_MAX`).
    static let bodyLimit = 4_000

    /// The feedback's text: what it is, the note, the ids, then the reply,
    /// cut to fit.
    func body(note: String) -> String {
        let note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let head = [
            "Reported reply (iOS)",
            "Reason: \(note.isEmpty ? "none given" : note)",
            "Chat: \(chatId)",
            "Message: \(messageId)",
            "",
            "",
        ].joined(separator: "\n")
        let room = max(0, Self.bodyLimit - head.count)
        let reply = text.count > room ? String(text.prefix(max(0, room - 1))) + "…" : text
        return String((head + reply).prefix(Self.bodyLimit))
    }

    /// The ids again, as fields, for triage to read without parsing the text.
    var context: [String: JSONValue] {
        ["kind": .string("report"), "chatId": .string(chatId), "messageId": .string(messageId)]
    }
}

/// The Report sheet: the reply, an optional note, and Report.
struct ReportSheet: View {
    let target: ReportTarget
    let send: (String) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var sending = false
    @State private var sent = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Report reply").romeFont(24, .bold).tracking(-0.6)
                Spacer()
                SheetCloseButton { dismiss() }
            }
            if sent {
                VStack(spacing: 10) {
                    StatusGlyph(tone: .done, size: 36)
                    Text("Reported. Thank you.").romeFont(17, .semibold)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .transition(.opacity.combined(with: .scale(scale: 0.95)))
            } else {
                Text(verbatim: target.text)
                    .romeFont(15)
                    .foregroundStyle(Palette.sub)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .hairline(radius: 16)
                    .accessibilityLabel(Text("Reply: \(target.text)"))
                TextField("What's wrong with it? (optional)", text: $note, axis: .vertical)
                    .romeFont(16)
                    .lineLimit(2...5)
                    .padding(14)
                    .background(Palette.elevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .hairline(radius: 16)
                    .accessibilityIdentifier("report-note")
                Text("The Rome team gets this reply and your note.")
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
                if failed {
                    Text("Could not send. Please try again.")
                        .romeFont(13, .medium)
                        .foregroundStyle(Palette.destructive)
                }
                Spacer()
                PrimaryButton(title: "Report", loading: sending) { report() }
                    .accessibilityIdentifier("report-send")
            }
        }
        .padding(20)
        .animation(.spring(response: 0.4, dampingFraction: 0.85), value: sent)
    }

    private func report() {
        sending = true
        failed = false
        Task {
            do {
                try await send(note)
                sent = true
                try? await Task.sleep(for: .seconds(1.2))
                dismiss()
            } catch {
                failed = true
            }
            sending = false
        }
    }
}
