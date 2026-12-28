import Foundation

enum APIError: Error, Equatable, LocalizedError {
    /// The instance session is missing or expired.
    case unauthorized
    /// Concierge is turned off on this instance.
    case conciergeOff
    case notFound
    case server(status: Int, message: String?)
    case offline
    case network
    case decoding
    /// A file past the app's limit, such as an image of more than 20 MB.
    case tooLarge

    /// The instance did not answer: no network, or a gateway answered in its place.
    var isOutOfReach: Bool {
        switch self {
        case .offline, .network: return true
        // 520 to 530 are Cloudflare's own, as on the web.
        case .server(let status, _): return [502, 503, 504].contains(status) || (520...530).contains(status)
        default: return false
        }
    }

    var errorDescription: String? {
        switch self {
        case .unauthorized: return String(localized: "Session expired")
        case .conciergeOff: return String(localized: "Chat is off")
        case .notFound: return String(localized: "Not found")
        case .server(_, let message): return message ?? String(localized: "Server error")
        case .offline: return String(localized: "No network connection")
        case .network: return String(localized: "Could not reach your Rome")
        case .decoding: return String(localized: "Could not read the response")
        case .tooLarge: return String(localized: "Too large to show")
        }
    }
}

/// HTTP to one Rome instance. It sends the instance session as its cookie
/// (`rome_session` for the guardian, `rome_visitor` for a visitor, never both),
/// only to its own origin, and never follows redirects.
final class APIClient: Sendable {
    let origin: URL
    private let token: @Sendable () -> String?
    private let cookieName: @Sendable () -> String
    private let session: URLSession
    private let onUnauthorized: @Sendable () -> Void
    /// Renews the session after a 401, and says whether it worked; the
    /// request then goes once more with the new session.
    private let renew: (@Sendable () async -> Bool)?
    /// This phone's rome-node device id, sent with each message the guardian
    /// sends, so a live read asks this phone. Nil without a Cloud sign-in.
    private let deviceId: String?

    /// `configuration`: tests pass one with a stub protocol.
    init(origin: URL, token: @escaping @Sendable () -> String?, cookieName: @escaping @Sendable () -> String = { InstanceSession.guardianCookie }, configuration: URLSessionConfiguration = .default, onUnauthorized: @escaping @Sendable () -> Void = {}, renew: (@Sendable () async -> Bool)? = nil, deviceId: String? = nil) {
        self.renew = renew
        self.deviceId = deviceId
        self.origin = origin
        self.token = token
        self.cookieName = cookieName
        self.onUnauthorized = onUnauthorized
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        // Answers are this account's: never in the shared disk cache, which
        // no sign-out wipes. The app keeps what it needs in its own caches.
        configuration.urlCache = nil
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = 30
        session = URLSession(configuration: configuration, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    /// `reportsUnauthorized: false` for probes that expect a 401 now and then,
    /// such as an instance mid-restart; it still throws, but is not taken as an
    /// expired session.
    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], as type: T.Type = T.self, reportsUnauthorized: Bool = true) async throws -> T {
        let data = try await send(request(path, query: query, method: "GET"), reportsUnauthorized: reportsUnauthorized)
        return try decode(data)
    }

