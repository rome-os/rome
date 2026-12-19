import CryptoKit
import Foundation
import UIKit

// Native sign-in, ported from packages/lib/src/native-auth (RFC 065). Rome Cloud
// signs the device in once (PKCE, the browser session shared with Safari) and
// returns a device credential. For each instance the app then asks the instance
// for an authorization request, has Cloud authorize it, and trades the code at
// the instance for a `rome_session`.

struct CloudCredential: Codable, Sendable {
    var accessToken: String
    var deviceSessionId: String
}

struct CloudInstance: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var slug: String
    var origin: String
    var status: String
    /// `owner`, or `visitor` for a Rome whose owner put this account on its
    /// dashboard allow-list. Absent from an older Rome Cloud: the owner's.
    var role: String? = nil
    /// The owner's name, for a visitor's Rome.
    var ownerName: String? = nil

    var isRunning: Bool { status == "running" }
    /// Rome Cloud is setting it up: a new Rome, or one starting again.
    var isSettingUp: Bool { status == "provisioning" || status == "starting" }
    /// Its setup failed: Rome Cloud's dashboard tries it again.
    var setupFailed: Bool { status == "failed" }
    var isVisitor: Bool { role == "visitor" }
    var host: String { URL(string: origin)?.host() ?? origin }
}

struct InstanceSession: Codable, Sendable {
    var token: String
    var expiresAt: String
    var origin: String
    /// `rome_session` for the guardian, `rome_visitor` for a visitor. Absent
    /// from sessions stored before visitors: the guardian's.
    var cookieName: String? = nil

    var cookie: String { cookieName ?? InstanceSession.guardianCookie }
    static let guardianCookie = "rome_session"
    static let visitorCookie = "rome_visitor"

    var isFresh: Bool {
        guard let date = RomeDate.parse(expiresAt) else { return false }
        return date.timeIntervalSinceNow > 30
    }
}

enum AuthError: Error, Equatable, LocalizedError {
    case cancelled
    case cloudUnauthorized
    case instanceNotReady
    case accessDenied
    /// Taken off this Rome's allow-list: its owner no longer shares it.
    case accessRevoked
    /// The instance's owner seat records another Rome Cloud account, often a
    /// stale one: one sign-in from a browser binds it again.
    case notOwner
    /// The Rome predates the visitor sign-in this app uses; only its owner can update it.
    case instanceTooOld
    case sessionRejected
    case network
    case invalidResponse
    /// Rome Cloud cannot take a Sign in with Apple now (not set up, or Apple
    /// did not answer).
    case appleUnavailable
    /// This Apple Account is already the sign-in of another Rome account.
    case appleAccountConflict

    var errorDescription: String? {
        switch self {
        case .cancelled: return String(localized: "Sign-in canceled")
        case .cloudUnauthorized: return String(localized: "Rome Cloud sign-in expired")
        case .instanceNotReady: return String(localized: "This Rome is not ready yet")
        case .accessDenied: return String(localized: "No access to this Rome")
        case .accessRevoked: return String(localized: "You no longer have access to this Rome")
        case .notOwner: return String(localized: "Sign in to this Rome once in a browser, then try again")
        case .instanceTooOld: return String(localized: "\(UpdateCopy.agent(nil)) needs its guardian to update first")
        case .sessionRejected: return String(localized: "Sign-in did not finish")
        case .network: return String(localized: "Could not reach Rome Cloud")
        case .invalidResponse: return String(localized: "Invalid sign-in response")
        case .appleUnavailable: return String(localized: "Sign in with Apple is not available right now")
        case .appleAccountConflict: return String(localized: "This Apple Account is linked to another Rome account")
        }
    }
}

/// Rome Cloud's pages the app opens.
enum CloudPages {
    /// The account page, with Delete account.
    static func account(origin: URL) -> URL { origin.appending(path: "dashboard/account") }
    /// The dashboard, where a failed setup is tried again.
    static func dashboard(origin: URL) -> URL { origin.appending(path: "dashboard") }
    static func privacy(origin: URL) -> URL { origin.appending(path: "privacy") }
    static func terms(origin: URL) -> URL { origin.appending(path: "terms") }
}

/// The accounts Rome Cloud signs in with in the browser. Apple's signs in on
/// the phone instead.
enum CloudLoginProvider: String, CaseIterable, Sendable {
    case google, microsoft
}

