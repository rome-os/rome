import Darwin
import Foundation

final class Admission: @unchecked Sendable {
    private let lock = NSLock()
    private var active = 0
    private var hasBinding = false
    private var reason: String?
    private var exiting = false
    private var onStop: (@Sendable () -> Void)?

    /// Window calls from every connection wait their turn on the window worker.
    func begin() throws {
        try lock.withLock {
            if let reason { throw Failure(reason) }
            active += 1
        }
    }

    func check() throws {
        try lock.withLock {
            if let reason { throw Failure(reason) }
        }
    }

    func finish(hasBinding: Bool? = nil) {
        lock.withLock {
            if let hasBinding { self.hasBinding = hasBinding }
            active = max(0, active - 1)
        }
    }

    var needsAccessCheck: Bool { lock.withLock { reason == nil && (active > 0 || hasBinding) } }
    func checkAccessWhileInUse(_ checkAccess: () throws -> Void) throws {
        guard needsAccessCheck else { return }
        do { try checkAccess() }
        catch let failure as Failure where failure.code == "security_prompt_active" {
            // Window calls still check the prompt before sending input. Keep their bindings until it clears.
            return
        }
    }

    /** No window call runs or waits and no window is bound. */
    var idle: Bool { lock.withLock { active == 0 && !hasBinding } }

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
        // A covered screen stops the helper as a locked one does.
        lock.withLock { reason == "local_stop" || reason == "console_unavailable" || reason == "screen_covered" }
    }

    func status() -> [String: Any] {
        lock.withLock { statusLocked() }
    }

    private func statusLocked() -> [String: Any] {
        var status: [String: Any] = ["stop": reason == nil ? "running" : (active > 0 || hasBinding) ? "cancel_requested" : "stop_confirmed"]
        status["reason"] = reason
        return status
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

final class Connection: @unchecked Sendable {
    let fd: Int32
    private let intact: @Sendable () -> Bool
    let peer: Peer
    let admission: Admission
    private let writer = DispatchQueue(label: "rome.computer-use.writer", qos: .userInitiated)
    private let output = NSLock()
    private var pendingBytes = 0
    private var pendingFrames = 0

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
