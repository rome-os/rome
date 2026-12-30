import Foundation

/// One part of a stored message, sorted into what the app draws. A part type
/// this build does not know becomes a `.webOnly` row, so a newer server's card
/// never vanishes from the transcript.
enum MessagePart: Hashable, Sendable {
    /// Markdown text. `long` messages read as a document; `forwardedFrom` marks a
    /// report forwarded word for word from a task chat.
    case text(String, long: Bool, forwardedFrom: ForwardedFrom?)
    /// A card for a task chat the Concierge started. `show` says what it
    /// draws: the task card, or the task's question or approval alone; nil
    /// on a part from before, which draws the task card with its wait inside.
    /// `card` is the question or approval, filled in by the instance for a
    /// part that shows one.
    case taskChat(chatId: String, title: String, show: TaskChatShow? = nil, card: TaskAskCard? = nil)
    /// An action paused for the guardian's approval.
    case approval(ApprovalPart)
    /// The agent asked the guardian a question (`ask_question`).
    case question(QuestionPart)
    /// Chat asks the guardian to connect a service.
    case connectCard(ConnectCardPart)
    /// An app's card described as data (a `widget` part with `ui`), drawn here.
    case widgetUI(WidgetUIPart)
    /// A routine Chat proposed (`propose_routine`), shown read-only.
    case routineDraft(RoutineDraftPart)
    /// A part the web dashboard draws and this app does not: a row that opens
    /// the chat there. `toolUseId` names an interactive card, whose answer
    /// marks it done.
    case webOnly(WebOnlyKind, toolUseId: String? = nil)
    /// The guardian's answer to an interactive card.
    /// `messageId`: the message that holds the card it answers, when core
    /// wrote it.
    case interactionResult(toolUseId: String, output: JSONValue, messageId: String? = nil)
    /// A turn that failed before it ran.
    case error(TurnError)
    /// A quiet line, such as the chat moving to another model (`quota_switch`).
    case notice(String)
    /// Something that happened in the chat and is only words (`status_line`),
    /// or a voice conversation that took place (`voice_call`).
    case statusLine(String)
    /// The provider a turn needed could not run (`provider_failure`).
    case providerFailure(ProviderFailurePart)
    /// Unattended chats one provider failure stopped (`provider_outage`).
    case providerOutage(ProviderOutagePart)
    /// The message a reply quotes (`reply_to`), drawn inside the reply's bubble.
    case replyTo(ReplyQuote)
    /// The guardian's comment on text selected in the chat (`comment`), drawn
    /// at the top of their message's bubble.
    case comment(CommentPart)
    /// Parts the web dashboard does not show in a transcript either (tool
    /// calls, thinking, usage, a reply's quote).
    case other(type: String)

    /// What a `task_chat` part draws (`show` on the wire).
    enum TaskChatShow: String, Hashable, Sendable {
        /// The task card: its title, opening the task chat.
        case task
        /// The task's question or approval on its own.
        case ask
    }

    /// What a `.webOnly` row names, after the web component's own title.
    enum WebOnlyKind: Hashable, Sendable {
        /// The built-in card that connects Claude or ChatGPT.
        case aiTools
        /// The connector app's card that connects a service.
        case connectService
        /// The connector app's sign-in card.
        case connectorSignIn
        /// Another app's card, by app id.
        case app(String)
        /// A turn's recap (`turn_recap`).
        case turnSummary
        /// A part type this build does not know.
        case unknown

        /// The row's text. `appName` names an app card's app when it is known.
        func title(appName: String? = nil) -> String {
            switch self {
            case .aiTools: return String(localized: "Connect Claude or ChatGPT")
            case .connectService: return String(localized: "A card to connect a service")
            case .connectorSignIn: return String(localized: "A sign-in card")
            case .app:
                if let appName, !appName.isEmpty { return String(localized: "A card from \(appName)") }
                return String(localized: "An app card")
            case .turnSummary: return String(localized: "A turn summary")
            case .unknown: return String(localized: "View on the web")
            }
        }
    }

