import Foundation
import Network
import Testing
@testable import Rome

@Suite struct LiveResyncTests {
    @Test func firstConnectionOwesNothing() {
        var resync = LiveResync()
        resync.connecting(topics: ["a", "b"])
        let owed1 = resync.confirmed("a")
        #expect(!owed1)
        let owed2 = resync.confirmed("b")
        #expect(!owed2)
    }

    @Test func reconnectAfterADropOwesEachHeldTopicOnce() {
        var resync = LiveResync()
        resync.connecting(topics: ["a", "b"])
        resync.dropped()
        resync.connecting(topics: ["a", "b"])
        let owed3 = resync.confirmed("a")
        #expect(owed3)
        let owed4 = resync.confirmed("a")
        #expect(!owed4)
        let owed5 = resync.confirmed("b")
        #expect(owed5)
        // A topic first subscribed on this connection was loaded fresh.
        let owed6 = resync.confirmed("c")
        #expect(!owed6)
    }

    @Test func aConnectionThatFailsBeforeConfirmingStillOwes() {
        var resync = LiveResync()
        resync.connecting(topics: ["a"])
        resync.dropped()
        resync.connecting(topics: ["a"])
        resync.dropped()
        resync.connecting(topics: ["a"])
        let owed7 = resync.confirmed("a")
        #expect(owed7)
    }

    @Test func aTopicIsOwedUntilConfirmed() {
        var resync = LiveResync()
        resync.dropped()
        resync.connecting(topics: ["a"])
        #expect(resync.owes("a"))
        #expect(!resync.owes("b"))
        _ = resync.confirmed("a")
        #expect(!resync.owes("a"))
    }

    @Test func aHealthyConnectionOwesNothingLater() {
        var resync = LiveResync()
        resync.dropped()
        resync.connecting(topics: ["a"])
        let owed8 = resync.confirmed("a")
        #expect(owed8)
        resync.connecting(topics: ["a"])
        let owed9 = resync.confirmed("a")
        #expect(!owed9)
    }
}

@MainActor
@Suite struct LiveResumeTests {
    /// Nothing listens on port 9, so the socket never receives a frame.
    private func socket() -> LiveEventsSocket {
        LiveEventsSocket(client: APIClient(origin: URL(string: "http://127.0.0.1:9")!, token: { nil }))
    }

    /// Only a listener that asked for a topic no one held hears it is held:
    /// it may have read before the server would send it anything.
    @Test func aTopicsFirstListenersHearTheServerHoldsIt() {
        let events = socket()
        var heard: [String] = []
        _ = events.subscribe(LiveTopic.chat("c")) { event in
            if case .subscribed = event { heard.append("first") }
        }
        events.handle(.subscribed(topic: LiveTopic.chat("c")))
        _ = events.subscribe(LiveTopic.chat("c")) { event in
            if case .subscribed = event { heard.append("late") }
        }
        events.handle(.subscribed(topic: LiveTopic.chat("c")))
        #expect(heard == ["first"])
        events.pause()
    }

    @Test func resumeAsksTheChatOnScreenToRefetchWithoutAnyFrame() {
        let events = socket()
        var refetches = 0
        _ = events.subscribe(LiveTopic.chat("concierge")) { event in
            if case .reconnected = event { refetches += 1 }
        }
        events.watch("concierge")
        events.pause()
        events.resume()
        #expect(refetches == 1)
        events.pause()
    }

    /// What is not on screen refetches once, when the server confirms its
    /// topic, so on a slow link the chat on screen goes first.
    @Test func resumeLeavesWhatIsOffScreenToTheSocket() {
        let events = socket()
        var refetches: [String] = []
        for topic in [LiveTopic.chat("topic"), LiveTopic.chat("concierge"), LiveTopic.chatStatus] {
            _ = events.subscribe(topic) { event in
                if case .reconnected = event { refetches.append(topic) }
            }
        }
        events.watch("topic")
        events.pause()
        events.resume()
        #expect(refetches == [LiveTopic.chat("topic")])
        events.watch(nil)
        events.resume()
        #expect(refetches == [LiveTopic.chat("topic")])
        events.pause()
    }

