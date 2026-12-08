import Foundation
import Security

enum StopMark {
    // 16 random bytes, base64url without padding. A mark is never reused.
    static func generate() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            fatalError("random_unavailable")
        }
        return Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

struct HelperVersion: Sendable {
    let version: String
    let build: Int

    static var current: Self {
        let info = Bundle.main.infoDictionary ?? [:]
        return Self(version: info["CFBundleShortVersionString"] as? String ?? "0",
                    build: (info["CFBundleVersion"] as? String).flatMap(Int.init) ?? 0)
    }
}

struct PermissionSnapshot: Equatable, Sendable {
    var missing: [String]
    // The helper's own Screen Recording preflight can stay negative after a grant. A fresh process then acts for it.
    var needsChild = false

    var result: [String: Any] {
        ["accessibility": !missing.contains("accessibility"), "screenRecording": !missing.contains("screen_recording")]
    }
}

protocol PermissionSource: Sendable {
    func snapshot(maxAge: TimeInterval) -> PermissionSnapshot
    func openGuide(_ locale: HelperLocale) -> Bool
}

// The framed answer to a window operation. A failure the operation answered itself is framed too, and only
// a success counts as activity.
struct WindowOutcome {
    let frame: Data
    let succeeded: Bool
}

// Window work for one lease. The broker calls end once, from any thread, when the lease ends.
protocol LeaseExecutor: AnyObject, Sendable {
    func perform(_ request: Request, body: Data) throws -> WindowOutcome
    func end()
}

// Every window operation of a lease checks its gate, so no action runs once the lease has ended or once the
// holder's connection has closed.
final class LeaseGate: @unchecked Sendable {
    private let lock = NSLock()
    private let connected: @Sendable () -> Bool
    private var reason: String?
    private var handlers: [@Sendable () -> Void] = []
    private var lost: (@Sendable () -> Void)?

    init(connected: @escaping @Sendable () -> Bool = { true }) {
        self.connected = connected
    }

    var endReason: String? { lock.withLock { reason } }

    // A closed connection ends the lease before the reader thread notices, so queued work sends no input.
    func check() throws {
        if let reason = endReason { throw Failure.leaseEnded(reason) }
        guard connected() else {
            lock.withLock { lost }?()
            end("disconnected")
            throw Failure.leaseEnded(endReason ?? "disconnected")
        }
    }

    // Runs when a check finds the holder's connection closed, before the gate ends.
    func whenDisconnected(_ handler: @escaping @Sendable () -> Void) {
        lock.withLock { lost = handler }
    }

    // Runs the handler once the lease ends, at once if it already has.
    func whenEnded(_ handler: @escaping @Sendable () -> Void) {
        let ended = lock.withLock {
            if reason == nil { handlers.append(handler) }
            return reason != nil
        }
        if ended { handler() }
    }

    func end(_ reason: String) {
        let run = lock.withLock { () -> [@Sendable () -> Void] in
            guard self.reason == nil else { return [] }
            self.reason = reason
            defer { handlers = [] }
            return handlers
        }
        run.forEach { $0() }
    }
}

struct Holder: Hashable, Sendable {
    let connection: UInt64
    let chat: String
}

struct LeaseTicket: @unchecked Sendable {
    let holder: Holder
    let gate: LeaseGate
    let executor: any LeaseExecutor
}

struct BrokerStatus: Equatable, Sendable {
    var leaseActive = false
    var allowAnyCaller = false
}

final class AccessBroker: @unchecked Sendable {
    struct Limits {
        var idle: TimeInterval = 30 * 60
        var cap: TimeInterval = 4 * 60 * 60
        var askInterval: TimeInterval = 10 * 60
    }

    struct Environment {
        let store: SettingsStore
        let authenticate: OwnerAuthentication
        let permissions: any PermissionSource
        let makeExecutor: (LeaseGate) -> any LeaseExecutor
        // Answers whether a call's target belongs to a blocked app before a lease starts for it.
        let blockedTarget: (Request, Set<BlockedOrigin>) -> Bool
        var clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
        var newMark: () -> String = StopMark.generate
        var version = HelperVersion.current
        var limits = Limits()
        var preferredLanguages: [String] = Locale.preferredLanguages
    }