    /// Part types the web dashboard hides from a transcript, or draws only as
    /// part of another one (a reply's quote in its bubble). The rest of the
    /// trace kinds are listed too, so a stored one never shows as a card.
    /// `handoff` and `submission_card` are legacy kinds the web drops.
    static let hiddenTypes: Set<String> = [
        "tool_use", "tool_result", "thinking", "result", "usage", "session_init",
        "turn_start", "turn_end", "structured_output", "system_input", "plan_update",
        "subagent_start", "subagent_result", "reply_to", "handoff", "submission_card",
    ]

    /// `comment`: the guardian's note on text they selected, one quote per
    /// message the selection covered, as the server snapshotted them. The
    /// note may be empty.
    struct CommentPart: Hashable, Sendable {
        let quotes: [ReplyQuote]
        let note: String
    }

    /// `reply_to`: what a reply quotes, as the server snapshotted it.
    struct ReplyQuote: Hashable, Sendable {
        let messageId: String
        /// `guardian`, `agent` or `automated`.
        let author: String?
        /// An automated sender's name.
        let name: String?
        let text: String

        /// The line a quote shows: the first line of the quoted message with
        /// words in it, as plain reading text. A fence line holds none, so the
        /// first line inside it counts. The rest of the message is not quoted.
        var line: String {
            for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
                let trimmed = raw.trimmingCharacters(in: .whitespaces)
                if trimmed.isEmpty || trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { continue }
                let plain = MarkdownParser.plain(String(raw)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !plain.isEmpty { return plain }
            }
            return ""
        }
    }

    /// `routine_draft_card`: a routine Chat proposed, and the key it is created with.
    struct RoutineDraftPart: Hashable, Sendable {
        enum Trigger: Hashable, Sendable { case schedule, event, manual }

        let toolUseId: String
        let name: String
        /// One-line headline, such as "When you get an email from Dana, Rome will text you."
        let sentence: String
        /// When it runs, in words: "Every Friday at 9:00 AM" or "Gmail · new email".
        let watchLabel: String
        let filterSummary: String?
        /// What it does: the action's own preview title when it has one, else Chat's summary.
        let thenSummary: String
        let trigger: Trigger
        /// The key the routine is created with; nil on a card written before keys.
        let routineKey: String?
        /// What `POST /routines` creates it from, as the card holds it: the
        /// trigger as written, the action it fires and its arguments. Nil
        /// when the card lacks them, so it cannot be turned on here.
        var spec: Spec? = nil
        /// What the action's own preview says it will do, beyond its title:
        /// the message it sends or its summary, then its channel or fields.
        /// Shown before the routine is turned on, as the web's Details shows it.
        var previewBody: String? = nil
        var previewFields: [ApprovalPart.Field] = []

        struct Spec: Hashable, Sendable {
            let trigger: JSONValue
            let actionName: String
            let args: JSONValue
        }
    }

    struct ForwardedFrom: Hashable, Sendable {
        let chatId: String
        let title: String
    }

    struct ApprovalPart: Hashable, Sendable {
        let approvalId: String
        let actionName: String?
        let title: String?
        let summary: String?
        let fields: [Field]
        /// The status the card's message says: the instance rewrites the
        /// message as the approval changes.
        let storedStatus: String?
        /// Rome's own turn-down (`rome:task-ended`, `rome:task-stopped`),
        /// once the message says it was decided so. Why a run failed, and who
        /// else decided, stay on the approval: a visitor reads the message.
        var resolvedBy: String? = nil
        /// When it was decided, once the message says it was.
        var resolvedAt: String? = nil

        var vault: VaultGrant? = nil
        var needsPIN: Bool { actionName == Self.vaultApply }
        static let vaultApply = "system:vault_apply"

        struct Field: Hashable, Sendable {
            let label: String
            let value: String
        }
    }

    struct QuestionPart: Hashable, Sendable {
        let toolUseId: String
        let questions: [Question]
        /// The card core described from the questions, which both apps draw.
        var ui: WidgetUIPart? = nil

        /// A question as the agent asked it; a card stored before cards were
        /// described shows these as a line.
        struct Question: Hashable, Sendable {
            let id: String
            let text: String
        }
    }

