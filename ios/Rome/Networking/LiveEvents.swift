import Foundation
import UIKit

/// An event from the dashboard's live-events socket (`/ws/events`).
enum LiveEvent: Sendable {
    /// A chat started or stopped running a turn (`chat.status`).
    case sessionRunning(sessionId: String, running: Bool)
    /// How the running turn shows the typing dots (`message_writing` on
    /// `chat.session:<id>`): `exact` while `writing`, or `simulated`.
    case messageWriting(sessionId: String, turnId: String, mode: WritingMode, writing: Bool)
    /// A message was stored in a chat (`chat.session:<id>`).
    case messageInsert(ChatMessage, rewritten: Bool = false)
    /// The Concierge's reaction on a guardian message changed (`message_reaction`).
    /// Nil: it has none now.
    case reaction(sessionId: String, messageId: String, reaction: String?)
    /// Rome's status on a guardian message changed (`message_status`).
    /// Nil: it has none now.
    case status(sessionId: String, messageId: String, status: String?)
    /// A task's question or approval that a card in the chat shows ended
    /// (`chat_card_settled`): `card` replaces the card of every part that shows it.
    case cardSettled(sessionId: String, card: JSONValue)
    /// What the guardian may well write next (`prompt_suggestion`). Nil: none
    /// holds any more.
    case promptSuggestion(sessionId: String, text: String?)
    /// A Concierge chat's activity changed (`concierge_activity`). Nil: a
    /// state this build does not know, shown as no status line.
    /// `at`: when it took effect on the server, epoch milliseconds.
    case conciergeActivity(chatId: String, activity: ConciergeActivity?, at: Double? = nil)
    /// The Concierge was renamed (`agent_name_changed`, newer instances).
    case agentName(String?)
    /// A chat was renamed.
    case sessionName(sessionId: String, name: String)
    /// Something a Concierge chat's task list holds changed, or a task of
    /// its owner's other Concierge chats (`tasks_changed` on
    /// `chat.tasks:<chatId>`). `follows`: a follow was among what changed;
    /// the list itself carries each follow's state, so nothing reads more.
    /// `taskIds`: the tasks that changed, so a task link reads only these
    /// again; nil when any may have. `list`: false
    /// when the list shows none of what changed, so it is not read again.
    case taskListChanged(chatId: String, follows: Bool = false, taskIds: [String]? = nil, list: Bool = true)
    /// `outputs_changed` on `chat.session:<chatId>`: the chat's outputs may
    /// have changed, so the Outputs tab reads its list again.
    case outputsChanged(chatId: String)
    /// Events may have been missed: the app came back to the foreground, or
    /// the socket came back after a drop. Listeners refetch what they show.
    case reconnected
    /// The server confirmed a topic this listener asked for first, which no
    /// one held yet: an event sent before it never arrived, so a listener
    /// that read before subscribing reads again.
    case subscribed
}

/// How a turn shows the typing dots: `exact` where the provider says when
/// it writes a message (the dots show while it does), `simulated` where it
/// cannot (each new message waits behind the dots for a moment).
enum WritingMode: String, Sendable { case exact, simulated }

/// The source of live events. The real socket and the demo backend both implement it.
@MainActor
protocol LiveEventSource: AnyObject {
    /// Starts delivering `topic`'s events. Returns a token for `unsubscribe`.
    func subscribe(_ topic: String, _ handler: @escaping @MainActor (LiveEvent) -> Void) -> UUID
    func unsubscribe(_ token: UUID)
    func pause()
    func resume()
    /// The chat on the phone's screen, by the server's id, or nil for none:
    /// the instance does not push what the Concierge says there.
    func watch(_ chatId: String?)
}

extension LiveEventSource {
    /// Stand-ins (demo, tests) have no instance to tell.
    func watch(_ chatId: String?) {}
}

