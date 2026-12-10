import AppKit
import ApplicationServices
import Foundation

struct PermissionGrants: Decodable, Sendable {
    let accessibility: Bool
    let screenRecording: Bool
}

struct PermissionChecks: Sendable {
    let missing: @Sendable () -> [String]
    /// The grants a new process sees. A running process can keep a stale answer.
    let freshGrants: @Sendable () -> PermissionGrants?

    static func accessibilityGranted(trusted: @autoclosure () -> Bool = AXIsProcessTrusted(),
                                     canPost: @autoclosure () -> Bool = CGPreflightPostEventAccess()) -> Bool {
        trusted() && canPost()
    }

    static let system = Self(missing: {
        var missing: [String] = []
        if !accessibilityGranted() { missing.append("accessibility") }
        if !CGPreflightScreenCaptureAccess() { missing.append("screen_recording") }
        return missing
    }, freshGrants: { ScreenRecordingProbe.read() })

    static let headless = Self(missing: { [] }, freshGrants: { nil })
}

extension Failure {
    var missingPermission: String? {
        switch code {
        case "accessibility_permission_required": "accessibility"
        case "screen_recording_permission_required": "screen_recording"
        default: nil
        }
    }
}

/// Follows the Accessibility and Screen Recording grants of the Rome Mac app for one helper run.
///
/// The person grants them in the app, never from a window call. A grant that goes away releases
/// every binding. Screen Recording granted while this process runs stays invisible to it, so the
/// helper exits with `restart_required` and the app starts a new one.
final class SessionPermissions: @unchecked Sendable {
    struct Execution: Sendable {
        fileprivate let generation: UInt64
        fileprivate let permissions: SessionPermissions

        // The capture lock may already be held. Only the final OS dispatch belongs under socketLock.
        // Admission can stop while a drag still needs its release in this permission generation.
        func whileCurrent<T>(_ dispatch: () throws -> T) throws -> T {
            try permissions.socketLock.withLock {
                if let grant = permissions.missing.first { throw Failure(grant + "_permission_required") }
                guard generation == permissions.executionGeneration else { throw Failure("binding_unavailable") }
                return try dispatch()
            }
        }
    }

    private let checks: PermissionChecks
    private let live: @Sendable () throws -> Void
    private let clearBindings: @Sendable () -> Void
    private let end: @Sendable (String) -> Void
    // The queue orders revisions, the waiting reply, and fresh probes.
    private let queue = DispatchQueue(label: "rome.computer-use.permissions")
    private let socketLock = NSLock()
    private var closed = false
    // The queue writes missing under socketLock so a window worker can check its generation without entering the queue.
    private var executionGeneration: UInt64 = 0
    private var missing: [String] = []
    private var revoked = false
    private var verifyFreshRecovery = false
    private var revision = 1
    private var deadline: DispatchTime = .distantFuture
    private var timer: DispatchSourceTimer?
    private var started = false
    // One outstanding watch per connection, keyed by the connection's ID.
    private var waiters: [UInt64: ([String: Any]) throws -> Void] = [:]

    init(checks: PermissionChecks, live: @escaping @Sendable () throws -> Void,
         clearBindings: @escaping @Sendable () -> Void = {}, end: @escaping @Sendable (String) -> Void) {
        self.checks = checks
        self.live = live
        self.clearBindings = clearBindings
        self.end = end
    }

    /// Checks the grants when the host connects and returns the snapshot.
    func start() throws -> [String: Any] {
        try queue.sync {
            try live()
            guard !started else { return result }
            started = true
            setMissing(checks.missing())
            if !missing.isEmpty { deadline = .now() + .seconds(300) }
            return result
        }
    }

    func monitor() {
        queue.async { self.startMonitor() }
    }

    private func startMonitor() {
        guard timer == nil, !missing.isEmpty else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.setEventHandler { [weak self] in self?.refresh() }
        timer.schedule(deadline: .now() + .seconds(1), repeating: .seconds(2))
        self.timer = timer
        timer.resume()
    }

    func execution(for method: String = "") throws -> Execution {
        try queue.sync {
            if method == "act", revoked, let grant = missing.first { throw Failure(grant + "_permission_required") }
            guard missing.isEmpty else { throw Failure("needs_system_permission") }
            return try socketLock.withLock {
                guard !closed else { throw Failure("cancelled") }
                return Execution(generation: executionGeneration, permissions: self)
            }
        }
    }

    private func setMissing(_ next: [String]) {
        socketLock.withLock {
            if missing.isEmpty && !next.isEmpty { executionGeneration &+= 1 }
            missing = next
        }
    }

