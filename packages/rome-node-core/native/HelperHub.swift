import Darwin
import Foundation

/// The user's run directory holds the helper socket. The lock file keeps one helper per user.
enum RuntimeDirectory {
    static func home() throws -> String {
        guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir,
              let home = canonicalPath(String(cString: directory)) else { throw Failure("unsafe_state_directory") }
        return home
    }

    /// `~/.rome-computer-use/run`. Its parent holds the shared bundle, so only the run folder is private.
    static func agent(home: String) throws -> String {
        let base = home + "/.rome-computer-use"
        let run = base + "/run"
        if mkdir(base, 0o755) != 0 && errno != EEXIST { throw Failure("unsafe_state_directory") }
        var info = stat()
        guard lstat(base, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(),
              info.st_mode & 0o022 == 0 else { throw Failure("unsafe_state_directory") }
        if mkdir(run, 0o700) != 0 && errno != EEXIST { throw Failure("unsafe_state_directory") }
        return run
    }

    static func prepare(_ path: String) throws -> (state: StateDirectory, lock: Int32) {
        let state = try StateDirectory(path)
        let lock = openat(state.fd, "helper.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Failure("unsafe_state_directory") }
        var info = stat()
        guard fstat(lock, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == getuid(),
              info.st_nlink == 1 else {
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

/// The window state the helper's worker owns. The self-test build supplies a fake without a desktop.
protocol WindowWorker: AnyObject {
    var bindingCount: Int { get }
    func stopAll()
    func whileCaptureRunning<T>(_ body: () throws -> T) throws -> T
    func respond(to request: Request, execution: SessionPermissions.Execution?, caller: (() throws -> Void)?) throws -> Data
}

extension Windows: WindowWorker {
    func respond(to request: Request, execution: SessionPermissions.Execution?, caller: (() throws -> Void)?) throws -> Data {
        try withExecution(execution, caller: caller) { try response(to: request) }
    }
}

/// Serves every Rome host of this macOS user from one process.
///
/// The hosts share one window worker, so their window calls run one at a time in arrival order.
/// A window has at most one session, owned by the connection and caller that bound it. A
/// connection that closes ends only its own sessions. When no host stays connected and no window
/// stays bound, the helper exits after a short grace.
final class HelperHub: @unchecked Sendable {
    static let connectionLimit = 32

    static var ownBuild: Int {
        Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
    }

    private final class Link: @unchecked Sendable {
        let id: UInt64
        let connection: Connection
        let admission: Admission
        let pages: [String]
        let includeAccess: Bool

        init(id: UInt64, connection: Connection, admission: Admission, pages: [String], includeAccess: Bool) {
            self.id = id
            self.connection = connection
            self.admission = admission
            self.pages = pages
            self.includeAccess = includeAccess
        }

        var live: @Sendable () throws -> Void {
            { [connection, admission] in
                try connection.verify()
                try admission.check()
            }
        }
    }

    private struct Owner: Equatable {
        let link: UInt64
        let owner: String
    }

    let listener: Listener
    let admission: Admission
    let instance = UUID().uuidString
    let build: Int
    private let desktop: DesktopSession?
    private let worker: DispatchQueue
    private let idleGrace: TimeInterval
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
    private var pending = 0
    private var lastID: UInt64 = 0
    private var bound: [String: Owner] = [:]
    private var captureGeneration: UInt64 = 0
    private var retiring = false
    private let threads = DispatchGroup()

    init(listener: Listener, admission: Admission, desktop: DesktopSession?, build: Int = HelperHub.ownBuild,
         permissionChecks: PermissionChecks? = nil, accessWatchdogInterval: DispatchTimeInterval = .seconds(1),
         idleGrace: TimeInterval = 10,
         worker: DispatchQueue = DispatchQueue(label: "rome.computer-use.window", qos: .userInitiated),
         credentials: @escaping @Sendable (Int32, UnsafeMutablePointer<uid_t>?, UnsafeMutablePointer<gid_t>?) -> Int32 = getpeereid,
         windows makeWindows: ((@escaping @Sendable () -> Void) -> any WindowWorker)? = nil) {
        self.listener = listener
        self.admission = admission
        self.desktop = desktop
        self.build = build
        self.permissionChecks = permissionChecks ?? (desktop == nil ? .headless : .system)
        self.accessWatchdogInterval = accessWatchdogInterval
        self.idleGrace = idleGrace
        self.worker = worker
        self.credentials = credentials
        windowCalls = desktop != nil || makeWindows != nil
        let onCaptureEnd: @Sendable () -> Void = { [weak self] in self?.captureEnded() }
        windows = makeWindows?(onCaptureEnd) ?? Windows(worker: worker, access: access, live: { try admission.check() },
                                                         onRevocation: { _ in onCaptureEnd() })
    }

    // MARK: - Serving

    /// Returns once the helper is idle, retired, stopped, or its socket was replaced.
    func run() {
        let accessWatchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        accessWatchdog.setEventHandler { [weak self] in self?.checkAccess() }
        accessWatchdog.schedule(deadline: .now() + accessWatchdogInterval, repeating: accessWatchdogInterval,
                                leeway: .milliseconds(100))
        accessWatchdog.resume()
        defer { accessWatchdog.cancel() }
        admission.whenStopped { [weak self] in self?.sealed() }

        var idleSince = ProcessInfo.processInfo.systemUptime
        while listener.intact, admission.stopReason == nil {
            if let fd = listener.next(waiting: 100) {
                idleSince = ProcessInfo.processInfo.systemUptime
                accept(fd)
                continue
            }
            let (empty, retire) = lock.withLock {
                (links.isEmpty && pending == 0 && bound.isEmpty, retiring && pending == 0 && bound.isEmpty)
            }
            let idle = admission.idle
            if retire && idle {
                // Hosts without a session reconnect and start the staged upgrade.
                _ = admission.stop("helper_outdated")
                break
            }
            let now = ProcessInfo.processInfo.systemUptime
            if !(empty && idle) { idleSince = now }
            else if now - idleSince >= idleGrace {
                if let fd = listener.lastConnectionOrClose() {
                    idleSince = now
                    accept(fd)
                    continue
                }
                _ = admission.stop("idle")
                break
            }
        }
        _ = admission.stop()
        finish()
    }

    private func accept(_ fd: Int32) {
        let admitted = lock.withLock {
            guard links.count + pending < Self.connectionLimit else { return false }
            pending += 1
            return true
        }
        guard admitted else {
            close(fd)
            return
        }
        threads.enter()
        let thread = Thread { [self] in
            defer { threads.leave() }
            serve(fd)
        }
        thread.stackSize = 1 << 20
        thread.start()
    }

    private func repeating(_ interval: DispatchTimeInterval, _ check: @escaping @Sendable () -> Void) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.setEventHandler(handler: check)
        timer.schedule(deadline: .now(), repeating: interval, leeway: .milliseconds(10))
        timer.resume()
        return timer
    }

    private func serve(_ fd: Int32) {
        var registered = false
        defer { if !registered { lock.withLock { pending -= 1 } } }
        // A peer of another user is closed before anything is read from it.
        guard let peer = try? Peer.sameUser(fd, credentials: credentials) else {
            close(fd)
            return
        }
        let linkAdmission = Admission()
        guard let connection = try? Connection(fd: fd, listener: listener, peer: peer, admission: linkAdmission) else { return }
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
        if let desktop, !DispatchQueue.main.sync(execute: { desktop.consoleAvailable() }) {
            try? connection.sendNow(Wire.failure(request.id, "console_unavailable"))
            connection.end()
            return
        }
        // A host staged a newer build: refuse new work and exit once no window stays bound.
        let outdated = lock.withLock {
            if let wanted = hello.build, wanted > build { retiring = true }
            return retiring
        }
        if outdated {
            try? connection.sendNow(Wire.failure(request.id, "helper_outdated"))
            connection.end()
            return
        }
        let link: Link? = lock.withLock {
            guard admission.stopReason == nil else { return nil }
            lastID += 1
            let link = Link(id: lastID, connection: connection, admission: linkAdmission, pages: hello.blockedPages,
                            includeAccess: hello.includeAccess)
            links[link.id] = link
            pending -= 1
            registered = true
            return link
        }
        guard let link else {
            connection.end()
            return
        }
        defer { ended(link) }

        var result: [String: Any] = ["instance": instance, "helperPid": getpid(), "locale": hello.locale.rawValue,
                                     "sessionApi": 5, "build": build]
        do {
            let permissions = hello.includeAccess ? sharedPermissions(locale: hello.locale) : nil
            if let permissions { result["access"] = try permissions.start() }
            try connection.sendNow(Wire.reply(request.id, result: result))
            permissions?.monitor()
        } catch {
            try? connection.sendNow(Wire.failure(request.id, (error as? Failure)?.code ?? "internal_error"))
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
            do { body = try connection.nextBody(); request = try Wire.request(body) }
            catch let failure as Failure {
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
                case "access_status", "open_permission_guide":
                    guard link.includeAccess, let permissions = lock.withLock({ permissions }) else {
                        throw Failure("method_unavailable")
                    }
                    try link.live()
                    try admission.check()
                    try permissions.respond(request, on: connection, watcher: link.id)
                case "status":
                    var status = admission.status()
                    status["instance"] = instance
                    try connection.send(Wire.reply(request.id, result: status))
                case "windows", "bind", "unbind", "observe", "act":
                    let execution = try lock.withLock({ permissions })?.execution(for: request.method)
                    guard windowCalls else { throw Failure("desktop_disabled") }
                    try link.live()
                    let scoped = try scope(body, owner: "\(link.id):\(request.owner ?? "")")
                    try admission.begin()
                    enqueue(scoped, request: request, from: link, execution: execution)
                default:
                    throw Failure("method_unavailable")
                }
            } catch let failure as Failure {
                if failure.code == "connection_closed" || failure.code == "process_identity_changed" { return }
                try? connection.send(Wire.failure(request.id, failure.code))
            } catch { return }
        }
    }

    /// Stamps a window call with its connection-scoped owner and every connected host's protected pages.
    private func scope(_ body: Data, owner: String) throws -> Data {
        guard var object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
            throw Failure("invalid_request")
        }
        object["owner"] = owner
        object["blockedPages"] = lock.withLock { Array(Set(links.values.flatMap(\.pages))).sorted() }
        let scoped = try JSONSerialization.data(withJSONObject: object)
        _ = try Wire.request(scoped)
        return scoped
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

    private func enqueue(_ body: Data, request: Request, from link: Link, execution: SessionPermissions.Execution?) {
        let generation = lock.withLock { captureGeneration }
        guard let wait = request.queueWaitMs else {
            worker.async { [self] in perform(body, from: link, execution: execution, generation: generation) }
            return
        }
        let slot = QueueSlot()
        let deadline = DispatchTime.now() + .milliseconds(wait)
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
            guard DispatchTime.now() < deadline else { refuse(); admission.finish(); return }
            do {
                try link.connection.sendNow(Wire.frame(["v": 1, "id": request.id, "event": "started"]))
            } catch { admission.finish(); return }
            perform(body, from: link, execution: execution, generation: generation)
        }
    }

    private func execute(_ body: Data, execution: SessionPermissions.Execution?,
                         caller: (() throws -> Void)?) throws -> (Data, Int) {
        if let forwarded = try execution?.forward(body, caller: caller) { return forwarded }
        do {
            let response = try windows.respond(to: Wire.request(body), execution: execution, caller: caller)
            return (response, windows.bindingCount)
        } catch let failure as Failure {
            let reason = lock.withLock({ permissions })?.windowFailure(failure, from: execution) ?? failure
            return (try Wire.failure(Wire.request(body), reason), windows.bindingCount)
        }
    }

    private func perform(_ body: Data, from link: Link, execution: SessionPermissions.Execution?, generation: UInt64) {
        guard let request = try? Wire.request(body) else {
            admission.finish(hasBinding: windows.bindingCount != 0)
            return
        }
        defer { admission.finish(hasBinding: lock.withLock { !bound.isEmpty }) }
        do {
            let owner = Owner(link: link.id, owner: request.owner ?? "")
            try lock.withLock {
                guard captureGeneration == generation else { throw Failure("capture_ended") }
                if let binding = request.params?.binding, let held = bound[binding], held != owner {
                    throw Failure("binding_not_found")
                }
            }
            let (response, count) = try execute(body, execution: execution, caller: link.live)
            let (late, interrupted) = try windows.whileCaptureRunning {
                deliver(request, response: response, count: count, from: link, generation: generation)
            }
            if let late { release(late, owner: owner) }
            if interrupted { throw Failure("capture_ended") }
        } catch {
            let reason = error as? Failure ?? Failure("internal_error")
            try? link.connection.send(Wire.failure(request, reason))
        }
    }

    /// Publish ownership and enqueue the reply under the same lock as capture-end notices.
    private func deliver(_ request: Request, response: Data, count: Int, from link: Link,
                         generation: UInt64) -> (lateBind: String?, interrupted: Bool) {
        let lengths = try? Wire.lengths(response.prefix(8), request: false)
        let reply = lengths.flatMap { lengths in
            try? JSONSerialization.jsonObject(with: response.dropFirst(8).prefix(lengths.0)) as? [String: Any]
        }
        let ok = reply?["ok"] as? Bool == true
        let binding = ok ? (reply?["result"] as? [String: Any])?["binding"] as? String : request.params?.binding
        let code = (reply?["error"] as? [String: Any])?["code"] as? String
        let owner = Owner(link: link.id, owner: request.owner ?? "")
        return lock.withLock {
            let interrupted = generation != captureGeneration
            guard !interrupted, links[link.id] === link else {
                return (ok && request.method == "bind" ? binding : nil, interrupted)
            }
            if count == 0 { bound.removeAll() }
            if let binding, ok && request.method == "bind" {
                bound[binding] = owner
            } else if let binding, bound[binding] == owner && ((ok && request.method == "unbind") ||
                        code == "binding_not_found" || code == "binding_unavailable") {
                bound[binding] = nil
            }
            try? link.connection.send(response)
            return (nil, false)
        }
    }

    private func release(_ binding: String, owner: Owner) {
        lock.withLock {
            if bound[binding] == owner { bound[binding] = nil }
        }
        guard let body = try? JSONSerialization.data(withJSONObject: [
            "v": 1, "id": "release", "method": "unbind", "params": ["binding": binding], "owner": owner.owner,
        ] as [String: Any]) else { return }
        let execution = try? lock.withLock({ permissions })?.execution(for: "unbind")
        let count = (try? execute(body, execution: execution, caller: nil))?.1 ?? windows.bindingCount
        admission.updateBindings(count != 0)
    }

    // MARK: - Connections and sessions ending

    private func ended(_ link: Link) {
        let released: [(String, Owner)]? = lock.withLock {
            // A stopped helper ends every connection itself, after its local stop notice.
            guard admission.stopReason == nil, links[link.id] === link else { return nil }
            links[link.id] = nil
            let owned = bound.filter { $0.value.link == link.id }
            for (binding, _) in owned { bound[binding] = nil }
            return owned.map { ($0.key, $0.value) }
        }
        guard let released else { return }
        lock.withLock { permissions }?.dropWatch(link.id)
        link.connection.end()
        guard !released.isEmpty else { return }
        worker.async { [self] in
            for (binding, owner) in released { release(binding, owner: owner) }
        }
    }

    /// Any capture that ends ends every session. Each connection that held one hears it once.
    private func captureEnded() {
        let affected = lock.withLock {
            captureGeneration &+= 1
            let ids = Set(bound.values.map(\.link))
            bound.removeAll()
            return ids.compactMap { links[$0] }
        }
        admission.updateBindings(false)
        for link in affected { link.connection.notifyCaptureEnd() }
    }

    private func clearBindings() {
        worker.async { [self] in
            windows.stopAll()
            admission.updateBindings(false)
            lock.withLock { bound.removeAll() }
        }
    }

    private func sharedPermissions(locale: HelperLocale) -> SessionPermissions {
        lock.withLock {
            if let permissions { return permissions }
            let admission = self.admission
            let created = SessionPermissions(checks: permissionChecks, locale: locale, mayOpenGuide: true,
                live: { try admission.check() },
                handoff: { [weak self] in
                    try ExecutionHandoff.start(admission: admission, live: { try admission.check() },
                                               onCaptureEnd: { [weak self] in self?.captureEnded() })
                },
                clearBindings: { [weak self] in self?.clearBindings() },
                end: { [weak self] reason in
                    if reason == "permissions_expired" { self?.broadcast(reason) }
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
            if desktop != nil, admission.needsAccessCheck { try access.check() }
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
        lock.withLock { permissions }?.stopExecution()
        clearBindings()
    }

    private func finish() {
        worker.sync {
            windows.stopAll()
            admission.updateBindings(false)
        }
        let permissions = lock.withLock { self.permissions }
        permissions?.waitForExecutionExit()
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
        listener.removeSocket()
    }
}
