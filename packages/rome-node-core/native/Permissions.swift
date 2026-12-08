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

// Answers which macOS permissions the helper holds, for every caller of this helper.
final class HelperPermissions: PermissionSource, @unchecked Sendable {
    private let checks: PermissionChecks
    private let clock: () -> TimeInterval
    private let lock = NSLock()
    private var probe: (at: TimeInterval, grants: PermissionGrants?)?

    init(checks: PermissionChecks, clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.checks = checks
        self.clock = clock
    }

    // A fresh process confirms a Screen Recording grant that this process's preflight still caches as missing.
    func snapshot(maxAge: TimeInterval) -> PermissionSnapshot {
        let local = checks.missing()
        guard local == ["screen_recording"] else { return PermissionSnapshot(missing: local) }
        let now = clock()
        let cached = lock.withLock { probe.flatMap { now - $0.at <= maxAge ? $0 : nil } }
        let grants = cached?.grants ?? {
            let grants = checks.freshGrants()
            lock.withLock { probe = (now, grants) }
            return grants
        }()
        guard let grants, grants.accessibility, grants.screenRecording else { return PermissionSnapshot(missing: local) }
        return PermissionSnapshot(missing: [], needsChild: true)
    }

    func openGuide(_ locale: HelperLocale) -> Bool { checks.openGuide(locale) }
}

// Carries out one lease's window operations, in this process or in a fresh one that holds the Screen Recording grant.
final class DesktopExecutor: LeaseExecutor, @unchecked Sendable {
    typealias Handoff = @Sendable (_ gate: LeaseGate) throws -> ExecutionHandoff

    private let gate: LeaseGate
    private let worker: DispatchQueue
    private let permissions: any PermissionSource
    private let origins: @Sendable () -> Set<BlockedOrigin>
    private let handoff: Handoff
    private let windows: Windows
    private let lock = NSLock()
    private var child: ExecutionHandoff?
    private var ended = false

    init(gate: LeaseGate, worker: DispatchQueue, permissions: any PermissionSource,
         origins: @escaping @Sendable () -> Set<BlockedOrigin>,
         handoff: @escaping Handoff = { try ExecutionHandoff.start(gate: $0) }) {
        self.gate = gate
        self.worker = worker
        self.permissions = permissions
        self.origins = origins
        self.handoff = handoff
        windows = Windows(worker: worker, access: DesktopAccess(), live: { try gate.check() },
                          blocked: Windows.blockCheck(origins: origins), onRevocation: { _ in })
    }

    // Runs on the window worker.
    func perform(_ request: Request, body: Data) throws -> WindowOutcome {
        try gate.check()
        guard permissions.snapshot(maxAge: 3).needsChild else {
            retireChild()
            return WindowOutcome(frame: try windows.response(to: request), succeeded: true)
        }
        let execution = try currentChild()
        do { return try execution.execute(body, origins: origins(), gate: gate) }
        catch let failure as Failure where failure.code == "connection_closed" {
            // A lost executor takes its bindings with it. The next call starts a fresh one.
            retireChild()
            try gate.check()
            throw Failure("binding_unavailable")
        }
    }

    private func currentChild() throws -> ExecutionHandoff {
        if let child = lock.withLock({ child }), !child.hasExited { return child }
        retireChild()
        let execution = try handoff(gate)
        let kept = lock.withLock {
            guard !ended else { return false }
            child = execution
            return true
        }
        guard kept else {
            execution.stop()
            execution.waitForExit()
            throw Failure.leaseEnded(gate.endReason ?? "released")
        }
        return execution
    }

    private func retireChild() {
        guard let previous = lock.withLock({ () -> ExecutionHandoff? in
            defer { child = nil }
            return child
        }) else { return }
        previous.stop()
        previous.waitForExit()
    }

    func end() {
        // Closing the private socket seals the child's input at once. Cleanup waits for the operation in flight.
        lock.withLock {
            ended = true
            child?.stop()
        }
        worker.async { [self] in
            windows.stopAll()
            retireChild()
        }
    }
}
