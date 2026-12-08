import AppKit
import Darwin
import Foundation
import Security
import os

extension Peer {
    func requireSameHelper() throws {
        var own: SecCode?
        var ownStatic: SecStaticCode?
        var peerStatic: SecStaticCode?
        func signingInfo(_ code: SecStaticCode) -> [String: Any]? {
            var raw: CFDictionary?
            guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &raw) == errSecSuccess else { return nil }
            return raw as? [String: Any]
        }
        var requirement: SecRequirement?
        var other: SecCode?
        let attributes = [kSecGuestAttributeAudit as String: audit] as CFDictionary
        guard signedApp(), identity.executable == Bundle.main.executableURL.flatMap({ canonicalPath($0.path) }),
              signingSummary?.identifier == bundleIdentifier, signingSummary?.isAdHoc == false,
              signingSummary?.teamID != nil, SecCodeCopySelf([], &own) == errSecSuccess, let own,
              SecCodeCopyStaticCode(own, [], &ownStatic) == errSecSuccess, let ownStatic,
              SecCodeCopyDesignatedRequirement(ownStatic, [], &requirement) == errSecSuccess, let requirement,
              SecCodeCopyGuestWithAttributes(nil, attributes, [], &other) == errSecSuccess, let other,
              SecCodeCheckValidity(other, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess,
              SecCodeCopyStaticCode(other, [], &peerStatic) == errSecSuccess, let peerStatic,
              let ownInfo = signingInfo(ownStatic),
              let team = ownInfo[kSecCodeInfoTeamIdentifier as String] as? String, team == signingSummary?.teamID,
              let hash = ownInfo[kSecCodeInfoUnique as String] as? Data,
              signingInfo(peerStatic)?[kSecCodeInfoUnique as String] as? Data == hash
        else { throw Failure("peer_rejected") }
        try identity.verify()
    }
}

extension Windows {
    func response(to request: Request) throws -> Data {
        let args = request.params
        let result: [String: Any]
        var image: Wire.Image?
        switch request.method {
        case "windows": result = try list(application: args?.application)
        case "bind":
            guard let id = args?.window, id != 0 else { throw Failure("invalid_request") }
            result = try bind(id)
        case "unbind":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            result = try unbind(id)
        case "observe":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            (result, image) = try observe(id, element: args?.element, screenshot: args?.screenshot ?? false)
        case "act":
            guard let args, let id = args.binding, let action = args.action else { throw Failure("invalid_request") }
            if let input = try WindowInput(action: action, args: args) { result = try self.input(id, input) }
            else {
                guard let ref = args.element else { throw Failure("invalid_request") }
                result = try act(id, element: ref, action: action, input: args.value)
            }
        default: throw Failure("method_unavailable")
        }
        return try Wire.reply(request.id, result: result, image: image)
    }
}

private final class ExitSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    private var finished = false
    private let semaphore = DispatchSemaphore(value: 0)

    var hasExited: Bool { lock.withLock { finished } }

    func runOnce(_ body: () -> Void) {
        let shouldRun = lock.withLock {
            if claimed { return false }
            claimed = true
            return true
        }
        guard shouldRun else { return }
        body()
        lock.withLock { finished = true }
        semaphore.signal()
    }

    func wait(timeout: DispatchTime) -> Bool {
        if lock.withLock({ finished }) { return true }
        if semaphore.wait(timeout: timeout) == .success {
            semaphore.signal()
            return true
        }
        return lock.withLock({ finished })
    }
}

final class ExecutionHandoff: Sendable {
    static let greeting = Data("Rome approved execution v3\n".utf8)

    // Each reply of the fresh process starts with one of these, then a 4-byte binding count, then the frame.
    enum Status: UInt8 {
        case succeeded = 0
        case failed = 1
        // The helper handles a missing permission itself instead of forwarding the frame.
        case permissionMissing = 2
    }
    private let channel: Connection
    private let listener: Listener
    private let childIdentity: ProcessIdentity
    private let exited: DispatchSourceProcess
    private let exitSignal = ExitSignal()
    var hasExited: Bool { exitSignal.hasExited }

    init(channel: Connection, listener: Listener, childIdentity: ProcessIdentity? = nil) {
        self.channel = channel
        self.listener = listener
        let identity = childIdentity ?? channel.peer.identity
        self.childIdentity = identity
        exited = DispatchSource.makeProcessSource(identifier: identity.pid, eventMask: .exit,
                                                  queue: .global(qos: .userInitiated))
        let exitSignal = self.exitSignal
        exited.setEventHandler {
            exitSignal.runOnce {}
        }
        exited.resume()
    }

    deinit {
        exited.cancel()
        stop()
        listener.removeSocket()
        if listener.state.intact { rmdir(listener.state.path) }
    }