    /// A chat brought on screen before the socket confirms it refetches as it
    /// shows, so a socket that never comes back cannot leave it stale.
    @Test func aChatShownBeforeTheSocketConfirmsRefetchesAsItShows() {
        let events = socket()
        var refetches: [String] = []
        for topic in [LiveTopic.chat("topic"), LiveTopic.chat("concierge")] {
            _ = events.subscribe(topic) { event in
                if case .reconnected = event { refetches.append(topic) }
            }
        }
        events.watch("topic")
        events.pause()
        events.resume()
        events.watch("concierge")
        #expect(refetches == [LiveTopic.chat("topic"), LiveTopic.chat("concierge")])
        // Shown again, still unconfirmed: the same chat does not read twice in a row.
        events.watch("concierge")
        #expect(refetches.count == 2)
        events.pause()
    }

    /// A socket that was never paused may have sat through a suspension.
    @Test func resumeWithoutAPauseStillRefetches() {
        let events = socket()
        var refetches = 0
        _ = events.subscribe(LiveTopic.chat("concierge")) { event in
            if case .reconnected = event { refetches += 1 }
        }
        events.watch("concierge")
        events.resume()
        #expect(refetches == 1)
        events.resume()
        #expect(refetches == 2)
        events.pause()
    }
}

@Suite struct ForegroundGateTests {
    let start = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func backgroundAlwaysRefetches() {
        var gate = ForegroundGate()
        gate.resignedActive(at: start)
        gate.enteredBackground(at: start)
        let refetch1 = gate.becameActive(at: start + 0.2)
        #expect(refetch1)
    }

    /// Without a background notification, as when pausing never ran.
    @Test func longInactiveRefetches() {
        var gate = ForegroundGate()
        gate.resignedActive(at: start)
        let refetch2 = gate.becameActive(at: start + 90)
        #expect(refetch2)
    }

    @Test func aBriefInactiveMomentDoesNot() {
        var gate = ForegroundGate()
        gate.resignedActive(at: start)
        let refetch3 = gate.becameActive(at: start + 0.4)
        #expect(!refetch3)
    }

    @Test func eachTripCountsOnce() {
        var gate = ForegroundGate()
        gate.enteredBackground(at: start)
        let refetch4 = gate.becameActive(at: start + 5)
        #expect(refetch4)
        let refetch5 = gate.becameActive(at: start + 6)
        #expect(!refetch5)
        var fresh = ForegroundGate()
        let freshRefetch = fresh.becameActive(at: start)
        #expect(!freshRefetch)
    }
}

/// Fails the first request with a dead connection, then answers.
final class DeadThenAliveProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var requests = 0

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.requests += 1
        if Self.requests == 1 {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@Suite(.serialized) struct ConnectionLostRetryTests {
    private func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeadThenAliveProtocol.self]
        return URLSession(configuration: configuration)
    }

    @Test func aGetIsSentOnceMore() async throws {
        DeadThenAliveProtocol.requests = 0
        var request = URLRequest(url: URL(string: "https://rome.test/api/x")!)
        request.httpMethod = "GET"
        _ = try await APIClient.data(for: request, in: session())
        #expect(DeadThenAliveProtocol.requests == 2)
    }

    @Test func aPostIsNotRepeated() async {
        DeadThenAliveProtocol.requests = 0
        var request = URLRequest(url: URL(string: "https://rome.test/api/x")!)
        request.httpMethod = "POST"
        await #expect(throws: URLError.self) { _ = try await APIClient.data(for: request, in: session()) }
        #expect(DeadThenAliveProtocol.requests == 1)
    }
}

