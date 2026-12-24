import AppKit
import Darwin.libproc
import Foundation

/// Reads the Window Server's window list: who owns a window and where it is.
enum WindowServerRows {
    private static let windowServerPath = canonicalPath("/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer")

    static func isWindowServer(_ pid: pid_t) -> Bool {
        guard let path = windowServerPath else { return false }
        // A process name alone does not authenticate the Window Server.
        return executablePath(pid) == path
    }

    static func executablePath(_ pid: pid_t) -> String? {
        var bytes = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let length = proc_pidpath(pid, &bytes, UInt32(bytes.count))
        guard length > 0 else { return nil }
        return String(bytes: bytes.prefix(Int(length)), encoding: .utf8)
    }

    /// Window Server can list a window for a moment after its owner exits.
    static func hasExited(_ pid: pid_t) -> Bool {
        // kill(pid, 0) still finds a zombie. A short buffer fails with ENOMEM before the lookup.
        var bytes = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        errno = 0
        return proc_pidpath(pid, &bytes, UInt32(bytes.count)) <= 0 && errno == ESRCH
    }

    static func bounds(_ row: [String: Any]) -> CGRect? {
        guard let dictionary = row[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary),
              [bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height].allSatisfy(\.isFinite),
              bounds.size.width >= 0, bounds.size.height >= 0 else { return nil }
        return bounds
    }
}

enum TerminationPolicy {
    private static let systemSettingsPaths: Set<String> = Set([
        "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex/Contents/MacOS/SecurityPrivacyExtension",
        "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
    ].compactMap(canonicalPath))
    private static let systemQuitReasons: Set<OSType> = [
        OSType(kAELogOut),
        OSType(kAEReallyLogOut),
        OSType(kAERestart),
        OSType(kAEShutDown),
        OSType(kAEShowRestartDialog),
        OSType(kAEShowShutdownDialog),
    ]

    static func senderPID(for event: NSAppleEventDescriptor) -> pid_t? {
        if let tokenData = event.attributeDescriptor(forKeyword: AEKeyword(keySenderAuditTokenAttr))?.data,
           tokenData.count == MemoryLayout<audit_token_t>.size {
            let token = tokenData.withUnsafeBytes { $0.load(as: audit_token_t.self) }
            let pid = pid_t(bitPattern: token.val.5)
            if pid > 0 { return pid }
        }
        if let pid = event.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value, pid > 0 {
            return pid
        }
        return nil
    }

    static func isSystemSettingsQuit(_ event: NSAppleEventDescriptor?,
                                     senderPID: (NSAppleEventDescriptor) -> pid_t? = senderPID(for:),
                                     executablePath: (pid_t) -> String? = WindowServerRows.executablePath) -> Bool {
        // System Settings "Quit & Reopen" sends kAEQuitApplication (often with kAEQuitReason = kAEReallyLogOut)
        // from SecurityPrivacyExtension or System Settings. Ignore only confirmed System Settings quits so real
        // logout, restart, shutdown, and ordinary user quits (Activity Monitor, osascript) are never blocked.
        guard let event,
              let sender = senderPID(event),
              let path = executablePath(sender),
              let resolved = canonicalPath(path) else {
            return false
        }
        return systemSettingsPaths.contains(resolved)
    }

    static func quitReason(for event: NSAppleEventDescriptor?) -> String {
        if let reason = event?.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason))?.enumCodeValue,
           systemQuitReasons.contains(reason) {
            return "console_unavailable"
        }
        return "local_stop"
    }

    static func reply(for event: NSAppleEventDescriptor?, terminateNow: Bool = false,
                      senderPID: (NSAppleEventDescriptor) -> pid_t? = senderPID(for:),
                      executablePath: (pid_t) -> String? = WindowServerRows.executablePath,
                      checkScreenRecording: @escaping @Sendable () -> Bool = { ScreenRecordingProbe.read()?.screenRecording == true },
                      schedule: (@escaping @Sendable () -> Void) -> Void = { DispatchQueue.global(qos: .userInitiated).async(execute: $0) },
                      replyTerminate: @escaping @Sendable (Bool) -> Void = { shouldTerminate in
                          DispatchQueue.main.async { NSApplication.shared.reply(toApplicationShouldTerminate: shouldTerminate) }
                      },
                      onQuit: @escaping @Sendable (String) -> Void) -> NSApplication.TerminateReply {
        guard isSystemSettingsQuit(event, senderPID: senderPID, executablePath: executablePath) else {
            onQuit(quitReason(for: event))
            return terminateNow ? .terminateNow : .terminateLater
        }
        // Only cancel a System Settings Quit when a fresh TCC probe confirms Screen Recording is currently granted.
        // If the guardian turned Screen Recording off (or the probe fails), terminate the session cleanly.
        schedule {
            if checkScreenRecording() {
                replyTerminate(false)
            } else {
                onQuit("local_stop")
                if terminateNow { replyTerminate(true) }
            }
        }
        return .terminateLater
    }
}

@MainActor
final class DesktopSession: NSObject, NSApplicationDelegate {
    private let admission: Admission
    private var workspaceObservers: [NSObjectProtocol] = []
    private var lockObserver: NSObjectProtocol?

    init(admission: Admission) {
        self.admission = admission
        super.init()
        let unavailable: @Sendable (Notification) -> Void = { _ in
            admission.terminate("console_unavailable")
        }
        let workspace = NSWorkspace.shared.notificationCenter
        // Do not observe NSWorkspace.willPowerOffNotification here: AppKit posts it on kAEReallyLogOut
        // even when SecurityPrivacyExtension sends Quit & Reopen. Genuine logout, restart, shutdown,
        // and ordinary user quits are handled via applicationShouldTerminate after filtering out
        // System Settings Quit & Reopen.
        workspaceObservers = [
            NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
            NSWorkspace.screensDidSleepNotification,
        ].map { workspace.addObserver(forName: $0, object: nil, queue: nil, using: unavailable) }
        lockObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: nil, using: unavailable)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // System Settings "Quit & Reopen" sends a Quit AppleEvent to all instances of the helper bundle.
        // Active sessions cancel only confirmed System Settings quits when a fresh probe verifies Screen Recording is still granted.
        let admission = self.admission
        return TerminationPolicy.reply(for: NSAppleEventManager.shared().currentAppleEvent) { reason in
            admission.terminate(reason)
        }
    }

    /// The helper shows nothing of its own: macOS shows its capture indicator while a window is bound.
    func consoleFailure() -> Failure? {
        DesktopAccess.consoleFailure(Windows.onScreen())
    }

    func finish(_ code: Int32) {
        workspaceObservers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        if let lockObserver { DistributedNotificationCenter.default().removeObserver(lockObserver) }
        exit(code)
    }
}