    /// The raw bytes of a GET, for files. Query values are encoded strictly:
    /// a `+` would otherwise reach the server as a space.
    /// `limit`: stop past this many bytes.
    func getData(_ path: String, query: [URLQueryItem] = [], limit: Int? = nil) async throws -> Data {
        var request = request(path, method: "GET")
        if !query.isEmpty, let url = request.url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.percentEncodedQueryItems = query.map { URLQueryItem(name: $0.name, value: Self.strictQueryValue($0.value ?? "")) }
            request.url = components.url
        }
        return try await send(request, limit: limit)
    }

    /// The bytes behind an `/api/…` URL a reply wrote, sent as written: the
    /// query is not decoded and encoded again.
    /// `limit`: stop past this many bytes; an image's by default.
    func getFile(apiPath: String, percentEncodedQuery: String?, limit: Int = imageLimit, accept: String = "image/*") async throws -> Data {
        guard let url = Self.fileURL(origin: origin, apiPath: apiPath, percentEncodedQuery: percentEncodedQuery) else { throw APIError.notFound }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue(accept, forHTTPHeaderField: "Accept")
        signIn(&request)
        return try await send(request, limit: limit)
    }

    /// A picture behind an `/api/…` URL, as `getFile` asks for it. With
    /// `etag`, an unchanged picture answers 304, and the response holds no bytes.
    func getPicture(apiPath: String, percentEncodedQuery: String?, etag: String?) async throws -> PictureResponse {
        guard let url = Self.fileURL(origin: origin, apiPath: apiPath, percentEncodedQuery: percentEncodedQuery) else { throw APIError.notFound }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        if let etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        signIn(&request)
        let (data, http) = try await exchange(request, limit: Self.imageLimit, notModified: etag != nil)
        if http.statusCode == 304 { return PictureResponse(data: nil, etag: etag) }
        return PictureResponse(data: data, etag: http.value(forHTTPHeaderField: "ETag"))
    }

    /// What a file behind an `/api/…` URL says of itself, from a HEAD request.
    func fileHead(apiPath: String, percentEncodedQuery: String?) async throws -> FileHead {
        guard let url = Self.fileURL(origin: origin, apiPath: apiPath, percentEncodedQuery: percentEncodedQuery) else { throw APIError.notFound }
        var request = URLRequest(url: url)
        request.httpMethod = "HEAD"
        signIn(&request)
        let (_, http) = try await exchange(request)
        return FileHead(
            size: http.value(forHTTPHeaderField: "Content-Length").flatMap(Int.init),
            type: http.value(forHTTPHeaderField: "Content-Type")?.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) },
            etag: http.value(forHTTPHeaderField: "ETag")
        )
    }

    /// A file behind an `/api/…` URL, downloaded into a temporary file the
    /// caller owns, stopped past `limit` bytes.
    func downloadFile(apiPath: String, percentEncodedQuery: String?, limit: Int) async throws -> URL {
        guard case .file(let file, _) = try await download(apiPath: apiPath, percentEncodedQuery: percentEncodedQuery, limit: limit) else { throw APIError.network }
        return file
    }

    /// What `download` brought back.
    enum Download: Sendable {
        /// The body, in a temporary file the caller now owns, with its ETag
        /// when the server sent one.
        case file(URL, etag: String?)
        /// A 304: the copy whose ETag went as `ifNoneMatch` is still current.
        case unchanged
    }

    /// A file behind an `/api/…` URL, downloaded into a temporary file,
    /// stopped past `limit` bytes. `ifNoneMatch`: the ETag of a copy already
    /// kept; the server answers 304 when it still matches.
    func download(apiPath: String, percentEncodedQuery: String?, limit: Int, ifNoneMatch: String? = nil) async throws -> Download {
        guard let url = Self.fileURL(origin: origin, apiPath: apiPath, percentEncodedQuery: percentEncodedQuery) else { throw APIError.notFound }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        if let ifNoneMatch { request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match") }
        signIn(&request)
        return try await exchangeFile(request, limit: limit, notModified: ifNoneMatch != nil)
    }

    /// A public file of the instance outside `/api`, such as a service's
    /// mark, by its path. Always on this client's own origin.
    func getPublicFile(path: String, limit: Int = imageLimit) async throws -> Data {
        guard let url = Self.publicFileURL(origin: origin, path: path) else { throw APIError.notFound }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        // Public, so no session; a development instance behind Cloudflare
        // Access still needs its service token, as every other request has.
        DevAccess.stamp(&request)
        return try await send(request, reportsUnauthorized: false, limit: limit)
    }

    /// Images past this are not shown: a reply can point at any file.
    static let imageLimit = 20 * 1024 * 1024

    /// A file past this is not downloaded to open on the phone. A video or
    /// audio file streams instead, so this never stops one.
    static let outputLimit = 100 * 1024 * 1024

    /// A GET's body, stopped as soon as it passes `limit` bytes: the declared
    /// length decides first, the bytes received after. It downloads to a file
    /// and reads that back mapped, so a large body costs no per-byte work.
    static func cappedData(for request: URLRequest, in session: URLSession, limit: Int) async throws -> (Data, URLResponse) {
        let (file, response) = try await cappedFile(for: request, in: session, limit: limit)
        defer { try? FileManager.default.removeItem(at: file) }
        return (try Data(contentsOf: file, options: .alwaysMapped), response)
    }

    /// A GET's body in a file of this app's own temporary folder, which the
    /// caller then owns, stopped as soon as it passes `limit` bytes. A data
    /// task with its own delegate hears each chunk as it comes, which the
    /// async `data`/`download` calls never report, and writes it to the file.
    static func cappedFile(for request: URLRequest, in session: URLSession, limit: Int) async throws -> (URL, URLResponse) {
        let receiver = CappedReceiver(limit: limit)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                receiver.start(request, in: session, continuation: continuation)
            }
        } onCancel: {
            receiver.cancel()
        }
    }

    /// Always on this client's own origin, so the cookie never leaves it.
    static func fileURL(origin: URL, apiPath: String, percentEncodedQuery: String?) -> URL? {
        guard apiPath.hasPrefix("/") else { return nil }
        var text = originString(origin) + "/api" + apiPath
        if let percentEncodedQuery, !percentEncodedQuery.isEmpty { text += "?" + percentEncodedQuery }
        guard let url = URL(string: text), url.host() == origin.host() else { return nil }
        return url
    }

    /// A public file's URL on `origin`, or nil for a path that would leave it.
    static func publicFileURL(origin: URL, path: String) -> URL? {
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.hasPrefix("/api/"),
              let url = URL(string: originString(origin) + path), url.host() == origin.host()
        else { return nil }
        return url
    }

    /// Percent-encodes everything but unreserved characters and `/`.
    static func strictQueryValue(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~/")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    /// Every POST can start a turn (a message, a card's answer, an approval),
    /// so each names this phone's device id, and a live read in that turn
    /// asks this phone. Never to a visitor's Rome.
    @discardableResult
    func post(_ path: String, json: JSONValue? = nil) async throws -> Data {
        var request = request(path, method: "POST")
        if let deviceId, cookieName() == InstanceSession.guardianCookie {
            request.setValue(deviceId, forHTTPHeaderField: Self.deviceHeader)
        }
        if let json {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(json)
        }
        return try await send(request)
    }

    /// A POST of a multipart form: `fields` as text parts, then `files` as
    /// file parts named `files`. Files go as their bytes, a third smaller
    /// than base64 in JSON. The body goes from a file on disk, so it never
    /// takes the memory a large attachment would.
    func post<T: Decodable>(_ path: String, fields: [(String, String)], files: [OutgoingFile], as type: T.Type) async throws -> T {
        var request = request(path, method: "POST")
        if let deviceId, cookieName() == InstanceSession.guardianCookie {
            request.setValue(deviceId, forHTTPHeaderField: Self.deviceHeader)
        }
        let boundary = "rome-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        let body = FileManager.default.temporaryDirectory.appending(path: "upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: body) }
        try Self.writeMultipartBody(to: body, boundary: boundary, fields: fields, files: files)
        return try decode(try await exchange(request, upload: body).0)
    }

    /// Writes the body of a `multipart/form-data` request (RFC 7578) to `url`.
    static func writeMultipartBody(to url: URL, boundary: String, fields: [(String, String)], files: [OutgoingFile]) throws {
        try Data().write(to: url)
        let body = try FileHandle(forWritingTo: url)
        defer { try? body.close() }
        func line(_ text: String) throws { try body.write(contentsOf: Data("\(text)\r\n".utf8)) }
        for (name, value) in fields {
            try line("--\(boundary)")
            try line("Content-Disposition: form-data; name=\"\(quoted(name))\"")
            try line("")
            try line(value)
        }
        for file in files {
            try line("--\(boundary)")
            try line("Content-Disposition: form-data; name=\"files\"; filename=\"\(quoted(file.name))\"")
            try line("Content-Type: \(file.mimeType)")
            try line("")
            if let source = file.file { try append(source.url, to: body) } else { try body.write(contentsOf: file.data) }
            try line("")
        }
        try line("--\(boundary)--")
    }

    /// Copies a file into `body` a piece at a time.
    private static func append(_ url: URL, to body: FileHandle) throws {
        let source = try FileHandle(forReadingFrom: url)
        defer { try? source.close() }
        while try autoreleasepool(invoking: {
            guard let piece = try source.read(upToCount: 1 << 20), !piece.isEmpty else { return false }
            try body.write(contentsOf: piece)
            return true
        }) {}
    }

    /// A name inside a header's quotes: quotes and line breaks escaped, as browsers do.
    private static func quoted(_ text: String) -> String {
        text.replacingOccurrences(of: "\"", with: "%22")
            .replacingOccurrences(of: "\r", with: "%0D")
            .replacingOccurrences(of: "\n", with: "%0A")
    }

    /// A POST with a query, as `/ai-tools/refresh?provider=` takes one.
    func post<T: Decodable>(_ path: String, query: [URLQueryItem], as type: T.Type) async throws -> T {
        try decode(try await send(request(path, query: query, method: "POST")))
    }

    func post<T: Decodable>(_ path: String, json: JSONValue? = nil, as type: T.Type) async throws -> T {
        try decode(try await post(path, json: json))
    }

    @discardableResult
    func put(_ path: String, json: JSONValue) async throws -> Data {
        var request = request(path, method: "PUT")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(json)
        return try await send(request)
    }

    @discardableResult
    func patch(_ path: String, json: JSONValue) async throws -> Data {
        var request = request(path, method: "PATCH")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(json)
        return try await send(request)
    }

    @discardableResult
    func delete(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
        try await send(request(path, query: query, method: "DELETE"))
    }

    /// A request whose status the caller reads itself, for personal-data sync,
    /// which tells a missing route, a rate limit and a refused batch apart.
    /// A 401 renews the session and goes once more, as every request does;
    /// one that stays 401 throws `unauthorized`. A lost network throws as
    /// the other calls do.
    func raw(_ method: String, _ path: String, json body: Data? = nil, retried: Bool = false) async throws -> RawReply {
        var request = request(path, method: method)
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError {
            switch error.code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: throw APIError.offline
            case .cancelled: throw CancellationError()
            default: throw APIError.network
            }
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.network }
        if http.statusCode == 401 {
            if !retried, let renew, await renew() { return try await raw(method, path, json: body, retried: true) }
            throw APIError.unauthorized
        }
        let retryAfter = (http.value(forHTTPHeaderField: "Retry-After")).flatMap(TimeInterval.init)
        return RawReply(status: http.statusCode, data: data, retryAfter: retryAfter)
    }

    struct RawReply: Sendable {
        let status: Int
        let data: Data
        /// Seconds, from a 429's `Retry-After`.
        let retryAfter: TimeInterval?

        /// The body's `error` code, when it is JSON with one.
        var errorCode: String? { (try? JSONDecoder().decode(JSONValue.self, from: data))?["error"]?.string }
    }

    /// A request to an `/api/…` path on this instance that answers any status
    /// with its JSON body. The session cookie goes only here: the URL is built
    /// on the instance's origin, never taken whole from a server's answer.
    /// `timeout` replaces the session's 30 seconds for a call the server
    /// answers only once its work is done, such as an app's install. A 401
    /// renews the session and goes once more, as every request does.
    func exchange(method: String, apiPath: String, json: JSONValue?, timeout: TimeInterval? = nil, retried: Bool = false) async throws -> ConnectReply {
        guard let url = Self.instanceURL(origin: origin, apiPath: apiPath) else { throw APIError.notFound }
        // Built from `url` as it is: going through a path would encode an
        // already-encoded segment, such as a Store app's `@alice%2Fmeals`, twice.
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let timeout { request.timeoutInterval = timeout }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        signIn(&request)
        if let json {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(json)
        }
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIError.network
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.network }
        if http.statusCode == 401 {
            if !retried, let renew {
                guard await renew() else { throw APIError.unauthorized }
                return try await exchange(method: method, apiPath: apiPath, json: json, timeout: timeout, retried: true)
            }
            onUnauthorized()
            throw APIError.unauthorized
        }
        let body = (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .object([:])
        return ConnectReply(ok: (200..<300).contains(http.statusCode), body: body)
    }

    /// `apiPath` on the instance, or nil for anything but a plain `/api/…` path.
    static func instanceURL(origin: URL, apiPath: String) -> URL? {
        guard apiPath.hasPrefix("/api/"), !apiPath.contains(".."), !apiPath.contains("//"), !apiPath.contains("?"), !apiPath.contains("#") else { return nil }
        guard let url = URL(string: originString(origin) + apiPath), url.host() == origin.host() else { return nil }
        return url
    }

    /// The live-events socket's upgrade was refused with a 401.
    func reportUnauthorized() { onUnauthorized() }

    /// A GET that finds its pooled connection dead is sent once more. The
    /// first request after the app was suspended often does: the system
    /// closed the connection while the app slept.
    static func data(for request: URLRequest, in session: URLSession) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as URLError where error.code == .networkConnectionLost && request.httpMethod == "GET" {
            return try await session.data(for: request)
        }
    }

    /// The session as a cookie for a web view: scoped to this origin's host
    /// and path `/`, secure on https, so no other site ever receives it, and
    /// HttpOnly as the server sets it, so no page script can read it.
    func sessionCookie() -> HTTPCookie? {
        guard let token = token(), let host = origin.host() else { return nil }
        var properties: [HTTPCookiePropertyKey: Any] = [
            .domain: host,
            .path: "/",
            .name: cookieName(),
            .value: token,
        ]
        if origin.scheme == "https" { properties[.secure] = "TRUE" }
        properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE"
        return HTTPCookie(properties: properties)
    }

    /// A request carrying the session cookie, for the live-events socket.
    func socketRequest(_ path: String) -> URLRequest {
        var components = URLComponents(url: origin.appending(path: path), resolvingAgainstBaseURL: false)!
        components.scheme = origin.scheme == "https" ? "wss" : "ws"
        var request = URLRequest(url: components.url!)
        signIn(&request)
        // The phone app's socket: a chat it subscribes to counts as watched on
        // the guardian's phone, and the Concierge does not push what it says there.
        request.setValue(Self.phoneClient, forHTTPHeaderField: Self.clientHeader)
        return request
    }

    /// Every request to the instance: the session cookie, the instance's own
    /// origin, and the app's language. The server takes a cookie on the
    /// socket, and a change on guarded routes (approvals, connections), only
    /// from its own origin, and a native request sends none of its own. The
    /// language is the app's own, not the one URLSession would name from the
    /// phone's, so words the instance writes for the reader, such as what a
    /// connection lets the agent do, match the screen.
    private func signIn(_ request: inout URLRequest) {
        if let token = token() {
            request.setValue("\(cookieName())=\(token)", forHTTPHeaderField: "Cookie")
        }
        request.setValue(Self.originString(origin), forHTTPHeaderField: "Origin")
        request.setValue(Self.acceptLanguage, forHTTPHeaderField: "Accept-Language")
        DevAccess.stamp(&request)
    }

    /// The live-events upgrade header that marks the phone app's socket.
    static let clientHeader = "x-rome-client"
    static let phoneClient = "phone"
    /// The header that names the phone a message was sent from.
    static let deviceHeader = "x-rome-device"

    static func originString(_ url: URL) -> String {
        var text = "\(url.scheme ?? "https")://\(url.host() ?? "")"
        if let port = url.port { text += ":\(port)" }
        return text
    }

    private func request(_ path: String, query: [URLQueryItem] = [], method: String) -> URLRequest {
        var components = URLComponents(url: origin.appending(path: "api" + path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { components.queryItems = query }
        var request = URLRequest(url: components.url!)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        signIn(&request)
        return request
    }

    /// The language the app shows, as the instance names it ("en" or "zh-CN").
    static var acceptLanguage: String { LanguageSync.code(Bundle.main.preferredLocalizations.first) }

    private func send(_ request: URLRequest, reportsUnauthorized: Bool = true, limit: Int? = nil, retried: Bool = false) async throws -> Data {
        try await exchange(request, reportsUnauthorized: reportsUnauthorized, limit: limit, retried: retried).0
    }

    /// A request's body in a temporary file the caller owns, with the same
    /// status handling as `send`. `notModified`: a 304 is an answer, for a
    /// request that names an ETag.
    private func exchangeFile(_ request: URLRequest, limit: Int, notModified: Bool = false, retried: Bool = false) async throws -> Download {
        let file: URL
        let response: URLResponse
        do {
            (file, response) = try await Self.cappedFile(for: request, in: session, limit: limit)
        } catch let error as URLError {
            throw Self.apiError(error)
        }
        let http = response as? HTTPURLResponse
        if let http, (200..<300).contains(http.statusCode) { return .file(file, etag: http.value(forHTTPHeaderField: "ETag")) }
        let body = (try? Data(contentsOf: file)) ?? Data()
        try? FileManager.default.removeItem(at: file)
        if notModified, http?.statusCode == 304 { return .unchanged }
        if http?.statusCode == 401, !retried, let renew, await renew() {
            var again = request
            signIn(&again)
            return try await exchangeFile(again, limit: limit, notModified: notModified, retried: true)
        }
        _ = try await check(request, response: response, body: { body }, reportsUnauthorized: true, limit: nil, upload: nil, retried: true, notModified: false)
        throw APIError.network
    }

    private static func apiError(_ error: URLError) -> Error {
        switch error.code {
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
            return APIError.offline
        case .cancelled:
            return CancellationError()
        default:
            return APIError.network
        }
    }

    /// A request's body and its response. `upload`: the file that holds the
    /// body it sends. `notModified`: a 304 is an answer, for a request that
    /// names an ETag.
    private func exchange(_ request: URLRequest, reportsUnauthorized: Bool = true, limit: Int? = nil, upload: URL? = nil, retried: Bool = false, notModified: Bool = false) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            if let upload {
                (data, response) = try await session.upload(for: request, fromFile: upload)
            } else if let limit {
                (data, response) = try await Self.cappedData(for: request, in: session, limit: limit)
            } else {
                (data, response) = try await Self.data(for: request, in: session)
            }
        } catch let error as URLError {
            throw Self.apiError(error)
        }
        return try await check(request, response: response, body: { data }, reportsUnauthorized: reportsUnauthorized, limit: limit, upload: upload, retried: retried, notModified: notModified)
    }

    private func check(_ request: URLRequest, response: URLResponse, body: () throws -> Data, reportsUnauthorized: Bool, limit: Int?, upload: URL?, retried: Bool, notModified: Bool) async throws -> (Data, HTTPURLResponse) {
        guard let http = response as? HTTPURLResponse else { throw APIError.network }
        let data = http.statusCode == 304 ? Data() : (try? body()) ?? Data()
        switch http.statusCode {
        case 200..<300:
            return (data, http)
        case 304 where notModified:
            return (data, http)
        case 401:
            // A session past its time (a cached launch's, say): renewed, the
            // request goes once more, so a send or a read mark is never lost
            // to a session that was about to be replaced.
            if reportsUnauthorized, !retried, let renew {
                if await renew() {
                    var again = request
                    signIn(&again)
                    return try await exchange(again, reportsUnauthorized: reportsUnauthorized, limit: limit, upload: upload, retried: true, notModified: notModified)
                }
                throw APIError.unauthorized
            }
            if reportsUnauthorized { onUnauthorized() }
            throw APIError.unauthorized
        case 404:
            let message = Self.errorMessage(data)
            throw message == "Concierge is off" ? APIError.conciergeOff : APIError.notFound
        default:
            throw APIError.server(status: http.statusCode, message: Self.errorMessage(data))
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding
        }
    }

    private static func errorMessage(_ data: Data) -> String? {
        (try? JSONDecoder().decode(JSONValue.self, from: data))?["error"]?.string
    }
}