    private struct Caller {
        let romeApp: Bool
        let executable: String
        let send: @Sendable (Data) -> Void
        let live: @Sendable () -> Bool
        var locale: HelperLocale
        var asked = false
    }

    private struct Lease {
        let holder: Holder
        let gate: LeaseGate
        let executor: any LeaseExecutor
        var capStart: TimeInterval
        var lastActivity: TimeInterval
    }

    private struct Attempt: Equatable {
        let holder: Holder
        let message: String
    }

    private let environment: Environment
    private let condition = NSCondition()
    private var settings: HelperSettings
    private var callers: [UInt64: Caller] = [:]
    private var nextConnection: UInt64 = 1
    private var lease: Lease?
    private var notices: [Holder: String] = [:]
    private var caps: [String: (message: String, start: TimeInterval)] = [:]
    private var issuedMarks: Set<String> = []
    private var currentMark: String
    private var origins: Set<BlockedOrigin> = []
    private var asking = false
    // A revoke bumps it, so an answer to a question asked before the revoke changes nothing.
    private var askGeneration: UInt64 = 0
    private var lastAsk: TimeInterval?
    private var guideAttempt: (attempt: Attempt, opened: Bool)?
    var onStatus: (@Sendable (BrokerStatus) -> Void)?

    init(_ environment: Environment) {
        self.environment = environment
        settings = environment.store.read()
        currentMark = environment.newMark()
        issuedMarks = [currentMark]
    }

    private func locked<T>(_ body: () throws -> T) rethrows -> T {
        condition.lock()
        defer { condition.unlock() }
        return try body()
    }

    var status: BrokerStatus {
        locked { BrokerStatus(leaseActive: lease != nil, allowAnyCaller: settings.allowAnyCaller) }
    }

    var blockedOrigins: Set<BlockedOrigin> { locked { origins } }

    var stopMark: String { locked { currentMark } }

    private func statusChanged() {
        let status = BrokerStatus(leaseActive: lease != nil, allowAnyCaller: settings.allowAnyCaller)
        onStatus?(status)
    }

    // MARK: Connections

    func connect(romeApp: Bool, executable: String, live: @escaping @Sendable () -> Bool = { true },
                 send: @escaping @Sendable (Data) -> Void) -> UInt64 {
        locked {
            let id = nextConnection
            nextConnection += 1
            callers[id] = Caller(romeApp: romeApp, executable: executable, send: send, live: live,
                                 locale: resolveLocale(requested: nil, preferred: environment.preferredLanguages))
            return id
        }
    }

    func disconnect(_ id: UInt64) {
        locked {
            callers.removeValue(forKey: id)
            notices = notices.filter { $0.key.connection != id }
            if lease?.holder.connection == id { endLease("disconnected") }
        }
    }

    private func admitted(_ caller: Caller) -> Bool { caller.romeApp || settings.allowAnyCaller }

    func isAdmitted(_ id: UInt64) -> Bool { locked { callers[id].map(admitted) ?? false } }

    private func admittedCaller(_ id: UInt64) throws -> Caller {
        guard let caller = callers[id], admitted(caller) else { throw Failure("not_admitted") }
        return caller
    }

    // MARK: Settings

    // Turning something off takes effect in memory even when the keychain write fails.
    private func store(_ next: HelperSettings) throws {
        let safer = !next.allowAnyCaller || settings.allowAnyCaller
        do {
            try environment.store.write(next)
            settings = next
        } catch {
            // A change that only turns something off must last past a restart, so drop the item when it cannot be saved.
            if safer {
                settings = next
                if !next.allowAnyCaller && environment.store.remove() { return }
            }
            throw Failure("key_store_unavailable")
        }
    }

    private func reason(for caller: Caller) -> String {
        String(format: caller.locale[.allowAnyCallerReason], auditDisplayValue(caller.executable))
    }

