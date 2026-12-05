import Foundation
import Testing
@testable import Rome

/// A message holding approval "ap-1"'s card, as the instance stores it: written
/// pending, then rewritten in place as the approval changes.
private func card(_ status: String, error: String? = nil, id: String = "card") -> ChatMessage {
    var part: [String: Any] = [
        "type": "approval_card", "approvalId": "ap-1", "actionName": "mail:send",
        "preview": ["kind": "generic", "title": "Send the email", "summary": "To the team"],
        "status": status,
    ]
    if status != "pending" { part["resolvedBy"] = "guardian" }
    if let error { part["executionError"] = error }
    let content = String(data: try! JSONSerialization.data(withJSONObject: [part]), encoding: .utf8)!
    return ChatMessage(id: id, sessionId: "chat-1", role: "assistant", content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_010)))
}

private func said() -> ChatMessage {
    ChatMessage(id: "said", sessionId: "chat-1", role: "user", content: #"[{"type":"text","content":"send it"}]"#, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000)))
}

@MainActor
@Suite(.serialized) struct ApprovalCardStateTests {
    private let base = FileManager.default.temporaryDirectory.appending(path: "rome approvals \(UUID().uuidString)", directoryHint: .isDirectory)

    private func part(_ store: TranscriptStore) -> MessagePart.ApprovalPart? {
        for message in store.messages {
            for case .approval(let part) in message.parts { return part }
        }
        return nil
    }

    private func status(_ store: TranscriptStore) -> ApprovalStatus? {
        part(store).map(store.approvalStatus)
    }

    private func store(_ backend: FakeBackend, version: String? = "1.1.246") async -> TranscriptStore {
        backend.buildVersion = version
        backend.stored = [said(), card("pending")]
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        store.approvalPollInterval = 0.05
        store.start()
        for _ in 0..<100 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        return store
    }

    /// The instance rewrites the card's message and announces it again: the
    /// held message is replaced where it stands, and the phone's copy follows.
    @Test func aRewrittenCardReplacesItsMessageInPlaceAndInTheCache() async throws {
        defer { try? FileManager.default.removeItem(at: base) }
        let backend = FakeBackend()
        let cache = TranscriptCache(root: base, instance: "me.romeos.cc")
        let store = await store(backend)
        store.cache = cache
        #expect(store.messages.map(\.id) == ["said", "card"])

        backend.bus.emit(LiveTopic.chat("chat-1"), .messageInsert(card("failed", error: "SMTP refused")))

        #expect(store.messages.map(\.id) == ["said", "card"])
        #expect(status(store) == .failed)
        #expect(store.approvals["ap-1"]?.executionError == "SMTP refused")
        #expect(store.approvals["ap-1"]?.resolvedBy == "guardian")
        cache.flush()
        TranscriptCache.settle()
        let kept = TranscriptCache(root: base, instance: "me.romeos.cc").messages(chat: "chat-1")
        #expect(kept?.map(\.id) == ["said", "card"])
        #expect(kept?.last?.content.contains(#""status":"failed""#) == true)
        store.stop()
    }

    /// A rewrite the phone missed, as while its socket was down, is read with
    /// the chat on reconnect.
    @Test func aReconnectCatchesUpARewriteThatWasMissed() async {
        let backend = FakeBackend()
        let store = await store(backend)
        #expect(status(store) == .pending)
        backend.stored = [said(), card("executed")]
        backend.bus.emit(LiveTopic.chat("chat-1"), .reconnected)
        for _ in 0..<100 where status(store) != .executed { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(status(store) == .executed)
        #expect(store.messages.map(\.id) == ["said", "card"])
        store.stop()
    }

    /// On an instance that rewrites cards, a card reads its approval once as
    /// it shows, for a card written before it did, and then goes by its message.
    @Test func aCardReadsItsApprovalOnceAndNeverPollsOnANewInstance() async {
        let backend = FakeBackend()
        backend.approvalAnswers["ap-1"] = ApprovalRecord(id: "ap-1", status: "pending")
        let store = await store(backend)
        store.watchApproval("ap-1")
        try? await Task.sleep(for: .milliseconds(400))
        #expect(backend.approvalReads == ["ap-1"])
        store.unwatchApproval("ap-1")
        store.stop()
    }

    /// An older instance never rewrites the card: it is polled while it shows,
    /// and no longer once it leaves the screen.
    @Test func aCardIsPolledOnAnOlderInstanceUntilItLeaves() async {
        let backend = FakeBackend()
        backend.approvalAnswers["ap-1"] = ApprovalRecord(id: "ap-1", status: "pending")
        let store = await store(backend, version: "1.1.245")
        store.watchApproval("ap-1")
        for _ in 0..<100 where backend.approvalReads.count < 3 { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(backend.approvalReads.count >= 3)
        store.unwatchApproval("ap-1")
        let reads = backend.approvalReads.count
        try? await Task.sleep(for: .milliseconds(300))
        #expect(backend.approvalReads.count == reads)
        store.stop()
    }

    /// Two cards for one approval: the reads stop only when the last one leaves.
    @Test func thePollStopsOnlyWhenTheLastCardLeaves() async {
        let backend = FakeBackend()
        backend.approvalAnswers["ap-1"] = ApprovalRecord(id: "ap-1", status: "pending")
        let store = await store(backend, version: "1.1.245")
        store.watchApproval("ap-1")
        store.watchApproval("ap-1")
        store.unwatchApproval("ap-1")
        let reads = backend.approvalReads.count
        try? await Task.sleep(for: .milliseconds(300))
        #expect(backend.approvalReads.count > reads)
        store.unwatchApproval("ap-1")
        store.stop()
    }

    /// A read that was out while the message was rewritten is older than it,
    /// and never puts the card back.
    @Test func anOlderReadNeverUndoesARewrite() async {
        let backend = FakeBackend()
        backend.approvalAnswers["ap-1"] = ApprovalRecord(id: "ap-1", status: "pending")
        backend.approvalDelay = .milliseconds(200)
        let store = await store(backend)
        store.watchApproval("ap-1")
        try? await Task.sleep(for: .milliseconds(50))
        backend.bus.emit(LiveTopic.chat("chat-1"), .messageInsert(card("executed")))
        try? await Task.sleep(for: .milliseconds(400))
        #expect(backend.approvalReads == ["ap-1"])
        #expect(status(store) == .executed)
        store.unwatchApproval("ap-1")
        store.stop()
    }

    /// A card whose message says it ended asks nothing.
    @Test func anEndedCardAsksNothing() async {
        let backend = FakeBackend()
        let store = await store(backend)
        backend.bus.emit(LiveTopic.chat("chat-1"), .messageInsert(card("executed")))
        store.watchApproval("ap-1")
        try? await Task.sleep(for: .milliseconds(200))
        #expect(backend.approvalReads.isEmpty)
        store.unwatchApproval("ap-1")
        store.stop()
    }

    /// A task card's approval says how its run went once it failed.
    @Test func aTaskCardSaysItsRunFailed() throws {
        let json = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"approval","id":"ap-1","title":"Send","since":1,"outcome":{"kind":"approved","execution":{"state":"failed","error":"SMTP refused"}}}"#.utf8))
        guard case .approval(let approval)? = TaskAskCard(json: json)?.kind else { Issue.record("no approval"); return }
        #expect(approval.execution == .failed(error: "SMTP refused"))
        #expect(TaskAskCard.outcomeLine(.approved, execution: approval.execution) == "Approved, but didn't finish")
        // An older instance says only that it was approved.
        let older = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"approval","id":"ap-1","title":"Send","since":1,"outcome":{"kind":"approved"}}"#.utf8))
        guard case .approval(let plain)? = TaskAskCard(json: older)?.kind else { Issue.record("no approval"); return }
        #expect(plain.execution == nil)
        #expect(TaskAskCard.outcomeLine(.approved, execution: plain.execution) == "Approved")
    }
}