/// Where a browser sign-in starts: at a provider, or at Rome Cloud's App
/// Review sign-in, which the review account uses in place of a provider's
/// check that a reviewer cannot pass.
enum CloudSignInEntry: Hashable, Sendable {
    case provider(CloudLoginProvider)
    case review

    nonisolated func url(origin: URL, request: CloudSignInRequest) -> URL {
        switch self {
        case .provider(let provider): CloudAuth.providerSignInURL(origin: origin, provider: provider, request: request)
        case .review: CloudAuth.reviewSignInURL(origin: origin, request: request)
        }
    }
}

/// A started Cloud sign-in: the URL to open and what checks its callback.
struct CloudSignInRequest: Sendable {
    let authorizeURL: URL
    let callbackScheme: String
    fileprivate let verifier: String
    fileprivate let state: String
    fileprivate let challenge: String
}

@MainActor
final class CloudAuth {
    nonisolated static let clientID = "rome-mobile-ios"
    nonisolated static let redirectURI = "cc.romeos.mobile:/oauth/callback"
    nonisolated static let callbackScheme = "cc.romeos.mobile"

    private enum Key {
        static let credential = "cloud.credential"
        /// What every instance session's key starts with.
        static let instancePrefix = "instance."
        static func session(_ origin: String) -> String { "instance.session.\(origin)" }
        /// A visitor's session, apart from a guardian's: never both for one origin.
        static func visitorSession(_ origin: String) -> String { "instance.visitorSession.\(origin)" }
        static func session(for instance: CloudInstance) -> String {
            instance.isVisitor ? visitorSession(instance.origin) : session(instance.origin)
        }
    }

    let origin: URL
    /// Goes up when the account ends: sign-out, or a new credential.
    let account: AccountGeneration
    private let http: URLSession
    private let store: SecretStore
    /// One sign-in per instance at a time, for the account that started it.
    private var inFlight: [String: (account: Int, task: Task<InstanceSession, Error>)] = [:]

    /// `configuration` and `store`: tests pass a stub protocol and memory.
    init(origin: URL, configuration: URLSessionConfiguration = .ephemeral, store: SecretStore = KeychainStore(), account: AccountGeneration = AccountGeneration()) {
        self.origin = origin
        self.store = store
        self.account = account
        configuration.httpShouldSetCookies = false
        http = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }

    static var configuredOrigin: URL {
        let value = Bundle.main.object(forInfoDictionaryKey: "RomeCloudOrigin") as? String
        return URL(string: value ?? "") ?? URL(string: "https://romeos.cc")!
    }

    var hasCredential: Bool { store.data(for: Key.credential) != nil }

    // MARK: Cloud sign-in

    func beginSignIn() -> CloudSignInRequest {
        let verifier = Self.randomBase64URL(32)
        let state = Self.randomBase64URL(16)
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        var components = URLComponents(url: origin.appending(path: "oauth2/authorize"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            .init(name: "response_type", value: "code"),
            .init(name: "client_id", value: Self.clientID),
            .init(name: "redirect_uri", value: Self.redirectURI),
            .init(name: "state", value: state),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "display_name", value: UIDevice.current.name),
        ]
        return CloudSignInRequest(
            authorizeURL: components.url!,
            callbackScheme: Self.callbackScheme,
            verifier: verifier,
            state: state,
            challenge: challenge
        )
    }

    /// Where `request` starts at `provider` itself, past Rome Cloud's own
    /// choice of account: the link its sign-in page offers. Rome Cloud then
    /// returns to the request's authorize page, through signup for a new
    /// account, and that page ends in the app's callback.
    nonisolated static func providerSignInURL(origin: URL, provider: CloudLoginProvider, request: CloudSignInRequest) -> URL {
        startURL(origin.appending(path: "api/auth/\(provider.rawValue)/start"), returningTo: request)
    }

    /// Where `request` starts at Rome Cloud's App Review sign-in, an email and
    /// password form for the review account only. It returns to the request's
    /// authorize page as a provider's sign-in does.
    nonisolated static func reviewSignInURL(origin: URL, request: CloudSignInRequest) -> URL {
        startURL(origin.appending(path: "login"), returningTo: request, with: [URLQueryItem(name: "mode", value: "review")])
    }

