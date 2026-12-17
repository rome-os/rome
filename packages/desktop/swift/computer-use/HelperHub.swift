import Darwin
import Foundation

/// The window state the helper's worker owns. The self-test build supplies a fake without a desktop.
protocol WindowWorker: AnyObject {
    var bindingCount: Int { get }
    func stopAll()
    func respond(to request: Request, execution: SessionPermissions.Execution?, caller: (() throws -> Void)?) throws -> Data
    /// Releases a binding of a closed connection. Does nothing when the binding is gone or another
    /// owner holds it.
    func release(binding: String, owner: String?)
}

extension Windows: WindowWorker {
    func respond(to request: Request, execution: SessionPermissions.Execution?, caller: (() throws -> Void)?) throws -> Data {
        try withExecution(execution, caller: caller) { try response(to: request) }
    }
}

/// Serves the Rome Mac app over the one connection it started the helper with.
///
/// Window calls run one at a time in arrival order. A window has at most one binding, and a
/// capture end ends none. When the connection closes, its bindings end and the helper exits.
final class HelperHub: @unchecked Sendable {
    private final class Link: @unchecked Sendable {
        let id: UInt64
        let connection: Connection
        let admission: Admission
        let hello: Hello

        init(id: UInt64, connection: Connection, admission: Admission, hello: Hello) {
            self.id = id
            self.connection = connection
            self.admission = admission
            self.hello = hello
        }

        var live: @Sendable () throws -> Void {
            { [connection, admission] in
                try connection.verify()
                try admission.check()
            }
        }
    }

    let link: Int32
    let admission: Admission
    let instance = UUID().uuidString
    private let desktop: DesktopSession?
    private let worker: DispatchQueue
    private let permissionChecks: PermissionChecks
    private let accessWatchdogInterval: DispatchTimeInterval
    private let credentials: @Sendable (Int32, UnsafeMutablePointer<uid_t>?, UnsafeMutablePointer<gid_t>?) -> Int32
    private let access = DesktopAccess()
    private let windowCalls: Bool
    // Only the window worker touches `windows`. `lock` guards every field declared after it.
    private var windows: (any WindowWorker)!
    private let lock = NSLock()
    private var permissions: SessionPermissions?
    private var links: [UInt64: Link] = [:]
    private var lastID: UInt64 = 0
    /// The connection that holds each binding.
    private var bound: [String: UInt64] = [:]
    // Bindings of closed connections that the window worker has not confirmed released yet.
    private var orphaned: [String: UInt64] = [:]
    private let threads = DispatchGroup()

    init(link: Int32, admission: Admission, desktop: DesktopSession?,
         permissionChecks: PermissionChecks? = nil, accessWatchdogInterval: DispatchTimeInterval = .seconds(1),
         worker: DispatchQueue = DispatchQueue(label: "rome.computer-use.window", qos: .userInitiated),
         credentials: @escaping @Sendable (Int32, UnsafeMutablePointer<uid_t>?, UnsafeMutablePointer<gid_t>?) -> Int32 = getpeereid,
         windows makeWindows: (() -> any WindowWorker)? = nil) {
        self.link = link
        self.admission = admission
        self.desktop = desktop
        self.permissionChecks = permissionChecks ?? (desktop == nil ? .headless : .system)
        self.accessWatchdogInterval = accessWatchdogInterval
        self.worker = worker
        self.credentials = credentials
        windowCalls = desktop != nil || makeWindows != nil
        windows = makeWindows?() ?? Windows(worker: worker, access: access, live: { try admission.check() })
    }

    // MARK: - Serving

    /// Returns once the connection ends or the session stops.
    func run() {
        let accessWatchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        accessWatchdog.setEventHandler { [weak self] in self?.checkAccess() }
        accessWatchdog.schedule(deadline: .now() + accessWatchdogInterval, repeating: accessWatchdogInterval,
                                leeway: .milliseconds(100))
        accessWatchdog.resume()
        defer { accessWatchdog.cancel() }
        admission.whenStopped { [weak self] in self?.sealed() }

        threads.enter()
        let thread = Thread { [self] in
            defer { threads.leave() }
            serve(link)
        }
        thread.stackSize = 1 << 20
        thread.start()
        threads.wait()
        _ = admission.stop()
        finish()
    }