    // Applies the person's answer. Only a confirmation turns Allow any caller on.
    private func apply(_ answer: OwnerAnswer) throws {
        var next = settings
        switch answer {
        case .confirmed:
            next.allowAnyCaller = true
            next.declined = false
        case .declined:
            next.declined = true
        case .unanswered:
            return
        }
        let promoting = next.allowAnyCaller && !settings.allowAnyCaller
        try store(next)
        // A demoted connection stays open and missed every mark since. Readmitting it sends the current one;
        // a caller that already holds it ignores it.
        if promoting, let event = try? Wire.event("stop_mark", ["mark": currentMark]) {
            for caller in callers.values where admitted(caller) && !caller.romeApp { caller.send(event) }
        }
    }

    private func ask(_ caller: Caller) -> OwnerAnswer {
        let generation = askGeneration
        condition.unlock()
        let answer = environment.authenticate(reason(for: caller))
        condition.lock()
        asking = false
        condition.broadcast()
        return generation == askGeneration ? answer : .unanswered
    }

    private func demote() {
        if let lease, let caller = callers[lease.holder.connection], !admitted(caller) { endLease("not_admitted") }
    }

    // MARK: Methods

    func hello(_ id: UInt64, _ params: Request.Parameters?) throws -> [String: Any] {
        guard let params, let version = params.protocolVersion, let caller = params.caller,
              ["rome_app", "cli", "other"].contains(caller.kind), (1...64).contains(caller.version.utf8.count),
              params.locale.map({ $0.utf8.count <= 64 }) ?? true else { throw Failure("invalid_request") }
        guard version == helperProtocol else { throw Request.upgradeRequired(peer: version) }
        return try locked {
            guard var caller = callers[id] else { throw Failure("not_admitted") }
            caller.locale = resolveLocale(requested: params.locale, preferred: environment.preferredLanguages)
            callers[id] = caller
            if !admitted(caller) {
                // A connection asks at most once, only when its hello allows it, never after a decline, never while
                // another question is open, and at most once per ask interval across the whole helper.
                let now = environment.clock()
                guard params.ask ?? true, !settings.declined, !asking, !caller.asked,
                      lastAsk.map({ now - $0 >= environment.limits.askInterval }) ?? true else { throw Failure("not_admitted") }
                caller.asked = true
                callers[id] = caller
                asking = true
                lastAsk = now
                try apply(ask(caller))
                statusChanged()
                guard let current = callers[id], admitted(current) else { throw Failure("not_admitted") }
                caller = current
            }
            return ["protocol": helperProtocol, "helperVersion": environment.version.version,
                    "helperBuild": environment.version.build, "admitted": true,
                    "via": caller.romeApp ? "rome_app" : "any_caller", "stopMark": currentMark]
        }
    }

    func state(_ id: UInt64) throws -> [String: Any] {
        _ = try locked { try admittedCaller(id) }
        let permissions = environment.permissions.snapshot(maxAge: 3)
        return locked {
            ["allowAnyCaller": settings.allowAnyCaller, "permissions": permissions.result,
             "lease": lease == nil ? "idle" : "active", "stopMark": currentMark]
        }
    }

    func allowAnyCaller(_ id: UInt64, on: Bool) throws -> [String: Any] {
        guard on else {
            let isAdmitted: Bool = try locked {
                var next = settings
                next.allowAnyCaller = false
                // Revoking also stops the helper from asking again on the next connection.
                next.declined = true
                askGeneration += 1
                defer { demote(); statusChanged() }
                try store(next)
                return callers[id].map(admitted) ?? false
            }
            return isAdmitted ? try state(id) : ["allowAnyCaller": false]
        }
        let isAdmitted: Bool = try locked {
            guard let caller = callers[id] else { throw Failure("not_admitted") }
            if settings.allowAnyCaller { return true }
            // Only callers that are not admitted are limited. The Rome app's settings page asks whenever the person asks.
            if !caller.romeApp {
                let now = environment.clock()
                if let lastAsk, now - lastAsk < environment.limits.askInterval {
                    let remaining = environment.limits.askInterval - (now - lastAsk)
                    throw Failure("rate_limited", details: ["retryAfterMs": .int(Int((remaining * 1000).rounded(.up)))])
                }
                lastAsk = now
            }
            // One question at a time. Its answer can already settle this request.
            while asking { condition.wait() }
            if settings.allowAnyCaller { return true }
            asking = true
            try apply(ask(caller))
            statusChanged()
            return callers[id].map(admitted) ?? false
        }
        guard isAdmitted else { throw Failure("not_admitted") }
        return try state(id)
    }