enum LiveTopic {
    static let chatStatus = "chat.status"
    /// What the Concierge is doing in each of the guardian's Concierge chats.
    static let conciergeActivity = "concierge.activity"
    static func chat(_ sessionId: String) -> String { "chat.session:\(sessionId)" }
    /// A Concierge chat's task list, by the chat's server id.
    static func chatTasks(_ chatId: String) -> String { "chat.tasks:\(chatId)" }
    /// Held for the one chat on screen; it carries no events.
    static func watch(_ chatId: String) -> String { "chat.watch:\(chatId)" }
}

/// The phone's one watch: which frames move it from chat to chat.
struct ChatWatch {
    private(set) var chatId: String?

    /// The frames that move the watch to `next`: leave the old chat, then
    /// hold the new one. None when it stays.
    mutating func move(to next: String?) -> [(type: String, topic: String)] {
        guard next != chatId else { return [] }
        var frames: [(type: String, topic: String)] = []
        if let chatId { frames.append(("unsubscribe", LiveTopic.watch(chatId))) }
        if let next { frames.append(("subscribe", LiveTopic.watch(next))) }
        chatId = next
        return frames
    }

    /// What a new connection holds, if a chat is on screen.
    var topic: String? { chatId.map(LiveTopic.watch) }

    /// What a new connection subscribes, the watch first: it never meets the
    /// server's cap on data topics, whatever comes after it.
    func connecting(_ topics: Set<String>) -> [String] {
        (topic.map { [$0] } ?? []) + topics.sorted()
    }
}

/// Which view set the chat on screen, so a view replaced by a new one cannot
/// clear the chat the new one set.
struct ScreenChat {
    private(set) var chat: String?
    private var owner: UUID?

    mutating func show(_ chat: String?, by owner: UUID) {
        self.chat = chat
        self.owner = owner
    }

    /// Clears the chat only if `owner` set it last.
    mutating func hide(by owner: UUID) {
        guard self.owner == owner else { return }
        chat = nil
        self.owner = nil
    }
}

/// When the socket's listeners must refetch after a connection that followed
/// a drop or a pause: once per topic held before, when the server confirms it
/// again. Events sent before that confirmation are gone.
struct LiveResync {
    private var missed = false
    /// Topics this connection still owes a refetch for.
    private var owed: Set<String> = []

    /// The connection closed with events possibly unsent: a drop or a pause.
    mutating func dropped() { missed = true }

    /// A new connection starts with `topics`.
    mutating func connecting(topics: Set<String>) {
        owed = missed ? topics : []
        missed = false
    }

    /// The server confirmed `topic` on this connection. True when its
    /// listeners missed events and should refetch now.
    mutating func confirmed(_ topic: String) -> Bool {
        owed.remove(topic) != nil
    }

    /// Whether `topic` still waits for its refetch on this connection.
    func owes(_ topic: String) -> Bool { owed.contains(topic) }
}

/// One WebSocket carries every topic. It reconnects with backoff, subscribes
/// again to what it held, and tells listeners when they may have missed events.
@MainActor
final class LiveEventsSocket: LiveEventSource {
    private struct Subscription {
        let topic: String
        let handler: @MainActor (LiveEvent) -> Void
        /// The server has confirmed the topic since this subscription began.
        var confirmed = false
    }

    private let client: APIClient
    private let session = URLSession(configuration: .default)
    private var retries: [String: (waitMs: Int, work: Task<Void, Never>)] = [:]
    private let waitForSubscriptionRetry: @MainActor (Duration) async throws -> Void
    private var task: URLSessionWebSocketTask?
    private var subscriptions: [UUID: Subscription] = [:]
    /// The suggestion each topic holds on this connection. The server sends it
    /// once, as the topic is subscribed, so a later listener gets it from here.
    private var suggestions: [String: LiveEvent] = [:]
    private var attempt = 0
    private var paused = false
    private var resync = LiveResync()
    private var reconnectWork: Task<Void, Never>?
    private var pingWork: Task<Void, Never>?
    private var generation = 0
    private var watching = ChatWatch()

