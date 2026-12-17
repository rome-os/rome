import AppKit
import ApplicationServices
import Darwin
import Foundation
import ScreenCaptureKit

/// The Rome Mac app's bundle identifier. The helper runs inside the app, so macOS checks the app's grants.
let bundleIdentifier = "com.rome.desktop"

/// The connection to the Rome Mac app, which starts the helper with a socket on this descriptor.
let hostDescriptor: Int32 = 3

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

/// Serves the Rome Mac app over `link` until the app closes it, or the session stops.
@MainActor
func serve(link: Int32, desktop: Bool) throws -> Never {
    var info = stat()
    guard fstat(link, &info) == 0, info.st_mode & S_IFMT == S_IFSOCK else { throw Failure("invalid_request") }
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
        let hub = HelperHub(link: link, admission: admission, desktop: session)
        hub.run()
        signals.forEach { $0.cancel() }
        if let session { DispatchQueue.main.async { session.finish(0) } }
        else { exit(0) }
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
    if arguments == ["--self-test-serve"] {
        try MainActor.assumeIsolated { try serve(link: hostDescriptor, desktop: false) }
    }
    if arguments == ["--self-test-window"] {
        MainActor.assumeIsolated { SelfTest.showWindow() }
    }
    throw Failure("desktop_disabled")
    #else
    let setup = try arguments.first == "--setup-permissions"
        ? PermissionSetupRequest(arguments, preferred: Locale.preferredLanguages) : nil
    if arguments == ["--check-permissions"] { alarm(2) }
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
    if arguments == ["--prewarm-screen-capture"] {
        // The guide starts this only after Screen Recording is on. macOS may hold the call on its consent alert.
        alarm(120)
        guard CGPreflightScreenCaptureAccess() else { exit(1) }
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { _, _ in exit(0) }
        dispatchMain()
    }
    if arguments == ["--serve"] {
        try MainActor.assumeIsolated { try serve(link: hostDescriptor, desktop: true) }
    }
    throw Failure("invalid_request")
    #endif
} catch {
    FileHandle.standardError.write(Data("\((error as? Failure)?.code ?? String(describing: error))\n".utf8))
    exit(1)
}
