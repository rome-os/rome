import Darwin
import Foundation

func socketAddress<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) throws -> T {
    var addr = sockaddr_un()
    let bytes = Array(path.utf8CString)
    guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { throw Failure("socket_path_limit") }
    addr.sun_family = sa_family_t(AF_UNIX)
    let length = MemoryLayout.offset(of: \sockaddr_un.sun_path)! + bytes.count
    addr.sun_len = UInt8(length)
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: bytes.map { UInt8(bitPattern: $0) }) }
    return withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(length)) }
    }
}

func readBytes(_ fd: Int32, count: Int) throws -> Data {
    var buffer = Data(count: count)
    try buffer.withUnsafeMutableBytes { bytes in
        var offset = 0
        while offset < count {
            let n = read(fd, bytes.baseAddress!.advanced(by: offset), count - offset)
            if n < 0, errno == EINTR { continue }
            guard n > 0 else { throw Failure("connection_closed") }
            offset += n
        }
    }
    return buffer
}

func sendBytes(_ fd: Int32, _ data: Data) throws {
    try data.withUnsafeBytes { bytes in
        var offset = 0
        let deadline = DispatchTime.now() + .seconds(2)
        while offset < bytes.count {
            guard DispatchTime.now() < deadline else { throw Failure("connection_closed") }
            let count = send(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset, MSG_DONTWAIT)
            if count < 0, errno == EINTR { continue }
            if count < 0, errno == EAGAIN {
                var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                _ = poll(&event, 1, 50)
                continue
            }
            guard count > 0 else { throw Failure("connection_closed") }
            offset += count
        }
    }
}

// The run directory and its socket are private to the user. The lock keeps one helper per user.
enum RuntimeDirectory {
    static func home() throws -> String {
        guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir,
              let home = canonicalPath(String(cString: directory)) else { throw Failure("unsafe_state_directory") }
        return home
    }

    static func prepare(home: String) throws -> (state: StateDirectory, lock: Int32) {
        let base = home + "/.rome-computer-use"
        let run = base + "/run"
        if mkdir(base, 0o700) != 0 && errno != EEXIST { throw Failure("unsafe_state_directory") }
        var info = stat()
        guard lstat(base, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(),
              info.st_mode & 0o022 == 0 else { throw Failure("unsafe_state_directory") }
        if mkdir(run, 0o700) != 0 && errno != EEXIST { throw Failure("unsafe_state_directory") }
        let state = try StateDirectory(run)
        let lock = openat(state.fd, "helper.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Failure("unsafe_state_directory") }
        var lockInfo = stat()
        guard fstat(lock, &lockInfo) == 0, lockInfo.st_mode & S_IFMT == S_IFREG, lockInfo.st_uid == getuid(),
              lockInfo.st_nlink == 1 else {
            close(lock)
            throw Failure("unsafe_state_directory")
        }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            close(lock)
            throw Failure("helper_running")
        }
        // A socket left by a helper that exited is replaced. Anything else in its place is refused.
        var socket = stat()
        if fstatat(state.fd, "helper.sock", &socket, AT_SYMLINK_NOFOLLOW) == 0 {
            guard socket.st_mode & S_IFMT == S_IFSOCK, socket.st_uid == getuid(),
                  unlinkat(state.fd, "helper.sock", 0) == 0 else {
                close(lock)
                throw Failure("unsafe_state_directory")
            }
        }
        return (state, lock)
    }
}

final class Listener: Sendable {
    let state: StateDirectory
    let socket: FileIdentity
    let fd: Int32

    init(state: StateDirectory, backlog: Int32 = 16) throws {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("socket_unavailable") }
        do {
            let mask = umask(0o177)
            defer { umask(mask) }
            guard state.intact, try socketAddress(state.path + "/helper.sock", { bind(fd, $0, $1) }) == 0 else {
                throw Failure("socket_unavailable")
            }
            guard let socket = state.socketIdentity() else { throw Failure("unsafe_state_directory") }
            guard listen(fd, backlog) == 0 else {
                if state.socketIdentity() == socket { unlinkat(state.fd, "helper.sock", 0) }
                throw Failure("socket_unavailable")
            }
            self.state = state
            self.socket = socket
            self.fd = fd
        } catch {
            close(fd)
            throw error
        }
    }

    deinit { close(fd) }

    func removeSocket() {
        if intact { unlinkat(state.fd, "helper.sock", 0) }
    }

