import AppKit
import ApplicationServices
import Foundation

struct PermissionGrants: Decodable, Sendable {
    let accessibility: Bool
    let screenRecording: Bool
}

struct PermissionChecks: Sendable {
    let missing: @Sendable () -> [String]
    let freshGrants: @Sendable () -> PermissionGrants?
    let openGuide: @Sendable (HelperLocale) -> Bool

    static func accessibilityGranted(trusted: @autoclosure () -> Bool = AXIsProcessTrusted(),
                                     canPost: @autoclosure () -> Bool = CGPreflightPostEventAccess()) -> Bool {
        trusted() && canPost()
    }

    static let system = Self(missing: {
        var missing: [String] = []
        if !accessibilityGranted() { missing.append("accessibility") }
        if !CGPreflightScreenCaptureAccess() { missing.append("screen_recording") }
        return missing
    }, freshGrants: { ScreenRecordingProbe.read() }, openGuide: { locale in
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let output = directory.appendingPathComponent("ready")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
            defer { try? FileManager.default.removeItem(at: directory) }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = ["-n", "--stdout", output.path, "--stderr", "/dev/null", "-a", Bundle.main.bundlePath,
                                 "--args", "--setup-permissions", "all", "--locale", locale.rawValue]
            try process.run()
            let deadline = DispatchTime.now() + .seconds(3)
            repeat {
                if (try? Data(contentsOf: output)) == Data("ready\n".utf8) { return true }
                if !process.isRunning && process.terminationStatus != 0 { break }
                usleep(25_000)
            } while DispatchTime.now() < deadline
            if process.isRunning { process.terminate() }
        } catch {}
        return false
    })

    static let headless = Self(missing: { [] }, freshGrants: { nil }, openGuide: { _ in false })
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

final class SessionPermissions: @unchecked Sendable {
    struct Execution: Sendable {
        let child: ExecutionHandoff?
        fileprivate let generation: UInt64
        fileprivate let permissions: SessionPermissions

        /// A caller can leave while queued. Only failures from the private socket affect shared permissions.
        func forward(_ body: Data, caller: (() throws -> Void)?) throws -> (Data, Int)? {
            guard let child else { return nil }
            try caller?()
            try whileCurrent {}
            do { return try child.execute(body) }
            catch let failure as Failure { throw permissions.windowFailure(failure, from: self) }
        }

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
    private let locale: HelperLocale
    private let mayOpenGuide: Bool
    private let live: @Sendable () throws -> Void
    private let handoff: @Sendable () throws -> ExecutionHandoff
    private let clearBindings: @Sendable () -> Void
    private let end: @Sendable (String) -> Void
    // The queue orders revisions, the waiting reply, and guide launches. Stop must be
    // able to revoke the execution socket even while a fresh probe blocks this queue.
    private let queue = DispatchQueue(label: "rome.computer-use.permissions")
    private let socketLock = NSLock()
    private var child: ExecutionHandoff?
    private var closed = false
    // The queue writes missing under socketLock so a window worker can check its generation without entering the queue.
    private var executionGeneration: UInt64 = 0
    private var missing: [String] = []
    private var revoked = false
    private var staleScreenGrant = false
    private var verifyFreshRecovery = false
    private var guideOpened = false
    private var revision = 1
    private var deadline: DispatchTime = .distantFuture
    private var timer: DispatchSourceTimer?
    private var started = false
    // One outstanding watch per connection, keyed by the connection's ID.
    private var waiters: [UInt64: ([String: Any]) throws -> Void] = [:]

    init(checks: PermissionChecks, locale: HelperLocale, mayOpenGuide: Bool, live: @escaping @Sendable () throws -> Void,
         handoff: @escaping @Sendable () throws -> ExecutionHandoff, clearBindings: @escaping @Sendable () -> Void = {},
         end: @escaping @Sendable (String) -> Void) {
        self.checks = checks
        self.locale = locale
        self.mayOpenGuide = mayOpenGuide
        self.live = live
        self.handoff = handoff
        self.clearBindings = clearBindings
        self.end = end
    }

    /// Checks the grants for the first host and returns the current snapshot to any later one.
    func start() throws -> [String: Any] {
        try queue.sync {
            try live()
            guard !started else { return result }
            started = true
            setMissing(checks.missing())
            if !missing.isEmpty {
                deadline = .now() + .seconds(300)
                guideOpened = mayOpenGuide && checks.openGuide(locale)
                try live()
            }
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
                return Execution(child: child, generation: executionGeneration, permissions: self)
            }
        }
    }

    private func setMissing(_ next: [String]) {
        socketLock.withLock {
            if missing.isEmpty && !next.isEmpty { executionGeneration &+= 1 }
            missing = next
        }
    }