    /// Notices a grant that went away. `fresh` also asks a new process, which sees a revocation that
    /// this process can still miss.
    private func checkAuthorized(fresh: Bool, reported: String? = nil) throws {
        guard missing.isEmpty else { return }
        var next = checks.missing()
        if let reported, !next.contains(reported) {
            next.insert(reported, at: reported == "accessibility" ? 0 : next.count)
        }
        var staleLocalPositive = false
        if fresh && next.isEmpty, let grants = checks.freshGrants() {
            if !grants.accessibility { next.append("accessibility") }
            if !grants.screenRecording { next.append("screen_recording") }
            staleLocalPositive = !next.isEmpty
        }
        guard !next.isEmpty else { return }
        verifyFreshRecovery = staleLocalPositive
        setMissing(next)
        revoked = true
        deadline = .now() + .seconds(300)
        clearBindings()
        try live()
        startMonitor()
        try changed()
    }

    func checkLocalAccess() throws -> Bool {
        try queue.sync {
            try checkAuthorized(fresh: false)
            return missing.isEmpty
        }
    }

    func windowFailure(_ failure: Failure, from execution: Execution?) -> Failure {
        guard failure.missingPermission != nil else { return failure }
        return queue.sync {
            do {
                try live()
                try execution?.whileCurrent {}
                try checkAuthorized(fresh: false, reported: failure.missingPermission)
            } catch var error as Failure {
                if error.completedSteps == nil { error.completedSteps = failure.completedSteps }
                return error
            } catch { return Failure("internal_error", completedSteps: failure.completedSteps) }
            return failure
        }
    }

    func respond(_ request: Request, on connection: Connection, watcher: UInt64 = 0) throws {
        try queue.sync {
            try live()
            if request.method == "recheck_access" {
                if missing.isEmpty { try checkAuthorized(fresh: true) }
                else {
                    do { try recover() }
                    catch let failure as Failure where failure.code == "restart_required" || failure.code == "permissions_expired" {
                        timer?.cancel()
                        end(failure.code)
                        throw failure
                    }
                }
            } else if let after = request.params?.afterRevision {
                guard after > 0, after <= revision else { throw Failure("invalid_request") }
                if after == revision {
                    // A host can renew a long poll after its local timeout. Finish the old request on its own id.
                    try waiters[watcher]?(result)
                    waiters[watcher] = { try connection.send(Wire.reply(request.id, result: $0)) }
                    return
                }
            }
            try connection.send(Wire.reply(request.id, result: result))
        }
    }

    private var result: [String: Any] {
        if missing.isEmpty { return ["status": "authorized", "revision": revision] }
        return ["status": "needs_system_permission", "revision": revision, "missing": missing]
    }

    private func changed() throws {
        revision += 1
        let current = waiters
        waiters.removeAll()
        // A watcher's own connection may have closed. Every other watcher still hears the change.
        for waiter in current.values { try? waiter(result) }
        try live()
    }

    func dropWatch(_ watcher: UInt64) {
        queue.async { self.waiters[watcher] = nil }
    }

    private func refresh() {
        do {
            try live()
            try recover()
        } catch {
            timer?.cancel()
            end((error as? Failure)?.code ?? "cancelled")
        }
    }

    private func recover() throws {
        guard !missing.isEmpty else { return }
        guard DispatchTime.now() < deadline else { throw Failure("permissions_expired") }
        let next = try checkGrants()
        guard DispatchTime.now() < deadline else { throw Failure("permissions_expired") }
        guard next != missing else { return }
        setMissing(next)
        if next.isEmpty {
            timer?.cancel()
            timer = nil
        }
        try changed()
    }

    private func checkGrants() throws -> [String] {
        let local = checks.missing()
        var confirmed: PermissionGrants?
        if verifyFreshRecovery {
            guard let fresh = checks.freshGrants() else { return missing }
            if !fresh.accessibility || !fresh.screenRecording {
                var next = local
                if !fresh.accessibility && !next.contains("accessibility") { next.insert("accessibility", at: 0) }
                if !fresh.screenRecording && !next.contains("screen_recording") { next.append("screen_recording") }
                return next
            }
            verifyFreshRecovery = false
            confirmed = fresh
        }
        guard local.contains("screen_recording") else { return local }
        if local.contains("accessibility") { return local }
        // Only a new process sees Screen Recording granted after this one started.
        guard let fresh = confirmed ?? checks.freshGrants(), fresh.screenRecording, fresh.accessibility else { return local }
        throw Failure("restart_required")
    }

    func stop() {
        socketLock.withLock { closed = true }
    }

    func close() {
        socketLock.withLock { closed = true }
        queue.sync {
            timer?.cancel()
            waiters.removeAll()
        }
    }
}
