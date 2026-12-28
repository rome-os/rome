import Foundation

// Wire types of the Rome dashboard API the app reads. They mirror
// `@rome/api-types` (chat.ts, concierge.ts) and packages/web/src/lib/chat-types.ts.
// Every field the server may leave out is optional, so a newer server that adds
// fields never breaks an older app.

/// The Concierge chat's fixed id.
let conciergeChatID = "concierge"

/// One row of `GET /chat/sessions`.
struct ChatSession: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var name: String
    var agentName: String?
    var triggerKind: String?
    /// What kind the chat is, as core decides it (docs/domains/chats.md#chat-kind):
    /// `main`, `topic`, `task`, `fork`, `common` or `visitor`. Absent from an
    /// older server; read ``chatKind``.
    var kind: String?
    var archivedAt: String?
    var activityAt: String?
    var unread: Bool?
    var running: Bool?
    var lastTurnFailed: Bool?
    var awaitingGuardian: Bool?
    var largeModelSelection: String?
    /// When its owner pinned it; a topic chat only. Nil when not pinned.
    var pinnedAt: String?
    /// Whether it follows the default provider; absent from an older server.
    var followsDefault: Bool?
    /// The model it is pinned to while it does not follow the default.
    var pinnedModel: PinnedModel?
    /// The model its next turn runs; nil in a list, from an older server, or
    /// when Rome cannot name it.
    var nextModel: String?
    /// Its name; absent from an older server.
    var nextModelName: String?
    /// The model it would run on Auto while its owner's pick runs; nil on Auto,
    /// where `nextModel` is Auto's.
    var autoModel: String?
    var autoModelName: String?
    /// The effort the chat stores and runs every turn at, as a task chat does
    /// its depth's; nil when it stores none, or from an older server.
    var savedReasoningEffort: String?

    /// What a task chat's turns run on, "Opus 5.6 · medium", for reading only:
    /// they come from the task's depth, or from what the guardian named for it.
    /// Nil when Rome cannot name the model.
    var runsAt: String? {
        let kept = followsDefault == false ? pinnedModel : nil
        let model = nextModel.map { ModelNames.display($0, sent: nextModelName) }
            ?? kept?.modelLabel ?? kept.map { DefaultModelProvider(wire: $0.providerId).name }
        return model.map { [$0, savedReasoningEffort].compactMap { $0 }.joined(separator: " · ") }
    }

    /// What a chat that does not follow the default is pinned to, and who
    /// pinned it (docs/domains/agents.md#pinned-chat).
    struct PinnedModel: Codable, Hashable, Sendable {
        /// `owner` (a pick in the model menu) or `kept` (a card's switch, or a
        /// change of the default that left the chat where it was).
        var by: String
        var providerId: String
        var selection: String?
        var model: String?
        /// The model's name; absent from an older server.
        var modelName: String?

        /// The model as people say it; nil when the server names none.
        var modelLabel: String? {
            model.map { ModelNames.display($0, sent: modelName) }.flatMap { $0.isEmpty ? nil : $0 }
        }
    }

    /// The agent that answers a Concierge chat, a topic chat's included.
    static let conciergeAgent = "core:concierge"
    /// What a task chat is started by.
    static let taskChatTrigger = "concierge"

    /// The chat's kind: what the server says, else, from an older server that
    /// says none, what its own dashboard worked out from the chat's agent and
    /// trigger. The only place the app tells kinds apart.
    var chatKind: String {
        if let kind { return kind }
        if triggerKind == Self.taskChatTrigger { return "task" }
        if id == conciergeChatID { return "main" }
        return agentName == Self.conciergeAgent ? "topic" : "other"
    }

    /// An archived Concierge topic chat.
    var isArchivedTopicChat: Bool {
        archivedAt != nil && chatKind == "topic"
    }
}

/// One stored message. `content` is a JSON array of parts, or plain text on old rows.
struct ChatMessage: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var sessionId: String
    var turnId: String?
    var role: String
    var content: String
    var createdAt: String
    var traceSummary: TraceSummary?
    /// Who said a guardian-side message, when it was not simply the guardian.
    var sender: MessageSender? = nil
    /// Where a guardian message stands with the agent: `failed` and `unknown`
    /// mean it was not (or may not have been) handed over. Nil from older instances.
    var inputState: String? = nil
    /// The emoji the Concierge reacted to a guardian message of its chat with.
    /// Nil when it has none, and from older instances.
    var reaction: String? = nil
    /// Rome's status on a guardian message of its Chat: `working` or `failed`.
    /// It shows over the reaction. Nil when it has none, and from older instances.
    var status: String? = nil
    var chatThreadId: String? = nil

    var date: Date { RomeDate.parse(createdAt) ?? .distantPast }

    var parts: [MessagePart] { MessagePart.parse(content) }

    var isUser: Bool { role == "user" }
    var isTrace: Bool { role == "trace" }

    /// Said in a task chat by the agent that started it, the Concierge: an
    /// agent on no one's behalf, on the guardian's side of the chat.
    var saidByAgent: Bool {
        isUser && sender?.kind == "automated" && sender?.sourceType == "agent" && sender?.onBehalfOf == nil
    }

    private enum CodingKeys: String, CodingKey {
        case id, sessionId, turnId, role, content, createdAt, traceSummary, sender, inputState, reaction, status, chatThreadId
    }
}

/// The sender the instance resolves for a message (`ChatMessageSender` on
/// the wire). Only the fields the app reads; all optional.
struct MessageSender: Codable, Hashable, Sendable {
    struct OnBehalfOf: Codable, Hashable, Sendable {
        var kind: String?
        var name: String?
    }

    /// `automated`, `guardian`, `visitor` or `participant`.
    var kind: String?
    /// For `automated`: `agent`, `app`, `routine` or null.
    var sourceType: String?
    var name: String?
    var onBehalfOf: OnBehalfOf?
    /// For `participant`: their account on the chat's platform.
    var accountId: String?
    /// For `participant`: `guardian` or `member` when the account is the
    /// team's, absent for anyone else.
    var team: String?
}

extension ChatMessage {
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        turnId = try container.decodeIfPresent(String.self, forKey: .turnId)
        role = try container.decode(String.self, forKey: .role)
        content = try container.decode(String.self, forKey: .content)
        createdAt = try container.decode(String.self, forKey: .createdAt)
        traceSummary = try container.decodeIfPresent(TraceSummary.self, forKey: .traceSummary)
        // An unknown shape never costs the message itself.
        sender = try? container.decodeIfPresent(MessageSender.self, forKey: .sender)
        inputState = (try? container.decodeIfPresent(String.self, forKey: .inputState)) ?? nil
        reaction = (try? container.decodeIfPresent(String.self, forKey: .reaction)) ?? nil
        status = (try? container.decodeIfPresent(String.self, forKey: .status)) ?? nil
        chatThreadId = try container.decodeIfPresent(String.self, forKey: .chatThreadId)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encodeIfPresent(turnId, forKey: .turnId)
        try container.encode(role, forKey: .role)
        try container.encode(content, forKey: .content)
        try container.encode(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(traceSummary, forKey: .traceSummary)
        try container.encodeIfPresent(sender, forKey: .sender)
        try container.encodeIfPresent(inputState, forKey: .inputState)
        try container.encodeIfPresent(reaction, forKey: .reaction)
        try container.encodeIfPresent(status, forKey: .status)
        try container.encodeIfPresent(chatThreadId, forKey: .chatThreadId)
    }
}