    // A live child owns Screen Recording. The parent can retain a negative preflight until it exits.
    private func checkAuthorized(openGuide: Bool, reported: String? = nil, disconnected: Bool = false) throws {
        guard missing.isEmpty else { return }
        var next = checks.missing()
        if let reported, !next.contains(reported) {
            next.insert(reported, at: reported == "accessibility" ? 0 : next.count)
        }
        var staleLocalPositive = false
        let execution = socketLock.withLock { child }
        if let execution {
            let lostChild = disconnected || execution.hasExited
            // A fresh process can see a revocation before the parent's preflight does.
            let shouldProbe = reported == nil && (openGuide || (lostChild && !next.contains("accessibility")))
            let fresh = shouldProbe ? checks.freshGrants() : nil
            if fresh?.accessibility == false && !next.contains("accessibility") {
                next.insert("accessibility", at: 0)
                staleLocalPositive = true
            }
            let screenMissing = reported == "screen_recording" || ((lostChild || openGuide) && fresh?.screenRecording == false)
            if screenMissing {
                if !next.contains("screen_recording") {
                    next.append("screen_recording")
                    staleLocalPositive = true
                }
            } else {
                next.removeAll { $0 == "screen_recording" }
            }
            staleScreenGrant = !screenMissing
            if next.isEmpty && lostChild {
                end("connection_closed")
                throw Failure("connection_closed")
            }
        } else if openGuide && next.isEmpty, let fresh = checks.freshGrants() {
            if !fresh.accessibility { next.append("accessibility") }
            if !fresh.screenRecording { next.append("screen_recording") }
            staleLocalPositive = !next.isEmpty
        }
        guard !next.isEmpty else { return }
        verifyFreshRecovery = staleLocalPositive
        setMissing(next)
        revoked = true
        deadline = .now() + .seconds(300)
        execution?.stop()
        clearBindings()
        execution?.waitForExit()
        socketLock.withLock { child = nil }
        try live()
        guideOpened = openGuide && mayOpenGuide && checks.openGuide(locale)
        startMonitor()
        try changed()
    }

    func checkLocalAccess() throws -> Bool {
        try queue.sync {
            try checkAuthorized(openGuide: false)
            return missing.isEmpty && socketLock.withLock { child == nil }
        }
    }

    func windowFailure(_ failure: Failure, from execution: Execution?) -> Failure {
        let disconnected = execution?.child != nil && failure.code == "connection_closed"
        guard failure.missingPermission != nil || disconnected else { return failure }
        return queue.sync {
            do {
                try live()
                try execution?.whileCurrent {}
                if socketLock.withLock({ child === execution?.child }) {
                    try checkAuthorized(openGuide: false, reported: failure.missingPermission, disconnected: disconnected)
                }
                if disconnected, let grant = missing.first {
                    return Failure(grant + "_permission_required", completedSteps: failure.completedSteps)
                }
            } catch var error as Failure {
                if error.completedSteps == nil { error.completedSteps = failure.completedSteps }
                return error
            } catch { return Failure("internal_error", completedSteps: failure.completedSteps) }
            return failure
        }
    }

    private func openGuide() throws {
        try live()
        let opened = checks.openGuide(locale)
        if opened != guideOpened {
            guideOpened = opened
            try changed()
        }
    }

    func respond(_ request: Request, on connection: Connection, watcher: UInt64 = 0) throws {
        try queue.sync {
            try live()
            if request.method == "open_permission_guide" {
                if missing.isEmpty {
                    try checkAuthorized(openGuide: true)
                } else {
                    try recover()
                    if !missing.isEmpty, mayOpenGuide { try openGuide() }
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
        return ["status": "needs_system_permission", "revision": revision, "missing": missing, "guideOpened": guideOpened]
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
        if !local.contains("screen_recording") { staleScreenGrant = false }
        var confirmed: PermissionGrants?
        if verifyFreshRecovery {
            guard let fresh = checks.freshGrants() else { return missing }
            if !fresh.accessibility || !fresh.screenRecording {
                if !fresh.screenRecording { staleScreenGrant = false }
                var next = staleScreenGrant ? local.filter { $0 != "screen_recording" } : local
                if !fresh.accessibility && !next.contains("accessibility") { next.insert("accessibility", at: 0) }
                if !fresh.screenRecording && !next.contains("screen_recording") { next.append("screen_recording") }
                return next
            }
            verifyFreshRecovery = false
            confirmed = fresh
        }
        if local.contains("accessibility") { return staleScreenGrant ? ["accessibility"] : local }
        guard local.contains("screen_recording") else { return local }
        guard let fresh = confirmed ?? checks.freshGrants(), fresh.screenRecording else {
            staleScreenGrant = false
            return local
        }
        let current = checks.missing()
        guard current.contains("screen_recording") else { return current }
        guard fresh.accessibility, !current.contains("accessibility") else { return ["accessibility"] }
        try live()
        let execution = try handoff()
        do {
            try live()
            try socketLock.withLock {
                guard !closed else { throw Failure("cancelled") }
                child = execution
                staleScreenGrant = true
            }
        } catch {
            execution.stop()
            execution.waitForExit()
            throw error
        }
        return []
    }

    func stopExecution() {
        socketLock.withLock {
            closed = true
            child?.stop()
        }
    }

    func waitForExecutionExit() { socketLock.withLock { child }?.waitForExit() }

    func close() {
        let released = socketLock.withLock {
            closed = true
            let current = child
            child = nil
            return current
        }
        released?.stop()
        queue.sync {
            timer?.cancel()
            waiters.removeAll()
        }
    }
}