    func openGuide(_ id: UInt64) throws -> [String: Any] {
        let caller = try locked { try admittedCaller(id) }
        let missing = environment.permissions.snapshot(maxAge: 0).missing
        let opened = !missing.isEmpty && environment.permissions.openGuide(caller.locale)
        return ["opened": opened, "missing": missing]
    }

    // A release carrying a mark from before a Stop or a restart changes nothing, so a late release cannot end a
    // lease the same chat took again after the person's next message.
    func release(_ id: UInt64, _ claim: LeaseClaim) throws -> [String: Any] {
        try locked {
            _ = try admittedCaller(id)
            expire()
            if let failure = markFailure(claim.mark) { throw failure }
            guard lease?.holder == Holder(connection: id, chat: claim.chat) else { return ["released": false] }
            endLease("released")
            return ["released": true]
        }
    }

    // MARK: Leases

    private func markFailure(_ mark: String) -> Failure? {
        if mark == currentMark { return nil }
        return Failure(issuedMarks.contains(mark) ? "stopped" : "restarted")
    }

    // The refusals that come before any permission or window state, in the order of the refusal constraint.
    // A stale mark comes before the notice of an ended lease, which it replaces: after stopped or restarted the
    // agent needs the person's next message anyway.
    private func earlyGates(_ id: UInt64, _ claim: LeaseClaim) throws -> Caller {
        let caller = try admittedCaller(id)
        expire()
        let holder = Holder(connection: id, chat: claim.chat)
        if let failure = markFailure(claim.mark) {
            notices.removeValue(forKey: holder)
            throw failure
        }
        if let reason = notices.removeValue(forKey: holder) { throw Failure.leaseEnded(reason) }
        return caller
    }

    private func capped(_ claim: LeaseClaim, now: TimeInterval) -> Bool {
        guard let record = caps[claim.chat], record.message == claim.message else { return false }
        return now - record.start >= environment.limits.cap
    }

    private enum Decision {
        case lease(LeaseTicket)
        case needsPermission([String], guide: HelperLocale?, opened: Bool)
    }

    func beginWindowCall(_ id: UInt64, _ request: Request, _ claim: LeaseClaim) throws -> LeaseTicket {
        let origins: Set<BlockedOrigin> = try locked {
            _ = try earlyGates(id, claim)
            if let origin = claim.origin { self.origins.insert(origin) }
            return self.origins
        }
        let permissions = environment.permissions.snapshot(maxAge: 3)
        let blocked = permissions.missing.isEmpty && environment.blockedTarget(request, origins)
        let decision: Decision = try locked {
            let caller = try earlyGates(id, claim)
            let holder = Holder(connection: id, chat: claim.chat)
            let isHolder = lease?.holder == holder
            let now = environment.clock()
            if !permissions.missing.isEmpty {
                if isHolder {
                    endLease("permission_lost")
                    notices.removeValue(forKey: holder)
                    throw Failure.leaseEnded("permission_lost")
                }
                // The guide opens once per lease attempt, and only for a call that would otherwise start a lease.
                let attempt = Attempt(holder: holder, message: claim.message)
                if guideAttempt?.attempt == attempt { return .needsPermission(permissions.missing, guide: nil, opened: guideAttempt!.opened) }
                let wouldStart = lease == nil && !blocked && !capped(claim, now: now)
                guard wouldStart else { return .needsPermission(permissions.missing, guide: nil, opened: false) }
                guideAttempt = (attempt, false)
                return .needsPermission(permissions.missing, guide: caller.locale, opened: false)
            }
            if blocked { throw Failure("blocked_app") }
            if !isHolder {
                if capped(claim, now: now) { throw Failure("capped") }
                if lease != nil { throw Failure("busy") }
                if caps[claim.chat]?.message != claim.message { caps[claim.chat] = (claim.message, now) }
                let gate = LeaseGate(connected: caller.live)
                gate.whenDisconnected { [weak self, unowned gate] in self?.lost(gate) }
                lease = Lease(holder: holder, gate: gate, executor: environment.makeExecutor(gate),
                              capStart: caps[claim.chat]!.start, lastActivity: now)
                guideAttempt = nil
                statusChanged()
            } else if caps[claim.chat]?.message != claim.message {
                // A newer guardian message taken into the running turn restarts the cap for the lease it holds.
                caps[claim.chat] = (claim.message, now)
                lease!.capStart = now
            }
            return .lease(LeaseTicket(holder: holder, gate: lease!.gate, executor: lease!.executor))
        }
        switch decision {
        case .lease(let ticket):
            return ticket
        case .needsPermission(let missing, let guide, var opened):
            if let guide {
                opened = environment.permissions.openGuide(guide)
                let attempt = Attempt(holder: Holder(connection: id, chat: claim.chat), message: claim.message)
                locked { if guideAttempt?.attempt == attempt { guideAttempt?.opened = opened } }
            }
            throw Failure("needs_system_permission", details: ["missing": .strings(missing), "guideOpened": .bool(opened)])
        }
    }