/// What a message the guardian sends replies to: the message the Reply button
/// quoted (docs/domains/chats.md#chat-thread). The instance stores the quote
/// with the message and draws it.
struct ReplyTarget: Codable, Hashable, Sendable {
    /// The message replied to, quoted in the reply bar.
    let messageId: String

    var body: [String: JSONValue] { ["replyToMessageId": .string(messageId)] }
}

/// A comment the guardian is writing on text they selected in the chat
/// (docs/domains/chats.md#comment), waiting in the composer for the next send.
struct CommentDraft: Codable, Hashable, Identifiable, Sendable {
    /// One message's selected text.
    struct Quote: Codable, Hashable, Sendable {
        let messageId: String
        let text: String
        /// `guardian`, `agent` or `automated`, for how the quote reads;
        /// `app` for text selected in an app.
        var author: String? = nil
        /// An automated sender's name, or the app's.
        var name: String? = nil
    }

    /// The app page a comment's text was selected on. Such a comment quotes
    /// no message: its one quote has an empty `messageId`, and it is sent as
    /// part of the message's text (`AppQuote.fold`).
    struct App: Codable, Hashable, Sendable {
        let appId: String
        let name: String
        /// `/apps/<appId>/<route>?<params>`, as the dashboard names it.
        let page: String

        /// A quote's `author` when its text is from an app.
        static let author = "app"
    }

    var id = UUID()
    var quotes: [Quote]
    var note: String
    /// Set for text selected in an app; absent in drafts from before it.
    var app: App? = nil

    /// Most comments one message carries, and most quotes one comment carries.
    static let maxComments = 10
    static let maxQuotes = 10

    /// `comments` as one message takes them: every comment from an app, which
    /// goes as part of the text and so counts toward no limit, and the
    /// comments on messages up to `maxComments`. The rest wait.
    static func fitting(_ comments: [CommentDraft]) -> (taken: [CommentDraft], rest: [CommentDraft]) {
        var onMessages = 0
        var taken: [CommentDraft] = []
        var rest: [CommentDraft] = []
        for comment in comments {
            if comment.app == nil { onMessages += 1 }
            if comment.app != nil || onMessages <= maxComments { taken.append(comment) } else { rest.append(comment) }
        }
        return (taken, rest)
    }

    /// As `POST /chat/sessions/:id/turns` takes it (`CommentRequest`).
    var request: JSONValue {
        .object([
            "note": .string(note),
            "quotes": .array(quotes.map { .object(["messageId": .string($0.messageId), "quote": .string($0.text)]) }),
        ])
    }

    /// As the sent message will show it, before the server has stored it.
    var part: MessagePart.CommentPart {
        MessagePart.CommentPart(quotes: quotes.map { MessagePart.ReplyQuote(messageId: $0.messageId, author: $0.author, name: $0.name, text: $0.text) }, note: note)
    }
}

struct TraceSummary: Codable, Hashable, Sendable {
    var totalSteps: Int?
    var turnStatus: String?
    var stoppedByUser: Bool?
    var terminalError: String?
    /// Why the turn failed, as structured fields; set only with `terminalError`,
    /// and absent from instances before them.
    var terminalErrorCode: String?
    var terminalErrorProvider: String?
    var terminalErrorReason: String?
    /// The turn ran on what a routine, an app or another agent sent into a
    /// Concierge chat, which shows a faint line naming it.
    var automatedInput: InputSource? = nil

    /// Who sent the input a turn ran on (`SystemInputSource` on the wire).
    struct InputSource: Codable, Hashable, Sendable {
        /// `routine`, `app`, `agent` or `automation`.
        var type: String?
        var name: String?
    }

    private enum CodingKeys: String, CodingKey {
        case totalSteps, turnStatus, stoppedByUser, terminalError, terminalErrorCode, terminalErrorProvider, terminalErrorReason, automatedInput
    }

    init(totalSteps: Int? = nil, turnStatus: String? = nil, stoppedByUser: Bool? = nil, terminalError: String? = nil, terminalErrorCode: String? = nil, terminalErrorProvider: String? = nil, terminalErrorReason: String? = nil, automatedInput: InputSource? = nil) {
        self.totalSteps = totalSteps
        self.turnStatus = turnStatus
        self.stoppedByUser = stoppedByUser
        self.terminalError = terminalError
        self.terminalErrorCode = terminalErrorCode
        self.terminalErrorProvider = terminalErrorProvider
        self.terminalErrorReason = terminalErrorReason
        self.automatedInput = automatedInput
    }

    /// A shape this build does not know drops only its own field, never the message.
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalSteps = try? container.decodeIfPresent(Int.self, forKey: .totalSteps)
        turnStatus = try? container.decodeIfPresent(String.self, forKey: .turnStatus)
        stoppedByUser = try? container.decodeIfPresent(Bool.self, forKey: .stoppedByUser)
        terminalError = try? container.decodeIfPresent(String.self, forKey: .terminalError)
        terminalErrorCode = try? container.decodeIfPresent(String.self, forKey: .terminalErrorCode)
        terminalErrorProvider = try? container.decodeIfPresent(String.self, forKey: .terminalErrorProvider)
        terminalErrorReason = try? container.decodeIfPresent(String.self, forKey: .terminalErrorReason)
        automatedInput = try? container.decodeIfPresent(InputSource.self, forKey: .automatedInput)
    }
}

/// `GET /system/upgrade/check`: the instance's release and the latest one,
/// relayed from Rome Cloud.
struct UpgradeCheck: Codable, Hashable, Sendable {
    struct Release: Codable, Hashable, Sendable {
        var version: String?
        var sha: String?
    }

    var current: Release?
    var latest: Release?
    var upgradeAvailable: Bool?
}

/// `POST /system/upgrade`: Rome Cloud accepted an upgrade to `target`.
struct UpgradeStarted: Codable, Hashable, Sendable {
    var status: String?
    var target: String?
}

/// What the app reads of `GET /settings`: the Concierge's name and whether
/// AI tool usage shows. Read once when the instance opens and after each
/// reconnect, for the header and Settings both.
struct InstanceSettings: Equatable, Sendable {
    /// The Concierge's own name, as the dashboard shows it; nil when none is set.
    var agentName: String?
    /// `showAiToolUsage`: on unless the guardian turned it off.
    var showsAIToolUsage = true
}

extension InstanceSettings {
    init(json: JSONValue) {
        self.init(agentName: AgentName.display(json["agentName"]?.string), showsAIToolUsage: json["showAiToolUsage"]?.bool ?? true)
    }
}

