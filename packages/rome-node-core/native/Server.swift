import Darwin
import Foundation

final class Admission: @unchecked Sendable {
    private let lock = NSLock()
    private var active = false
    private var hasBinding = false
    private var executionHelperRunning = false
    private var reason: String?
    private var exiting = false
    private var onStop: (@Sendable () -> Void)?

    func begin() throws {
        try lock.withLock {
            if let reason { throw Failure(reason) }
            guard !active else { throw Failure("busy") }
            active = true
        }
    }

    func check() throws {
        try lock.withLock {
            if let reason { throw Failure(reason) }
        }
    }

    func finish(hasBinding: Bool) {
        lock.withLock {
            self.hasBinding = hasBinding
            active = false
        }
    }

    var needsAccessCheck: Bool { lock.withLock { reason == nil && (active || hasBinding) } }

    func setExecutionHelperRunning(_ running: Bool) {
        lock.withLock { executionHelperRunning = running }
    }

    func updateBindings(_ hasBinding: Bool) {
        lock.withLock { self.hasBinding = hasBinding }
    }

    func whenStopped(_ handler: @escaping @Sendable () -> Void) {
        let stopped = lock.withLock {
            onStop = handler
            return reason != nil
        }
        if stopped { handler() }
    }

    func stop(_ reason: String = "session_stopped") -> [String: Any] {
        seal(reason, exiting: false)
    }

    func terminate(_ reason: String = "session_stopped") {
        _ = seal(reason, exiting: true)
    }

    private func seal(_ reason: String, exiting: Bool) -> [String: Any] {
        let (status, handler) = lock.withLock {
            let handler = self.reason == nil ? onStop : nil
            self.reason = self.reason ?? reason
            self.exiting = self.exiting || exiting
            return (statusLocked(), handler)
        }
        handler?()
        return status
    }

    var terminating: Bool { lock.withLock { exiting } }
    /** Why admission ended, or nil while it runs. */
    var stopReason: String? { lock.withLock { reason } }
    var locallyStopped: Bool {
        lock.withLock { reason == "local_stop" || reason == "console_unavailable" || reason == "resumed" }
    }

    func status() -> [String: Any] {
        lock.withLock { statusLocked() }
    }

    private func statusLocked() -> [String: Any] {
        var status: [String: Any] = ["stop": reason == nil ? "running" : (active || hasBinding || executionHelperRunning) ? "cancel_requested" : "stop_confirmed"]
        status["reason"] = reason
        return status
    }
}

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

final class Listener: Sendable {
    let state: StateDirectory
    let socket: FileIdentity
    let fd: Int32

    init(state: StateDirectory) throws {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("socket_unavailable") }
        do {
            let mask = umask(0o177)
            defer { umask(mask) }
            guard state.intact, try socketAddress(state.path + "/helper.sock", { bind(fd, $0, $1) }) == 0 else {
                throw Failure("socket_unavailable")
            }
            guard let socket = state.socketIdentity() else { throw Failure("unsafe_state_directory") }
            guard listen(fd, 1) == 0 else {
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

    func acceptHost(_ host: ProcessIdentity, admission: Admission, signed: Bool) throws -> (Int32, Peer) {
        let deadline = DispatchTime.now() + .seconds(10)
        while DispatchTime.now() < deadline, intact, !admission.terminating {
            try host.verify()
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let n = poll(&event, 1, 100)
            if n == 0 || (n < 0 && errno == EINTR) { continue }
            guard n > 0, event.revents == POLLIN else { break }
            let peer = accept(fd, nil, nil)
            guard peer >= 0 else { continue }
            if let identity = try? Peer.authenticate(peer, expecting: host, signed: signed) { return (peer, identity) }
            close(peer)
        }
        throw Failure("host_unavailable")
    }
}

final class Connection: @unchecked Sendable {
    let fd: Int32
    private let intact: @Sendable () -> Bool
    let peer: Peer
    let admission: Admission
    private let writer = DispatchQueue(label: "rome.computer-use.writer", qos: .userInitiated)
    private let output = NSLock()
    private var pendingBytes = 0
    private var pendingFrames = 0

    convenience init(fd: Int32, listener: Listener, peer: Peer, admission: Admission) throws {
        try self.init(fd: fd, peer: peer, admission: admission, intact: { listener.intact })
    }

    init(fd: Int32, peer: Peer, admission: Admission, intact: @escaping @Sendable () -> Bool) throws {
        var enabled: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout.size(ofValue: enabled))) == 0 else {
            close(fd)
            throw Failure("socket_unavailable")
        }
        self.fd = fd
        self.intact = intact
        self.peer = peer
        self.admission = admission
    }

    deinit { close(fd) }

    func end(_ reason: String = "connection_closed") {
        _ = admission.stop(reason)
        // Wake the reader and preserve the write side for the local stop notice.
        shutdown(fd, admission.locallyStopped ? SHUT_RD : SHUT_RDWR)
    }

