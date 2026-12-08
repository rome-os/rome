import AppKit
import ApplicationServices
import Darwin
import Foundation
import Security

let bundleIdentifier = "com.rome.computer-use"

func signedApp() -> Bool {
    guard Bundle.main.bundleIdentifier == bundleIdentifier else { return false }
    let executable = Bundle.main.executableURL.flatMap { canonicalPath($0.path) }
    guard executable != nil, (try? ProcessIdentity.read(getpid()).executable) == executable else { return false }
    var requirement: SecRequirement?
    var code: SecStaticCode?
    var running: SecCode?
    let expression = "anchor apple generic and identifier \"\(bundleIdentifier)\""
    return SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess &&
        SecCodeCopySelf([], &running) == errSecSuccess &&
        running.map { SecCodeCheckValidity($0, [], requirement) == errSecSuccess } == true &&
        SecStaticCodeCreateWithPath(Bundle.main.bundleURL as CFURL, [], &code) == errSecSuccess &&
        code.map { SecStaticCodeCheckValidity($0, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess } == true
}

// The verified copy can swap only itself into its installation directory.
func publishStagedUpgrade(copy: URL, home: URL) throws {
    let temporary = copy.deletingLastPathComponent()
    let parent = home.appendingPathComponent(".rome-computer-use")
    guard copy.lastPathComponent == "Rome Computer Use.app",
          temporary.lastPathComponent.hasPrefix(".Rome Computer Use.staging-"),
          temporary.deletingLastPathComponent().path == parent.path,
          renamex_np(copy.path, parent.appendingPathComponent(copy.lastPathComponent).path, UInt32(RENAME_SWAP)) == 0
    else { throw Failure("publish_failed") }
}

func requireAccessoryPolicy(current: () -> NSApplication.ActivationPolicy,
                            set: (NSApplication.ActivationPolicy) -> Bool) throws {
    guard current() != .accessory else { return }
    _ = set(.accessory)
    guard current() == .accessory else { throw Failure("console_unavailable") }
}

func stopSignals(for admission: Admission) -> [any DispatchSourceSignal] {
    signal(SIGUSR1, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    return [SIGUSR1, SIGTERM, SIGINT].map { name in
        let source = DispatchSource.makeSignalSource(signal: name, queue: DispatchQueue.global(qos: .userInitiated))
        source.setEventHandler { @Sendable in
            if name == SIGUSR1 { admission.terminate("local_stop") }
            else { admission.terminate() }
        }
        source.resume()
        return source
    }
}

@MainActor
func launch(path: String, desktop: Bool) throws -> Never {
    let state = try StateDirectory(path)
    // Serialize bootstrap consumption and socket ownership on the pinned directory inode.
    guard flock(state.fd, LOCK_EX | LOCK_NB) == 0 else { throw Failure("state_directory_busy") }
    let (host, key, blockedPages) = try state.consumeBootstrap()
    let handshake = Handshake(key: key, host: host.pid)
    let admission = Admission()
    let signals = stopSignals(for: admission)

    let app = desktop ? NSApplication.shared : nil
    let session: DesktopSession?
    if let app {
        try requireAccessoryPolicy(current: app.activationPolicy, set: app.setActivationPolicy)
        let ui = DesktopSession(admission: admission)
        app.delegate = ui
        session = ui
    } else {
        session = nil
    }

    DispatchQueue.global(qos: .userInitiated).async {
        let code: Int32
        do {
            try serve(listener: Listener(state: state), host: host, handshake: handshake,
                      admission: admission, desktop: session, blockedPages: blockedPages)
            code = 0
        } catch {
            let reason = (error as? Failure)?.code ?? "internal_error"
            FileHandle.standardError.write(Data("\(reason)\n".utf8))
            code = 1
        }
        signals.forEach { $0.cancel() }
        if let session { DispatchQueue.main.async { session.finish(code) } }
        else { exit(code) }
    }

    if let app { withExtendedLifetime(session) { app.run() } }
    dispatchMain()
}

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    #if SELF_TEST_BUILD
    if arguments == ["--self-test"] {
        try SelfTest.run()
        exit(0)
    }
    if arguments.count == 2, arguments[0] == "--self-test-handoff" {
        try SelfTest().cachedScreenHandoff(arguments[1])
        print("handoff cleanup complete")
        exit(0)
    }
    if arguments.count == 2, arguments[0] == "--self-test-server" {
        try MainActor.assumeIsolated { try launch(path: arguments[1], desktop: false) }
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
    if arguments == ["--publish-staged-upgrade"] {
        try publishStagedUpgrade(copy: Bundle.main.bundleURL.resolvingSymlinksInPath(),
                                 home: FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath())
        exit(0)
    }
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
    if arguments.count >= 3, arguments[0] == "--execute-approved", let parent = pid_t(arguments[2]), parent > 0 {
        try MainActor.assumeIsolated { try runApprovedExecution(path: arguments[1], parent: parent, blockedPages: BlockedPages(Array(arguments.dropFirst(3)))) }
    }
    if arguments.count == 2, arguments[0] == "--serve" {
        try MainActor.assumeIsolated { try launch(path: arguments[1], desktop: true) }
    }
    throw Failure("invalid_request")
    #endif
} catch {
    FileHandle.standardError.write(Data("\((error as? Failure)?.code ?? String(describing: error))\n".utf8))
    exit(1)
}