    init(
        client: APIClient,
        waitForSubscriptionRetry: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.client = client
        self.waitForSubscriptionRetry = waitForSubscriptionRetry
    }

    func subscribe(_ topic: String, _ handler: @escaping @MainActor (LiveEvent) -> Void) -> UUID {
        let token = UUID()
        let isNew = !subscriptions.values.contains { $0.topic == topic }
        let held = subscriptions.values.contains { $0.topic == topic && $0.confirmed }
        subscriptions[token] = Subscription(topic: topic, handler: handler, confirmed: held)
        if task == nil {
            connect()
        } else if isNew {
            sendFrame(type: "subscribe", topic: topic)
        }
        if let suggestion = suggestions[topic] { handler(suggestion) }
        return token
    }

    func unsubscribe(_ token: UUID) {
        guard let removed = subscriptions.removeValue(forKey: token) else { return }
        if !subscriptions.values.contains(where: { $0.topic == removed.topic }) {
            retries.removeValue(forKey: removed.topic)?.work.cancel()
            suggestions[removed.topic] = nil
            sendFrame(type: "unsubscribe", topic: removed.topic)
        }
    }

    /// The app left the foreground: a goodbye. Every topic is unsubscribed and
    /// the socket closed at once, so the server stops counting this phone as
    /// watching its chats and pushes what is said there. A background task
    /// holds the app awake while the frames go out.
    func pause() {
        guard !paused else { return }
        paused = true
        resync.dropped()
        let hold = BackgroundHold("live-events-goodbye")
        // The watch first: it is what the push depends on.
        if let watch = watching.topic { sendFrame(type: "unsubscribe", topic: watch) }
        for topic in Set(subscriptions.values.map(\.topic)) {
            sendFrame(type: "unsubscribe", topic: topic)
        }
        disconnect()
        Task {
            try? await Task.sleep(for: .seconds(1))
            hold.end()
        }
    }

    /// The app is back in front. The chat on screen refetches right away,
    /// before the socket is back: a socket that is slow, refused or dead must
    /// not keep it on what it showed before. Every listener, that chat's too,
    /// refetches as the server confirms its topic, which covers what was sent
    /// in between. The rest wait for that, so on a slow link the chat on
    /// screen is not queued behind lists nobody is looking at. The socket
    /// starts over even if it was never paused, since one that sat through a
    /// suspension can look open and deliver nothing.
    func resume() {
        paused = false
        guard !subscriptions.isEmpty else { return }
        resync.dropped()
        if let chatId = watching.chatId {
            let topic = LiveTopic.chat(chatId)
            for subscription in Array(subscriptions.values) where subscription.topic == topic {
                subscription.handler(.reconnected)
            }
        }
        connect()
    }

    func watch(_ chatId: String?) {
        let frames = watching.move(to: chatId)
        for frame in frames where frame.type == "unsubscribe" {
            retries.removeValue(forKey: frame.topic)?.work.cancel()
        }
        // A chat that comes on screen before the server confirms its topic
        // refetches now, as the chat on screen at the return did: a socket
        // that never comes back must not leave it stale. The confirmation
        // still refetches it too.
        if let chatId, !frames.isEmpty, resync.owes(LiveTopic.chat(chatId)) {
            for subscription in Array(subscriptions.values) where subscription.topic == LiveTopic.chat(chatId) {
                subscription.handler(.reconnected)
            }
        }
        // Paused or not connected: the next connection holds the new watch.
        guard !paused, task != nil else { return }
        for frame in frames { sendFrame(type: frame.type, topic: frame.topic) }
    }