    /// `connect_card`: a service to connect, and how a client starts it.
    struct ConnectCardPart: Hashable, Sendable {
        let service: String
        let label: String
        /// The mark's files; nil on a card written before they existed.
        var iconURLs: ConnectorIconURLs? = nil
        let connect: ConnectEntry
    }

    /// How a client starts connecting a service (`ConciergeConnectEntry`).
    enum ConnectEntry: Hashable, Sendable {
        /// Rome Cloud's sign-in for the service: the setup to POST at `start`,
        /// or only the sign-in's `url` from an instance that names none.
        case romeOAuth(url: String?, available: Bool, unavailableReason: String?, start: String? = nil)
        /// One call on this Rome that answers a link.
        case composio(method: String, path: String, body: JSONValue)
        /// The dashboard's Connections page is the only way in.
        case dashboard

        static func == (lhs: ConnectEntry, rhs: ConnectEntry) -> Bool { lhs.hashKey == rhs.hashKey }
        func hash(into hasher: inout Hasher) { hasher.combine(hashKey) }

        private var hashKey: String {
            switch self {
            case .romeOAuth(let url, let available, let reason, let start): return "oauth|\(url ?? "")|\(available)|\(reason ?? "")|\(start ?? "")"
            case .composio(let method, let path, let body):
                return "composio|\(method)|\(path)|\(body)"
            case .dashboard: return "dashboard"
            }
        }

        /// Reads an entry; an unknown kind is the dashboard's, the way in that always works.
        init(json value: JSONValue?) {
            switch value?["kind"]?.string {
            case "rome_oauth":
                self = .romeOAuth(
                    url: value?["url"]?.string,
                    available: value?["available"]?.bool ?? false,
                    unavailableReason: value?["unavailableReason"]?.string,
                    start: value?["start"]?.string
                )
            case "composio":
                self = .composio(
                    method: value?["method"]?.string ?? "POST",
                    path: value?["path"]?.string ?? "",
                    body: value?["body"] ?? .object([:])
                )
            default:
                self = .dashboard
            }
        }
    }

    private static let parsed = ParseCache<[MessagePart]>()

    /// Parses a message's stored content.
    static func parse(_ content: String) -> [MessagePart] {
        parsed.value(for: content, decode)
    }

    private static func decode(_ content: String) -> [MessagePart] {
        guard let data = content.data(using: .utf8),
              let value = try? JSONDecoder().decode(JSONValue.self, from: data),
              case .array(let items) = value
        else {
            let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? [] : [.text(content, long: false, forwardedFrom: nil)]
        }
        return items.compactMap(part)
    }

