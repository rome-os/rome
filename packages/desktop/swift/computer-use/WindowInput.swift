import AppKit
import Carbon.HIToolbox
import CoreGraphics
import Foundation

func occludingWindow(_ row: [String: Any], bounds: CGRect) -> Failure {
    Failure("window_occluded", occluder: WindowOccluder(row, bounds: bounds))
}

extension WindowOccluder {
    /// Nil when the Window Server row does not name its owner and window.
    init?(_ row: [String: Any], bounds: CGRect) {
        guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
              let layer = (row[kCGWindowLayer as String] as? NSNumber)?.int32Value,
              let window = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value, window != 0,
              let app = row[kCGWindowOwnerName as String] as? String, !app.isEmpty else { return nil }
        let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        self.init(pid: pid, bundleId: bundleId, app: app, layer: layer, window: window, bounds: bounds)
    }
}

struct WindowInput {
    enum Button: String, Sendable {
        case left, right, middle

        var button: CGMouseButton {
            switch self {
            case .left: .left
            case .right: .right
            case .middle: .center
            }
        }

        var events: (down: CGEventType, drag: CGEventType, up: CGEventType) {
            switch self {
            case .left: (.leftMouseDown, .leftMouseDragged, .leftMouseUp)
            case .right: (.rightMouseDown, .rightMouseDragged, .rightMouseUp)
            case .middle: (.otherMouseDown, .otherMouseDragged, .otherMouseUp)
            }
        }
    }

    enum Operation {
        case click(CGPoint, Button, Int)
        case drag(CGPoint, CGPoint, Button, Int)
        case scroll(CGPoint, Int32, Int32)
        case key(String)
        case text(String)
    }

    enum PointerFeedback: Equatable, Sendable {
        case move(CGPoint)
        case click(CGPoint, Button, Int)
        case dragStart(CGPoint, Button)
        case dragMove(CGPoint)
        case dragEnd(CGPoint)
        case dragCancel(CGPoint)
        case scroll(CGPoint, Int32, Int32)
        // Glide to the point so the cursor arrives at the deadline, given in system uptime.
        case approach(CGPoint, TimeInterval)

        var point: CGPoint {
            switch self {
            case .move(let point), .approach(let point, _), .click(let point, _, _), .dragStart(let point, _),
                 .dragMove(let point), .dragEnd(let point), .dragCancel(let point), .scroll(let point, _, _):
                return point
            }
        }
    }

    let operation: Operation
    var startPoint: CGPoint? {
        switch operation {
        case .click(let point, _, _), .drag(let point, _, _, _), .scroll(let point, _, _): return point
        case .key, .text: return nil
        }
    }

    let flags: CGEventFlags

    init?(action: String, args: ActionStep.Fields) throws {
        let modifiers: [String: CGEventFlags] = [
            "command": .maskCommand, "control": .maskControl, "option": .maskAlternate, "shift": .maskShift,
        ]
        func point(_ x: Double?, _ y: Double?) throws -> CGPoint {
            guard let x, let y, x.isFinite, y.isFinite else { throw Failure("invalid_value") }
            return CGPoint(x: x, y: y)
        }
        func button() throws -> Button {
            guard let button = Button(rawValue: args.button ?? "left") else { throw Failure("invalid_value") }
            return button
        }
        var names = args.modifiers ?? []

        switch action {
        case "click":
            let count = args.clickCount ?? 1
            guard (1...3).contains(count) else { throw Failure("invalid_value") }
            operation = .click(try point(args.x, args.y), try button(), count)
        case "drag":
            let steps = args.steps ?? 12
            guard (1...60).contains(steps) else { throw Failure("invalid_value") }
            operation = .drag(try point(args.x, args.y), try point(args.toX, args.toY), try button(), steps)
        case "key_press":
            guard let shortcut = args.key else { throw Failure("invalid_value") }
            var parts = shortcut.components(separatedBy: "+")
            if shortcut == "+" { parts = ["+"] }
            else if shortcut.hasSuffix("++") {
                parts = String(shortcut.dropLast(2)).components(separatedBy: "+") + ["+"]
            }
            guard let key = parts.popLast(), !key.isEmpty,
                  Self.keys[key.lowercased()] != nil || (key.count == 1 && key.utf16.count <= 16) else {
                throw Failure("invalid_value")
            }
            names = parts.map {
                let part = $0.lowercased()
                return ["cmd": "command", "ctrl": "control", "opt": "option"][part] ?? part
            }
            guard args.modifiers == nil else { throw Failure("invalid_value") }
            operation = .key(key)
        case "type_text":
            guard let text = args.text, (1...16_384).contains(text.utf8.count) else { throw Failure("invalid_value") }
            operation = .text(text)
        default:
            return nil
        }

        guard args.element == nil, args.value == nil, names.count <= 4, Set(names).count == names.count,
              !names.contains(where: { modifiers[$0] == nil }), action != "type_text" || names.isEmpty else {
            throw Failure("invalid_value")
        }
        flags = names.reduce(into: CGEventFlags()) { $0.formUnion(modifiers[$1] ?? []) }
    }

