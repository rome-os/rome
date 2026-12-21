import Foundation
import Testing
@testable import Rome

/// Records each request and answers 200.
final class OriginRecorder: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var recorded: [URLRequest] = []
    static var requests: [URLRequest] { lock.withLock { recorded } }
    static func reset() { lock.withLock { recorded = [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.lock.withLock { Self.recorded.append(request) }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// The instance takes a change on its guarded routes (approvals,
/// connections) only from its own origin, which a native request never sends.
@Suite(.serialized) struct RequestOriginTests {
    @MainActor
    @Test func aFailureCardChangingTheDefaultInvalidatesPreparedSettings() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OriginRecorder.self]
        let client = APIClient(origin: URL(string: "https://rome.test")!, token: { "t" }, configuration: configuration)
        let backend = LiveBackend(client: client)
        let model = AIModelStore(backend: backend)
        _ = try await backend.switchProviderFailure(messageId: "m1", change: ProviderFailureAction.switchTo(.openai).switchBody!)
        #expect(model.accountRevision == 0)
        _ = try await backend.switchProviderFailure(messageId: "m2", change: ProviderFailureAction.useCredits.switchBody!)
        #expect(model.accountRevision == 1)
    }

    @Test func everyInstanceRequestSendsTheInstancesOrigin() async throws {
        OriginRecorder.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OriginRecorder.self]
        let client = APIClient(origin: URL(string: "http://127.0.0.1:4141")!, token: { "t" }, configuration: configuration)
        _ = try await client.post("/approvals/a-1/approve", json: .object([:]))
        _ = try await client.getData("/apps")
        _ = try await client.exchange(method: "POST", apiPath: "/api/connections/x", json: nil)
        let requests = OriginRecorder.requests
        #expect(requests.count == 3)
        #expect(requests.first?.httpMethod == "POST")
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Origin") == "http://127.0.0.1:4141" })
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == "rome_session=t" })
    }

    @MainActor
    @Test func aVaultGrantUsesOneAuthenticatedPost() async throws {
        OriginRecorder.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OriginRecorder.self]
        let client = APIClient(origin: URL(string: "https://rome.example")!, token: { "t" }, configuration: configuration)
        let grant = try #require(VaultGrant(id: "ap", preview: .object([
            "kind": .string("secret_access"), "name": .string("KEY"), "ttlMinutes": .number(15),
        ])))
        try await LiveBackend(client: client).grantVault(grant, pin: "012345")
        #expect(OriginRecorder.requests.count == 1)
        let request = try #require(OriginRecorder.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "https://rome.example/api/vault/grants")
        #expect(request.value(forHTTPHeaderField: "Origin") == "https://rome.example")
        #expect(request.value(forHTTPHeaderField: "Cookie") == "rome_session=t")
    }

    /// The Connections list reads through `exchange`, and the instance writes
    /// what each connection does in the language the request names: the
    /// app's (tests run in English), whatever the phone's.
    @Test func everyInstanceRequestNamesTheAppsLanguage() async throws {
        OriginRecorder.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OriginRecorder.self]
        let client = APIClient(origin: URL(string: "http://127.0.0.1:4141")!, token: { "t" }, configuration: configuration)
        _ = try await client.exchange(method: "GET", apiPath: "/api/connections", json: nil)
        _ = try await client.getData("/apps")
        let requests = OriginRecorder.requests
        #expect(requests.count == 2)
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Accept-Language") == "en" })
    }

    @Test func aStoreAppsCardCallKeepsItsScopedIdAsOneSegment() async throws {
        OriginRecorder.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OriginRecorder.self]
        let client = APIClient(origin: URL(string: "http://127.0.0.1:4141")!, token: { "t" }, configuration: configuration)
        let path = try #require(WidgetPaths.appAPIPath(appId: "@alice/meals", path: "water"))
        _ = try await client.exchange(method: "POST", apiPath: path, json: .object([:]))
        #expect(OriginRecorder.requests.first?.url?.absoluteString == "http://127.0.0.1:4141/api/apps/@alice%2Fmeals/water")
    }
}