/// `GET /build-info`: the release the running instance was built from.
struct BuildInfo: Codable, Hashable, Sendable {
    var version: String?
    var sha: String?
}

/// A window of one chain, in server order. The anchor stays the same while paging.
struct ThreadPage: Codable, Sendable {
    var messages: [ChatMessage]
    var hasOlder: Bool
    var hasNewer: Bool
}

/// `GET /chat/sessions/:id/messages?limit=&before=`.
struct MessagePage: Codable, Sendable {
    var messages: [ChatMessage]
    var nextCursor: String?
}

/// `GET /concierge/session`.
struct ConciergeSessionInfo: Codable, Sendable {
    var id: String
    var unread: Int
}

/// `GET /chat/sessions/:id`, the one field read from it.
struct SessionReadMark: Decodable, Sendable {
    var lastSeenActivityAt: String?
}

/// `POST /chat/sessions/:id/turns`.
struct CreatedTurn: Codable, Sendable {
    var turnId: String?
    var inputId: String?
    var disposition: String?
}

/// One in-flight turn from `GET /chat/sessions/:id/turns`.
struct ActiveTurn: Codable, Hashable, Sendable {
    var turnId: String
    var status: String?
    var quiet: Bool?
    /// The agent's own id for a backend turn, which its saved messages carry.
    var agentTurnId: String?
}

/// How a sent input treats a turn that is already running.
enum InputPriority: String, Sendable {
    /// End the running turn and start a new one with this input (Concierge).
    case now
    /// Join the running turn or wait for it (task chats).
    case next
}

// MARK: - Concierge chats

/// A Concierge chat: the main chat, or a topic chat the guardian started.
/// An untitled topic chat has an empty name until its first message names it.
struct ConciergeChat: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var name: String
    var main: Bool
    /// Agent messages since the guardian last read it.
    var unread: Int?
    /// What the Concierge is doing in this chat now. Absent on older
    /// instances, and for a state this build does not know: no status line.
    var activity: ConciergeActivity? = nil
    /// When it last moved, as its row in `GET /chat/sessions` says.
    var activityAt: String? = nil
    /// When its owner pinned it; nil when not pinned.
    var pinnedAt: String? = nil
    /// The app a topic chat is with, an app chat; nil for every other chat
    /// and on older instances.
    var appId: String? = nil
    /// The chat is its owner's main chat with an app, which is never archived
    /// or deleted. Absent for every other chat and on older instances.
    var appMain: Bool? = nil
    /// The topic chat is in the drawer's Older group, as the instance
    /// decides it. Absent for every other chat and on older instances.
    var older: Bool? = nil
    /// The chat on a connection is in the drawer's Channels group, as the
    /// instance decides it: every one that is not pinned. It wins over
    /// `older`. Absent for every other chat and on instances before it,
    /// which fold one into Older.
    var channels: Bool? = nil
    /// The topic chat is archived. Absent for every other chat and on
    /// instances older than `?status=archived`, which list active chats.
    var archived: Bool? = nil
    /// Where a chat on a connection is: a Discord or Slack chat the Concierge
    /// answers, read here and spoken in on its platform. Listed only when the
    /// list asks with `includeChannelChats=1`; nil for every other chat.
    var connection: ChatConnection? = nil

    private enum CodingKeys: String, CodingKey { case id, name, main, unread, activity, activityAt, pinnedAt, appId, appMain, older, channels, archived, connection }

    init(id: String, name: String, main: Bool, unread: Int? = nil, activity: ConciergeActivity? = nil, activityAt: String? = nil, pinnedAt: String? = nil, appId: String? = nil, appMain: Bool? = nil, older: Bool? = nil, channels: Bool? = nil, archived: Bool? = nil, connection: ChatConnection? = nil) {
        self.id = id
        self.name = name
        self.main = main
        self.unread = unread
        self.activity = activity
        self.activityAt = activityAt
        self.pinnedAt = pinnedAt
        self.appId = appId
        self.appMain = appMain
        self.older = older
        self.channels = channels
        self.archived = archived
        self.connection = connection
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        main = try container.decode(Bool.self, forKey: .main)
        unread = try container.decodeIfPresent(Int.self, forKey: .unread)
        activity = (try? container.decodeIfPresent(JSONValue.self, forKey: .activity)).flatMap { $0 }.flatMap(ConciergeActivity.init(json:))
        activityAt = try? container.decodeIfPresent(String.self, forKey: .activityAt)
        pinnedAt = try? container.decodeIfPresent(String.self, forKey: .pinnedAt)
        appId = try? container.decodeIfPresent(String.self, forKey: .appId)
        appMain = try? container.decodeIfPresent(Bool.self, forKey: .appMain)
        older = try? container.decodeIfPresent(Bool.self, forKey: .older)
        channels = try? container.decodeIfPresent(Bool.self, forKey: .channels)
        archived = try? container.decodeIfPresent(Bool.self, forKey: .archived)
        connection = try? container.decodeIfPresent(ChatConnection.self, forKey: .connection)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(name, forKey: .name)
        try container.encode(main, forKey: .main)
        try container.encodeIfPresent(unread, forKey: .unread)
        try container.encodeIfPresent(activity?.json, forKey: .activity)
        try container.encodeIfPresent(activityAt, forKey: .activityAt)
        try container.encodeIfPresent(pinnedAt, forKey: .pinnedAt)
        try container.encodeIfPresent(appId, forKey: .appId)
        try container.encodeIfPresent(appMain, forKey: .appMain)
        try container.encodeIfPresent(older, forKey: .older)
        try container.encodeIfPresent(channels, forKey: .channels)
        try container.encodeIfPresent(archived, forKey: .archived)
        try container.encodeIfPresent(connection, forKey: .connection)
    }
}

extension ConciergeChat {
    /// The chat as it is kept on this phone: what it does now is not true at
    /// the next launch.
    var kept: ConciergeChat {
        var chat = self
        chat.activity = nil
        return chat
    }
}

/// Where a chat on a connection is, as `GET /concierge/chats` and
/// `GET /chat/sessions/:id` give it.
struct ChatConnection: Codable, Hashable, Sendable {
    /// The platform, such as `discord`, while the instance records its account.
    var platform: String? = nil
    /// The platform's mark, light and dark.
    var iconUrl: String? = nil
    var iconDarkUrl: String? = nil
    /// The platform's logo alone, in one color on nothing, which the drawer
    /// tints as a topic chat's `#`; nil from an instance before it, or for a
    /// platform with none, which keep `iconUrl`.
    var markUrl: String? = nil
    /// The platform's name for the chat, such as a channel's name.
    var place: String? = nil
    /// A DM, rather than a channel or a thread.
    var direct: Bool? = nil
    /// Whether the Concierge answers there now: false once its account is
    /// no longer connected, when it can still be read.
    var reachable: Bool

    /// The platform's mark.
    var iconURLs: ConnectorIconURLs { ConnectorIconURLs(light: iconUrl, dark: iconDarkUrl) }