    // Starts a fresh instance of this helper, which can use a Screen Recording grant this process still caches as missing.
    static func start(gate: LeaseGate) throws -> ExecutionHandoff {
        let path = "/private/tmp/rome-execution-" + UUID().uuidString
        guard mkdir(path, 0o700) == 0 else { throw Failure("socket_unavailable") }
        do {
            let listener = try Listener(state: StateDirectory(path), backlog: 1)
            do {
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.createsNewApplicationInstance = true
                configuration.activates = false
                configuration.addsToRecentItems = false
                configuration.promptsUserIfNeeded = false
                configuration.arguments = ["--execute-approved", path, String(getpid())]
                let launched = DispatchSemaphore(value: 0)
                let child = OSAllocatedUnfairLock<pid_t?>(initialState: nil)
                try gate.check()
                NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { app, _ in
                    child.withLock { $0 = app?.processIdentifier }
                    launched.signal()
                }
                guard launched.wait(timeout: .now() + .seconds(5)) == .success, let pid = child.withLock({ $0 }) else {
                    throw Failure("startup_timeout")
                }
                let (fd, peer) = try listener.accept(from: ProcessIdentity.read(pid)) { try gate.check() }
                let channel = try Connection(fd: fd, listener: listener, peer: peer)
                try peer.requireSameHelper()
                try gate.check()
                try channel.sendNow(greeting)
                var timeout = timeval(tv_sec: 3, tv_usec: 0)
                guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                      try readBytes(fd, count: 1) == Data([1]) else { throw Failure("screen_recording_permission_required") }
                timeout.tv_sec = 0
                guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0
                else { throw Failure("socket_unavailable") }
                return ExecutionHandoff(channel: channel, listener: listener)
            } catch {
                listener.removeSocket()
                throw error
            }
        } catch {
            rmdir(path)
            throw error
        }
    }

    func stop() { shutdown(channel.fd, SHUT_RDWR) }

    func waitForExit() {
        guard childIdentity.pid != getpid() else { return }
        if !exitSignal.wait(timeout: .now() + .seconds(2)),
           (try? childIdentity.verify()) != nil {
            kill(childIdentity.pid, SIGKILL)
            _ = exitSignal.wait(timeout: .now() + .seconds(1))
        }
    }

    // The helper's window worker owns both directions of this stream. The child applies the blocked origins
    // that leases named in this helper, which travel with each request.
    func execute(_ body: Data, origins: Set<BlockedOrigin>, gate: LeaseGate) throws -> WindowOutcome {
        try gate.check()
        guard var message = try JSONSerialization.jsonObject(with: body) as? [String: Any] else {
            throw Failure("invalid_request")
        }
        message["blockedOrigins"] = origins.map { "https://\($0.host):\($0.port)" }.sorted()
        let forwarded = try JSONSerialization.data(withJSONObject: message)
        guard forwarded.count <= Wire.metadataLimit else { throw Failure("frame_limit") }
        var length = UInt32(forwarded.count).bigEndian
        do { try channel.checkLive() } catch { throw Failure("connection_closed") }
        try sendBytes(channel.fd, withUnsafeBytes(of: &length) { Data($0) } + Data(count: 4) + forwarded)
        guard let status = Status(rawValue: try readBytes(channel.fd, count: 1)[0]) else { throw Failure("invalid_frame") }
        _ = try readBytes(channel.fd, count: 4)
        let header = try readBytes(channel.fd, count: 8)
        let (metadata, binary) = try Wire.lengths(header, request: false)
        let payload = try readBytes(channel.fd, count: metadata + binary)
        if status == .permissionMissing {
            struct Reply: Decodable { let error: [String: String] }
            guard let code = try JSONDecoder().decode(Reply.self, from: payload).error["code"] else {
                throw Failure("invalid_frame")
            }
            throw Failure(code)
        }
        return WindowOutcome(frame: header + payload, succeeded: status == .succeeded)
    }

    static func watchParent(_ channel: Connection, until finished: DispatchGroup) -> DispatchSourceTimer {
        let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
        watchdog.setEventHandler {
            do { try channel.checkLive() } catch {
                channel.end()
                // The window worker releases a pressed drag button while the server unwinds.
                if finished.wait(timeout: .now() + .seconds(2)) == .timedOut { exit(0) }
            }
        }
        watchdog.schedule(deadline: .now(), repeating: .milliseconds(100))
        watchdog.resume()
        return watchdog
    }

    static func acceptGreeting(on channel: Connection, check: () throws -> Void) throws {
        let fd = channel.fd
        var timeout = timeval(tv_sec: 8, tv_usec: 0)
        guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
              try readBytes(fd, count: greeting.count) == greeting else { throw Failure("peer_rejected") }
        try check()
        try channel.sendNow(Data([1]))
        timeout.tv_sec = 0
        guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0
        else { throw Failure("socket_unavailable") }
    }