    var intact: Bool { state.socketIdentity() == socket }

    // Waits up to the interval for one connection.
    func next(waiting milliseconds: Int32) -> Int32? {
        var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&event, 1, milliseconds) > 0, event.revents & Int16(POLLIN) != 0 else { return nil }
        let peer = Darwin.accept(fd, nil, nil)
        return peer >= 0 ? peer : nil
    }

    // Accepts only the given process, as the private socket of an execution handoff.
    func accept(from process: ProcessIdentity, live: () throws -> Void) throws -> (Int32, Peer) {
        let deadline = DispatchTime.now() + .seconds(10)
        while DispatchTime.now() < deadline, intact {
            try live()
            try process.verify()
            guard let fd = next(waiting: 100) else { continue }
            if let peer = try? Peer.read(fd, signed: true), peer.identity == process { return (fd, peer) }
            close(fd)
        }
        throw Failure("startup_timeout")
    }
}

final class Connection: @unchecked Sendable {
    let fd: Int32
    private let intact: @Sendable () -> Bool
    let peer: Peer
    private let writer = DispatchQueue(label: "rome.computer-use.writer", qos: .userInitiated)
    private let output = NSLock()
    private var pendingBytes = 0
    private var pendingFrames = 0

    convenience init(fd: Int32, listener: Listener, peer: Peer) throws {
        try self.init(fd: fd, peer: peer, intact: { listener.intact })
    }

    init(fd: Int32, peer: Peer, intact: @escaping @Sendable () -> Bool) throws {
        var enabled: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout.size(ofValue: enabled))) == 0 else {
            close(fd)
            throw Failure("socket_unavailable")
        }
        self.fd = fd
        self.intact = intact
        self.peer = peer
    }

    deinit { close(fd) }

    func end() { shutdown(fd, SHUT_RDWR) }

    func verify() throws {
        do { try checkLive() }
        catch {
            end()
            throw error
        }
    }

    func checkLive(allowInput: Bool = true) throws {
        try peer.identity.verifyPeer()
        var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard intact(), poll(&event, 1, 0) >= 0, Int32(event.revents) & (POLLHUP | POLLERR | POLLNVAL) == 0 else {
            throw Failure("connection_closed")
        }
        guard event.revents & Int16(POLLIN) != 0 else { return }
        var byte: UInt8 = 0
        let peek = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
        guard (allowInput && peek > 0) || (peek < 0 && [EAGAIN, EWOULDBLOCK, EINTR].contains(errno)) else {
            throw Failure("connection_closed")
        }
    }

    func nextBody() throws -> Data {
        let lengths = try Wire.lengths(readBytes(fd, count: 8), request: true)
        return try readBytes(fd, count: lengths.0)
    }

    func sendNow(_ frame: Data) throws {
        try writer.sync {
            try verify()
            try sendBytes(fd, frame)
        }
    }

    func flush() { writer.sync {} }

    func send(_ frame: Data) throws {
        let queued = output.withLock {
            guard pendingFrames < 16, pendingBytes + frame.count <= Wire.imageLimit + 2 * Wire.metadataLimit else { return false }
            pendingBytes += frame.count
            pendingFrames += 1
            return true
        }
        guard queued else {
            end()
            throw Failure("connection_closed")
        }
        writer.async {
            defer {
                self.output.withLock {
                    self.pendingBytes -= frame.count
                    self.pendingFrames -= 1
                }
            }
            guard (try? self.verify()) != nil else { return }
            do { try sendBytes(self.fd, frame) }
            catch { self.end() }
        }
    }
}

// Serves every caller of this user's helper over the fixed socket.
final class HelperServer: @unchecked Sendable {
    typealias Admit = @Sendable (_ fd: Int32) -> (peer: Peer, romeApp: Bool)?

    static let romeAppRequirement = """
        identifier "com.rome.desktop" and anchor apple generic and \
        certificate leaf[subject.OU] = "\(helperTeam)" and info[RomeCallerAdmission] = "1"
        """

    // The Rome app is recognized by its code signature, checked on the audit token of the connected process.
    static let systemAdmit: Admit = { fd in
        guard let peer = try? Peer.read(fd, signed: false) else { return nil }
        return (peer, peer.satisfies(romeAppRequirement, hardenedRuntime: true))
    }

    static let connectionLimit = 32

    private let listener: Listener
    private let broker: AccessBroker
    private let worker: DispatchQueue
    private let credentials: @Sendable (Int32) -> Peer.Credentials?
    private let admit: Admit
    private let lock = NSLock()
    private var active = 0

