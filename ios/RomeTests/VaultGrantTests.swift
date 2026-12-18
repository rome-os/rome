import Foundation
import SwiftUI
import Testing
@testable import Rome

@MainActor
@Suite struct VaultGrantTests {
    private let preview = JSONValue.object([
        "kind": .string("secret_access"), "names": .array([.string("Z"), .string("A")]), "ttlMinutes": .number(15),
    ])

    /// MainShell keeps the main chat mounted when another chat covers it.
    @Test func hidingAMountedChatClearsThePINAndFocus() async throws {
        let request = try #require(VaultGrant(id: "ap", preview: preview))
        func chat(hidden: Bool) -> some View {
            VaultPINCard(request: request, reason: nil, submitting: nil, error: nil, grant: { _, _ in }, reject: {})
                .opacity(hidden ? 0 : 1)
                .environment(\.offScreen, hidden)
        }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: chat(hidden: false))
        window.rootViewController = host
        window.isHidden = false
        defer {
            window.isHidden = true
            window.rootViewController = nil
            window.windowScene = nil
        }
        func secureField(in view: UIView) -> UITextField? {
            if let field = view as? UITextField, field.isSecureTextEntry { return field }
            for child in view.subviews {
                if let field = secureField(in: child) { return field }
            }
            return nil
        }
        host.view.layoutIfNeeded()
        let field = try #require(secureField(in: host.view))
        try #require(field.becomeFirstResponder())
        field.insertText("012345")
        try #require(field.text?.count == 6)
        host.rootView = chat(hidden: true)
        for _ in 0..<50 where field.isFirstResponder || field.hasText {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!field.isFirstResponder)
        host.rootView = chat(hidden: false)
        host.view.layoutIfNeeded()
        #expect(secureField(in: host.view) === field)
        #expect(!field.hasText)
    }

    @Test func onlyCompleteVaultRequestsAllowNativeEntry() throws {
        struct Case: Decodable {
            let preview: JSONValue
            let names: [String]?
            let minutes: Int?
        }
        let file = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/vault-grants.json")
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: file))
        for sample in cases {
            func card(_ action: String) -> MessagePart.ApprovalPart {
                MessagePart.approval(.object(["actionName": .string(action), "preview": sample.preview]), id: "ap")
            }
            let part = card("system:vault_apply")
            #expect(part.needsPIN)
            #expect(part.vault?.names == sample.names)
            #expect(part.vault?.ttlMinutes == sample.minutes)
            #expect(card("mail:send").vault == nil)
        }
    }

    @Test func onlySixASCIIDigitsAndTheExactScopeAreSent() throws {
        let grant = try #require(VaultGrant(id: "ap", preview: preview))
        for pin in ["", "12345", "1234567", "abc123", "１２３４５６"] {
            #expect(throws: VaultFailure.invalid) { try grant.body(pin: pin) }
        }
        let body = try JSONDecoder().decode(JSONValue.self, from: grant.body(pin: "012345"))
        #expect(body == .object([
            "approvalId": .string("ap"), "pin": .string("012345"),
            "names": .array([.string("Z"), .string("A")]), "ttlMinutes": .number(15),
        ]))
    }

    @Test func signerFailuresAreDistinctFromOrdinaryDecisions() throws {
        func failure(_ status: Int, _ body: String) -> VaultFailure {
            VaultFailure(status: status, data: Data(body.utf8))
        }
        let date = try #require(RomeDate.parse("2026-12-17T10:00:00.000Z"))
        #expect(failure(423, #"{"error":"locked","lockedUntil":"2026-12-17T10:00:00.000Z"}"#) == .locked(date))
        #expect(failure(403, #"{"error":"wrong_pin","attemptsLeft":2}"#) == .wrong(2))
        #expect(failure(403, "") == .forbidden)
        #expect(failure(409, #"{"error":"pin_not_set"}"#) == .notSet)
        #expect(failure(409, #"{"code":"stale_request"}"#) == .stale)
        #expect(failure(503, "private details") == .unavailable)
    }

    @Test func aLostReplyReadsTheCommittedGrantWithoutSendingAnotherPIN() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        let grant = try #require(VaultGrant(id: "ap", preview: preview))
        backend.beforeGrantReply = { [weak backend] in
            backend?.approvalAnswers["ap"] = ApprovalRecord(id: "ap", status: "approved")
            throw APIError.network
        }
        try await store.grantVault(grant, pin: "012345")
        #expect(backend.approvalReads == ["ap"])
        #expect(store.approvals["ap"]?.status == "approved")
        #expect(backend.grants == [grant])
        #expect(backend.resolved.isEmpty)
    }

    @Test func aLostReplyWithoutAReadRemainsUnconfirmed() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        let grant = try #require(VaultGrant(id: "ap", preview: preview))
        backend.beforeGrantReply = { throw APIError.offline }
        await #expect(throws: VaultFailure.unconfirmed) { try await store.grantVault(grant, pin: "012345") }
        #expect(backend.approvalReads == ["ap"])
        #expect(store.approvals["ap"] == nil)
        #expect(backend.grants == [grant])
    }

    @Test func retryDoesNotSendAnOrdinaryDecisionOrReopenTheGrant() async throws {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        let grant = try #require(VaultGrant(id: "ap", preview: preview))
        backend.approvalAnswers["ap"] = ApprovalRecord(id: "ap", status: "pending")
        backend.resolveError = nil
        backend.grantFailure = .wrong(2)
        await #expect(throws: VaultFailure.wrong(2)) { try await store.grantVault(grant, pin: "012345") }
        #expect(store.resolvingApproval["ap"] == nil)
        backend.grantFailure = nil
        try await store.grantVault(grant, pin: "012345")
        for _ in 0..<50 where backend.approvalReads.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(!backend.approvalReads.isEmpty)
        #expect(store.approvals["ap"]?.status == "approved")
        await #expect(throws: VaultFailure.stale) { try await store.grantVault(grant, pin: "012345") }
        #expect(backend.grants == [grant, grant])
        #expect(backend.resolved.isEmpty)
    }
}