    /// `start` with `items`, then the request's authorize page as its `returnTo`.
    private nonisolated static func startURL(_ start: URL, returningTo request: CloudSignInRequest, with items: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: start, resolvingAgainstBaseURL: false)!
        let authorize = URLComponents(url: request.authorizeURL, resolvingAgainstBaseURL: false)!
        // Rome Cloud returns only to a path on its own site.
        let returnTo = authorize.percentEncodedPath + "?" + (authorize.percentEncodedQuery ?? "")
        // Fully escaped: `queryItems` would leave a `+` that reads as a space.
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let escape = { (value: String) in value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? "" }
        let query = items + [URLQueryItem(name: "returnTo", value: returnTo)]
        components.percentEncodedQuery = query.map { escape($0.name) + "=" + escape($0.value ?? "") }.joined(separator: "&")
        return components.url!
    }

    /// Checks the browser callback and trades its code for the device credential.
    func completeSignIn(_ request: CloudSignInRequest, callback: URL) async throws {
        let code = try Self.code(from: callback, state: request.state, issuer: origin)
        var form = URLComponents()
        form.queryItems = [
            .init(name: "grant_type", value: "authorization_code"),
            .init(name: "code", value: code),
            .init(name: "code_verifier", value: request.verifier),
            .init(name: "client_id", value: Self.clientID),
            .init(name: "redirect_uri", value: Self.redirectURI),
            .init(name: "device_model", value: UIDevice.current.model),
            .init(name: "os_version", value: UIDevice.current.systemVersion),
            .init(name: "app_version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String),
        ]
        var urlRequest = URLRequest(url: origin.appending(path: "oauth2/token"))
        urlRequest.httpMethod = "POST"
        urlRequest.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        urlRequest.httpBody = form.percentEncodedQuery?.data(using: .utf8)
        let (data, status) = try await perform(urlRequest)
        guard (200..<300).contains(status) else { throw AuthError.sessionRejected }
        guard let body = try? JSONDecoder().decode(JSONValue.self, from: data),
              let credential = Self.credential(from: body)
        else { throw AuthError.invalidResponse }
        keep(credential)
    }

    /// The device credential in a token answer, the browser sign-in's or Sign in with Apple's.
    nonisolated static func credential(from body: JSONValue) -> CloudCredential? {
        guard let token = body["access_token"]?.string, !token.isEmpty,
              body["token_type"]?.string == "Bearer",
              let device = body["device_session_id"]?.string, !device.isEmpty
        else { return nil }
        return CloudCredential(accessToken: token, deviceSessionId: device)
    }

    private func keep(_ credential: CloudCredential) {
        // The new credential may be another account's: nothing begun or kept
        // under the last one survives it.
        endAccount()
        forgetInstanceSessions()
        store.set(credential, for: Key.credential)
    }

    // MARK: Sign in with Apple

    /// What Rome Cloud made of a Sign in with Apple: this phone is signed in,
    /// or the Apple Account is new and signs up in the browser with `ticket`.
    enum AppleSignIn: Equatable, Sendable {
        case signedIn
        case signUp(ticket: String)
    }

    /// Hands Apple's one-time code to Rome Cloud, which redeems it at Apple.
    /// Apple gives the name only on the first sign-in, so it goes along then.
    /// `request` is the browser sign-in a new account's signup ends in: Rome
    /// Cloud keeps its challenge and state and hands its code back to the app.
    func signInWithApple(code: String, givenName: String?, familyName: String?, resuming request: CloudSignInRequest) async throws -> AppleSignIn {
        var body: [String: JSONValue] = [
            "code": .string(code),
            "code_challenge": .string(request.challenge),
            "state": .string(request.state),
            "bundle_id": .string(Bundle.main.bundleIdentifier ?? ""),
            // Rome Cloud keeps at most 80 characters of a device's name.
            "device_name": .string(String(UIDevice.current.name.prefix(80))),
            "device_model": .string(UIDevice.current.model),
            "os_version": .string(UIDevice.current.systemVersion),
        ]
        if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            body["app_version"] = .string(version)
        }
        if let givenName, !givenName.isEmpty { body["given_name"] = .string(String(givenName.prefix(120))) }
        if let familyName, !familyName.isEmpty { body["family_name"] = .string(String(familyName.prefix(120))) }
        var request = URLRequest(url: origin.appending(path: "v1/mobile/apple"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(JSONValue.object(body))
        let (data, status) = try await perform(request)
        let answer = try? JSONDecoder().decode(JSONValue.self, from: data)
        switch status {
        case 200..<300: break
        case 409: throw AuthError.appleAccountConflict
        // An older Rome Cloud without the route, or one not set up for Apple.
        case 404, 502, 503: throw AuthError.appleUnavailable
        default: throw AuthError.sessionRejected
        }
        guard let answer else { throw AuthError.invalidResponse }
        if let credential = Self.credential(from: answer) {
            keep(credential)
            return .signedIn
        }
        guard let ticket = answer["signup_ticket"]?.string, !ticket.isEmpty else { throw AuthError.invalidResponse }
        return .signUp(ticket: ticket)
    }

    /// Where a new Apple Account finishes signing up: Rome Cloud's own page
    /// for a Rome address. It ends by sending the code for the request given
    /// to `signInWithApple` to the app's callback, as the browser sign-in does.
    nonisolated static func appleSignUpURL(origin: URL, ticket: String) -> URL {
        var components = URLComponents(url: origin.appending(path: "api/auth/apple/continue"), resolvingAgainstBaseURL: false)!
        // Fully escaped: `queryItems` would leave a `+` that reads as a space.
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        components.percentEncodedQuery = "ticket=" + (ticket.addingPercentEncoding(withAllowedCharacters: unreserved) ?? "")
        return components.url!
    }

    /// The signed-in account is over: instance sign-ins still running are
    /// cancelled, and any that finishes anyway hands back and keeps nothing.
    func endAccount() {
        account.end()
        for running in inFlight.values { running.task.cancel() }
        inFlight = [:]
    }

    /// Throws when the account changed since `stamped`.
    private func check(_ stamped: Int) throws {
        guard account.current == stamped else { throw AuthError.cancelled }
    }

    /// Keeps an instance session, unless the account that asked for it has ended.
    private func keep(_ session: InstanceSession, for key: String, account stamped: Int) throws {
        guard account.ifCurrent(stamped, { store.set(session, for: key) }) else { throw AuthError.cancelled }
    }

    /// Drops every instance session, guardian and visitor; each instance signs
    /// in again on its next open.
    func forgetInstanceSessions() {
        for key in store.keys() where key.hasPrefix(Key.instancePrefix) { store.remove(key) }
    }

    nonisolated static func code(from callback: URL, state: String, issuer: URL) throws -> String {
        guard let components = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              callback.scheme == callbackScheme,
              callback.path == "/oauth/callback" || components.path == "/oauth/callback"
        else { throw AuthError.invalidResponse }
        let items = Dictionary((components.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        guard items["state"] == state else { throw AuthError.invalidResponse }
        guard items["iss"] == issuer.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else {
            throw AuthError.invalidResponse
        }
        if items["error"] != nil { throw AuthError.sessionRejected }
        guard let code = items["code"], !code.isEmpty else { throw AuthError.invalidResponse }
        return code
    }

    // MARK: Instances

    func listInstances() async throws -> [CloudInstance] {
        let data = try await cloudRequest("v1/instances")
        guard let body = try? JSONDecoder().decode(JSONValue.self, from: data),
              let items = body["items"]?.array
        else { throw AuthError.invalidResponse }
        return items.compactMap { item in
            guard let instance = item.decoded(CloudInstance.self),
                  let url = URL(string: instance.origin), Self.opens(url, cloudOrigin: origin)
            else { return nil }
            return instance
        }
    }

    /// An instance origin the app opens: https, never Rome Cloud's own host.
    /// Plain http only when Rome Cloud itself is on http, which is a Cloud on
    /// this Mac (Release always signs in with https).
    nonisolated static func opens(_ url: URL, cloudOrigin: URL) -> Bool {
        guard url.host() != nil, url.host() != cloudOrigin.host() else { return false }
        return url.scheme == "https" || (url.scheme == "http" && cloudOrigin.scheme == "http")
    }

    /// The session kept for `instance`, fresh or not: a cached launch opens
    /// with it and refreshes it after.
    func storedSession(for instance: CloudInstance) -> InstanceSession? {
        store.value(InstanceSession.self, for: Key.session(for: instance))
    }

    /// A fresh session for `instance`: the stored one when it has time left, else a new one.
    func session(for instance: CloudInstance, forceRefresh: Bool = false) async throws -> InstanceSession {
        if !forceRefresh, let stored = store.value(InstanceSession.self, for: Key.session(for: instance)), stored.isFresh {
            return stored
        }
        let stamped = account.current
        if let running = inFlight[instance.origin], running.account == stamped {
            let session = try await running.task.value
            try check(stamped)
            return session
        }
        let task = Task { try await self.createSession(for: instance, account: stamped) }
        inFlight[instance.origin] = (stamped, task)
        defer { if inFlight[instance.origin]?.task == task { inFlight[instance.origin] = nil } }
        let session = try await task.value
        try check(stamped)
        return session
    }

    /// `account`: the account that asked. Each step checks it is still the
    /// one signed in, so an old account's sign-in never runs on with the new
    /// credential or keeps a session after the wipe.
    private func createSession(for instance: CloudInstance, account stamped: Int, retry: Bool = true) async throws -> InstanceSession {
        guard instance.isRunning else { throw AuthError.instanceNotReady }
        guard let instanceOrigin = URL(string: instance.origin) else { throw AuthError.invalidResponse }
        if instance.isVisitor { return try await createVisitorSession(for: instance, at: instanceOrigin, account: stamped, retry: retry) }

        var start = URLRequest(url: instanceOrigin.appending(path: "api/auth/cloud/native/start"))
        start.httpMethod = "POST"
        start.setValue("application/json", forHTTPHeaderField: "Accept")
        let (startData, startStatus) = try await perform(start)
        try check(stamped)
        guard (200..<300).contains(startStatus) else {
            throw startStatus == 404 || startStatus == 409 ? AuthError.sessionRejected : AuthError.network
        }
        guard let startBody = try? JSONDecoder().decode(JSONValue.self, from: startData),
              let authorizationRequest = startBody["authorization_request"],
              authorizationRequest["client_id"]?.string == "rome-instance",
              let state = authorizationRequest["state"]?.string,
              startBody["origin"]?.string == instance.origin
        else { throw AuthError.invalidResponse }

        let authorizationData = try await cloudRequest(
            "v1/instances/\(instance.id)/authorizations",
            method: "POST",
            body: .object(["authorization_request": authorizationRequest]),
            account: stamped
        )
        guard let authorization = try? JSONDecoder().decode(JSONValue.self, from: authorizationData),
              let code = authorization["code"]?.string,
              authorization["state"]?.string == state,
              let issuer = authorization["iss"]?.string
        else { throw AuthError.invalidResponse }

        var complete = URLRequest(url: instanceOrigin.appending(path: "api/auth/cloud/native/complete"))
        complete.httpMethod = "POST"
        complete.setValue("application/json", forHTTPHeaderField: "Accept")
        complete.setValue("application/json", forHTTPHeaderField: "Content-Type")
        complete.httpBody = try JSONEncoder().encode(JSONValue.object([
            "code": .string(code), "state": .string(state), "iss": .string(issuer),
        ]))
        let (sessionData, sessionStatus) = try await perform(complete)
        try check(stamped)
        if sessionStatus == 400, retry { return try await createSession(for: instance, account: stamped, retry: false) }
        guard (200..<300).contains(sessionStatus) else {
            throw Self.completeError(status: sessionStatus, body: sessionData)
        }
        guard let body = try? JSONDecoder().decode(JSONValue.self, from: sessionData),
              body["cookie_name"]?.string == "rome_session",
              let token = body["session_token"]?.string,
              let expiresAt = body["expires_at"]?.string,
              body["origin"]?.string == instance.origin
        else { throw AuthError.invalidResponse }
        let session = InstanceSession(token: token, expiresAt: expiresAt, origin: instance.origin)
        guard session.isFresh else { throw AuthError.invalidResponse }
        try keep(session, for: Key.session(instance.origin), account: stamped)
        return session
    }

    /// Why the visitor sign-in could not start. The dashboard closed to
    /// visitors says so; a Rome from before this sign-in has no such route
    /// (its edge asks for a session, or the API knows no such path).
    nonisolated static func visitorStartError(status: Int, body: Data) -> AuthError {
        let code = (try? JSONDecoder().decode(JSONValue.self, from: body))?["error"]?.string
        switch status {
        case 404 where code == "dashboard_not_cloud_email_restricted": return .accessRevoked
        case 401, 404: return .instanceTooOld
        default: return .network
        }
    }

    /// Why the instance refused the owner's code.
    nonisolated static func completeError(status: Int, body: Data) -> AuthError {
        if status == 403, (try? JSONDecoder().decode(JSONValue.self, from: body))?["error"]?.string == "not_owner" {
            return .notOwner
        }
        return status == 401 ? .sessionRejected : .network
    }

    /// A member's session. The instance asks Rome Cloud for a code that may
    /// name any account, Rome Cloud issues it for this account, and the
    /// instance redeems it, checking its own allow-list, for a `rome_visitor`
    /// session. A Rome from before that request answers with something else,
    /// and the member signs in through the older visitor sign-in instead.
    private func createVisitorSession(for instance: CloudInstance, at instanceOrigin: URL, account stamped: Int, retry: Bool) async throws -> InstanceSession {
        var start = URLRequest(url: instanceOrigin.appending(path: "api/auth/cloud/native/start"))
        start.httpMethod = "POST"
        start.setValue("application/json", forHTTPHeaderField: "Accept")
        start.setValue("application/json", forHTTPHeaderField: "Content-Type")
        start.httpBody = try JSONEncoder().encode(JSONValue.object(["role": .string("visitor")]))
        let (startData, startStatus) = try await perform(start)
        try check(stamped)
        let startBody = try? JSONDecoder().decode(JSONValue.self, from: startData)
        if startStatus == 404, startBody?["error"]?.string == "dashboard_not_cloud_email_restricted" {
            throw AuthError.accessRevoked
        }
        guard (200..<300).contains(startStatus),
              let authorizationRequest = startBody?["authorization_request"],
              authorizationRequest["scope"]?.string?.split(separator: " ").contains("rome:any_account") == true
        else { return try await createLegacyVisitorSession(for: instance, at: instanceOrigin, account: stamped, retry: retry) }
        guard authorizationRequest["client_id"]?.string == "rome-instance",
              let state = authorizationRequest["state"]?.string,
              startBody?["origin"]?.string == instance.origin
        else { throw AuthError.invalidResponse }

        let (authorizationData, authorizationStatus) = try await cloudExchange(
            "v1/instances/\(instance.id)/authorizations",
            method: "POST",
            body: .object(["authorization_request": authorizationRequest]),
            account: stamped
        )
        // A Rome Cloud from before it served members here refuses them: the
        // older sign-in asks Rome Cloud again and reports a real refusal.
        guard (200..<300).contains(authorizationStatus) else {
            return try await createLegacyVisitorSession(for: instance, at: instanceOrigin, account: stamped, retry: retry)
        }
        guard let authorization = try? JSONDecoder().decode(JSONValue.self, from: authorizationData),
              let code = authorization["code"]?.string,
              authorization["state"]?.string == state,
              let issuer = authorization["iss"]?.string
        else { throw AuthError.invalidResponse }

        var complete = URLRequest(url: instanceOrigin.appending(path: "api/auth/cloud/native/complete"))
        complete.httpMethod = "POST"
        complete.setValue("application/json", forHTTPHeaderField: "Accept")
        complete.setValue("application/json", forHTTPHeaderField: "Content-Type")
        complete.httpBody = try JSONEncoder().encode(JSONValue.object([
            "code": .string(code), "state": .string(state), "iss": .string(issuer),
        ]))
        let (sessionData, sessionStatus) = try await perform(complete)
        try check(stamped)
        // A stale attempt (the instance restarted between the calls): once more.
        if sessionStatus == 400, retry { return try await createVisitorSession(for: instance, at: instanceOrigin, account: stamped, retry: false) }
        return try keepVisitorSession(status: sessionStatus, body: sessionData, for: instance, account: stamped)
    }

    /// Reads the instance's `rome_visitor` session and keeps it.
    private func keepVisitorSession(status: Int, body: Data, for instance: CloudInstance, account stamped: Int) throws -> InstanceSession {
        switch status {
        case 200..<300: break
        case 403, 404: throw AuthError.accessRevoked
        default: throw AuthError.sessionRejected
        }
        guard let body = try? JSONDecoder().decode(JSONValue.self, from: body),
              body["cookie_name"]?.string == InstanceSession.visitorCookie,
              body["role"]?.string == "visitor",
              let token = body["session_token"]?.string,
              let expiresAt = body["expires_at"]?.string,
              body["origin"]?.string == instance.origin
        else { throw AuthError.invalidResponse }
        let session = InstanceSession(token: token, expiresAt: expiresAt, origin: instance.origin, cookieName: InstanceSession.visitorCookie)
        guard session.isFresh else { throw AuthError.invalidResponse }
        try keep(session, for: Key.visitorSession(instance.origin), account: stamped)
        return session
    }

    /// A member's session through the visitor sign-in, for a Rome from
    /// before the request that may name any account.
    private func createLegacyVisitorSession(for instance: CloudInstance, at instanceOrigin: URL, account stamped: Int, retry: Bool) async throws -> InstanceSession {
        var start = URLRequest(url: instanceOrigin.appending(path: "api/auth/visitor/native/start"))
        start.httpMethod = "POST"
        start.setValue("application/json", forHTTPHeaderField: "Accept")
        let (startData, startStatus) = try await perform(start)
        try check(stamped)
        guard (200..<300).contains(startStatus) else {
            throw Self.visitorStartError(status: startStatus, body: startData)
        }
        guard let startBody = try? JSONDecoder().decode(JSONValue.self, from: startData),
              let authorizationRequest = startBody["visitor_authorization_request"],
              authorizationRequest["intent"]?.string == "signin",
              let state = authorizationRequest["state"]?.string,
              startBody["origin"]?.string == instance.origin
        else { throw AuthError.invalidResponse }

        let (authorizationData, authorizationStatus) = try await cloudExchange(
            "v1/instances/\(instance.id)/visitor-authorizations",
            method: "POST",
            body: .object(["authorization_request": authorizationRequest]),
            account: stamped
        )
        switch authorizationStatus {
        case 200..<300: break
        // Rome Cloud no longer has the instance for this account.
        case 404: throw AuthError.accessRevoked
        case 409: throw AuthError.instanceNotReady
        default: throw AuthError.sessionRejected
        }
        guard let authorization = try? JSONDecoder().decode(JSONValue.self, from: authorizationData),
              let code = authorization["code"]?.string,
              authorization["state"]?.string == state
        else { throw AuthError.invalidResponse }

        var complete = URLRequest(url: instanceOrigin.appending(path: "api/auth/visitor/native/complete"))
        complete.httpMethod = "POST"
        complete.setValue("application/json", forHTTPHeaderField: "Accept")
        complete.setValue("application/json", forHTTPHeaderField: "Content-Type")
        complete.httpBody = try JSONEncoder().encode(JSONValue.object(["state": .string(state), "code": .string(code)]))
        let (sessionData, sessionStatus) = try await perform(complete)
        try check(stamped)
        // A stale attempt (the instance restarted between the calls): once more.
        if sessionStatus == 400, retry { return try await createLegacyVisitorSession(for: instance, at: instanceOrigin, account: stamped, retry: false) }
        return try keepVisitorSession(status: sessionStatus, body: sessionData, for: instance, account: stamped)
    }

    // MARK: Devices

    /// Builds a call to Rome Cloud's device list for this phone's push token.
    nonisolated static func deviceRequest(origin: URL, accessToken: String, method: String, body: Data) -> URLRequest {
        var request = URLRequest(url: origin.appending(path: "api/devices"))
        request.httpMethod = method
        // Sign-out waits on the removal, so a slow Cloud must not hold it long.
        request.timeoutInterval = 10
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        return request
    }

    /// Unlike `cloudRequest`, a 401 here keeps the credential: it can mean a
    /// Rome Cloud without the device route, and `v1/instances` catches a
    /// credential that really expired.
    private func deviceCall(_ method: String, body: some Encodable) async throws {
        guard let credential = store.value(CloudCredential.self, for: Key.credential) else {
            throw AuthError.cloudUnauthorized
        }
        let request = Self.deviceRequest(origin: origin, accessToken: credential.accessToken, method: method, body: try JSONEncoder().encode(body))
        let (_, status) = try await perform(request)
        guard (200..<300).contains(status) else { throw AuthError.sessionRejected }
    }

    /// Whether Rome Cloud still has this phone's account: false once it
    /// refuses the credential, as it does for a deleted account (the
    /// credential goes, as on any 401); nil when it cannot say.
    func accountExists() async -> Bool? {
        do {
            let (_, status) = try await cloudExchange("v1/instances")
            return (200..<300).contains(status) ? true : nil
        } catch AuthError.cloudUnauthorized {
            return false
        } catch {
            return nil
        }
    }

    /// Drop the local account before the first wait. Remote cleanup belongs to that credential alone.
    func signOut(pushToken: String? = nil, beforeRevoking: (Bool) async -> Void = { _ in }) async {
        endAccount()
        let credential = deviceCredential
        let cleared = store.removeAll()
        await beforeRevoking(cleared)
        guard let credential else { return }
        if let pushToken, let body = try? JSONEncoder().encode(["token": pushToken]) {
            let removal = Self.deviceRequest(origin: origin, accessToken: credential.accessToken, method: "DELETE", body: body)
            _ = try? await perform(removal)
        }
        var request = URLRequest(url: origin.appending(path: "v1/mobile/session"))
        request.httpMethod = "DELETE"
        request.setValue("Bearer \(credential.accessToken)", forHTTPHeaderField: "Authorization")
        _ = try? await perform(request)
    }

    // MARK: Plumbing

    private func cloudRequest(_ path: String, method: String = "GET", body: JSONValue? = nil, account stamped: Int? = nil) async throws -> Data {
        let (data, status) = try await cloudExchange(path, method: method, body: body, account: stamped)
        switch status {
        case 200..<300: return data
        case 403: throw AuthError.accessDenied
        case 409: throw AuthError.instanceNotReady
        default: throw AuthError.sessionRejected
        }
    }

    /// A call to Rome Cloud with this phone's credential, any status answered.
    /// A 401 drops the credential: Rome Cloud's sign-in has ended. `account`:
    /// the account the call is for; by default the one signed in now. Once
    /// it has ended, the call sends nothing, and its answer, a 401 too,
    /// changes nothing, since the credential is no longer its own.
    private func cloudExchange(_ path: String, method: String = "GET", body: JSONValue? = nil, account stamped: Int? = nil) async throws -> (Data, Int) {
        let stamped = stamped ?? account.current
        try check(stamped)
        guard let credential = store.value(CloudCredential.self, for: Key.credential) else {
            throw AuthError.cloudUnauthorized
        }
        var request = URLRequest(url: origin.appending(path: path))
        request.httpMethod = method
        request.setValue("Bearer \(credential.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, status) = try await perform(request)
        try check(stamped)
        if status == 401 {
            account.ifCurrent(stamped) { store.remove(Key.credential) }
            throw AuthError.cloudUnauthorized
        }
        return (data, status)
    }

    /// Every Cloud request goes out through here, so it is where a Debug build
    /// adds the test host's access headers.
    private func perform(_ request: URLRequest) async throws -> (Data, Int) {
        var request = request
        DevAccess.stamp(&request)
        do {
            let (data, response) = try await http.data(for: request)
            return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch {
            throw AuthError.network
        }
    }

    nonisolated private static func randomBase64URL(_ count: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        return base64URL(Data(bytes))
    }

    nonisolated static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
    }
}

final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

extension CloudAuth: DeviceRegistry {
    var canRegisterDevice: Bool { hasCredential }
    var accountGeneration: Int { account.current }

    func registerDevice(_ device: DeviceRegistration) async throws {
        try await deviceCall("POST", body: device)
    }

    func unregisterDevice(token: String) async throws {
        try await deviceCall("DELETE", body: ["token": token])
    }
}

extension CloudAuth: NodeCredentials {
    var deviceCredential: CloudCredential? { store.value(CloudCredential.self, for: Key.credential) }

    /// Rome Cloud no longer knows this device session: the sign-in is over,
    /// as when any call of the app gets a 401. Only that credential goes; a
    /// newer one stays.
    func rejectCredential(_ rejected: CloudCredential) {
        guard deviceCredential?.deviceSessionId == rejected.deviceSessionId else { return }
        endAccount()
        store.remove(Key.credential)
    }
}