    init(listener: Listener, broker: AccessBroker, worker: DispatchQueue,
         credentials: @escaping @Sendable (Int32) -> Peer.Credentials? = { Peer.credentials($0) },
         admit: @escaping Admit = HelperServer.systemAdmit) {
        self.listener = listener
        self.broker = broker
        self.worker = worker
        self.credentials = credentials
        self.admit = admit
    }

    // Returns when the socket is removed or replaced, so the process can exit and launchd can start a new helper.
    func run() {
        while listener.intact {
            guard let fd = listener.next(waiting: 500) else { continue }
            let admitted = lock.withLock {
                guard active < Self.connectionLimit else { return false }
                active += 1
                return true
            }
            guard admitted else {
                close(fd)
                continue
            }
            let thread = Thread { [self] in
                serve(fd)
                lock.withLock { active -= 1 }
            }
            thread.stackSize = 1 << 20
            thread.start()
        }
        listener.removeSocket()
    }

    func serve(_ fd: Int32) {
        // A peer of another user is closed without a reply.
        guard let credentials = credentials(fd), credentials.uid == getuid(), let (peer, romeApp) = admit(fd),
              let connection = try? Connection(fd: fd, peer: peer, intact: { [listener] in listener.intact }) else {
            close(fd)
            return
        }
        let id = broker.connect(romeApp: romeApp, executable: peer.identity.executable, live: { [weak connection] in
            connection.map { (try? $0.checkLive()) != nil } ?? false
        }) { [weak connection] frame in
            try? connection?.send(frame)
        }
        defer {
            broker.disconnect(id)
            // A final refusal such as upgrade_required leaves before the socket closes.
            connection.flush()
            connection.end()
        }
        while true {
            let body: Data
            do { body = try connection.nextBody() }
            catch let failure as Failure {
                if failure.code != "connection_closed" { try? connection.sendNow(Wire.failure(nil, failure)) }
                return
            } catch { return }
            guard (try? connection.verify()) != nil else { return }
            let request: Request
            do { request = try Request.parse(body) }
            catch let rejection as Request.Rejection {
                try? connection.send(Wire.failure(rejection.id, rejection.failure))
                if rejection.failure.code == "upgrade_required" { return }
                continue
            } catch { return }
            do {
                if let result = try handle(request, body: body, from: id, on: connection) {
                    try connection.send(Wire.reply(request.id, result: result))
                }
            } catch let failure as Failure {
                try? connection.send(Wire.failure(request, failure))
                if failure.code == "upgrade_required" { return }
            } catch {
                try? connection.send(Wire.failure(request.id, "internal_error"))
            }
        }
    }

    // Returns a result to send now, or nil when a window operation answers later.
    private func handle(_ request: Request, body: Data, from id: UInt64, on connection: Connection) throws -> [String: Any]? {
        let params = request.params
        switch request.method {
        case "hello":
            return try broker.hello(id, params)
        case "state":
            return try broker.state(id)
        case "allow_any_caller":
            guard let on = params?.on else { throw Failure("invalid_request") }
            return try broker.allowAnyCaller(id, on: on)
        case "open_permission_guide":
            return try broker.openGuide(id)
        case "release":
            guard broker.isAdmitted(id) else { throw Failure("not_admitted") }
            guard let claim = params?.lease else { throw Failure("invalid_request") }
            return try broker.release(id, claim)
        case "windows", "bind", "observe", "act", "unbind":
            guard broker.isAdmitted(id) else { throw Failure("not_admitted") }
            guard let claim = params?.lease else { throw Failure("invalid_request") }
            let ticket = request.method == "unbind"
                ? try broker.heldLease(id, claim) : try broker.beginWindowCall(id, request, claim)
            worker.async { [broker] in
                var response: Data?
                var succeeded = false
                var error: Error?
                do {
                    let outcome = try ticket.executor.perform(request, body: body)
                    response = outcome.frame
                    succeeded = outcome.succeeded
                } catch let failure { error = failure }
                if let failure = broker.finishWindowCall(ticket, method: request.method, succeeded: succeeded, error: error) {
                    response = try? Wire.failure(request, failure)
                }
                if let response { try? connection.send(response) }
            }
            return nil
        default:
            throw Failure(broker.isAdmitted(id) ? "method_unavailable" : "not_admitted")
        }
    }
}