    private static func part(_ value: JSONValue) -> MessagePart? {
        guard let type = value["type"]?.string else { return nil }
        switch type {
        case "text":
            let text = value["content"]?.string ?? value["text"]?.string ?? ""
            var forwarded: ForwardedFrom?
            if let chatId = value["forwardedFrom"]?["chatId"]?.string,
               let title = value["forwardedFrom"]?["title"]?.string {
                forwarded = ForwardedFrom(chatId: chatId, title: title)
            }
            return .text(text, long: value["format"]?.string == "long", forwardedFrom: forwarded)
        case "connect_card":
            guard let service = value["service"]?.string, !service.isEmpty else { return nil }
            return .connectCard(ConnectCardPart(
                service: service,
                label: value["label"]?.string ?? service,
                iconURLs: ConnectorIconURLs(json: value),
                connect: ConnectEntry(json: value["connect"])
            ))
        case "task_chat":
            guard let chatId = value["chatId"]?.string else { return nil }
            return .taskChat(chatId: chatId, title: value["title"]?.string ?? "", show: value["show"]?.string.flatMap(TaskChatShow.init), card: TaskAskCard(json: value["card"]))
        case "approval_card":
            guard let approvalId = value["approvalId"]?.string else { return nil }
            return .approval(approval(value, id: approvalId))
        case "pending_interaction":
            let render = value["render"]
            if render?["componentId"]?.string == "question-card",
               let toolUseId = value["toolUseId"]?.string {
                var part = question(render?["props"], toolUseId: toolUseId)
                part.ui = WidgetUIPart(interaction: value)
                return .question(part)
            }
            // A card described as data, which the agent waits on, whether an
            // app's or core's own.
            if render?["ui"] != nil, let card = WidgetUIPart(interaction: value) {
                return .widgetUI(card)
            }
            return .webOnly(webOnlyKind(componentId: render?["componentId"]?.string, appId: value["appId"]?.string), toolUseId: value["toolUseId"]?.string)
        case "widget":
            // A widget that names a web component is drawn only on the web.
            if let card = WidgetUIPart(json: value) { return .widgetUI(card) }
            return .webOnly(value["appId"]?.string.map(WebOnlyKind.app) ?? .unknown)
        case "interaction_result":
            guard let toolUseId = value["toolUseId"]?.string else { return nil }
            return .interactionResult(toolUseId: toolUseId, output: value["output"] ?? .null, messageId: value["messageId"]?.string)
        case "routine_draft_card":
            guard let draft = value["draft"], let name = draft["name"]?.string else { return .webOnly(.unknown) }
            return .routineDraft(routineDraft(draft, name: name, toolUseId: value["toolUseId"]?.string ?? "", key: value["routineKey"]?.string))
        case "turn_recap":
            return .webOnly(.turnSummary)
        case "quota_switch":
            guard let text = Self.modelSwitchText(value) else { return .webOnly(.unknown) }
            return .notice(text)
        case "voice_call":
            // One without its length draws nothing, as on the web.
            guard let seconds = value["seconds"]?.number.flatMap({ Int(exactly: $0.rounded(.down)) }) else { return .other(type: type) }
            return .statusLine(Self.voiceCallText(seconds: max(0, seconds)))
        case "status_line":
            // The instance wrote the words; one without them draws nothing.
            let words = [APIClient.acceptLanguage, "en"].lazy.compactMap { value["text"]?[$0]?.string }
            guard let text = words.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return .other(type: type) }
            return .statusLine(text)
        case "error":
            return .error(TurnError(
                text: value["error"]?.string ?? "",
                code: value["code"]?.string,
                provider: value["provider"]?.string,
                reason: value["reason"]?.string
            ))
        case "provider_failure":
            return ProviderFailurePart(value).map(MessagePart.providerFailure) ?? .webOnly(.unknown)
        case "provider_outage":
            return ProviderOutagePart(value).map(MessagePart.providerOutage) ?? .webOnly(.unknown)
        case "reply_to":
            guard let messageId = value["messageId"]?.string else { return .other(type: type) }
            return .replyTo(ReplyQuote(messageId: messageId, author: value["author"]?.string, name: value["name"]?.string, text: value["text"]?.string ?? ""))
        case "comment":
            let quotes = (value["quotes"]?.array ?? []).compactMap { quote -> ReplyQuote? in
                guard let messageId = quote["messageId"]?.string else { return nil }
                return ReplyQuote(messageId: messageId, author: quote["author"]?.string, name: quote["name"]?.string, text: quote["text"]?.string ?? "")
            }
            guard !quotes.isEmpty else { return .other(type: type) }
            return .comment(CommentPart(quotes: quotes, note: value["note"]?.string ?? ""))
        default:
            return hiddenTypes.contains(type) ? .other(type: type) : .webOnly(.unknown)
        }
    }

    private static func webOnlyKind(componentId: String?, appId: String?) -> WebOnlyKind {
        switch componentId {
        case "ai-tools-card": return .aiTools
        case "connect-card" where appId == "connector": return .connectService
        case "login-card" where appId == "connector": return .connectorSignIn
        default: return appId.map(WebOnlyKind.app) ?? .unknown
        }
    }

    private static func routineDraft(_ draft: JSONValue, name: String, toolUseId: String, key: String?) -> RoutineDraftPart {
        let trigger: RoutineDraftPart.Trigger
        switch draft["trigger"]?["type"]?.string {
        case "schedule": trigger = .schedule
        case "manual": trigger = .manual
        default: trigger = .event
        }
        // The action's own preview says what really fires; Chat's prose is the fallback.
        let preview = draft["preview"]
        var then = draft["thenSummary"]?.string ?? ""
        var body: String?
        var fields: [ApprovalPart.Field] = []
        switch preview?["kind"]?.string {
        case "generic":
            if let title = preview?["title"]?.string, !title.isEmpty { then = title }
            body = preview?["summary"]?.string
            fields = (preview?["fields"]?.array ?? []).compactMap { field in
                guard let label = field["label"]?.string, let value = field["value"]?.string else { return nil }
                return ApprovalPart.Field(label: label, value: value)
            }
        case "sensitive_message":
            then = String(localized: "Send a message")
            body = preview?["text"]?.string
            if let channel = preview?["channel"]?.string, !channel.isEmpty {
                fields = [.init(label: String(localized: "Channel"), value: channel)]
            }
        default:
            break
        }
        let filter = draft["filterSummary"]?.string
        var spec: RoutineDraftPart.Spec?
        if let trigger = draft["trigger"], trigger["type"]?.string != nil,
           let action = draft["actionName"]?.string, !action.isEmpty {
            spec = .init(trigger: trigger, actionName: action, args: draft["args"] ?? .object([:]))
        }
        return RoutineDraftPart(
            toolUseId: toolUseId,
            name: name,
            sentence: draft["sentence"]?.string ?? "",
            watchLabel: draft["watchLabel"]?.string ?? "",
            filterSummary: filter?.isEmpty == false ? filter : nil,
            thenSummary: then,
            trigger: trigger,
            routineKey: key,
            spec: spec,
            previewBody: body?.isEmpty == false ? body : nil,
            previewFields: fields
        )
    }

    /// An approval as a card shows it, from a stored `approval_card` part or
    /// an approval row's payload (`actionName`, `preview`, `status`).
    static func approval(_ value: JSONValue, id: String) -> ApprovalPart {
        let preview = value["preview"]
        let needsPIN = value["actionName"]?.string == ApprovalPart.vaultApply
        var fields: [ApprovalPart.Field] = []
        var title: String?
        var summary: String?
        switch preview?["kind"]?.string {
        case "generic", "secret_access":
            title = preview?["title"]?.string
            summary = preview?["summary"]?.string
            if needsPIN { summary = preview?["reason"]?.string ?? summary }
            fields = (preview?["fields"]?.array ?? []).compactMap { field in
                guard let label = field["label"]?.string, let value = field["value"]?.string else { return nil }
                return ApprovalPart.Field(label: label, value: value)
            }
        case "sensitive_message":
            summary = preview?["text"]?.string
            if let channel = preview?["channel"]?.string {
                fields.append(.init(label: String(localized: "Channel"), value: channel))
            }
        case "connection_access":
            title = preview?["title"]?.string
            summary = preview?["summary"]?.string
            if let appName = preview?["appName"]?.string ?? preview?["appId"]?.string {
                fields.append(.init(label: String(localized: "App"), value: appName))
            }
            if let connection = preview?["connectionLabel"]?.string ?? preview?["connectionId"]?.string {
                fields.append(.init(label: String(localized: "Connection"), value: connection))
            }
            if let operations = preview?["operations"]?.array {
                let names = operations.compactMap { $0["name"]?.string }
                if !names.isEmpty {
                    fields.append(.init(label: String(localized: "Operations"), value: names.joined(separator: ", ")))
                }
            }
        default:
            title = preview?["title"]?.string
            summary = preview?["summary"]?.string
        }
        return ApprovalPart(
            approvalId: id,
            actionName: value["actionName"]?.string,
            title: title,
            summary: summary,
            fields: fields,
            storedStatus: value["status"]?.string,
            resolvedBy: value["resolvedBy"]?.string,
            resolvedAt: value["resolvedAt"]?.string,
            vault: needsPIN ? VaultGrant(id: id, preview: preview) : nil
        )
    }

    private static func question(_ props: JSONValue?, toolUseId: String) -> QuestionPart {
        let questions: [QuestionPart.Question] = (props?["questions"]?.array ?? []).compactMap { item in
            guard let id = item["id"]?.string, let text = item["question"]?.string else { return nil }
            return .init(id: id, text: text)
        }
        return QuestionPart(toolUseId: toolUseId, questions: questions)
    }
}