    init(scrollAt point: CGPoint, direction: ScrollDirection, viewport: CGSize) throws {
        let horizontal = direction.isHorizontal
        let extent = (horizontal ? viewport.width : viewport.height).rounded()
        guard let pixels = Int32(exactly: extent), pixels > 0 else { throw Failure("invalid_value") }
        let delta = direction == .up || direction == .left ? -pixels : pixels
        operation = .scroll(point, horizontal ? delta : 0, horizontal ? 0 : delta)
        flags = []
    }

    private static let keys: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "tab": 48, "escape": 53, "backspace": 51, "delete": 117, "space": 49,
        "up": 126, "down": 125, "left": 123, "right": 124, "home": 115, "end": 119, "page_up": 116, "page_down": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
        "f10": 109, "f11": 103, "f12": 111,
    ]

    @MainActor
    static func physicalKey(_ key: String, flags: CGEventFlags) -> (CGKeyCode, CGEventFlags)? {
        guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let property = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        defer { withExtendedLifetime(input) {} }
        let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
        guard let layout = CFDataGetBytePtr(data) else { return nil }
        let keyboard = UnsafeRawPointer(layout).assumingMemoryBound(to: UCKeyboardLayout.self)
        let keyboardType = UInt32(LMGetKbdType())
        let combinations: [(UInt32, CGEventFlags)] = [
            (0, []), (UInt32(shiftKey >> 8), .maskShift),
            (UInt32(optionKey >> 8), .maskAlternate), (UInt32((shiftKey | optionKey) >> 8), [.maskShift, .maskAlternate]),
        ]
        // Shortcut modifiers apply to the physical key named by the caller.
        let sought = flags.isEmpty ? key : key.lowercased()
        var chars = [UniChar](repeating: 0, count: 16)
        for (modifier, implied) in combinations {
            for code: CGKeyCode in 0..<128 {
                var dead: UInt32 = 0, length = 0
                if UCKeyTranslate(keyboard, code, UInt16(kUCKeyActionDown), modifier, keyboardType,
                                  OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, chars.count, &length, &chars) == noErr,
                   length > 0, String(decoding: chars.prefix(length), as: UTF16.self) == sought {
                    return (code, flags.union(implied))
                }
            }
        }
        return nil
    }

    static func global(_ point: CGPoint, in bounds: CGRect) throws -> CGPoint {
        guard validBounds(bounds), point.x.isFinite, point.y.isFinite,
              point.x >= 0, point.y >= 0, point.x < bounds.width, point.y < bounds.height else {
            throw Failure("window_coordinate_out_of_bounds")
        }
        let global = CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y)
        guard bounds.contains(global) else { throw Failure("window_coordinate_out_of_bounds") }
        return global
    }

    static func activeDisplayBounds() -> [CGRect]? {
        for _ in 0..<3 {
            var count: UInt32 = 0
            guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0, count < UInt32.max else { return nil }
            // A spare slot detects growth even when Quartz fills the supplied buffer.
            let capacity = Int(count) + 1
            var ids = [CGDirectDisplayID](repeating: 0, count: capacity)
            var actual: UInt32 = 0
            guard CGGetActiveDisplayList(UInt32(capacity), &ids, &actual) == .success, actual > 0 else { return nil }
            if Int(actual) >= capacity { continue }
            let bounds = ids.prefix(Int(actual)).map { CGDisplayBounds($0) }
            return bounds.allSatisfy(validBounds) ? bounds : nil
        }
        return nil
    }

    private static func dockProbePoints(overlap: CGRect, displays: [CGRect]) -> [CGPoint]? {
        guard !displays.isEmpty, displays.allSatisfy(validBounds) else { return nil }
        var probes: [CGPoint] = []
        for display in displays {
            let sub = overlap.intersection(display)
            if sub.isNull || sub.isEmpty { continue }
            let center = CGPoint(x: sub.midX, y: sub.midY)
            guard sub.contains(center) else { return nil }
            probes.append(center)
            // Edge midpoints catch a visible Dock bar without probing rounded corners.
            var edges: [CGPoint] = []
            if sub.width > 4 {
                let insetX = min(2, sub.width / 4)
                edges += [
                    CGPoint(x: sub.minX + insetX, y: sub.midY),
                    CGPoint(x: sub.maxX - insetX, y: sub.midY),
                ]
            }
            if sub.height > 4 {
                let insetY = min(2, sub.height / 4)
                edges += [
                    CGPoint(x: sub.midX, y: sub.minY + insetY),
                    CGPoint(x: sub.midX, y: sub.maxY - insetY),
                ]
            }
            guard edges.allSatisfy(sub.contains) else { return nil }
            probes += edges
        }
        return probes.isEmpty ? nil : probes
    }

    static func verifyStack(_ rows: [[String: Any]], target: WindowRow, point: CGPoint?,
                            refreshRows: () -> [[String: Any]]?,
                            isWindowServer: (pid_t) -> Bool,
                            trustedOverlay: ([String: Any]) -> Bool = TrustedRemoteOverlay.matches,
                            windowHit: (CGPoint) -> CGWindowID? = { _ in nil },
                            trustedDock: ([String: Any]) -> (() -> Bool)? = TrustedDockOverlay.verified,
                            notificationFrames: ([String: Any], CGRect) -> [CGRect]? = notificationBannerFrames,
                            displayBounds: () -> [CGRect]? = WindowInput.activeDisplayBounds,
                            executablePath: (pid_t) -> String? = WindowServerRows.executablePath) throws {
        guard target.pid > 0, target.pid != getpid(), target.id != 0, target.visible else {
            throw Failure("window_unavailable")
        }
        if let point, !target.bounds.contains(point) { throw Failure("window_coordinate_out_of_bounds") }
        func windowID(_ row: [String: Any]) -> CGWindowID? {
            (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        }
        func ownerPID(_ row: [String: Any]) -> pid_t? {
            (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
        }
        func windowLayer(_ row: [String: Any]) -> Int32? {
            (row[kCGWindowLayer as String] as? NSNumber)?.int32Value
        }
        func hasPositiveAlpha(_ row: [String: Any]) -> Bool {
            ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0
        }
        func matchingIndices(_ id: CGWindowID, in snapshot: [[String: Any]]) -> [Int] {
            snapshot.indices.filter { windowID(snapshot[$0]) == id }
        }
        func targetIndex(in snapshot: [[String: Any]]) -> Int? {
            let matches = matchingIndices(target.id, in: snapshot)
            guard matches.count == 1, let index = matches.first, ownerPID(snapshot[index]) == target.pid,
                  windowLayer(snapshot[index]) == target.layer, hasPositiveAlpha(snapshot[index]),
                  WindowServerRows.bounds(snapshot[index]) == target.bounds else { return nil }
            return index
        }
        guard let index = targetIndex(in: rows) else { throw Failure("window_unavailable") }

        func passesThroughDock(_ hitID: CGWindowID, at probe: CGPoint, in snapshot: [[String: Any]],
                               dockIndex: Int?, dockPID: pid_t, targetIndex: Int) -> Bool {
            if hitID == target.id { return true }
            let hits = matchingIndices(hitID, in: snapshot)
            guard let hitIndex = hits.first else { return dockIndex == nil }
            guard hits.count == 1 else { return false }
            guard hitIndex < targetIndex else { return dockIndex == nil }
            let hitRow = snapshot[hitIndex]
            let hitPID = ownerPID(hitRow)
            let hitLayer = windowLayer(hitRow)
            let ownLayeredWindow = point == nil && hitPID == target.pid &&
                hitLayer.map { $0 < CGWindowLevelForKey(.screenSaverWindow) } == true
            if let dockIndex, hitIndex <= dockIndex, !ownLayeredWindow { return false }
            let allowedHitLayer = hitLayer == 0 || ownLayeredWindow
            return allowedHitLayer && (hitPID ?? 0) > 0 && hitPID != dockPID &&
                hasPositiveAlpha(hitRow) && WindowServerRows.bounds(hitRow)?.contains(probe) == true
        }
        func intersectingBounds(_ row: [String: Any]) throws -> CGRect? {
            guard let bounds = WindowServerRows.bounds(row) else { throw Failure("window_occluded") }
            func intersectsTarget(_ frame: CGRect) -> Bool {
                !frame.isEmpty && (point.map(frame.contains) ?? target.bounds.intersects(frame))
            }
            guard intersectsTarget(bounds) else { return nil }
            // An empty list is a Notification Center overlay whose banners cannot be read.
            if let frames = notificationFrames(row, bounds) { return frames.first(where: intersectsTarget) }
            return bounds
        }
        func smallOwners(_ snapshot: [[String: Any]]) -> Set<pid_t> {
            point == nil ? SmallShieldWindows.owners(snapshot, executablePath: executablePath) : []
        }
        func allowsOverlap(_ row: [String: Any], pid: pid_t?, layer: Int32?, small: Set<pid_t>) -> Bool {
            // Normal windows can overlap without intercepting PID-directed events.
            if let pid, pid > 0, layer == 0 { return true }
            if pid == target.pid, point == nil, let layer, layer < CGWindowLevelForKey(.screenSaverWindow) { return true }
            // Keys go to the target's process, and a window this small hides nothing of it.
            // A pointer probe inside it still blocks: `small` is empty for pointer input.
            if let pid, let layer, layer >= CGShieldingWindowLevel(), small.contains(pid) { return true }
            return layer == CGWindowLevelForKey(.cursorWindow) &&
                row[kCGWindowOwnerName as String] as? String == "Window Server" && pid.map(isWindowServer) == true
        }

        typealias DockHit = (probe: CGPoint, hitID: CGWindowID)
        var exemptedDocks: [CGWindowID: (pid: pid_t, bounds: CGRect, hits: [DockHit], recheck: () -> Bool)] = [:]
        var verifiedDockPIDs: [pid_t: () -> Bool] = [:]
        var acceptedOverlays: [CGWindowID: (pid: pid_t?, layer: Int32?, bounds: CGRect)] = [:]
        let small = smallOwners(rows)
        for (rowIndex, row) in rows[..<index].enumerated() {
            guard let bounds = try intersectingBounds(row) else { continue }
            let pid = ownerPID(row), layer = windowLayer(row)
            if allowsOverlap(row, pid: pid, layer: layer, small: small) { continue }
            if trustedOverlay(row) {
                let overlap = target.bounds.intersection(bounds)
                // Keyboard ownership is checked separately against the focused AX root.
                if windowHit(point ?? CGPoint(x: overlap.midX, y: overlap.midY)) == target.id {
                    if let id = windowID(row), id != 0, matchingIndices(id, in: rows).count == 1 {
                        acceptedOverlays[id] = (pid, layer, bounds)
                    }
                    continue
                }
            }
            guard let pid, pid > 0, layer == CGWindowLevelForKey(.dockWindow),
                  let dockID = windowID(row), dockID != 0, matchingIndices(dockID, in: rows).count == 1
            else { throw occludingWindow(row, bounds: bounds) }
            let recheck: () -> Bool
            if let existing = verifiedDockPIDs[pid] {
                guard existing() else { throw Failure("window_occluded") }
                recheck = existing
            } else {
                guard let verified = trustedDock(row) else { throw occludingWindow(row, bounds: bounds) }
                verifiedDockPIDs[pid] = verified
                recheck = verified
            }
            let probes: [CGPoint]
            if let point {
                probes = [point]
            } else {
                guard let displays = displayBounds(),
                      let displayProbes = dockProbePoints(overlap: target.bounds.intersection(bounds), displays: displays)
                else { throw Failure("window_occluded") }
                probes = displayProbes
            }
            var hits: [DockHit] = []
            for probe in probes {
                guard let hitID = windowHit(probe), hitID != 0 else { throw Failure("window_occluded") }
                guard passesThroughDock(hitID, at: probe, in: rows, dockIndex: rowIndex, dockPID: pid, targetIndex: index) else {
                    let matches = matchingIndices(hitID, in: rows)
                    guard matches.count == 1, let hitIndex = matches.first, hitIndex < index,
                          let hitBounds = WindowServerRows.bounds(rows[hitIndex]), !hitBounds.isEmpty
                    else { throw Failure("window_occluded") }
                    throw occludingWindow(rows[hitIndex], bounds: hitBounds)
                }
                hits.append((probe, hitID))
            }
            exemptedDocks[dockID] = (pid, bounds, hits, recheck)
        }

        guard !exemptedDocks.isEmpty else { return }
        guard let freshRows = refreshRows(), let freshTargetIndex = targetIndex(in: freshRows)
        else { throw Failure("window_occluded") }
        for (dockID, dock) in exemptedDocks {
            let matches = matchingIndices(dockID, in: freshRows)
            let dockIndex = matches.first
            if let dockIndex {
                let freshRow = freshRows[dockIndex]
                guard matches.count == 1, ownerPID(freshRow) == dock.pid,
                      windowLayer(freshRow) == CGWindowLevelForKey(.dockWindow),
                      WindowServerRows.bounds(freshRow) == dock.bounds, dock.recheck()
                else { throw Failure("window_occluded") }
            }
            for (probe, hitID) in dock.hits {
                guard passesThroughDock(hitID, at: probe, in: freshRows,
                                        dockIndex: dockIndex, dockPID: dock.pid, targetIndex: freshTargetIndex)
                else { throw Failure("window_occluded") }
            }
        }
        let freshSmall = smallOwners(freshRows)
        for row in freshRows[..<freshTargetIndex] {
            guard let bounds = try intersectingBounds(row) else { continue }
            let id = windowID(row), pid = ownerPID(row), layer = windowLayer(row)
            if let id, exemptedDocks[id] != nil { continue }
            if allowsOverlap(row, pid: pid, layer: layer, small: freshSmall) { continue }
            if let id, let accepted = acceptedOverlays[id], accepted.pid == pid, accepted.layer == layer,
               accepted.bounds == bounds, matchingIndices(id, in: freshRows).count == 1, trustedOverlay(row) {
                continue
            }
            throw occludingWindow(row, bounds: bounds)
        }
    }

    static func releaseDrag(_ event: CGEvent, identity: ProcessIdentity, post: (CGEvent) throws -> Void) throws {
        try identity.verify()
        try post(event)
    }

    static func unicodePayloads(_ character: Character) -> [[UniChar]] {
        let units = Array(character.utf16)
        // Keep a grapheme intact when it fits in the event's Unicode payload.
        if units.count <= 16 { return [units] }
        return character.unicodeScalars.map { Array(String($0).utf16) }
    }

    static let textBatchPause: TimeInterval = 0.004

    // send validates before dispatching a batch. release can run after send rejects the drag.
    func execute(window: WindowRow, locate: (CGPoint) throws -> CGPoint,
                 lookupKey: (String, CGEventFlags) -> (CGKeyCode, CGEventFlags)?,
                 send: (CGPoint?, [CGEvent]) throws -> Void, release: (CGEvent) throws -> Void,
                 approach: (CGPoint) throws -> Void = { _ in },
                 onPointer: (PointerFeedback) -> Void = { _ in },
                 pace: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) throws {
        guard let source = CGEventSource(stateID: .privateState) else { throw Failure("action_rejected") }
        var eventNumber = Int.random(in: 1...1_000_000_000)
        func mouse(_ type: CGEventType, at point: CGPoint, button: Button = .left, count: Int = 0) throws -> CGEvent {
            // Bridging to Quartz flips the input Y against the main display. Keep the encoded
            // position window-local so AppKit can hit-test the named window on receipt.
            let location = CGPoint(x: point.x - window.bounds.minX,
                                   y: CGDisplayBounds(CGMainDisplayID()).height - (point.y - window.bounds.minY))
            guard let kind = NSEvent.EventType(rawValue: UInt(type.rawValue)),
                  let event = NSEvent.mouseEvent(with: kind, location: location,
                                                 modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags.rawValue)),
                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(window.id),
                                                 context: nil, eventNumber: eventNumber, clickCount: count,
                                                 pressure: count == 0 || type == button.events.up ? 0 : 1)?.cgEvent else {
                throw Failure("action_rejected")
            }
            event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.button.rawValue))
            return event
        }
        func key(_ code: CGKeyCode, flags: CGEventFlags, chars: [UniChar] = []) throws -> [CGEvent] {
            try [true, false].map { down in
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
                    throw Failure("action_rejected")
                }
                event.flags = flags
                if !chars.isEmpty {
                    chars.withUnsafeBufferPointer {
                        event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress)
                    }
                }
                return event
            }
        }

        switch operation {
        case .click(let local, let button, let count):
            let point = try locate(local)
            try approach(point)
            for index in 1...count {
                try send(point, [mouse(button.events.down, at: point, button: button, count: index),
                                 mouse(button.events.up, at: point, button: button, count: index)])
                onPointer(.click(point, button, index))
                eventNumber += 1
            }
        case .drag(let from, let to, let button, let steps):
            let start = try locate(from), end = try locate(to)
            try approach(start)
            try send(end, [])
            var up = try mouse(button.events.up, at: start, button: button, count: 1)
            try send(start, [mouse(button.events.down, at: start, button: button, count: 1)])
            onPointer(.dragStart(start, button))
            var lastPoint = start
            do {
                for step in 1...steps {
                    let fraction = CGFloat(step) / CGFloat(steps)
                    let point = step == steps ? end : CGPoint(x: start.x + (end.x - start.x) * fraction,
                                                             y: start.y + (end.y - start.y) * fraction)
                    Thread.sleep(forTimeInterval: 0.008)
                    let nextUp = try mouse(button.events.up, at: point, button: button, count: 1)
                    try send(point, [mouse(button.events.drag, at: point, button: button, count: 1)])
                    up = nextUp
                    lastPoint = point
                    onPointer(.dragMove(point))
                }
                try send(end, [up])
            } catch {
                try? release(up)
                onPointer(.dragCancel(lastPoint))
                throw error
            }
            onPointer(.dragEnd(end))
        case .scroll(let local, let x, let y):
            let point = try locate(local)
            guard let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                      wheel1: -y, wheel2: -x, wheel3: 0) else { throw Failure("action_rejected") }
            try approach(point)
            let event = try mouse(.mouseMoved, at: point)
            // The wheel initializer has no window number parameter. Keep the AppKit routing
            // information and copy the deltas from a Core Graphics wheel event.
            event.type = .scrollWheel
            for field in [CGEventField.scrollWheelEventIsContinuous, .scrollWheelEventDeltaAxis1, .scrollWheelEventDeltaAxis2,
                          .scrollWheelEventPointDeltaAxis1, .scrollWheelEventPointDeltaAxis2,
                          .scrollWheelEventFixedPtDeltaAxis1, .scrollWheelEventFixedPtDeltaAxis2,
                          .scrollWheelEventMomentumPhase, .scrollWheelEventScrollPhase] {
                event.setIntegerValueField(field, value: wheel.getIntegerValueField(field))
            }
            try send(point, [event])
            onPointer(.scroll(point, x, y))
        case .key(let name):
            if let code = Self.keys[name.lowercased()] {
                try send(nil, key(code, flags: flags))
            } else if let (code, effectiveFlags) = lookupKey(name, flags) {
                try send(nil, key(code, flags: effectiveFlags))
            } else {
                guard flags.isEmpty else { throw Failure("key_unavailable") }
                try send(nil, key(0, flags: [], chars: Array(name.utf16)))
            }
        case .text(let text):
            var events: [CGEvent] = []
            var sent = false
            func flush() throws {
                // Back-to-back batches can overrun a web view's key queue and drop or reorder characters.
                if sent { pace(Self.textBatchPause) }
                try send(nil, events)
                events.removeAll(keepingCapacity: true)
                sent = true
            }
            // Some apps consume only the first character of each key event.
            for character in text {
                for payload in Self.unicodePayloads(character) {
                    events += try key(0, flags: [], chars: payload)
                    if events.count == 32 { try flush() }
                }
            }
            if !events.isEmpty { try flush() }
        }
    }
}