/// Refuses every redirect, so the session cookie never leaves its origin.
private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// What a HEAD request says of a file: its size in bytes, its MIME type
/// without parameters, and its ETag, each nil when the server does not say.
struct FileHead: Sendable, Equatable {
    var size: Int?
    var type: String?
    var etag: String?
}

/// A picture's bytes and ETag; no bytes when the ETag asked with still matches.
struct PictureResponse: Sendable {
    var data: Data?
    var etag: String?
}

/// Writes a data task's body to a temporary file as it comes, and stops the
/// task once the body passes `limit` bytes, declared or received.
private final class CappedReceiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let limit: Int
    private let lock = NSLock()
    private var continuation: CheckedContinuation<(URL, URLResponse), Error>?
    private var task: URLSessionDataTask?
    private var response: URLResponse?
    private var handle: FileHandle?
    private var received = 0
    /// The caller gave up, perhaps before the task was made.
    private var cancelled = false
    private let file = FileManager.default.temporaryDirectory.appending(path: "download-\(UUID().uuidString)")

    init(limit: Int) { self.limit = limit }

    func start(_ request: URLRequest, in session: URLSession, continuation: CheckedContinuation<(URL, URLResponse), Error>) {
        let task = session.dataTask(with: request)
        task.delegate = self
        let given = lock.withLock {
            self.continuation = continuation
            self.task = task
            return cancelled
        }
        if given {
            finish(.failure(CancellationError()))
        } else {
            task.resume()
        }
    }

    func cancel() {
        let task: URLSessionDataTask? = lock.withLock {
            cancelled = true
            return self.task
        }
        task?.cancel()
    }

    /// Ends the wait once: with the file, or with `error` and no file.
    private func finish(_ result: Result<(URL, URLResponse), Error>) {
        let waiting: CheckedContinuation<(URL, URLResponse), Error>? = lock.withLock {
            defer { continuation = nil }
            return continuation
        }
        guard let waiting else { return }
        try? handle?.close()
        handle = nil
        if case .failure = result { try? FileManager.default.removeItem(at: file) }
        waiting.resume(with: result)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        if response.expectedContentLength > Int64(limit) {
            finish(.failure(APIError.tooLarge))
            return .cancel
        }
        self.response = response
        FileManager.default.createFile(atPath: file.path(percentEncoded: false), contents: nil)
        handle = try? FileHandle(forWritingTo: file)
        return .allow
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        received += data.count
        guard received <= limit else {
            finish(.failure(APIError.tooLarge))
            dataTask.cancel()
            return
        }
        do {
            try handle?.write(contentsOf: data)
        } catch {
            // The phone's own failure, such as a full disk: the instance answered.
            finish(.failure(error))
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        // A refusal stands even when its body was cut off.
        let refused = ((response as? HTTPURLResponse)?.statusCode ?? 0) >= 400 && (error as? URLError)?.code != .cancelled
        if let error, !refused {
            finish(.failure(error))
        } else if let response {
            finish(.success((file, response)))
        } else {
            finish(.failure(APIError.network))
        }
    }
}