    // Unbinding never starts a lease.
    func heldLease(_ id: UInt64, _ claim: LeaseClaim) throws -> LeaseTicket {
        try locked {
            _ = try earlyGates(id, claim)
            let holder = Holder(connection: id, chat: claim.chat)
            guard let lease, lease.holder == holder else { throw Failure("binding_not_found") }
            return LeaseTicket(holder: holder, gate: lease.gate, executor: lease.executor)
        }
    }

    // Maps the outcome of a window operation, recording activity and reporting an ended lease once.
    func finishWindowCall(_ ticket: LeaseTicket, method: String, succeeded: Bool = true, error: Error?) -> Failure? {
        locked {
            guard let error else {
                if succeeded, ["observe", "act"].contains(method), lease?.gate === ticket.gate {
                    lease?.lastActivity = environment.clock()
                }
                return nil
            }
            let failure = error as? Failure ?? Failure("internal_error")
            if failure.missingPermission != nil, lease?.gate === ticket.gate { endLease("permission_lost") }
            if let reason = ticket.gate.endReason {
                if notices[ticket.holder] == reason { notices.removeValue(forKey: ticket.holder) }
                return Failure.leaseEnded(reason)
            }
            return failure
        }
    }

    private func endLease(_ reason: String) {
        guard let current = lease else { return }
        lease = nil
        current.gate.end(reason)
        current.executor.end()
        // A released lease answers the release itself, and a disconnected holder has nobody to tell.
        if reason != "disconnected" && reason != "released" {
            notices[current.holder] = reason
            if let caller = callers[current.holder.connection],
               let event = try? Wire.event("lease_ended", ["chat": current.holder.chat, "reason": reason]) {
                caller.send(event)
            }
        }
        statusChanged()
    }

    private func expire() {
        guard let lease else { return }
        let now = environment.clock()
        if now - lease.lastActivity >= environment.limits.idle || now - lease.capStart >= environment.limits.cap {
            endLease("session_expired")
        }
    }

    // MARK: Events from the Mac

    func tick() {
        // The child of an execution handoff runs a whole act on its own, so its holder is checked here too.
        let gate = locked { () -> LeaseGate? in
            expire()
            return lease?.gate
        }
        try? gate?.check()
    }

    private func lost(_ gate: LeaseGate) {
        locked { if lease?.gate === gate { endLease("disconnected") } }
    }

    func checkPermissions() {
        guard let gate = locked({ lease?.gate }) else { return }
        guard !environment.permissions.snapshot(maxAge: 10).missing.isEmpty else { return }
        locked { if lease?.gate === gate { endLease("permission_lost") } }
    }

    func stop() {
        locked {
            let mark = environment.newMark()
            issuedMarks.insert(mark)
            currentMark = mark
            endLease("stopped")
            if let event = try? Wire.event("stop_mark", ["mark": mark]) {
                for caller in callers.values where admitted(caller) { caller.send(event) }
            }
        }
    }

    func sleep() { locked { endLease("sleep") } }

    func revokeAnyCaller() {
        locked {
            var next = settings
            next.allowAnyCaller = false
            next.declined = true
            askGeneration += 1
            try? store(next)
            demote()
            statusChanged()
        }
    }

    func shutdown() { locked { endLease("disconnected") } }
}
