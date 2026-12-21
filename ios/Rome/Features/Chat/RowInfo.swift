import Foundation

/// What a text row or a task card draws from the message it belongs to: its
/// time, the quote it carries, Rome's mark, whether it is a send the app still holds. The
/// store reads it once when it builds the rows, so a row's body never
/// searches the messages, and a row whose message did not change compares equal
/// and is not drawn again.
struct RowInfo: Hashable {
    /// When the message was written; nil for a send the instance has not stored.
    var date: Date?
    /// The message is in a turn, so share mode can start on it.
    var canShare = false
    /// The quote a reply draws, on its first bubble: not for a reply that sits
    /// right under what it answers, or in a run of replies to one message.
    var quote: MessagePart.ReplyQuote?
    /// The comments a guardian message carries, on its first bubble.
    var comments: [MessagePart.CommentPart] = []
    /// The badge on a guardian message: Rome's status, else the Concierge's reaction.
    var mark: MessageMark?
    /// The row is a send the app still holds, which only it can drop.
    var isPending = false
    var underProviderFailure = false
    /// The message takes a Reply, from the long-press menu: the
    /// Agent's text, and the guardian's own once it has gone through, in a
    /// Concierge chat (docs/domains/chats.md#chat-thread).
    var canReply = false
    /// A task chat's message the Concierge wrote on the guardian's side.
    var saidByAgent = false
    var senderName: String?
    /// A person said it on the platform of a chat on a connection, not the
    /// guardian here (docs/domains/chats.md#chat-on-a-connection).
    var saidOnPlatform = false
    /// The row opens a run of one person's messages on the platform, so it
    /// shows their name.
    var namesSender = false

    /// The info of every text and task card row, by row id. `messages` are the ones the
    /// rows were built from, and everything the quote may lead to.
    @MainActor
    static func build(
        rows: [TranscriptRow],
        messages: [ChatMessage],
        pending: [PendingSend],
        kind: TranscriptStore.Kind
    ) -> [String: RowInfo] {
        var byID: [String: ChatMessage] = [:]
        for message in messages { byID[message.id] = message }
        let pendingIDs = Set(pending.map(\.id))
        let pendingReplies = Dictionary(pending.compactMap { send in send.reply.map { (send.id, $0.messageId) } }) { first, _ in first }
        let pendingComments = Dictionary(pending.map { ($0.id, $0.comments.map(\.part)) }) { first, _ in first }
        var infos: [String: RowInfo] = [:]
        // The account of the person whose run of messages the rows are in.
        var speaker: String?
        for (index, row) in rows.enumerated() {
            if case .userText = row {} else { speaker = nil }
            var info = RowInfo()
            switch row {
            case .userText(_, _, _, let state):
                info.isPending = pendingIDs.contains(row.id)
                if kind == .concierge, state == nil, let id = row.messageId {
                    info.mark = byID[id].flatMap { MessageMark(status: $0.status, reaction: $0.reaction) }
                }
            case .sourceLabel:
                if index > 0, case .providerFailure = rows[index - 1] {
                    info.underProviderFailure = true
                    infos[row.id] = info
                }
                continue
            case .agentText, .taskCard, .taskAsk:
                break
            default:
                continue
            }
            if let message = row.ownMessageId.flatMap({ byID[$0] }) {
                info.canReply = kind == .concierge && Self.takesReply(message, row: row)
                info.date = message.date
                info.canShare = message.turnId != nil
                info.saidByAgent = message.saidByAgent
                info.senderName = message.sender?.name
                info.saidOnPlatform = message.sender?.kind == "participant"
                if case .userText = row {
                    let account = info.saidOnPlatform ? message.sender?.accountId ?? message.sender?.name : nil
                    info.namesSender = account != nil && account != speaker
                    speaker = account
                }
                if let quote = Self.quote(of: message, row: row), Self.drawsQuote(message, row: row, previous: Self.messageAbove(index, rows: rows, byID: byID)) {
                    info.quote = quote
                }
                if message.isUser, row.id == Self.firstBubble(of: message) {
                    info.comments = message.parts.compactMap(\.comment)
                }
            } else {
                if let original = pendingReplies[row.id].flatMap({ byID[$0] }) {
                    // A send not stored yet quotes the held message it replies to.
                    info.quote = MessagePart.ReplyQuote(of: original)
                }
                info.comments = pendingComments[row.id] ?? []
            }
            infos[row.id] = info
        }
        return infos
    }

    /// The message drawn above the row at `index`, which is not its own: the
    /// rows between, such as time lines and notices, are not messages.
    private static func messageAbove(_ index: Int, rows: [TranscriptRow], byID: [String: ChatMessage]) -> ChatMessage? {
        let own = rows[index].ownMessageId
        for above in rows[..<index].reversed() {
            if let id = above.ownMessageId, id != own { return byID[id] }
        }
        return nil
    }

    /// Whether a Reply can pick the row's message: the Agent's text, or the
    /// guardian's own once stored and settled, as on the web: not a send still
    /// pending, queued or failed. A card takes none.
    static func takesReply(_ message: ChatMessage, row: TranscriptRow) -> Bool {
        switch row {
        case .agentText:
            return true
        case .userText(_, let text, let images, let state):
            // A message of comments alone takes no Reply: the server quotes
            // text, or a message's photos.
            return !(text.isEmpty && images.isEmpty) && state == nil && row.messageId != nil && (message.inputState == nil || message.inputState == "consumed")
        default:
            return false
        }
    }

    /// Whether a reply draws its quote (docs/domains/chats.md#chat-thread).
    /// The guardian's reply always does. The Concierge's does not when it sits
    /// in a run of replies to one message, or right under the guardian's
    /// message it answers. A card draws none.
    private static func drawsQuote(_ message: ChatMessage, row: TranscriptRow, previous: ChatMessage?) -> Bool {
        if message.isUser { return true }
        guard case .agentText(_, _, _, _, let position) = row else { return false }
        if position.joinsAbove { return false }
        let target = message.parts.lazy.compactMap(\.replyQuote).first?.messageId
        if let previous, previous.isUser, previous.id == target { return false }
        return true
    }

    /// The quote a reply carries, drawn on the first bubble or card of its message only.
    private static func quote(of message: ChatMessage, row: TranscriptRow) -> MessagePart.ReplyQuote? {
        guard row.id == firstBubble(of: message) else { return nil }
        return message.parts.lazy.compactMap(\.replyQuote).first
    }

    /// The row id of a message's first bubble or card: its first text or task
    /// part's, else, for a message of comments alone, its first comment's.
    static func firstBubble(of message: ChatMessage) -> String? {
        let parts = message.parts
        let said = parts.firstIndex { part in
            part.isTaskChat || (part.textContent.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false)
        }
        guard let first = said ?? parts.firstIndex(where: { $0.comment != nil }) else { return nil }
        return "\(message.id):\(first)"
    }
}
