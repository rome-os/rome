import AppKit
import ApplicationServices
import Darwin
import Foundation
import Security

let bundleIdentifier = "com.rome.computer-use.helper"
let helperGeneration = "1"
let oldBundleIdentifier = "com.rome.computer-use"
let designatedRequirement = """
    identifier "\(bundleIdentifier)" and anchor apple generic and \
    certificate leaf[subject.OU] = "\(helperTeam)" and info[RomeHelperGeneration] = "\(helperGeneration)"
    """

func signedApp() -> Bool {
    guard Bundle.main.bundleIdentifier == bundleIdentifier else { return false }
    let executable = Bundle.main.executableURL.flatMap { canonicalPath($0.path) }
    guard executable != nil, (try? ProcessIdentity.read(getpid()).executable) == executable else { return false }
    var requirement: SecRequirement?
    var code: SecStaticCode?
    var running: SecCode?
    return SecRequirementCreateWithString(designatedRequirement as CFString, [], &requirement) == errSecSuccess &&
        SecCodeCopySelf([], &running) == errSecSuccess &&
        running.map { SecCodeCheckValidity($0, [], requirement) == errSecSuccess } == true &&
        SecStaticCodeCreateWithPath(Bundle.main.bundleURL as CFURL, [], &code) == errSecSuccess &&
        code.map { SecStaticCodeCheckValidity($0, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess } == true
}

func requireAccessoryPolicy(current: () -> NSApplication.ActivationPolicy,
                            set: (NSApplication.ActivationPolicy) -> Bool) throws {
    guard current() != .accessory else { return }
    _ = set(.accessory)
    guard current() == .accessory else { throw Failure("console_unavailable") }
}

func terminationSignals(_ handler: @escaping @Sendable () -> Void) -> [any DispatchSourceSignal] {
    [SIGTERM, SIGINT].map { name in
        signal(name, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: name, queue: DispatchQueue.global(qos: .userInitiated))
        source.setEventHandler(handler: handler)
        source.resume()
        return source
    }
}

private let finishing = NSLock()

// Ends the lease, lets the window worker release any pressed button, and exits. A signal and the
// server thread can both get here, and only the first one runs.
func finish(_ broker: AccessBroker, worker: DispatchQueue, listener: Listener, code: Int32) -> Never {
    finishing.lock()
    broker.shutdown()
    let drained = DispatchSemaphore(value: 0)
    worker.async { drained.signal() }
    _ = drained.wait(timeout: .now() + .seconds(2))
    listener.removeSocket()
    exit(code)
}

// Serves one user's callers until the socket goes away or launchd stops the agent.
func serve(listener: Listener, broker: AccessBroker, worker: DispatchQueue, admit: @escaping HelperServer.Admit) -> [AnyObject] {
    let server = HelperServer(listener: listener, broker: broker, worker: worker, admit: admit)
    let thread = Thread {
        server.run()
        finish(broker, worker: worker, listener: listener, code: 1)
    }
    thread.start()
    let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
    watchdog.setEventHandler {
        broker.tick()
        broker.checkPermissions()
    }
    watchdog.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1), leeway: .milliseconds(200))
    watchdog.resume()
    let signals = terminationSignals { finish(broker, worker: worker, listener: listener, code: 0) }
    return [server, watchdog] + signals
}

#if !SELF_TEST_BUILD
private final class BrokerReference: @unchecked Sendable {
    weak var broker: AccessBroker?
}

@MainActor
func runAgent() throws -> Never {
    let app = NSApplication.shared
    try requireAccessoryPolicy(current: app.activationPolicy, set: app.setActivationPolicy)
    let (state, lock) = try RuntimeDirectory.prepare(home: RuntimeDirectory.home())
    let listener = try Listener(state: state)
    let worker = DispatchQueue(label: "rome.computer-use.window", qos: .userInitiated)
    let permissions = HelperPermissions(checks: .system)
    let reference = BrokerReference()
    let origins: @Sendable () -> Set<BlockedOrigin> = { reference.broker?.blockedOrigins ?? [] }
    let broker = AccessBroker(AccessBroker.Environment(
        store: SettingsStore(accessGroup: SettingsStore.accessGroup, items: SystemKeychainItems()),
        authenticate: { SystemOwnerAuthentication.ask($0) },
        permissions: permissions,
        makeExecutor: { DesktopExecutor(gate: $0, worker: worker, permissions: permissions, origins: origins) },
        blockedTarget: { request, origins in
            guard request.method == "bind", let window = request.params?.window else { return false }
            return Windows.windowBlocked(window, check: Windows.blockCheck(origins: { origins }))
        }))
    reference.broker = broker
    let session = DesktopSession(broker: broker)
    app.delegate = session
    broker.onStatus = { status in DispatchQueue.main.async { session.update(status) } }
    session.update(broker.status)
    let running = serve(listener: listener, broker: broker, worker: worker, admit: HelperServer.systemAdmit)
    withExtendedLifetime((running, session, lock)) { app.run() }
    exit(0)
}

// Removes the macOS permissions of helper builds that used the old identifier. Those builds admit any program that launches them.
func migrateOldGrants() -> [String: Bool] {
    func reset(_ service: String) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        process.arguments = ["reset", service, oldBundleIdentifier]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return false }
        process.waitUntilExit()
        return process.terminationStatus == 0
    }
    return ["accessibility": reset("Accessibility"), "screenRecording": reset("ScreenCapture")]
}
#endif

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    #if SELF_TEST_BUILD
    if arguments == ["--self-test"] {
        try SelfTest.run()
        exit(0)
    }
    if arguments.count == 3, arguments[0] == "--self-test-server" {
        try SelfTest.serveFixture(path: arguments[1], fixture: arguments[2])
    }
    if arguments.count == 2, arguments[0] == "--self-test-exec-peer" {
        try SelfTest.execPeer(arguments[1])
    }
    if arguments.count == 2, arguments[0] == "--self-test-exec-ready", let fd = Int32(arguments[1]) {
        try SelfTest.inheritedSocket(fd)
        exit(0)
    }
    throw Failure("desktop_disabled")
    #else
    let setup = try (arguments.isEmpty || arguments.first == "--setup-permissions")
        ? PermissionSetupRequest(arguments, preferred: Locale.preferredLanguages) : nil
    if arguments == ["--check-permissions"] { alarm(2) }
    guard signedApp() else { throw Failure("desktop_disabled") }
    if let setup {
        try MainActor.assumeIsolated { try runPermissionSetup(setup) }
        exit(0)
    }
    if arguments == ["--check-permissions"] {
        let output = try JSONSerialization.data(withJSONObject: [
            "accessibility": PermissionChecks.accessibilityGranted(),
            "screenRecording": CGPreflightScreenCaptureAccess(),
        ])
        try FileHandle.standardOutput.write(contentsOf: output)
        exit(0)
    }
    if arguments.count == 3, arguments[0] == "--execute-approved", let parent = pid_t(arguments[2]), parent > 0 {
        try MainActor.assumeIsolated { try runApprovedExecution(path: arguments[1], parent: parent) }
    }
    if arguments == ["--agent"] {
        try MainActor.assumeIsolated { try runAgent() }
    }
    if arguments == ["--migrate-old-grants"] {
        var output = try JSONSerialization.data(withJSONObject: migrateOldGrants(), options: [.sortedKeys])
        output.append(0x0a)
        try FileHandle.standardOutput.write(contentsOf: output)
        exit(0)
    }
    throw Failure("invalid_request")
    #endif
} catch {
    FileHandle.standardError.write(Data("\((error as? Failure)?.code ?? String(describing: error))\n".utf8))
    exit(1)
}