    private func connect() {
        guard !paused else { return }
        disconnect()
        generation += 1
        let current = generation
        let task = session.webSocketTask(with: client.socketRequest("/ws/events"))
        self.task = task
        task.resume()
        let topics = Set(subscriptions.values.map(\.topic))
        resync.connecting(topics: topics)
        for topic in watching.connecting(topics) {
            sendFrame(type: "subscribe", topic: topic)
        }
        receive(task, generation: current)
        pingWork = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(25))
                guard let self, self.generation == current else { return }
                self.task?.sendPing { _ in }
            }
        }
    }

    private func cancelRetries() {
        for retry in retries.values { retry.work.cancel() }
        retries.removeAll()
    }

    private func disconnect() {
        cancelRetries()
        suggestions = [:]
        reconnectWork?.cancel()
        pingWork?.cancel()
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
    }

    private func receive(_ task: URLSessionWebSocketTask, generation current: Int) {
        task.receive { [weak self] result in
            // Read here, off the main actor: only the typed event goes over.
            let frame: LiveFrame? = if case .success(.string(let text)) = result { Self.frame(text) } else { nil }
            Task { @MainActor in
                guard let self, self.generation == current, self.task === task else { return }
                switch result {
                case .success:
                    self.attempt = 0
                    if let frame { self.handle(frame) }
                    self.receive(task, generation: current)
                case .failure:
                    self.resync.dropped()
                    // A refused session would fail every retry the same way;
                    // the REST client's handler gets a fresh one.
                    if (task.response as? HTTPURLResponse)?.statusCode == 401 { self.client.reportUnauthorized() }
                    self.scheduleReconnect()
                }
            }
        }
    }

    private func scheduleReconnect() {
        cancelRetries()
        suggestions = [:]
        guard !paused, !subscriptions.isEmpty else { return }
        task = nil
        attempt += 1
        let delay = min(30.0, pow(2.0, Double(min(attempt, 5))) * 0.5)
        reconnectWork = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    private func sendFrame(type: String, topic: String) {
        guard let task else { return }
        let frame = #"{"type":"\#(type)","topic":"\#(topic)"}"#
        task.send(.string(frame)) { _ in }
    }

    /// Delivers one frame to the topic's listeners; internal so tests can feed frames.
    func handle(_ frame: LiveFrame) {
        switch frame {
        case .rejected(let topic, let temporary):
            let previous = retries.removeValue(forKey: topic)
            previous?.work.cancel()
            guard temporary, !paused,
                  watching.topic == topic || subscriptions.values.contains(where: { $0.topic == topic })
            else { return }
            let waitMs = min(30_000, (previous?.waitMs ?? 500) * 2)
            let work = Task { [weak self, waitForSubscriptionRetry] in
                try? await waitForSubscriptionRetry(.milliseconds(waitMs))
                guard !Task.isCancelled else { return }
                self?.sendFrame(type: "subscribe", topic: topic)
            }
            retries[topic] = (waitMs, work)
        case .subscribed(let topic):
            let retry = retries.removeValue(forKey: topic)
            retry?.work.cancel()
            let owed = resync.confirmed(topic) || retry != nil
            for (token, subscription) in Array(subscriptions) where subscription.topic == topic {
                let first = !subscription.confirmed
                subscriptions[token]?.confirmed = true
                if owed { subscription.handler(.reconnected) } else if first { subscription.handler(.subscribed) }
            }
        case .event(let topic, let event):
            let listeners = subscriptions.values.filter { $0.topic == topic }
            // One on its way as the last listener left would never hear its end.
            guard !listeners.isEmpty else { return }
            if case .promptSuggestion(_, let text) = event { suggestions[topic] = text == nil ? nil : event }
            for subscription in listeners {
                subscription.handler(event)
            }
        }
    }

    /// A subscription result or an event on the socket.
    enum LiveFrame: Sendable {
        case subscribed(topic: String)
        case rejected(topic: String, temporary: Bool)
        case event(topic: String, LiveEvent)
    }

    /// The frame's `data` decoded straight from the text as a typed model.
    private struct Envelope<Model: Decodable>: Decodable {
        let data: Model
    }

    /// Reads a frame. It runs off the main actor: a frame can hold a whole
    /// message, and its decode would take the main thread's time.
    nonisolated static func frame(_ text: String) -> LiveFrame? {
        guard let data = text.data(using: .utf8),
              let frame = try? JSONDecoder().decode(JSONValue.self, from: data),
              let topic = frame["topic"]?.string
        else { return nil }
        if frame["type"]?.string == "subscribed" { return .subscribed(topic: topic) }
        if frame["type"]?.string == "error" {
            return .rejected(topic: topic, temporary: frame["message"]?.string == "Subscribe failed")
        }
        guard frame["type"]?.string == "event", let name = frame["event"]?.string else { return nil }
        // A message is decoded from the text itself, not encoded
        // from its JSON value and decoded again.
        let event: LiveEvent? = switch name {
        case "message_insert":
            (try? JSONDecoder().decode(Envelope<ChatMessage>.self, from: data)).map {
                .messageInsert($0.data, rewritten: frame["data"]?["rewritten"]?.bool == true)
            }
        default: decode(name: name, data: frame["data"])
        }
        return event.map { .event(topic: topic, $0) }
    }

    nonisolated static func decode(name: String, data: JSONValue?) -> LiveEvent? {
        guard let data else { return nil }
        switch name {
        case "session_running":
            guard let id = data["sessionId"]?.string, let running = data["running"]?.bool else { return nil }
            return .sessionRunning(sessionId: id, running: running)
        case "message_writing":
            guard let id = data["sessionId"]?.string, let turn = data["turnId"]?.string,
                  let mode = data["mode"]?.string.flatMap(WritingMode.init(rawValue:)) else { return nil }
            return .messageWriting(sessionId: id, turnId: turn, mode: mode, writing: data["writing"]?.bool ?? false)
        case "session_name":
            guard let id = data["sessionId"]?.string, let name = data["name"]?.string else { return nil }
            return .sessionName(sessionId: id, name: name)
        case "tasks_changed":
            guard let id = data["chatId"]?.string else { return nil }
            return .taskListChanged(
                chatId: id,
                follows: data["follows"]?.bool == true,
                taskIds: data["taskIds"]?.array.map { $0.compactMap(\.string) },
                list: data["list"]?.bool != false
            )
        case "outputs_changed":
            guard let id = data["chatId"]?.string else { return nil }
            return .outputsChanged(chatId: id)
        case "message_insert":
            guard let message = data.decoded(ChatMessage.self) else { return nil }
            return .messageInsert(message, rewritten: data["rewritten"]?.bool == true)
        case "message_reaction":
            guard let id = data["sessionId"]?.string, let message = data["messageId"]?.string else { return nil }
            return .reaction(sessionId: id, messageId: message, reaction: data["reaction"]?.string)
        case "message_status":
            guard let id = data["sessionId"]?.string, let message = data["messageId"]?.string else { return nil }
            return .status(sessionId: id, messageId: message, status: data["status"]?.string)
        case "chat_card_settled":
            guard let id = data["sessionId"]?.string, let card = data["card"], card["kind"]?.string != nil, card["id"]?.string != nil else { return nil }
            return .cardSettled(sessionId: id, card: card)
        case "prompt_suggestion":
            guard let id = data["sessionId"]?.string else { return nil }
            return .promptSuggestion(sessionId: id, text: data["text"]?.string)
        case "concierge_activity":
            guard let chatId = data["chatId"]?.string, let activity = data["activity"] else { return nil }
            return .conciergeActivity(chatId: chatId, activity: ConciergeActivity(json: activity), at: data["at"]?.number)
        case "agent_name_changed":
            return .agentName(AgentName.display(data["agentName"]?.string))
        default:
            return nil
        }
    }
}

extension JSONValue {
    /// Re-decodes this value as a typed model.
    func decoded<T: Decodable>(_ type: T.Type) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}

/// A short stretch of background time, ended once, by hand or by the system.
@MainActor
final class BackgroundHold {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
