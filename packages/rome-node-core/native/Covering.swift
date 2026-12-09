import AppKit
import CoreGraphics

/// A window of another process that lies above the bound window and overlaps it.
/// Layers at and above the Dock's hold global surfaces and screen shields, which never cover.
enum Covering {
    static func row(_ row: [String: Any], over window: WindowRow) -> WindowRow? {
        guard let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id != 0, id != window.id,
              let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
              pid != window.pid, pid != getpid(),
              let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value,
              (0..<CGWindowLevelForKey(.dockWindow)).contains(layer),
              ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0,
              let bounds = WindowServerRows.bounds(row), validBounds(bounds.intersection(window.bounds))
        else { return nil }
        return WindowRow(id: id, pid: pid, bounds: bounds, title: row[kCGWindowName as String] as? String, layer: layer)
    }

    /// Pass Core Graphics rows in their front-to-back order. The result keeps that order.
    static func rows(_ rows: [[String: Any]], over window: WindowRow) -> [WindowRow] {
        guard let index = rows.firstIndex(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == window.id })
        else { return [] }
        return rows[..<index].compactMap { row($0, over: window) }
    }

    /// The windows a screenshot shows over the bound window: the window itself and every window above
    /// it that overlaps it below the screen shields, except the helper's own and hidden ones.
    static func area(_ rows: [[String: Any]], window: WindowRow, hidden: (pid_t) -> Bool) -> [CGWindowID] {
        guard let index = rows.firstIndex(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == window.id })
        else { return [] }
        let above = rows[..<index].compactMap { row -> CGWindowID? in
            guard let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id != 0,
                  let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0, pid != getpid(),
                  let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value,
                  layer < CGWindowLevelForKey(.screenSaverWindow),
                  ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0,
                  let bounds = WindowServerRows.bounds(row), validBounds(bounds.intersection(window.bounds)),
                  pid == window.pid || !hidden(pid) else { return nil }
            return id
        }
        return above + [window.id]
    }

    /// macOS's own dialogs come from background processes inside the system volume.
    static func kind(regularApp: Bool, executable: String?) -> String {
        let systemPaths = ["/System/", "/usr/libexec/", "/usr/bin/", "/usr/sbin/", "/bin/", "/sbin/"]
        guard !regularApp, let executable, systemPaths.contains(where: executable.hasPrefix) else { return "app" }
        return "system"
    }

    static func kind(_ pid: pid_t) -> String {
        kind(regularApp: NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular,
             executable: WindowServerRows.executablePath(pid))
    }

    /// A protected app's covering window gets no title, no tree and no input. Its pane is not read,
    /// so System Settings counts as protected.
    static func isProtected(_ pid: pid_t) -> Bool {
        BlockedApps.blocked(bundleID: NSRunningApplication(processIdentifier: pid)?.bundleIdentifier, settingsPane: { .unknown })
    }

    /// The current row of the covering window whose tree holds `node`, while that window still covers.
    static func holder<Node: Hashable>(of node: Node, in trees: [(row: WindowRow, root: Node)], current: [WindowRow],
                                       owner: (Node) -> pid_t?, ancestry: (Node) -> [Node]) -> WindowRow? {
        let path = ancestry(node)
        for tree in trees where owner(node) == tree.row.pid && path.contains(tree.root) {
            return current.first { $0.id == tree.row.id && $0.pid == tree.row.pid && $0.bounds == tree.row.bounds }
        }
        return nil
    }
}
