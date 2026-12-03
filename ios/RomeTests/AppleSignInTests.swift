import Foundation
import Testing
@testable import Rome

/// Answers Rome Cloud's Sign in with Apple route; records each request with its body.
final class AppleRouteProtocol: URLProtocol, @unchecked Sendable {
    struct Reply { let status: Int; let body: String }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var reply = Reply(status: 404, body: "{}")
    nonisolated(unsafe) private static var recorded: [URLRequest] = []

    static func answer(_ status: Int, _ body: String) { lock.withLock { reply = Reply(status: status, body: body); recorded = [] } }
    static var seen: [URLRequest] { lock.withLock { recorded } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var copy = request
        if copy.httpBody == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
            copy.httpBody = data
        }
        let reply = Self.lock.withLock { () -> Reply in
            Self.recorded.append(copy)
            return Self.reply
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// Sign in with Apple: the app hands Apple's code to Rome Cloud, which signs a
/// known account in at once or sends a new one to sign up in the browser.
@MainActor
@Suite(.serialized) struct AppleSignInTests {
    private static let cloud = URL(string: "https://romeos.cc")!

    private func auth(_ store: MemoryStore) -> CloudAuth {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AppleRouteProtocol.self]
        return CloudAuth(origin: Self.cloud, configuration: configuration, store: store)
    }

    @Test func aKnownAppleAccountKeepsTheDeviceCredential() async throws {
        AppleRouteProtocol.answer(200, #"{"access_token":"rmd_apple","token_type":"Bearer","device_session_id":"d-apple","device_id":"dev-1"}"#)
        let store = MemoryStore()
        store.set(InstanceSession(token: "old", expiresAt: "2099-01-01T00:00:00Z", origin: "https://old.romeos.cc"), for: "instance.session.https://old.romeos.cc")
        let auth = auth(store)
        let generation = auth.accountGeneration

        let outcome = try await auth.signInWithApple(code: "apple-code", givenName: "Ada", familyName: "Lovelace", resuming: auth.beginSignIn())

        #expect(outcome == .signedIn)
        #expect(store.value(CloudCredential.self, for: "cloud.credential")?.accessToken == "rmd_apple")
        // A new credential may be another account: the last one's sessions go.
        #expect(store.data(for: "instance.session.https://old.romeos.cc") == nil)
        #expect(auth.accountGeneration > generation)

        let request = try #require(AppleRouteProtocol.seen.first)
        #expect(request.url?.path() == "/v1/mobile/apple")
        #expect(request.httpMethod == "POST")
        let body = try #require(try JSONDecoder().decode(JSONValue.self, from: request.httpBody ?? Data()))
        #expect(body["code"]?.string == "apple-code")
        #expect(body["given_name"]?.string == "Ada")
        #expect(body["family_name"]?.string == "Lovelace")
        #expect(body["bundle_id"]?.string == Bundle.main.bundleIdentifier)
        #expect(body["device_name"]?.string?.isEmpty == false)
    }

    @Test func aNewAppleAccountSignsUpInTheBrowser() async throws {
        AppleRouteProtocol.answer(200, #"{"signup_ticket":"ticket-1","expires_at":"2026-12-03T00:15:00.000Z"}"#)
        let store = MemoryStore()
        let auth = auth(store)

        // Apple gives no name after the first sign-in: none is sent.
        let outcome = try await auth.signInWithApple(code: "apple-code", givenName: nil, familyName: "", resuming: auth.beginSignIn())

        #expect(outcome == .signUp(ticket: "ticket-1"))
        #expect(store.data(for: "cloud.credential") == nil)
        let body = try #require(try JSONDecoder().decode(JSONValue.self, from: AppleRouteProtocol.seen.first?.httpBody ?? Data()))
        #expect(body["given_name"] == nil)
        #expect(body["family_name"] == nil)
    }

    @Test(arguments: [
        (409, AuthError.appleAccountConflict),
        (503, AuthError.appleUnavailable),
        (502, AuthError.appleUnavailable),
        (404, AuthError.appleUnavailable),
        (400, AuthError.sessionRejected),
    ])
    func refusalsSayWhy(status: Int, error: AuthError) async throws {
        AppleRouteProtocol.answer(status, #"{"error":"x"}"#)
        let store = MemoryStore()
        await #expect(throws: error) {
            let client = auth(store)
            _ = try await client.signInWithApple(code: "c", givenName: nil, familyName: nil, resuming: client.beginSignIn())
        }
        #expect(store.items.isEmpty)
    }

    @Test func anAnswerWithNeitherCredentialNorTicketIsInvalid() async throws {
        AppleRouteProtocol.answer(200, #"{"access_token":"t","token_type":"mac"}"#)
        await #expect(throws: AuthError.invalidResponse) {
            let client = auth(MemoryStore())
            _ = try await client.signInWithApple(code: "c", givenName: nil, familyName: nil, resuming: client.beginSignIn())
        }
    }

    /// Rome Cloud gets the app's own request: its PKCE challenge and state.
    @Test func theAppsRequestGoesAlongForANewAccountsSignup() async throws {
        AppleRouteProtocol.answer(200, #"{"signup_ticket":"t"}"#)
        let auth = auth(MemoryStore())
        let request = auth.beginSignIn()
        _ = try await auth.signInWithApple(code: "c", givenName: nil, familyName: nil, resuming: request)

        let body = try #require(try JSONDecoder().decode(JSONValue.self, from: AppleRouteProtocol.seen.first?.httpBody ?? Data()))
        let authorize = try #require(URLComponents(url: request.authorizeURL, resolvingAgainstBaseURL: false))
        let items = Dictionary((authorize.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        #expect(body["code_challenge"]?.string == items["code_challenge"])
        #expect(body["state"]?.string == items["state"])
    }

    /// The signup link carries only the ticket, fully escaped.
    @Test func theSignUpLinkCarriesOnlyTheTicket() throws {
        let url = CloudAuth.appleSignUpURL(origin: Self.cloud, ticket: "t+1/=")
        let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(url.host() == "romeos.cc")
        #expect(components.path == "/api/auth/apple/continue")
        #expect(components.queryItems?.map(\.name) == ["ticket"])
        #expect(components.queryItems?.first?.value == "t+1/=")
        #expect(components.percentEncodedQuery?.contains("+") == false)
    }
}