    func notifyLocalStop(_ code: String = "session_stopped") {
        guard admission.locallyStopped else { return }
        writer.async { [self] in
            do {
                try peer.identity.verifyPeer()
                try sendBytes(fd, Wire.failure(nil, code))
            } catch { shutdown(fd, SHUT_RDWR) }
        }
    }

    func verify() throws {
        do { try checkLive() }
        catch {
            end((error as? Failure)?.code ?? "connection_closed")
            throw error
        }
    }

    func checkLive(allowInput: Bool = true) throws {
        try peer.identity.verifyPeer()
        var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard !admission.terminating, intact(),
              poll(&event, 1, 0) >= 0, Int32(event.revents) & (POLLHUP | POLLERR | POLLNVAL) == 0 else {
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

    func next() throws -> Request { try Wire.request(nextBody()) }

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
            catch { self.end(); shutdown(self.fd, SHUT_RDWR) }
        }
    }
}

func serve(listener: Listener, host: ProcessIdentity, handshake: Handshake,
           admission: Admission, desktop: DesktopSession?,
           permissionChecks: PermissionChecks? = nil,
           accessWatchdogInterval: DispatchTimeInterval = .seconds(1),
           worker: DispatchQueue = DispatchQueue(label: "rome.computer-use.window", qos: .userInitiated)) throws {
    defer { listener.removeSocket() }
    let (fd, peer) = try listener.acceptHost(host, admission: admission, signed: desktop != nil)
    let connection = try Connection(fd: fd, listener: listener, peer: peer, admission: admission)
    defer { connection.end() }

    let watchdogQueue = DispatchQueue(label: "rome.computer-use.watchdog", qos: .userInitiated)
    func watch(on queue: DispatchQueue = watchdogQueue, every interval: DispatchTimeInterval = .milliseconds(100),
               leeway: DispatchTimeInterval = .milliseconds(10), _ check: @escaping @Sendable () -> Void) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.setEventHandler(handler: check)
        timer.schedule(deadline: .now(), repeating: interval, leeway: leeway)
        timer.resume()
        return timer
    }

    let handshakeDeadline = DispatchTime.now() + .seconds(5)
    let instance = UUID().uuidString
    let helper = getpid()
    func identity(_ request: Request) -> [String: Any]? {
        guard request.v == 1, let rawNonce = request.params?.nonce, let nonce = Data(base64Encoded: rawNonce),
              let rawProof = request.params?.proof, let proof = Data(base64Encoded: rawProof),
              handshake.verifyHost(proof, nonce: nonce) else { return nil }
        return ["instance": instance, "helperPid": helper,
                "helperProof": handshake.helperProof(helper: helper, nonce: nonce, instance: instance).base64EncodedString()]
    }

    func readHello() throws -> (Request, Data, [String: Any])? {
        let timer = watch {
            if DispatchTime.now() >= handshakeDeadline { connection.end() }
            else { try? connection.verify() }
        }
        defer {
            timer.cancel()
            watchdogQueue.sync {}
        }
        let data = try connection.nextBody()
        guard DispatchTime.now() < handshakeDeadline else { throw Failure("connection_closed") }
        guard let request = try? Wire.request(data) else {
            try connection.sendNow(Wire.failure(nil, "invalid_request"))
            return nil
        }
        guard let identification = identity(request), request.method == "hello" else {
            try connection.sendNow(Wire.failure(request.id, "authentication_failed"))
            return nil
        }
        return (request, data, identification)
    }
    guard let (first, data, identification) = try readHello() else { return }
    let hello: Hello
    do { hello = try Hello(data, preferred: Locale.preferredLanguages) }
    catch {
        try connection.sendNow(Wire.failure(first.id, (error as? Failure)?.code ?? "invalid_request"))
        return
    }
    var result = identification
    result["locale"] = hello.locale.rawValue
    // The host connected through its own launch secret, and the macOS permissions are the
    // person's opt-in, so nobody approves the session. Stop pauses Computer Use: the host
    // then starts a paused helper, which shows Resume until the person presses it.
    if let desktop {
        guard DispatchQueue.main.sync(execute: { hello.paused ? desktop.showPaused(hello.locale) : desktop.showStatus(hello.locale) }) else {
            _ = admission.stop("console_unavailable")
            try? sendBytes(fd, Wire.failure(first.id, "console_unavailable"))
            return
        }
    }
    let watchdog = watch { try? connection.verify() }
    defer { watchdog.cancel() }
    if hello.paused {
        admission.whenStopped { [weak connection] in
            if admission.stopReason == "resumed" { connection?.notifyLocalStop("resumed") }
            connection?.end()
        }
        defer {
            _ = admission.stop()
            if admission.locallyStopped {
                connection.flush()
                shutdown(fd, SHUT_WR)
            }
        }
        try connection.sendNow(Wire.reply(first.id, result: result))
        while true {
            let request: Request
            do { request = try connection.next() }
            catch let failure as Failure {
                if failure.code == "invalid_request" {
                    try connection.send(Wire.failure(nil, failure.code))
                    continue
                }
                return
            }
            try connection.send(Wire.failure(request.id, "stopped"))
        }
    }
    let access = DesktopAccess()
    let windows = Windows(worker: worker, access: access, live: {
        try connection.verify()
        try admission.check()
    }, onRevocation: { count in
        admission.updateBindings(count != 0)
        if let desktop { DispatchQueue.main.async { desktop.updateBinding(count) } }
    })
    let clearBindings: @Sendable () -> Void = { [weak windows] in
        worker.async { [weak windows] in
            windows?.stopAll()
            admission.updateBindings(false)
            if let desktop { DispatchQueue.main.async { desktop.updateBinding(0) } }
        }
    }
    let permissions = hello.includeAccess ? SessionPermissions(checks: permissionChecks ?? (desktop == nil ? .headless : .system),
        locale: hello.locale, mayOpenGuide: true, live: {
            try connection.verify()
            try admission.check()
        }, handoff: { try ExecutionHandoff.start(admission: admission, connection: connection) },
        clearBindings: clearBindings, end: { reason in
            if reason == "permissions_expired" { try? connection.send(Wire.failure(nil, reason)); connection.flush() }
            connection.end(reason)
        }) : nil
    if let permissions { result["access"] = try permissions.start() }
    defer { permissions?.close() }

    // A console scan can block without delaying the transport watchdog.
    let accessWatchdog = desktop != nil || permissions != nil ? DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated)) : nil
    accessWatchdog?.setEventHandler {
        guard (try? admission.check()) != nil else { return }
        do {
            if let permissions, try !permissions.checkLocalAccess() { return }
            if desktop != nil, admission.needsAccessCheck { try access.check() }
        } catch let failure as Failure where permissions != nil && failure.missingPermission != nil {
            _ = permissions?.windowFailure(failure, from: nil)
        }
        catch { admission.terminate((error as? Failure)?.code ?? "session_stopped") }
    }
    accessWatchdog?.schedule(deadline: .now() + accessWatchdogInterval, repeating: accessWatchdogInterval, leeway: .milliseconds(100))
    accessWatchdog?.resume()
    defer { accessWatchdog?.cancel() }

    admission.whenStopped { [weak permissions, weak connection] in
        if admission.locallyStopped {
            // The person pressed Stop: the host pauses Computer Use until they press Resume.
            if admission.stopReason == "local_stop" { connection?.notifyLocalStop("stopped") }
            connection?.end()
        }
        permissions?.stopExecution()
        clearBindings()
    }
    defer {
        _ = admission.stop()
        worker.sync { windows.stopAll(); admission.updateBindings(false) }
        permissions?.waitForExecutionExit()
        if admission.locallyStopped {
            if admission.status()["stop"] as? String == "stop_confirmed" {
                connection.notifyLocalStop()
            }
            connection.flush()
            shutdown(fd, SHUT_WR)
        }
    }
    try connection.sendNow(Wire.reply(first.id, result: result))
    permissions?.monitor()

    while true {
        let request: Request
        let body: Data
        do { body = try connection.nextBody(); request = try Wire.request(body) }
        catch let failure as Failure {
            if failure.code == "invalid_request" {
                try connection.send(Wire.failure(nil, failure.code))
                continue
            }
            if failure.code != "connection_closed" {
                _ = admission.stop()
                try connection.send(Wire.failure(nil, failure.code))
                connection.flush()
            }
            return
        }

        do {
            guard request.v == 1 else { throw Failure("unsupported_version") }
            switch request.method {
            case "access_status", "open_permission_guide":
                guard let permissions else { throw Failure("method_unavailable") }
                try connection.verify()
                try admission.check()
                try permissions.respond(request, on: connection)
            case "status":
                var status = admission.status()
                status["instance"] = instance
                try connection.send(Wire.reply(request.id, result: status))
            case "cancel", "stop":
                let state = admission.stop()
                try connection.send(Wire.reply(request.id, result: state))
            case "windows", "bind", "unbind", "observe", "act":
                let execution = try permissions?.execution(for: request.method)
                guard let desktop else { throw Failure("desktop_disabled") }
                try connection.verify()
                try admission.begin()
                worker.async {
                    let previousCount = windows.bindingCount
                    let response: Data?
                    var count = previousCount
                    do {
                        if let executor = execution?.child {
                            try execution?.whileCurrent {}
                            (response, count) = try executor.execute(body)
                        } else {
                            response = try windows.withExecution(execution) { try windows.response(to: request) }
                            count = windows.bindingCount
                        }
                    } catch {
                        let failure = error as? Failure ?? Failure("internal_error")
                        let reason = permissions?.windowFailure(failure, from: execution) ?? failure
                        response = try? Wire.failure(request, reason)
                        if execution?.child == nil { count = windows.bindingCount }
                    }
                    if execution?.child != nil || count != previousCount {
                        DispatchQueue.main.async { [count] in desktop.updateBinding(count) }
                    }
                    admission.finish(hasBinding: count != 0)
                    if let response { try? connection.send(response) }
                }
            default:
                throw Failure("method_unavailable")
            }
        } catch let failure as Failure {
            if failure.code == "connection_closed" || failure.code == "process_identity_changed" { return }
            try connection.send(Wire.failure(request.id, failure.code))
        }
    }
}