    /// The platform as its people name it, such as "Discord".
    var platformName: String {
        guard let platform, !platform.isEmpty else { return "" }
        switch platform {
        case "whatsapp": return "WhatsApp"
        case "wechat": return "WeChat"
        default: return platform.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    /// Where it is in one line: "Discord · plans", or the platform for a DM.
    var placeLine: String {
        [platformName, direct == true ? "" : (place ?? "")].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// What deleting a topic chat would move to the main chat, from
/// `GET /concierge/chats/:chatId/follows-and-tasks`: its follows and its open
/// tasks. A missing list reads as empty.
struct ConciergeChatWork: Codable, Hashable, Sendable {
    struct Follow: Codable, Hashable, Sendable {
        var source: String
        /// The source's name, as the connectors list shows it.
        var label: String
        var target: String

        /// "Gmail · me@example.com", or the source alone when it has no target.
        var name: String { target.isEmpty ? label : "\(label) · \(target)" }
    }

    struct OpenTask: Codable, Hashable, Sendable {
        var id: String
        var title: String
    }

    var follows: [Follow]
    var openTasks: [OpenTask]
    /// While the chat is archived: the follows its archive moved to the main
    /// chat that are still there, which a restore can move back.
    var movedFollows: [Follow]

    private enum CodingKeys: String, CodingKey { case follows, openTasks, movedFollows }

    init(follows: [Follow] = [], openTasks: [OpenTask] = [], movedFollows: [Follow] = []) {
        self.follows = follows
        self.openTasks = openTasks
        self.movedFollows = movedFollows
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        follows = try container.decodeIfPresent([Follow].self, forKey: .follows) ?? []
        openTasks = try container.decodeIfPresent([OpenTask].self, forKey: .openTasks) ?? []
        movedFollows = try container.decodeIfPresent([Follow].self, forKey: .movedFollows) ?? []
    }

    var isEmpty: Bool { follows.isEmpty && openTasks.isEmpty }
}

/// What the Concierge is doing in one of its chats, as the server works it
/// out (`ConciergeActivity`). The app only draws it.
enum ConciergeActivity: Hashable, Sendable {
    case idle
    /// A card or approval waits on the guardian.
    case needsYou
    /// The chat's turn is running, in no named tool.
    case working
    /// The chat's turn is in a named tool.
    case tool(Tool)
    /// Task chats it started are running: the newest's title, and how many more.
    case tasks(title: String, more: Int)

    enum Tool: String, Sendable, CaseIterable {
        case startingTask, messagingTask, readingChat, stoppingTask, updatingTasks
        case startingTopic, checkingFollows, searchingWeb, readingPage
        /// A handoff is being written for the chat's next session.
        case tidyingUp
    }

    /// Lenient, as the contract asks: an unknown kind is nil (no line), an
    /// unknown tool reads as working.
    init?(json: JSONValue) {
        switch json["kind"]?.string {
        case "idle": self = .idle
        case "needsYou": self = .needsYou
        case "working": self = .working
        case "tool": self = json["tool"]?.string.flatMap(Tool.init(rawValue:)).map(Self.tool) ?? .working
        case "tasks":
            let title = json["title"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let more = json["more"]?.number.map(Int.init) ?? 0
            self = title.isEmpty ? .working : .tasks(title: title, more: max(0, more))
        default: return nil
        }
    }

    var json: JSONValue {
        switch self {
        case .idle: return .object(["kind": .string("idle")])
        case .needsYou: return .object(["kind": .string("needsYou")])
        case .working: return .object(["kind": .string("working")])
        case .tool(let tool): return .object(["kind": .string("tool"), "tool": .string(tool.rawValue)])
        case .tasks(let title, let more): return .object(["kind": .string("tasks"), "title": .string(title), "more": .number(Double(more))])
        }
    }

    /// The header's second line; nil leaves the name alone.
    var statusLine: String? {
        switch self {
        case .idle: return nil
        // Its own key, so its Chinese reads as the header's status.
        case .needsYou: return String(localized: "status.needsYou", defaultValue: "Waiting for your answer")
        case .working: return String(localized: "Working on it")
        case .tasks(let title, let more): return more > 0 ? "\(title) +\(more)" : title
        case .tool(let tool):
            switch tool {
            case .startingTask: return String(localized: "Starting a task")
            case .messagingTask: return String(localized: "Writing to a task chat")
            case .readingChat: return String(localized: "Reading a chat")
            case .stoppingTask: return String(localized: "Stopping a task")
            case .updatingTasks: return String(localized: "Updating tasks")
            case .startingTopic: return String(localized: "Starting a topic chat")
            case .checkingFollows: return String(localized: "Checking what you follow")
            case .searchingWeb: return String(localized: "Searching the web")
            case .readingPage: return String(localized: "Reading a page")
            case .tidyingUp: return String(localized: "Tidying up context…")
            }
        }
    }

    /// Working, in a tool, or running tasks: the line shimmers and the mascot is alive.
    var isBusy: Bool {
        switch self {
        case .working, .tool, .tasks: return true
        case .idle, .needsYou: return false
        }
    }
}

/// `GET /concierge/chats`: the main chat first, then the topic chats in the
/// drawer's order, each marked when it is in Older.
struct ConciergeChatsResponse: Codable, Sendable {
    var chats: [ConciergeChat]
    /// The guardian's unread messages across these chats, the app icon's
    /// count. Absent from instances before it.
    var unreadTotal: Int?
}

// MARK: - Concierge tasks

/// The state the Concierge gave a task row. The system never derives it.
enum TaskState: String, Codable, Sendable, CaseIterable {
    case next, doing, watching, needsUser = "needs_user", done, dropped
}

/// One task of the Concierge's, as a task row of `GET /chats/:chatId/tasks`
/// carries it. Times are epoch ms.
struct ConciergeTask: Codable, Identifiable, Hashable, Sendable {
    struct LinkedChat: Codable, Hashable, Sendable {
        var id: String
        var name: String
    }

    let id: String
    var title: String
    var state: TaskState
    var summary: String?
    var waitingOn: String?
    var dueAt: Double?
    var rank: Double?
    var chat: LinkedChat?
    /// The Concierge chat the row came from. Older servers leave it out.
    var conciergeChat: ConciergeChat?
    var sourceMessageId: String?
    var createdAt: Double
    var updatedAt: Double
    var completedAt: Double?
    var archivedAt: Double?
    var notSynced: Bool?
    /// How the task stands, derived by the server: `needs_you`, `active`,
    /// `later` or `ended`.
    var status: String?
    /// Why an ended task ended: `done`, `failed`, `stopped` or `no_response`.
    var endReason: String?
    /// What the task chat waits on its owner for, as the server sends it:
    /// a card (`{kind:"card", id, messageId, render, since}`) or an approval
    /// (`{kind:"approval", id, since}`). Null when nothing waits.
    var openWait: JSONValue?
    /// While it needs its owner: since when, epoch ms.
    var waitingSince: Double?
    /// A later task with no check: when it is due, epoch ms.
    var laterAt: Double?

    private enum CodingKeys: String, CodingKey {
        case id, title, state, summary, waitingOn, dueAt, rank, chat, conciergeChat, sourceMessageId
        case createdAt, updatedAt, completedAt, archivedAt, notSynced, status, endReason, openWait
        case waitingSince, laterAt
    }

    init(id: String, title: String, state: TaskState, summary: String? = nil, waitingOn: String? = nil, dueAt: Double? = nil, rank: Double? = nil, chat: LinkedChat? = nil, conciergeChat: ConciergeChat? = nil, sourceMessageId: String? = nil, createdAt: Double, updatedAt: Double, completedAt: Double? = nil, archivedAt: Double? = nil, notSynced: Bool? = nil, status: String? = nil, endReason: String? = nil, openWait: JSONValue? = nil) {
        self.id = id
        self.title = title
        self.state = state
        self.summary = summary
        self.waitingOn = waitingOn
        self.dueAt = dueAt
        self.rank = rank
        self.chat = chat
        self.conciergeChat = conciergeChat
        self.sourceMessageId = sourceMessageId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.archivedAt = archivedAt
        self.notSynced = notSynced
        self.status = status
        self.endReason = endReason
        self.openWait = openWait
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        // A state this build does not know reads from the derived status.
        let derived = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? nil
        state = (try? c.decode(TaskState.self, forKey: .state)) ?? {
            switch derived {
            case "needs_you": return .needsUser
            case "later": return .next
            case "ended": return .done
            default: return .doing
            }
        }()
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        waitingOn = try c.decodeIfPresent(String.self, forKey: .waitingOn)
        dueAt = try c.decodeIfPresent(Double.self, forKey: .dueAt)
        rank = try c.decodeIfPresent(Double.self, forKey: .rank)
        chat = try c.decodeIfPresent(LinkedChat.self, forKey: .chat)
        conciergeChat = try c.decodeIfPresent(ConciergeChat.self, forKey: .conciergeChat)
        sourceMessageId = try c.decodeIfPresent(String.self, forKey: .sourceMessageId)
        createdAt = try c.decode(Double.self, forKey: .createdAt)
        updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        completedAt = try c.decodeIfPresent(Double.self, forKey: .completedAt)
        archivedAt = try c.decodeIfPresent(Double.self, forKey: .archivedAt)
        notSynced = try c.decodeIfPresent(Bool.self, forKey: .notSynced)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        endReason = try c.decodeIfPresent(String.self, forKey: .endReason)
        // A shape this build cannot read drops only the wait, never the task.
        openWait = (try? c.decodeIfPresent(JSONValue.self, forKey: .openWait)) ?? nil
        waitingSince = try? c.decodeIfPresent(Double.self, forKey: .waitingSince)
        laterAt = try? c.decodeIfPresent(Double.self, forKey: .laterAt)
    }
}

// MARK: - Approvals

/// `GET /approvals/:id`.
struct ApprovalRecord: Codable, Hashable, Sendable {
    var id: String
    var status: String
    var executionState: String?
    var executionError: String?
    var resolvedAt: String?
    var updatedAt: String?
    /// Who decided it; `rome:task-ended` and `rome:task-stopped` are Rome
    /// turning it down as its task's wait ran out or its task stopped.
    var resolvedBy: String?
}

extension ApprovalRecord {
    /// The record a card's message shows, as the instance rewrites it each
    /// time the approval changes; nil for a card that says pending, which a
    /// card written before the instance rewrote them always does.
    init?(shown part: MessagePart.ApprovalPart) {
        guard let status = part.storedStatus.flatMap(ApprovalStatus.init(rawValue:)), status != .pending else { return nil }
        let execution: [ApprovalStatus: String] = [.executing: "running", .executed: "succeeded", .failed: "failed"]
        self.init(
            id: part.approvalId,
            status: status == .rejected ? "rejected" : "approved",
            executionState: execution[status],
            resolvedAt: part.resolvedAt,
            resolvedBy: part.resolvedBy
        )
    }
}

// MARK: - Routines

/// One routine of `GET /routines`, with only what a routine card reads. A
/// routine is on unless `enabled` is `false`, as the dashboard reads it.
struct RoutineRef: Decodable, Hashable, Sendable {
    var id: String
    var name: String?
    var key: String?
    var enabled: Bool?
}

/// A routine card's state line.
enum RoutineStatus: Hashable, Sendable {
    /// No routine was made from the card yet.
    case notOn
    case on(routineId: String)
    case paused(routineId: String)

    /// The routine a card made, as the dashboard's card finds it: by the
    /// card's key, else, for a card written before keys, by its name among
    /// routines without a key.
    static func find(_ part: MessagePart.RoutineDraftPart, in routines: [RoutineRef]) -> RoutineStatus {
        let match = part.routineKey.map { key in routines.first { $0.key == key } }
            ?? routines.first { $0.key == nil && $0.name == part.name }
        guard let match else { return .notOn }
        return match.enabled == false ? .paused(routineId: match.id) : .on(routineId: match.id)
    }

    var routineId: String? {
        switch self {
        case .notOn: return nil
        case .on(let id), .paused(let id): return id
        }
    }
}

/// A pending approval and the chat that asked for it, from `GET /approvals?status=pending`.
struct PendingApproval: Hashable, Sendable {
    let id: String
    /// The chat the action ran in (`payload.channelContext.threadId`).
    let chatId: String?
    let part: MessagePart.ApprovalPart
    let createdAt: Date

    /// Reads one row; a row with no id is skipped. A preview the app cannot
    /// read keeps the approval's controls, titled by the row's description.
    init?(json row: JSONValue) {
        guard let id = row["id"]?.string, row["status"]?.string ?? "pending" == "pending" else { return nil }
        self.id = id
        let payload = row["payload"]
        chatId = payload?["channelContext"]?["threadId"]?.string
        var fields: [String: JSONValue] = ["status": .string("pending")]
        if let action = payload?["actionName"]?.string { fields["actionName"] = .string(action) }
        if let preview = payload?["preview"] { fields["preview"] = preview }
        var part = MessagePart.approval(.object(fields), id: id)
        if part.title == nil, let description = row["description"]?.string, !description.isEmpty {
            part = .init(approvalId: id, actionName: part.actionName, title: description, summary: part.summary, fields: part.fields, storedStatus: part.storedStatus, vault: part.vault)
        }
        self.part = part
        createdAt = row["createdAt"]?.string.flatMap(RomeDate.parse) ?? .distantPast
    }

    init(id: String, chatId: String?, part: MessagePart.ApprovalPart, createdAt: Date) {
        self.id = id
        self.chatId = chatId
        self.part = part
        self.createdAt = createdAt
    }
}

/// What an approval card shows, derived from the stored part and the server's record.
enum ApprovalStatus: String, Sendable {
    case pending, approved, executing, executed, rejected, failed

    var isResolved: Bool { self != .pending }

    /// Nothing about it changes any more: rejected, or its run ended.
    var ended: Bool { self == .executed || self == .rejected || self == .failed }

    static func derive(stored: String?, record: ApprovalRecord?) -> ApprovalStatus {
        guard let record else { return ApprovalStatus(rawValue: stored ?? "") ?? .pending }
        switch record.status {
        case "rejected": return .rejected
        case "approved", "auto_approved":
            switch record.executionState {
            case "succeeded": return .executed
            case "failed": return .failed
            case "running": return .executing
            default: return .approved
            }
        default: return .pending
        }
    }
}

// MARK: - AI tools

/// `GET /ai-tools/status`: the two subscriptions Rome can run on.
struct AIToolsStatus: Codable, Sendable {
    struct Window: Codable, Sendable, Equatable {
        var usedPercent: Double?
        var resetsAt: String?
    }

    struct Usage: Codable, Sendable, Equatable {
        var fiveHour: Window?
        var sevenDay: Window?
        /// The last read of the usage failed: its windows may be old.
        var error: String?
    }

    struct Provider: Codable, Sendable, Equatable {
        var loggedIn: Bool?
        var usage: Usage?
        var quotaExhausted: Bool?
        /// The login expired or was revoked: logging in again fixes it.
        var needsReauth: Bool?
        /// When the usage limit ends, while `quotaExhausted`.
        var quotaExhaustedUntil: String?
        /// How Claude is let in: `stored-compatible` and `environment` are API
        /// keys, which have no usage windows and no logout here.
        var authMethod: String?
        /// How ChatGPT is let in: `chatgpt`, or `apikey`, which has no usage windows.
        var authMode: String?

        var usesAPIKey: Bool { authMethod == "stored-compatible" || authMethod == "environment" }
        /// The login is a subscription, whose windows `usage` tells.
        var hasWindows: Bool { !usesAPIKey && authMode != "apikey" }
    }

    /// A ChatGPT device-code login in progress (`codexDeviceLogin`).
    struct DeviceLogin: Codable, Sendable, Equatable {
        var running: Bool?
        var userCode: String?
        var verificationUrl: String?
        /// Why the last login did not complete: expired or declined.
        var lastError: String?
    }

    /// `defaultProvider`: the provider chats that follow the default run on.
    /// Absent from a server before the default existed.
    struct DefaultState: Codable, Sendable, Equatable {
        struct SignedIn: Codable, Sendable, Equatable {
            var anthropic: Bool?
            var openai: Bool?
            var romeCredits: Bool?

            enum CodingKeys: String, CodingKey {
                case anthropic, openai
                case romeCredits = "rome_credits"
            }
        }

        /// `anthropic`, `openai` or `rome_credits`; nil while none is set.
        var provider: DefaultModelProvider?
        var signedIn: SignedIn?
        /// Whether Rome credits could run chats once no AI account is logged in.
        var romeCreditsUsable: Bool?
        /// How many chats follow the default, so a change of it would move them.
        var followingChats: Int?
    }

    var claude: Provider?
    var codex: Provider?
    var codexDeviceLogin: DeviceLogin?
    var defaultProvider: DefaultState?

    func provider(_ provider: DefaultModelProvider) -> Provider? {
        switch provider {
        case .anthropic: return claude
        case .openai: return codex
        case .romeCredits, .unknown: return nil
        }
    }
}

/// A provider chats can run on, as the server names it
/// (docs/domains/agents.md#default-provider). A name this build does not know
/// decodes as `.unknown`, so a newer server keeps decoding.
enum DefaultModelProvider: Hashable, Sendable, Codable, Identifiable {
    case anthropic, openai, romeCredits, unknown(String)

    init(wire: String) {
        switch wire {
        case "anthropic": self = .anthropic
        case "openai": self = .openai
        case "rome_credits": self = .romeCredits
        default: self = .unknown(wire)
        }
    }

    var wire: String {
        switch self {
        case .anthropic: return "anthropic"
        case .openai: return "openai"
        case .romeCredits: return "rome_credits"
        case .unknown(let wire): return wire
        }
    }

    var id: String { wire }

    /// The name the guardian reads, as the web names it.
    var name: String {
        switch self {
        case .anthropic: return "Claude"
        case .openai: return "ChatGPT"
        case .romeCredits: return String(localized: "Rome credits")
        case .unknown(let wire): return wire
        }
    }

    /// The account a guardian logs in to, for the two that have one.
    var account: AIAccount? {
        switch self {
        case .anthropic: return .claude
        case .openai: return .chatgpt
        default: return nil
        }
    }

    init(from decoder: Decoder) throws {
        self.init(wire: try decoder.singleValueContainer().decode(String.self))
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wire)
    }
}

/// One of the two AI accounts the guardian logs in to from the phone.
enum AIAccount: String, Hashable, Sendable, Identifiable, CaseIterable {
    case chatgpt, claude

    var id: String { rawValue }
    var provider: DefaultModelProvider { self == .chatgpt ? .openai : .anthropic }
    var name: String { provider.name }
    /// The path segment of its logout route (`/ai-tools/<segment>/logout`).
    var routeSegment: String { self == .chatgpt ? "codex" : "claude" }
}

/// `POST /ai-tools/codex/device-login/start`: the code to enter and where.
struct DeviceLoginCode: Codable, Sendable, Equatable {
    var userCode: String?
    var verificationUrl: String?
}

/// `GET /ai-tools/rome-credits`: the account's Rome credits, in microdollars
/// as decimal strings. `credits` is null when the instance has none.
struct RomeCreditsResponse: Codable, Sendable {
    struct Credits: Codable, Sendable, Equatable {
        var availableMicros: String?
        var balanceMicros: String?
        var grantedMicros: String?
        var enabled: Bool?

        /// What is left, in dollars; nil when the server does not say.
        var availableDollars: Double? {
            (availableMicros ?? balanceMicros).flatMap(Double.init).map { $0 / 1_000_000 }
        }
    }

    var credits: Credits?
}

// MARK: - Apps

/// One app on the instance, as `GET /api/apps` lists it. Every field but the
/// id is read as optional, so an older server keeps decoding.
struct InstalledApp: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var displayName: String?
    var description: String?
    /// `/api/apps/<id>/icon` when the app has one.
    var iconUrl: String?
    /// The installed version: a new one may bring a new icon.
    var version: String?
    /// `/full/apps/<id>`, set only when the app is running and has a page.
    var fullHref: String?
    /// `local` (made here), `appstore` (installed) or `builtin` (ships with Rome).
    var origin: String?
    var hideInLauncher: Bool?
    /// The app shows on the launcher. An older server leaves it out, and the
    /// app works it out from `hideInLauncher` (`AppLinks.isInLauncher`).
    var isInLauncher: Bool?
    var status: String?
    /// The rest is what the app's menu reads (`AppAction.menu`), as the web's
    /// app menu does. An older server may leave any of it out: the entry it
    /// gates stays hidden.
    /// `installed`, `installing`, `failed` and the like.
    var phase: String?
    var isEnabled: Bool?
    var canToggle: Bool?
    var canUninstall: Bool?
    var canPublish: Bool?
    var canManagePublicAccess: Bool?
    /// The app ships its source, so it can be remixed.
    var includeSource: Bool?
    var hasFrontend: Bool?
    /// `/apps/<id>`, the app's page inside the dashboard.
    var href: String?
    /// Whether the menu offers Remix and Pin. An older server leaves them
    /// out, and the app works them out itself (`AppAction`).
    var canRemix: Bool?
    var canPin: Bool?

    var name: String { displayName ?? id }
}

/// One app of `GET /apps/updates`: a newer release it can be upgraded to.
struct AppUpgrade: Codable, Hashable, Sendable {
    var appId: String
    /// The installed version this was worked out against: once the app's
    /// version differs, the upgrade is stale and never offered.
    var currentVersion: String
    var availableVersion: String
    /// What `POST /apps` takes back to upgrade, as the server wrote it.
    var targetSource: JSONValue
}

/// `GET /sidebar`: the dashboard sidebar's pins, in order.
struct SidebarPins: Codable, Sendable {
    var pins: [SidebarPin]
}

/// One sidebar pin: an app, or one of the dashboard's own pages ("builtin").
struct SidebarPin: Codable, Sendable {
    var type: String
    var id: String
}

struct AppUpgrades: Codable, Sendable {
    var upgradable: [AppUpgrade]
}

struct AppList: Codable, Sendable {
    var apps: [InstalledApp]
}

// MARK: - Trace

/// `GET /chat/messages/:id/content`: a turn's trace, used to list its tool calls.
struct TraceContent: Codable, Sendable {
    struct Trace: Codable, Sendable {
        var segments: [JSONValue]
    }

    var trace: Trace?
}

/// One tool call, as the expanded tool summary lists it.
struct ToolCall: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let detail: String
    let input: JSONValue
}

// MARK: - Dates

/// Remembers what a pure parse made of a string. A chat's rows are rebuilt from
/// its messages on every update of the chat, and parsing each message's date and
/// parts again each time (an ISO 8601 formatter, a JSON decode) made a sheet or
/// the sidebar stutter on a long chat.
final class ParseCache<Value>: @unchecked Sendable {
    private final class Box {
        let value: Value
        init(_ value: Value) { self.value = value }
    }

    /// Bounded, so one-off strings (timestamps of health samples, audit
    /// entries, another account's messages) do not pile up.
    private let cache: NSCache<NSString, Box> = {
        let cache = NSCache<NSString, Box>()
        cache.countLimit = 4000
        return cache
    }()

    func value(for key: String, _ make: (String) -> Value) -> Value {
        if let hit = cache.object(forKey: key as NSString) { return hit.value }
        let value = make(key)
        cache.setObject(Box(value), forKey: key as NSString)
        return value
    }
}

enum RomeDate {
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    nonisolated(unsafe) private static let plain: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let parsed = ParseCache<Date?>()

    static func parse(_ text: String?) -> Date? {
        guard let text else { return nil }
        return parsed.value(for: text) { fractional.date(from: $0) ?? plain.date(from: $0) }
    }

    static func string(_ date: Date) -> String {
        fractional.string(from: date)
    }

    static func fromMillis(_ value: Double?) -> Date? {
        value.map { Date(timeIntervalSince1970: $0 / 1000) }
    }
}

// MARK: - Identity

/// Who is signed in, as `GET /auth/me` names them, read the way the web
/// dashboard's profile menu reads it: the guardian's display name, else
/// "Guardian"; a dashboard admin's email; the Rome Cloud picture when there is one.
struct AccountIdentity: Equatable, Sendable {
    let name: String
    let avatarURL: URL?
    /// The instance's guardian, not a dashboard admin.
    let isGuardian: Bool

    init(name: String, avatarURL: URL? = nil, isGuardian: Bool = true) {
        self.name = name
        self.avatarURL = avatarURL
        self.isGuardian = isGuardian
    }

    init?(json body: JSONValue) {
        let picture = body["avatarUrl"]?.string.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
        switch body["kind"]?.string {
        case "guardian":
            let display = body["displayName"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            name = display.isEmpty ? String(localized: "Guardian") : display
        case "visitor":
            guard let email = body["email"]?.string, !email.isEmpty else { return nil }
            name = email
        default:
            return nil
        }
        avatarURL = picture
        isGuardian = body["kind"]?.string == "guardian"
    }
}

/// A read-only public link to some turns of a chat, or to one file of its
/// outputs: one row of `GET /chat/shares`, or the answer of
/// `POST /chat/sessions/:id/share`. `url` is a path on the instance,
/// `/share/<token>`. docs/domains/chats.md#share-link
struct ChatShareLink: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var url: String
    /// A chat link's title, or a file link's file name.
    var title: String?
    var createdAt: String?
    /// The chat the link was made from, and its name now (the main Chat's
    /// is "Chat"); only in `GET /chat/shares`.
    var chatId: String? = nil
    var chatName: String? = nil
    /// `chat` or `file`; nil from a server that shares chats only.
    var kind: String? = nil

    var date: Date? { createdAt.flatMap(RomeDate.parse) }

    /// It opens one file, not turns of a chat.
    var isFile: Bool { kind == "file" }

    /// A kind this build knows, which it lists; a link of another is left out.
    var known: Bool { kind == nil || kind == "chat" || kind == "file" }
}

/// One file the picked turns' messages link to
/// (`POST /chat/sessions/:id/share/files`).
struct ChatShareFile: Codable, Identifiable, Hashable, Sendable {
    /// Names the file when the link is made.
    let id: String
    var name: String
    /// The path the messages link it by, which tells files of one name apart.
    /// Nil from servers before it was added.
    var link: String? = nil
    var fileKind: String? = nil
    /// In bytes; nil for a file that cannot go with a link.
    var size: Int64? = nil
    /// Why it cannot go with a link; nil when it can.
    var reason: String? = nil

    /// What it previews as: the server's kind, else what its name says.
    var previewKind: FileKind { fileKind.flatMap(FileKind.init(rawValue:)) ?? FileKind(name: name) }
}

struct ChatShareFiles: Codable, Sendable {
    var files: [ChatShareFile]
}

// MARK: - Team

/// `GET /dashboard-access`: the people of this Rome's team (its members), by
/// email, and which of them have signed in. Pending invite links ride along
/// in the answer; the app does not read them.
struct TeamMembers: Codable, Equatable, Sendable {
    /// The members' emails.
    var cloudEmailAccess: [String]
    /// The members' emails that have signed in at least once.
    var joined: [String]? = nil
}

// MARK: - Personal data

/// The answer of `POST /personal-data/ingest`.
struct PersonalDataIngestReply: Codable, Equatable, Sendable {
    var batchId: String?
    /// `ok` or `partial`.
    var status: String?
    var inserted: Int?
    var updated: Int?
    var unchanged: Int?
    var deleted: Int?
    var rejected: [Rejected]?
    var receivedAt: String?
    /// The types whose snapshot this batch committed. Absent from an older
    /// Rome, which commits none.
    var committed: [String]? = nil

    struct Rejected: Codable, Equatable, Sendable {
        /// Upserts first, then deletes after the last upsert.
        var index: Int?
        var key: String?
        /// `unknown_type`, `bad_unit`, `bad_range`, `type_cap`, `too_large`, `bad_item`.
        var code: String?
    }
}

/// One source in `GET /personal-data/sources`: what the Rome holds from one device.
struct PersonalDataCatalogSource: Codable, Equatable, Sendable {
    var source: String
    var title: String?
    var origin: Origin?
    /// `active`, `paused` or `off`.
    var state: String?
    var firstSyncAt: String?
    var lastSyncAt: String?
    var lastResult: String?
    var types: [CatalogType]?

    struct Origin: Codable, Equatable, Sendable {
        var id: String?
        var name: String?
        var platform: String?
    }

    struct CatalogType: Codable, Equatable, Sendable {
        var type: String
        var shape: String?
        var pointCount: Int?
        var earliest: String?
        var latest: String?
        var syncedThrough: String?
    }
}

struct PersonalDataCatalog: Codable, Equatable, Sendable {
    var sources: [PersonalDataCatalogSource]?
}

/// The answer of `DELETE /personal-data/sources/:source/origins/:origin`.
struct PersonalDataDeleteReply: Codable, Equatable, Sendable {
    var deletedPoints: Int?
}

/// A topic chat's working folder (`WorkingFolder` in the API types): a
/// project in the instance's projects folder, or a folder on a computer.
/// The Concierge starts the chat's tasks in one of them.
struct WorkingFolder: Codable, Hashable, Identifiable, Sendable {
    enum Kind: String, Codable, Sendable { case project, device }

    var kind: Kind
    /// A project's name in the projects folder, or a real path on the device.
    var path: String
    var deviceId: String? = nil
    var deviceName: String? = nil
    var platform: String? = nil

    static func project(_ name: String) -> WorkingFolder { WorkingFolder(kind: .project, path: name) }

    static func device(_ id: String, name: String, path: String) -> WorkingFolder {
        WorkingFolder(kind: .device, path: path, deviceId: id, deviceName: name)
    }

    var id: String { kind == .project ? "p:\(path)" : "d:\(deviceId ?? ""):\(path)" }

    /// The folder's own name: the path's last part.
    var name: String {
        let parts = path.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        return parts.last.map(String.init) ?? path
    }

    /// As a client sends it (`WorkingFolderInput`): a project path, or a
    /// device and a path.
    var input: JSONValue {
        switch kind {
        case .project: .object(["kind": .string("project"), "path": .string(path)])
        case .device: .object(["kind": .string("device"), "deviceId": .string(deviceId ?? ""), "path": .string(path)])
        }
    }

    /// The same folder, whatever the server named its device.
    func same(_ other: WorkingFolder) -> Bool { id == other.id }
}

/// `GET` and `PATCH /concierge/chats/:chatId/settings`: a Concierge chat's
/// settings, the main chat's or a topic chat's. The main chat's name is
/// always "Main chat".
struct ChatSettings: Codable, Equatable, Sendable {
    var name: String
    var workingFolders: [WorkingFolder]
    /// Whether the caller edits these settings, every one of them alike
    /// (docs/domains/chats.md#chat-settings). Absent from older instances.
    var canEdit: Bool? = nil
    /// The owner's name, as All chats labels their chats, when the chat is
    /// not the caller's own. Absent from older instances.
    var owner: String? = nil
    /// The chat keeps its name, as a chat on a connection keeps its
    /// platform's. Absent from older instances.
    var fixedName: Bool? = nil

    var editsAll: Bool { canEdit ?? true }
}

/// What a settings save sends: a nil field stays as it is.
struct ChatSettingsUpdate: Equatable, Sendable {
    /// A topic chat's new name; the main chat keeps its own.
    var name: String? = nil
    var workingFolders: [WorkingFolder]? = nil
    /// The folders as last read: the server answers 409 when they changed.
    var expectedWorkingFolders: [WorkingFolder]? = nil

    var isEmpty: Bool { self == ChatSettingsUpdate() }

    var body: JSONValue {
        var body: [String: JSONValue] = [:]
        if let name { body["name"] = .string(name) }
        if let workingFolders { body["workingFolders"] = .array(workingFolders.map(\.input)) }
        if let expectedWorkingFolders { body["expectedWorkingFolders"] = .array(expectedWorkingFolders.map(\.input)) }
        return .object(body)
    }
}

/// `GET /chat/locations`: the places a working folder can be picked from.
/// `devices` is nil when Rome could not read the device list in time; it
/// already leaves out devices with no folders, such as phones.
struct ChatLocations: Decodable, Equatable, Sendable {
    struct Project: Decodable, Equatable, Hashable, Sendable {
        var name: String
        var displayName: String?
        var label: String { displayName ?? name }
    }

    struct Catalog: Decodable, Equatable, Sendable {
        var projects: [Project]
    }

    struct Device: Decodable, Equatable, Hashable, Identifiable, Sendable {
        var id: String
        var name: String
        var platform: String?
    }

    var projects: Catalog
    var devices: [Device]?

    /// The project every chat runs in when none is picked: no folder to add.
    static let defaultProject = "default"

    /// The projects a folder can be picked from, the default one left out.
    var pickableProjects: [Project] { projects.projects.filter { $0.name != Self.defaultProject } }

    /// Whether there is anything to pick at all.
    var hasPlaces: Bool { !pickableProjects.isEmpty || !(devices ?? []).isEmpty }
}

/// `GET /devices/:deviceId/files`: one folder on a computer.
struct DeviceFolderListing: Decodable, Equatable, Sendable {
    struct Entry: Decodable, Equatable, Sendable {
        var name: String
        var type: String
        /// Set when the request asked for hidden entries. An older instance
        /// sends none and keeps them, so a dot name counts as hidden then.
        var hidden: Bool?

        var isHidden: Bool { hidden ?? name.hasPrefix(".") }
    }

    /// Real path, symlinks resolved.
    var path: String
    /// Nil at the filesystem root.
    var parent: String?
    var entries: [Entry]
    var truncated: Bool?

    /// The folders in it, in name order.
    var folders: [String] {
        entries.filter { $0.type == "dir" }.map(\.name).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }

    /// The folders a search shows, in name order: with no search, the ones
    /// not hidden; with one, every folder whose name matches, hidden or not.
    func folders(matching query: String) -> [String] {
        let query = query.trimmingCharacters(in: .whitespaces)
        return entries
            .filter { $0.type == "dir" && (query.isEmpty ? !$0.isHidden : $0.name.localizedCaseInsensitiveContains(query)) }
            .map(\.name)
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }
}