    static func checkAccess(_ access: DesktopAccess, trusted: Bool = PermissionChecks.accessibilityGranted(),
                            recording: Bool = CGPreflightScreenCaptureAccess(),
                            console: @autoclosure () -> Bool = DesktopAccess.consoleAvailable(Windows.onScreen())) throws {
        try DesktopAccess.require(trusted: trusted, console: console())
        try access.recording(granted: recording, required: true)
    }

    // Runs in the fresh instance. It serves only the helper that started it, and exits when that helper goes.
    static func serve(path: String, parent: pid_t, gate: LeaseGate) throws {
        let state = try StateDirectory(path)
        guard let socket = state.socketIdentity() else { throw Failure("socket_unavailable") }
        let host = try ProcessIdentity.read(parent)
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("socket_unavailable") }
        let peer: Peer
        do {
            guard try socketAddress(path + "/helper.sock", { connect(fd, $0, $1) }) == 0 else { throw Failure("connection_closed") }
            peer = try Peer.read(fd, signed: true)
            guard peer.identity == host else { throw Failure("peer_rejected") }
            try peer.requireSameHelper()
        } catch { close(fd); throw error }
        let channel = try Connection(fd: fd, peer: peer, intact: { state.socketIdentity() == socket })
        gate.whenEnded { [weak channel] in channel?.end() }
        let access = DesktopAccess()
        let worker = DispatchQueue(label: "rome.computer-use.approved-window")
        let check = {
            try gate.check()
            try channel.verify()
            try checkAccess(access)
        }
        let finished = DispatchGroup()
        finished.enter()
        let watchdog = watchParent(channel, until: finished)
        defer { watchdog.cancel(); finished.leave() }
        try acceptGreeting(on: channel, check: check)
        let accessWatchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
        accessWatchdog.setEventHandler {
            do {
                guard PermissionChecks.system.missing().isEmpty else { throw Failure("permission_lost") }
                try check()
            } catch { channel.end() }
        }
        accessWatchdog.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
        accessWatchdog.resume()
        defer { accessWatchdog.cancel() }
        let origins = OSAllocatedUnfairLock<Set<BlockedOrigin>>(initialState: [])
        let windows = Windows(worker: worker, access: access, live: {
            try gate.check()
            try channel.verify()
        }, blocked: Windows.blockCheck(origins: { origins.withLock { $0 } }), onRevocation: { _ in })
        defer { worker.sync { windows.stopAll() } }
        while true {
            let body = try channel.nextBody()
            let request = try Request.parse(body)
            let named = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["blockedOrigins"] as? [String] ?? []
            origins.withLock { $0 = Set(named.compactMap(BlockedOrigin.init)) }
            try worker.sync {
                try channel.verify()
                let frame: Data
                var status = Status.succeeded
                do {
                    try checkAccess(access)
                    frame = try windows.response(to: request)
                } catch let failure as Failure where failure.code == "console_unavailable" {
                    throw failure
                } catch {
                    let failure = error as? Failure
                    status = failure?.missingPermission != nil ? .permissionMissing : .failed
                    frame = try Wire.failure(request, failure ?? Failure("internal_error"))
                }
                // The helper handles permission errors itself and forwards other frames unchanged.
                var count = UInt32(windows.bindingCount).bigEndian
                try channel.sendNow(Data([status.rawValue]) + withUnsafeBytes(of: &count) { Data($0) } + frame)
            }
        }
    }
}

@MainActor
private final class ExecutionAppDelegate: NSObject, NSApplicationDelegate {
    private let onQuit: @Sendable () -> Void

    init(onQuit: @escaping @Sendable () -> Void) { self.onQuit = onQuit }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        TerminationPolicy.reply(for: NSAppleEventManager.shared().currentAppleEvent, onQuit: onQuit)
    }
}

@MainActor
func runApprovedExecution(path: String, parent: pid_t) throws -> Never {
    let app = NSApplication.shared
    try requireAccessoryPolicy(current: app.activationPolicy, set: app.setActivationPolicy)
    let gate = LeaseGate()
    let signals = terminationSignals { gate.end("released") }
    let delegate = ExecutionAppDelegate { gate.end("released") }
    app.delegate = delegate
    DispatchQueue.global(qos: .userInitiated).async {
        let code: Int32
        do { try ExecutionHandoff.serve(path: path, parent: parent, gate: gate); code = 0 }
        catch let failure as Failure where failure.code == "connection_closed" || failure.code == "lease_ended" { code = 0 }
        catch { code = 1 }
        signals.forEach { $0.cancel() }
        // The window worker enqueues overlay teardown before the executor returns.
        DispatchQueue.main.async { exit(code) }
    }
    withExtendedLifetime(delegate) { app.run() }
    exit(0)
}