extension MessagePart {
    /// The words for a chat that moved to another model: why, and to what,
    /// as the dashboard's `ModelSwitchNotice` says them.
    static func modelSwitchText(_ value: JSONValue) -> String? {
        guard let model = value["model"]?.string, !model.isEmpty else { return nil }
        func name(_ provider: String?) -> String? {
            switch provider {
            case "openai": return "Codex"
            case "anthropic": return "Claude"
            default: return nil
            }
        }
        let fromProvider = value["from"]?.string, toProvider = value["to"]?.string
        let reason = value["reason"]?.string
        let toModel = ModelNames.display(model, sent: value["modelName"]?.string)
        // A model-limit swap that lasted this turn only: the next one tries
        // the chat's own model again.
        if value["oneTurn"]?.bool == true { return String(localized: "Used \(toModel) for this reply") }
        // Within one provider, or with no provider named, the model limit is what ran out.
        if fromProvider != nil, fromProvider == toProvider || reason == "model_limit" {
            let fromModel = ModelNames.display(value["fromModel"]?.string ?? "", sent: value["fromModelName"]?.string)
            if !fromModel.isEmpty { return String(localized: "\(fromModel) limit reached, switched to \(toModel)") }
        }
        if let from = name(fromProvider), let to = name(toProvider) {
            switch reason {
            case "login": return String(localized: "\(from) sign-in failed, switched to \(to)")
            case "temporary": return String(localized: "\(from) is temporarily unavailable, switched to \(to)")
            case "model_limit":
                let fromModel = ModelNames.display(value["fromModel"]?.string ?? "", sent: value["fromModelName"]?.string)
                return String(localized: "\(fromModel) limit reached, switched to \(toModel)")
            default: return String(localized: "\(from) quota ran out, switched to \(to)")
            }
        }
        return String(localized: "Switched to \(toModel)")
    }