@MainActor
@Suite struct ResyncCoalescingTests {
    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func aBurstOfRefetchRequestsReloadsOnce() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let before = backend.newestFetches
        // A resume and two confirmed topics, all at once.
        backend.bus.emit(LiveTopic.chat("concierge"), .reconnected)
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        store.resync()
        await settle()
        #expect(backend.newestFetches - before == 1)
    }

    @Test func requestsDuringAReloadAddOneMore() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let before = backend.newestFetches
        backend.duringNewestFetch = {
            backend.bus.emit(LiveTopic.chat("concierge"), .reconnected)
            backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        }
        store.resync()
        await settle()
        #expect(backend.newestFetches - before == 2)
    }

    @Test func aResumedChatShowsWhatArrivedWhileAway() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": "It reported back: ready."]]), encoding: .utf8)!
        backend.stored.append(ChatMessage(id: "late", sessionId: "concierge", role: "assistant", content: content, createdAt: RomeDate.string(.now)))
        let arrivalsBefore = store.arrivals
        backend.bus.emit(LiveTopic.chat("concierge"), .reconnected)
        await settle()
        #expect(store.messages.map(\.id).contains("late"))
        // Counted like a live reply, so the list can offer "New messages".
        #expect(store.arrivals == arrivalsBefore + 1)
    }

    /// A push opens its chat: its refetch and the screen's first read are one.
    @Test func openingDuringAPushRefetchReadsOnce() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "topic", kind: .concierge, backend: backend)
        store.resync()
        store.start()
        await settle()
        #expect(backend.newestFetches == 1)
    }

    /// The chat refetches on its own topic's confirmation, not on chat.status's too.
    @Test func aConfirmedStatusTopicDoesNotReloadTheChat() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "topic", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let before = backend.newestFetches
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(backend.newestFetches == before)
    }

    /// A turn's end reads the page again, but not the running turn: the
    /// event already said it ended.
    @Test func aTurnsEndReadsThePageButNotTheTurns() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let fetches = backend.newestFetches
        let turnReads = backend.turnReads
        backend.bus.emit(LiveTopic.chatStatus, .sessionRunning(sessionId: "concierge", running: false))
        await settle()
        #expect(backend.newestFetches - fetches == 1)
        #expect(backend.turnReads == turnReads)
    }

    /// A turn's start reads the page too: a message another device sent,
    /// which the server never announces, shows while its turn runs.
    @Test func aTurnsStartShowsAMessageAnotherDeviceSent() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        backend.stored = [ChatMessage(id: "elsewhere", sessionId: "concierge", role: "user", content: #"[{"type":"text","content":"from the laptop"}]"#, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000)))]
        backend.turns = [ActiveTurn(turnId: "t1", status: "running")]
        backend.bus.emit(LiveTopic.chatStatus, .sessionRunning(sessionId: "concierge", running: true))
        await settle()
        #expect(store.messages.map(\.id) == ["elsewhere"])
        #expect(store.running)
    }

    /// A turn that ends while a reload is on its way reads once more after
    /// it, never alongside it.
    @Test func aTurnsEndDuringAReloadReadsAfterIt() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let fetches = backend.newestFetches
        let turnReads = backend.turnReads
        backend.duringNewestFetch = {
            backend.bus.emit(LiveTopic.chatStatus, .sessionRunning(sessionId: "concierge", running: false))
            try? await Task.sleep(for: .milliseconds(50))
        }
        store.resync()
        await settle()
        #expect(backend.newestFetches - fetches == 2)
        #expect(backend.newestMostInFlight == 1)
        // Only the resync asks for the running turn.
        #expect(backend.turnReads - turnReads == 1)
    }

    /// The read after a send joins the one on its way, plus one more.
    @Test func aSendsReadJoinsTheOneOnItsWay() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        let fetches = backend.newestFetches
        var sendRead: Task<Bool, Never>?
        backend.duringNewestFetch = {
            sendRead = Task { await store.refreshLatest() }
            try? await Task.sleep(for: .milliseconds(50))
        }
        store.resync()
        for _ in 0..<100 where sendRead == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(await sendRead?.value == true)
        #expect(backend.newestFetches - fetches == 2)
        #expect(backend.newestMostInFlight == 1)
    }

    @Test func theFirstLoadIsNotAnArrival() async {
        let backend = FakeBackend()
        let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": "Earlier"]]), encoding: .utf8)!
        backend.stored = [ChatMessage(id: "old", sessionId: "concierge", role: "assistant", content: content, createdAt: RomeDate.string(.now))]
        let store = TranscriptStore(sessionId: "concierge", kind: .concierge, backend: backend)
        store.start()
        await settle()
        #expect(store.messages.count == 1)
        #expect(store.arrivals == 0)
    }

    @Test func taskChatsRefreshOnceForABurst() async {
        let backend = FakeBackend()
        let store = TaskChatsStore(backend: backend)
        store.start()
        await settle()
        let before = backend.sessionFetches
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        backend.bus.emit(LiveTopic.chatStatus, .reconnected)
        await settle()
        #expect(backend.sessionFetches - before == 1)
    }
}