    private func repeating(_ interval: DispatchTimeInterval, _ check: @escaping @Sendable () -> Void) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.setEventHandler(handler: check)
        timer.schedule(deadline: .now(), repeating: interval, leeway: .milliseconds(10))
        timer.resume()
        return timer
    }

    private func serve(_ fd: Int32) {
        // A peer of another user is closed before anything is read from it.
        guard let peer = try? Peer.sameUser(fd, credentials: credentials) else {
            close(fd)
            return
        }
        let linkAdmission = Admission()
        guard let connection = try? Connection(fd: fd, peer: peer, admission: linkAdmission, intact: { true }) else { return }
        defer { connection.flush() }

        let deadline = DispatchTime.now() + .seconds(5)
        let helloTimer = repeating(.milliseconds(100)) { [admission] in
            if DispatchTime.now() >= deadline || admission.stopReason != nil { connection.end() }
            else { try? connection.verify() }
        }
        let first: (Request, Data)?
        do {
            let body = try connection.nextBody()
            first = (try? Wire.request(body)).map { ($0, body) }
        } catch { first = nil }
        helloTimer.cancel()
        guard let (request, body) = first, DispatchTime.now() < deadline else {
            try? connection.sendNow(Wire.failure(nil, "invalid_request"))
            connection.end()
            return
        }
        guard request.v == 1, request.method == "hello" else {
            try? connection.sendNow(Wire.failure(request.id, "invalid_request"))
            connection.end()
            return
        }
        let hello: Hello
        do { hello = try Hello(body, preferred: Locale.preferredLanguages) }
        catch {
            try? connection.sendNow(Wire.failure(request.id, (error as? Failure)?.code ?? "invalid_request"))
            connection.end()
            return
        }
        if let desktop, let failure = DispatchQueue.main.sync(execute: { desktop.consoleFailure() }) {
            try? connection.sendNow(Wire.failure(request.id, failure.code, promptCode: hello.promptCode,
                                                 coverCode: hello.coverCode, capturePromptCode: hello.capturePromptCode,
                                                 occluder: failure.occluder))
            connection.end()
            return
        }
        let link: Link? = lock.withLock {
            guard admission.stopReason == nil else { return nil }
            lastID += 1
            let link = Link(id: lastID, connection: connection, admission: linkAdmission, hello: hello)
            links[link.id] = link
            return link
        }
        guard let link else {
            connection.end()
            return
        }
        defer { ended(link) }

        var result: [String: Any] = ["instance": instance, "helperPid": getpid(), "locale": hello.locale.rawValue,
                                     "sessionApi": 8]
        do {
            let permissions = hello.includeAccess ? sharedPermissions() : nil
            if let permissions { result["access"] = try permissions.start() }
            try connection.sendNow(Wire.reply(request.id, result: result))
            permissions?.monitor()
        } catch {
            try? connection.sendNow(Wire.failure(request.id, (error as? Failure)?.code ?? "internal_error",
                                                 promptCode: hello.promptCode, coverCode: hello.coverCode,
                                                 capturePromptCode: hello.capturePromptCode))
            return
        }
        let watchdog = repeating(.milliseconds(100)) { try? connection.verify() }
        defer { watchdog.cancel() }
        handle(link)
    }

    private func handle(_ link: Link) {
        let connection = link.connection
        while true {
            let request: Request
            let body: Data
            let receivedAt: DispatchTime
            do {
                body = try connection.nextBody()
                receivedAt = .now()
                request = try Wire.request(body)
            } catch let failure as Failure {
                if failure.code == "invalid_request" {
                    try? connection.send(Wire.failure(nil, failure.code))
                    continue
                }
                if failure.code != "connection_closed" {
                    try? connection.send(Wire.failure(nil, failure.code))
                    connection.flush()
                }
                return
            } catch { return }

            do {
                guard request.v == 1 else { throw Failure("unsupported_version") }
                switch request.method {
                case "access_status", "recheck_access":
                    guard link.hello.includeAccess, let permissions = lock.withLock({ permissions }) else {
                        throw Failure("method_unavailable")
                    }
                    try link.live()
                    try admission.check()
                    try permissions.respond(request, on: connection, watcher: link.id)
                case "status":
                    var status = admission.status()
                    status["instance"] = instance
                    try connection.send(Wire.reply(request.id, result: status))
                case "windows", "bind", "unbind", "readWindows", "get", "act":
                    let runDeadline = request.windowBudgetMs.map { receivedAt + .milliseconds($0) }
                    let waitDeadline = request.queueWaitMs.map { receivedAt + .milliseconds($0) }
                    let deadline = min(waitDeadline ?? .distantFuture, runDeadline ?? .distantFuture)
                    // Another connection's grant probe can hold the permission queue past this deadline.
                    let permission = Result { try lock.withLock({ permissions })?.execution(for: request.method) }
                    guard DispatchTime.now() < deadline else { throw Failure("queue_timeout") }
                    let execution = try permission.get()
                    guard windowCalls else { throw Failure("desktop_disabled") }
                    try link.live()
                    try request.validateWindowFields()
                    let scoped = try scope(body, from: link)
                    try admission.begin()
                    enqueue(scoped, request: request, from: link, execution: execution,
                            deadline: deadline, runDeadline: runDeadline)
                default:
                    throw Failure("method_unavailable")
                }
            } catch let failure as Failure {
                if failure.code == "connection_closed" || failure.code == "process_identity_changed" { return }
                try? connection.send(Wire.failure(request.id, failure.code, promptCode: link.hello.promptCode,
                                                  coverCode: link.hello.coverCode,
                                                  capturePromptCode: link.hello.capturePromptCode))
            } catch { return }
        }
    }

    /// The hello determines who owns the call and which error codes its host understands.
    private func scope(_ body: Data, from link: Link) throws -> Data {
        guard var object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
            throw Failure("invalid_request")
        }
        object["owner"] = String(link.id)
        object["promptCode"] = link.hello.promptCode
        object["coverCode"] = link.hello.coverCode
        object["capturePromptCode"] = link.hello.capturePromptCode
        let scoped = try JSONSerialization.data(withJSONObject: object)
        _ = try Wire.request(scoped)
        return scoped
    }

    /// Stamps a window call with its remaining execution budget when the worker takes it.
    private func claimed(_ body: Data, budgetMs: Int? = nil) -> Data {
        guard let budgetMs, var object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return body }
        object["budgetMs"] = budgetMs
        return (try? JSONSerialization.data(withJSONObject: object)) ?? body
    }

    // MARK: - The window worker

    // The timer and the worker claim the same slot. Only the winner can either refuse it or start execution.
    private final class QueueSlot: @unchecked Sendable {
        private let lock = NSLock()
        private var waiting = true
        func claim() -> Bool {
            lock.withLock {
                guard waiting else { return false }
                waiting = false
                return true
            }
        }
    }

    private func enqueue(_ body: Data, request: Request, from link: Link, execution: SessionPermissions.Execution?,
                         deadline: DispatchTime, runDeadline: DispatchTime?) {
        guard deadline != .distantFuture else {
            worker.async { [self] in perform(body, from: link, execution: execution) }
            return
        }
        let slot = QueueSlot()
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
        let refuse: @Sendable () -> Void = {
            try? link.connection.send(Wire.failure(request.id, "queue_timeout"))
        }
        timer.setEventHandler { if slot.claim() { refuse() } }
        timer.schedule(deadline: deadline)
        timer.resume()
        worker.async { [self] in
            timer.cancel()
            guard slot.claim() else { admission.finish(); return }
            let now = DispatchTime.now()
            guard now < deadline else { refuse(); admission.finish(); return }
            let remaining = runDeadline.map { Int(($0.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000) }
            if let remaining, remaining <= 0 { refuse(); admission.finish(); return }
            let body = claimed(body, budgetMs: remaining)
            if request.queueWaitMs != nil {
                do {
                    try link.connection.sendNow(Wire.frame(["v": 1, "id": request.id, "event": "started"]))
                } catch { admission.finish(); return }
            }
            perform(body, from: link, execution: execution)
        }
    }

    private func execute(_ request: Request, execution: SessionPermissions.Execution?,
                         caller: (() throws -> Void)?) throws -> (Data, Int) {
        do {
            let response = try windows.respond(to: request, execution: execution, caller: caller)
            return (response, windows.bindingCount)
        } catch let failure as Failure {
            let reason = lock.withLock({ permissions })?.windowFailure(failure, from: execution) ?? failure
            return (try Wire.failure(request, reason), windows.bindingCount)
        }
    }

    private func perform(_ body: Data, from link: Link, execution: SessionPermissions.Execution?) {
        releaseOrphans()
        guard let request = try? Wire.request(body) else {
            admission.finish(hasBinding: windows.bindingCount != 0)
            return
        }
        defer { admission.finish(hasBinding: lock.withLock { !bound.isEmpty || !orphaned.isEmpty }) }
        do {
            let owner = link.id
            try lock.withLock {
                if let binding = request.params?.binding, let held = bound[binding], held != owner {
                    throw Failure("binding_not_found")
                }
            }
            let (response, count) = try execute(request, execution: execution, caller: link.live)
            if let late = deliver(request, response: response, count: count, from: link) {
                lock.withLock { orphaned[late] = owner }
                releaseOrphans()
            }
        } catch {
            let reason = error as? Failure ?? Failure("internal_error")
            try? link.connection.send(Wire.failure(request, reason))
        }
    }

    /// Publishes ownership and enqueues the reply. Returns a bind whose connection closed before the reply.
    private func deliver(_ request: Request, response: Data, count: Int, from link: Link) -> String? {
        let lengths = try? Wire.lengths(response.prefix(8), request: false)
        let reply = lengths.flatMap { lengths in
            try? JSONSerialization.jsonObject(with: response.dropFirst(8).prefix(lengths.0)) as? [String: Any]
        }
        let ok = reply?["ok"] as? Bool == true
        let binding = ok ? (reply?["result"] as? [String: Any])?["binding"] as? String : request.params?.binding
        let code = (reply?["error"] as? [String: Any])?["code"] as? String
        let owner = link.id
        return lock.withLock {
            guard links[link.id] === link else { return ok && request.method == "bind" ? binding : nil }
            if count == 0 {
                bound.removeAll()
                orphaned.removeAll()
            }
            if let binding, ok && request.method == "bind" {
                bound[binding] = owner
            } else if let binding, bound[binding] == owner && ((ok && request.method == "unbind") ||
                        code == "binding_not_found" || code == "binding_unavailable") {
                bound[binding] = nil
            }
            try? link.connection.send(response)
            return nil
        }
    }

    /// Releases the bindings of closed connections on the window worker that holds them. A binding
    /// stays recorded until that worker confirms the release, and the next window call retries one
    /// that failed.
    private func releaseOrphans() {
        let pending = lock.withLock { orphaned }
        guard !pending.isEmpty else { return }
        for (binding, owner) in pending {
            windows.release(binding: binding, owner: String(owner))
            lock.withLock { if orphaned[binding] == owner { orphaned[binding] = nil } }
        }
        admission.updateBindings(windows.bindingCount != 0 || lock.withLock { !orphaned.isEmpty })
    }

    // MARK: - Connections and sessions ending

    private func ended(_ link: Link) {
        let released: Bool? = lock.withLock {
            // A stopped helper ends every connection itself, after its local stop notice.
            guard admission.stopReason == nil, links[link.id] === link else { return nil }
            links[link.id] = nil
            let owned = bound.filter { $0.value == link.id }
            for (binding, owner) in owned {
                bound[binding] = nil
                orphaned[binding] = owner
            }
            return !owned.isEmpty
        }
        guard let released else { return }
        lock.withLock { permissions }?.dropWatch(link.id)
        link.connection.end()
        guard released else { return }
        worker.async { [self] in releaseOrphans() }
    }

    private func clearBindings() {
        worker.async { [self] in
            windows.stopAll()
            admission.updateBindings(false)
            lock.withLock {
                bound.removeAll()
                orphaned.removeAll()
            }
        }
    }

    private func sharedPermissions() -> SessionPermissions {
        lock.withLock {
            if let permissions { return permissions }
            let admission = self.admission
            let created = SessionPermissions(checks: permissionChecks,
                live: { try admission.check() },
                clearBindings: { [weak self] in self?.clearBindings() },
                end: { [weak self] reason in
                    if reason == "permissions_expired" || reason == "restart_required" { self?.broadcast(reason) }
                    admission.terminate(reason)
                })
            permissions = created
            return created
        }
    }

    private func broadcast(_ code: String) {
        for link in lock.withLock({ Array(links.values) }) {
            try? link.connection.send(Wire.failure(nil, code))
            link.connection.flush()
        }
    }

    // A console scan can block without delaying the transport watchdog.
    private func checkAccess() {
        guard (try? admission.check()) != nil else { return }
        let permissions = lock.withLock { self.permissions }
        guard desktop != nil || permissions != nil else { return }
        do {
            if let permissions, try !permissions.checkLocalAccess() { return }
            if desktop != nil { try admission.checkAccessWhileInUse { try access.check() } }
        } catch let failure as Failure where permissions != nil && failure.missingPermission != nil {
            _ = permissions?.windowFailure(failure, from: nil)
        } catch { admission.terminate((error as? Failure)?.code ?? "session_stopped") }
    }

    private func sealed() {
        let reason = admission.stopReason ?? "session_stopped"
        let current = lock.withLock { Array(links.values) }
        for link in current {
            link.admission.terminate(reason)
            if link.admission.locallyStopped { link.connection.end() }
        }
        lock.withLock { permissions }?.stop()
        clearBindings()
    }

    private func finish() {
        worker.sync {
            windows.stopAll()
            admission.updateBindings(false)
        }
        let permissions = lock.withLock { self.permissions }
        let current = lock.withLock { Array(links.values) }
        let confirmed = admission.status()["stop"] as? String == "stop_confirmed"
        for link in current {
            if link.admission.locallyStopped {
                if confirmed { link.connection.notifyLocalStop() }
                link.connection.flush()
                shutdown(link.connection.fd, SHUT_WR)
            }
            link.connection.end()
        }
        permissions?.close()
        _ = threads.wait(timeout: .now() + .seconds(3))
    }
}
