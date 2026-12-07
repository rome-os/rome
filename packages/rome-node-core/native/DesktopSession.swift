import AppKit
import Darwin.libproc
import Foundation

enum WindowOcclusion {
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

    static func bounds(_ row: [String: Any]) -> CGRect? {
        guard let dictionary = row[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary),
              [bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height].allSatisfy(\.isFinite),
              bounds.size.width >= 0, bounds.size.height >= 0 else { return nil }
        return bounds
    }
}

func auditDisplayValue(_ text: String) -> String {
    var visible = ""
    for scalar in text.unicodeScalars {
        if scalar == "\\" {
            visible += "\\\\"
            continue
        }
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator:
            visible += "\\u{\(String(scalar.value, radix: 16))}"
        default:
            visible.unicodeScalars.append(scalar)
        }
    }
    return visible
}

enum TerminationPolicy {
    private static let systemSettingsPaths: Set<String> = Set([
        "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex/Contents/MacOS/SecurityPrivacyExtension",
        "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
    ].compactMap(canonicalPath))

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
                                     executablePath: (pid_t) -> String? = WindowOcclusion.executablePath) -> Bool {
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

    // Every other quit ends the helper. onQuit exits the process, so a later quit needs no reply.
    static func reply(for event: NSAppleEventDescriptor?,
                      senderPID: (NSAppleEventDescriptor) -> pid_t? = senderPID(for:),
                      executablePath: (pid_t) -> String? = WindowOcclusion.executablePath,
                      checkScreenRecording: @escaping @Sendable () -> Bool = { ScreenRecordingProbe.read()?.screenRecording == true },
                      schedule: (@escaping @Sendable () -> Void) -> Void = { DispatchQueue.global(qos: .userInitiated).async(execute: $0) },
                      replyTerminate: @escaping @Sendable (Bool) -> Void = { shouldTerminate in
                          DispatchQueue.main.async { NSApplication.shared.reply(toApplicationShouldTerminate: shouldTerminate) }
                      },
                      onQuit: @escaping @Sendable () -> Void) -> NSApplication.TerminateReply {
        guard isSystemSettingsQuit(event, senderPID: senderPID, executablePath: executablePath) else {
            onQuit()
            return .terminateLater
        }
        // Only cancel a System Settings Quit when a fresh TCC probe confirms Screen Recording is currently granted.
        // If the guardian turned Screen Recording off (or the probe fails), the helper quits.
        schedule {
            if checkScreenRecording() { replyTerminate(false) } else { onQuit() }
        }
        return .terminateLater
    }
}

// The menu bar shows when Rome is in control and lets the person stop it, turn Computer Use off,
// or revoke Allow any caller.
@MainActor
final class DesktopSession: NSObject, NSApplicationDelegate {
    private let broker: AccessBroker
    private let locale = resolveLocale(requested: nil, preferred: Locale.preferredLanguages)
    private var statusItem: NSStatusItem?
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    init(broker: AccessBroker) {
        self.broker = broker
        super.init()
        let asleep: @Sendable (Notification) -> Void = { _ in broker.sleep() }
        let workspace = NSWorkspace.shared.notificationCenter
        // Do not observe NSWorkspace.willPowerOffNotification here: AppKit posts it on kAEReallyLogOut
        // even when SecurityPrivacyExtension sends Quit & Reopen.
        observers = [
            NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
            NSWorkspace.screensDidSleepNotification,
        ].map { (workspace, workspace.addObserver(forName: $0, object: nil, queue: nil, using: asleep)) }
        let distributed = DistributedNotificationCenter.default()
        observers.append((distributed, distributed.addObserver(forName: Notification.Name("com.apple.screenIsLocked"),
                                                               object: nil, queue: nil, using: asleep)))
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // System Settings "Quit & Reopen" sends a Quit AppleEvent to every instance of the helper bundle.
        let broker = self.broker
        return TerminationPolicy.reply(for: NSAppleEventManager.shared().currentAppleEvent) {
            broker.shutdown()
            DispatchQueue.main.async { exit(0) }
        }
    }

    func update(_ status: BrokerStatus) {
        guard status.leaseActive || status.switchOn || status.allowAnyCaller else {
            if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }
            statusItem = nil
            return
        }
        let item = statusItem ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem = item
        item.button?.title = locale[status.leaseActive ? .inControl : .menuTitle]
        item.menu = makeMenu(status)
    }

    func makeMenu(_ status: BrokerStatus) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        func add(_ text: HelperLocale.Text, _ action: Selector?, enabled: Bool = true) {
            let item = menu.addItem(withTitle: locale[text], action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = enabled && action != nil
        }
        if status.leaseActive {
            add(.inControl, nil)
            add(.stop, #selector(stop))
            menu.addItem(.separator())
        }
        add(.turnOff, #selector(turnOff), enabled: status.switchOn)
        add(.revokeAnyCaller, #selector(revokeAnyCaller), enabled: status.allowAnyCaller)
        return menu
    }

    @objc private func stop() { broker.stop() }

    @objc private func turnOff() { broker.turnSwitchOff() }

    @objc private func revokeAnyCaller() { broker.revokeAnyCaller() }
}