    /// The words for a voice conversation that took place: "Voice conversation
    /// 2:05", or 1:02:05 from an hour on, as the dashboard says them.
    static func voiceCallText(seconds: Int) -> String {
        let time = Duration.seconds(seconds).formatted(.time(pattern: seconds < 3600 ? .minuteSecond : .hourMinuteSecond))
        return String(localized: "Voice conversation \(time)")
    }

    /// Whether the part shows something in a transcript.
    var isVisible: Bool {
        switch self {
        case .text(let text, _, _): return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .other, .interactionResult, .replyTo, .comment: return false
        case .providerFailure(let failure): return !failure.drawsNothing
        default: return true
        }
    }

    /// The quote of a reply part.
    var replyQuote: ReplyQuote? {
        if case .replyTo(let quote) = self { return quote }
        return nil
    }

    /// The comment of a comment part.
    var comment: CommentPart? {
        if case .comment(let comment) = self { return comment }
        return nil
    }

    /// Whether this is a task card.
    var isTaskChat: Bool {
        if case .taskChat = self { return true }
        return false
    }

    /// The text of a text part.
    var textContent: String? {
        if case .text(let text, _, _) = self { return text }
        return nil
    }
}

/// A human name for an action id such as `system:send_email` → "send email".
func displayActionName(_ name: String?) -> String {
    guard let name, !name.isEmpty else { return String(localized: "Run action") }
    let local = name.split(separator: ":").last.map(String.init) ?? name
    return local.replacingOccurrences(of: "_", with: " ")
}

extension MessagePart.ReplyQuote {
    /// The quote of a held message, as the server snapshots it when a reply to
    /// it is stored; nil when it has no text.
    init?(of message: ChatMessage) {
        let text = message.parts.compactMap(\.textContent).joined(separator: "\n\n")
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let automated = message.isUser && message.sender?.kind == "automated"
        self.init(messageId: message.id, author: message.isUser ? (automated ? "automated" : "guardian") : "agent", name: automated ? message.sender?.name : nil, text: text)
    }
}