/// A loopback peer records the client's frames. Tests deliver replies in the order under test.
private final class TopicSocket: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var messages: [String] = []
    private var connections: [NWConnection] = []
    var sent: [String] { lock.withLock { messages } }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        listener = try NWListener(using: parameters, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            lock.withLock { connections.append(connection) }
            connection.start(queue: .global())
            receive(connection)
        }
        listener.start(queue: .global())
    }

    private func receive(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, context, _, error in
            guard let self, error == nil, let data else { return }
            // Only text frames are the client's. A test that a busy runner
            // holds past 25 s also gets the socket's keep-alive ping here.
            let frame = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            if frame?.opcode == .text {
                lock.withLock { messages.append(String(decoding: data, as: UTF8.self)) }
            }
            receive(connection)
        }
    }

    // Poll on the same actor that sends retries. Time spent waiting for
    // other tests on that actor must not exhaust the poll budget.
    @MainActor func waitFor(_ count: Int, matching matches: (String) -> Bool = { _ in true }) async throws {
        for _ in 0..<500 {
            if sent.filter(matches).count >= count { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(sent.filter(matches).count >= count)
    }

    @MainActor func client() async throws -> APIClient {
        for _ in 0..<300 {
            if let port = listener.port?.rawValue, port != 0 {
                return APIClient(origin: URL(string: "http://127.0.0.1:\(port)")!, token: { nil })
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw CancellationError()
    }

    func stop() {
        listener.cancel()
        lock.withLock { for connection in connections { connection.cancel() } }
    }
}

@MainActor
@Suite struct SubscriptionRetryTests {
    @Test func onlyTheRejectedTopicRetriesAndCatchesUpOnce() async throws {
        let socket = try TopicSocket()
        defer { socket.stop() }
        // The main actor can be busy past both deadlines before a sleeping test resumes.
        var delays: [Duration] = []
        let events = LiveEventsSocket(client: try await socket.client()) { delays.append($0) }
        defer { events.pause() }
        let topic = LiveTopic.chat("c")
        var reads = 0
        let first = events.subscribe(topic) { _ in }
        try await socket.waitFor(1)
        let chatFrame = try #require(socket.sent.first)
        _ = events.subscribe(topic) { if case .reconnected = $0 { reads += 1 } }
        _ = events.subscribe(LiveTopic.chatStatus) { _ in }
        try await socket.waitFor(2)
        let initial = socket.sent
        try #require(initial.count == 2 && initial.last != chatFrame)
        let frame = try #require(LiveEventsSocket.frame(#"{"type":"error","topic":"chat.session:c","message":"Subscribe failed"}"#))
        events.handle(frame)
        events.unsubscribe(first)
        try await socket.waitFor(3)
        #expect(delays == [.seconds(1)])
        #expect(socket.sent == initial + [chatFrame])
        events.handle(frame)
        try await socket.waitFor(4)
        #expect(delays == [.seconds(1), .seconds(2)])
        #expect(socket.sent == initial + [chatFrame, chatFrame])
        #expect(reads == 0)
        events.handle(.subscribed(topic: topic))
        events.handle(.subscribed(topic: topic))
        #expect(reads == 1)
    }

    @Test func aRetryFromTheOldSocketCannotSubscribeAgainAfterResume() async throws {
        let socket = try TopicSocket()
        defer { socket.stop() }
        let events = LiveEventsSocket(client: try await socket.client())
        defer { events.pause() }
        _ = events.subscribe(LiveTopic.chatStatus) { _ in }
        try await socket.waitFor(1)
        let first = try #require(socket.sent.first)
        events.handle(.rejected(topic: LiveTopic.chatStatus, temporary: true))
        events.pause()
        events.resume()
        // pause() can send an unsubscribe before the new connection opens.
        try await socket.waitFor(2) { $0 == first }
        // Give the old one-second retry time to send a third subscription.
        try await Task.sleep(for: .milliseconds(1300))
        #expect(socket.sent.filter { $0 == first }.count == 2)
    }

    @Test func permanentErrorsAndAbandonedTopicsDoNotRetry() async throws {
        let socket = try TopicSocket()
        defer { socket.stop() }
        let events = LiveEventsSocket(client: try await socket.client())
        defer { events.pause() }
        for reason in ["Not found", "Unknown topic", "Too many subscriptions"] {
            let topic = LiveTopic.chat(reason)
            _ = events.subscribe(topic) { _ in }
            let frame = try #require(LiveEventsSocket.frame(#"{"type":"error","topic":"\#(topic)","message":"\#(reason)"}"#))
            events.handle(frame)
        }
        let token = events.subscribe("chat.session:away") { _ in }
        events.handle(.rejected(topic: "chat.session:away", temporary: true))
        events.unsubscribe(token)
        events.watch("one")
        events.handle(.rejected(topic: "chat.watch:one", temporary: true))
        events.watch("two")
        let confirmed = LiveTopic.chat("confirmed")
        _ = events.subscribe(confirmed) { _ in }
        events.handle(.rejected(topic: confirmed, temporary: true))
        events.handle(.subscribed(topic: confirmed))
        try await socket.waitFor(9)
        let before = socket.sent
        try await Task.sleep(for: .milliseconds(1200))
        #expect(socket.sent == before)
    }
}
