import AppKit
import Darwin
import Foundation
import Security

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
        else { throw Failure("authentication_failed") }
        try identity.verify()
    }
}

extension Windows {
    func response(to request: Request) throws -> Data {
        try request.validateWindowFields()
        if let pages = request.blockedPages { protect(pages) }
        let args = request.params
        let result: [String: Any]
        var image: Wire.Image?
        switch request.method {
        case "windows": result = try list(application: args?.application, owner: request.owner)
        case "bind":
            guard let id = args?.window, id != 0 else { throw Failure("invalid_request") }
            result = try bind(id, owner: request.owner)
        case "unbind":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            result = try unbind(id)
        case "observe":
            guard let id = args?.binding else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            (result, image) = try observe(id, element: args?.element, screenshot: args?.screenshot ?? false)
        case "act":
            guard let args, let id = args.binding, let steps = args.steps else { throw Failure("invalid_request") }
            try requireOwner(request.owner, binding: id)
            (result, image) = try batch(id, steps: steps, observe: args.observe, budgetMs: request.budgetMs ?? 9_500)
        default: throw Failure("method_unavailable")
        }
        let frame = try Wire.reply(request.id, result: result, image: image)
        try whileCaptureRunning {}
        return frame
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

// Only the window worker requests a reply. The reader also receives capture notices
// while that worker is idle, so Stop Sharing reaches the host without another RPC.
private final class ExecutionReplies: @unchecked Sendable {
    private let condition = NSCondition()
    private var frame: (Data, Int)?
    private var terminalReason: String?

    func read(_ channel: Connection, interrupted: @escaping @Sendable () -> Void) {
        defer {
            condition.lock()
            terminalReason = "connection_closed"
            condition.broadcast()
            condition.unlock()
        }
        do {
            while true {
                let count = Wire.integer(try readBytes(channel.fd, count: 4))
                if count == Int(UInt32.max - 1) {
                    // The waiting act may lead to teardown. Write the host notice
                    // before waking it, and keep this distinct from a lost child.
                    interrupted()
                    continue
                }
                let header = try readBytes(channel.fd, count: 8)
                let (metadata, binary) = try Wire.lengths(header, request: false)
                let payload = try readBytes(channel.fd, count: metadata + binary)
                condition.lock()
                guard frame == nil else { condition.unlock(); return }
                frame = (header + payload, count)
                condition.signal()
                condition.unlock()
            }
        } catch {}
    }

    func next() throws -> (Data, Int) {
        condition.lock()
        defer { condition.unlock() }
        while frame == nil && terminalReason == nil { condition.wait() }
        if let terminalReason { throw Failure(terminalReason) }
        guard let result = frame else { throw Failure("connection_closed") }
        frame = nil
        return result
    }
}

final class ExecutionHandoff: Sendable {
    static let greeting = Data("Rome approved execution v1\n".utf8)
    private let replies = ExecutionReplies()
    private let channel: Connection
    private let listener: Listener
    private let childIdentity: ProcessIdentity
    private let exited: DispatchSourceProcess
    private let exitSignal = ExitSignal()
    var hasExited: Bool { exitSignal.hasExited }

    init(channel: Connection, listener: Listener, childIdentity: ProcessIdentity? = nil,
         onCaptureEnd: @escaping @Sendable () -> Void = {}, onExit: @escaping @Sendable () -> Void) {
        self.channel = channel
        self.listener = listener
        let identity = childIdentity ?? channel.peer.identity
        self.childIdentity = identity
        exited = DispatchSource.makeProcessSource(identifier: identity.pid, eventMask: .exit,
                                                  queue: .global(qos: .userInitiated))
        let exitSignal = self.exitSignal
        exited.setEventHandler {
            exitSignal.runOnce(onExit)
        }
        exited.resume()
        DispatchQueue.global(qos: .userInitiated).async { [replies] in replies.read(channel, interrupted: onCaptureEnd) }
    }

    deinit {
        exited.cancel()
        stop()
        listener.removeSocket()
        if listener.state.intact { rmdir(listener.state.path) }
    }

    // Each forwarded request carries the connected hosts' protected pages, so the child starts with none.
    static func start(admission: Admission, live: @escaping @Sendable () throws -> Void,
                      onCaptureEnd: @escaping @Sendable () -> Void) throws -> ExecutionHandoff {
        let path = "/private/tmp/rome-execution-" + UUID().uuidString
        guard mkdir(path, 0o700) == 0 else { throw Failure("socket_unavailable") }
        do {
            let listener = try Listener(state: StateDirectory(path))
            do {
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.createsNewApplicationInstance = true
                configuration.activates = false
                configuration.addsToRecentItems = false
                configuration.promptsUserIfNeeded = false
                configuration.arguments = ["--execute-approved", path, String(getpid())]
                let launched = DispatchSemaphore(value: 0)
                var childPID: pid_t?
                try admission.check()
                try live()
                NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { app, _ in
                    childPID = app?.processIdentifier
                    launched.signal()
                }
                guard launched.wait(timeout: .now() + .seconds(5)) == .success, let pid = childPID else {
                    throw Failure("startup_timeout")
                }
                let (fd, peer) = try listener.acceptHost(ProcessIdentity.read(pid), admission: admission, signed: true)
                let channel = try Connection(fd: fd, listener: listener, peer: peer, admission: admission)
                try peer.requireSameHelper()
                try admission.check()
                try live()
                try channel.sendNow(greeting)
                var timeout = timeval(tv_sec: 3, tv_usec: 0)
                guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                      try readBytes(fd, count: 1) == Data([1]) else { throw Failure("cancelled") }
                timeout.tv_sec = 0
                guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0
                else { throw Failure("socket_unavailable") }
                // Closing the proxy seals input immediately. Stop confirmation also waits for the child to exit.
                admission.setExecutionHelperRunning(true)
                return ExecutionHandoff(channel: channel, listener: listener, onCaptureEnd: onCaptureEnd) {
                    admission.setExecutionHelperRunning(false)
                }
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

    // The original helper's window worker owns both directions of this stream.
    func execute(_ body: Data) throws -> (Data, Int) {
        try channel.admission.check()
        var length = UInt32(body.count).bigEndian
        // Losing the private peer must leave the host admission available for permission recovery.
        do { try channel.checkLive() } catch { throw Failure("connection_closed") }
        try sendBytes(channel.fd, withUnsafeBytes(of: &length) { Data($0) } + Data(count: 4) + body)
        let (frame, count) = try replies.next()
        if count == Int(UInt32.max) {
            struct Reason: Decodable { let code: String; let completedSteps: Int? }
            struct Reply: Decodable { let error: Reason }
            let reason = try JSONDecoder().decode(Reply.self, from: frame.dropFirst(8)).error
            var error = Failure(reason.code)
            error.completedSteps = reason.completedSteps
            throw error
        }
        return (frame, count)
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
              try readBytes(fd, count: greeting.count) == greeting else { throw Failure("authentication_failed") }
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

    static func serve(path: String, parent: pid_t, admission: Admission = Admission(), blockedPages: BlockedPages = BlockedPages()) throws {
        let state = try StateDirectory(path)
        guard let socket = state.socketIdentity() else { throw Failure("socket_unavailable") }
        let host = try ProcessIdentity.read(parent)
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("socket_unavailable") }
        let peer: Peer
        do {
            guard try socketAddress(path + "/helper.sock", { connect(fd, $0, $1) }) == 0 else { throw Failure("connection_closed") }
            peer = try Peer.authenticate(fd, expecting: host, signed: true)
            try peer.requireSameHelper()
        } catch { close(fd); throw error }
        let channel = try Connection(fd: fd, peer: peer, admission: admission, intact: { state.socketIdentity() == socket })
        admission.whenStopped { [weak channel] in channel?.end() }
        let access = DesktopAccess()
        let worker = DispatchQueue(label: "rome.computer-use.approved-window")
        let check = {
            try admission.check()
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
            guard PermissionChecks.system.missing().isEmpty else { channel.end(); return }
            if admission.needsAccessCheck {
                do { try check() } catch { channel.end() }
            }
        }
        accessWatchdog.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
        accessWatchdog.resume()
        defer { accessWatchdog.cancel() }
        let windows = Windows(worker: worker, access: access, live: {
            try admission.check()
            try channel.verify()
        }, blockedPages: blockedPages, onRevocation: { _ in
            admission.updateBindings(false)
            var notice = (UInt32.max - 1).bigEndian
            try? channel.sendNow(withUnsafeBytes(of: &notice) { Data($0) })
        })
        defer { worker.sync { windows.stopAll() } }
        while true {
            let request = try channel.next()
            guard request.v == 1 else { throw Failure("unsupported_version") }
            try worker.sync {
                try channel.verify()
                try admission.begin()
                defer { admission.finish(hasBinding: windows.bindingCount != 0) }
                let frame: Data
                var permissionFailure = false
                do {
                    try checkAccess(access)
                    frame = try windows.response(to: request)
                } catch let failure as Failure where failure.code == "console_unavailable" {
                    throw failure
                } catch {
                    let failure = error as? Failure
                    permissionFailure = failure?.missingPermission != nil
                    frame = try Wire.failure(request, failure ?? Failure("internal_error"))
                }
                // The parent handles permission errors locally and forwards other frames unchanged.
                var count = (permissionFailure ? UInt32.max : UInt32(windows.bindingCount)).bigEndian
                let message = withUnsafeBytes(of: &count) { Data($0) } + frame
                do { try windows.whileCaptureRunning { try channel.send(message) } }
                catch let failure as Failure where failure.code == "capture_ended" {
                    // The notice ends sessions. The per-request failure completes this call on the reusable channel.
                    let rejected = try Wire.failure(request, failure)
                    try channel.send(Data(repeating: 0xff, count: 4) + rejected)
                }
            }
        }
    }
}

@MainActor
private final class ExecutionAppDelegate: NSObject, NSApplicationDelegate {
    private let onQuit: @Sendable (String) -> Void

    init(onQuit: @escaping @Sendable (String) -> Void) { self.onQuit = onQuit }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        TerminationPolicy.reply(for: NSAppleEventManager.shared().currentAppleEvent, onQuit: onQuit)
    }
}

@MainActor
func runApprovedExecution(path: String, parent: pid_t, blockedPages: BlockedPages) throws -> Never {
    let app = NSApplication.shared
    try requireAccessoryPolicy(current: app.activationPolicy, set: app.setActivationPolicy)
    let admission = Admission()
    let signals = stopSignals(for: admission)
    let delegate = ExecutionAppDelegate { admission.terminate($0) }
    app.delegate = delegate
    DispatchQueue.global(qos: .userInitiated).async {
        let code: Int32
        do { try ExecutionHandoff.serve(path: path, parent: parent, admission: admission, blockedPages: blockedPages); code = 0 }
        catch let failure as Failure where failure.code == "connection_closed" { code = 0 }
        catch { code = 1 }
        signals.forEach { $0.cancel() }
        // The window worker enqueues overlay teardown before the executor returns.
        DispatchQueue.main.async { exit(code) }
    }
    withExtendedLifetime(delegate) { app.run() }
    exit(0)
}
