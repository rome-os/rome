import AppKit
import Darwin
import os

/// Background input through private Window Server (SkyLight) functions.
///
/// A click on a background app makes AppKit activate the app and raise the window. An activation
/// record makes only the target process act as active, so the click lands without a front-process
/// switch or a raise. The recipe follows open-codex-computer-use, which derives it from cua-driver
/// and yabai (all MIT). Every part is needed: without the primer click and both delivery channels,
/// Chromium drops the click or the window still comes forward.
///
/// The functions are undocumented. The helper resolves them at run time and keeps its public event
/// path when any of them is missing or Window Server refuses a record.
struct SkyLight {
    let postRecord: (pid_t, [UInt8]) -> Int32
    let postEvent: (CGEvent, pid_t) -> Void
    let setField: (CGEvent, UInt32, Int64) -> Void
    let setWindowLocation: (CGEvent, CGPoint) -> Void

    static let log = Logger(subsystem: bundleIdentifier, category: "input")
    static let shared: SkyLight? = resolve()

    static let symbols = ["SLPSPostEventRecordTo", "GetProcessForPID", "SLEventPostToPid",
                          "SLEventSetIntegerValueField", "CGEventSetWindowLocation"]

    static func resolve(_ symbol: (String) -> UnsafeMutableRawPointer? = symbol) -> SkyLight? {
        let found = symbols.map(symbol)
        let missing = zip(symbols, found).filter { $0.1 == nil }.map(\.0)
        guard missing.isEmpty else {
            log.error("Private input functions are missing: \(missing.joined(separator: ", "), privacy: .public). Using public events.")
            return nil
        }
        typealias PostRecord = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32
        typealias ProcessForPID = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
        typealias PostToPid = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Void
        typealias SetField = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void
        typealias SetLocation = @convention(c) (UnsafeMutableRawPointer, Double, Double) -> Void
        let post = unsafeBitCast(found[0]!, to: PostRecord.self)
        let process = unsafeBitCast(found[1]!, to: ProcessForPID.self)
        let postToPid = unsafeBitCast(found[2]!, to: PostToPid.self)
        let setField = unsafeBitCast(found[3]!, to: SetField.self)
        let setLocation = unsafeBitCast(found[4]!, to: SetLocation.self)
        func raw(_ event: CGEvent) -> UnsafeMutableRawPointer { Unmanaged.passUnretained(event).toOpaque() }
        return SkyLight(postRecord: { pid, record in
            var psn = [UInt32](repeating: 0, count: 2)
            let status = psn.withUnsafeMutableBytes { process(pid, $0.baseAddress!) }
            guard status == 0 else { return status }
            return psn.withUnsafeBytes { psn in record.withUnsafeBufferPointer { post(psn.baseAddress!, $0.baseAddress!) } }
        }, postEvent: { event, pid in postToPid(pid, raw(event)) },
           setField: { event, field, value in setField(raw(event), field, value) },
           setWindowLocation: { event, point in setLocation(raw(event), point.x, point.y) })
    }

    private static let framework = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)

    private static func symbol(_ name: String) -> UnsafeMutableRawPointer? {
        if let framework, let found = dlsym(framework, name) { return found }
        return dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) // RTLD_DEFAULT
    }

    private static func record(window: CGWindowID) -> [UInt8] {
        var record = [UInt8](repeating: 0, count: 0xF8)
        record[0x04] = 0xF8
        withUnsafeBytes(of: window.littleEndian) { record.replaceSubrange(0x3C..<0x40, with: $0) }
        return record
    }

    static func activation(window: CGWindowID, active: Bool) -> [UInt8] {
        var record = record(window: window)
        record[0x08] = 0x0D
        record[0x8A] = active ? 0x01 : 0x02
        return record
    }

    /// yabai's key-window record pair. After an activation record, AppKit makes the window key inside the app.
    static func keyWindow(window: CGWindowID) -> [[UInt8]] {
        var record = record(window: window)
        record[0x3A] = 0x10
        record.replaceSubrange(0x20..<0x30, with: repeatElement(0xFF, count: 0x10))
        return ([0x01, 0x02] as [UInt8]).map { kind in
            var copy = record
            copy[0x08] = kind
            return copy
        }
    }

    /// The click state and modifiers of a single left click batch, the only input that takes this path.
    static func leftClick(_ events: [CGEvent]) -> (state: Int64, flags: CGEventFlags)? {
        guard events.map(\.type) == [.leftMouseDown, .leftMouseUp] else { return nil }
        return (events[0].getIntegerValueField(.mouseEventClickState), events[0].flags)
    }

    /// Sends one left click to a window at a global point. Returns false before sending anything
    /// if the events cannot be built or Window Server refuses the activation record.
    /// `dispatch` wraps each post, so the caller's lock covers no pause. `check` runs before the
    /// activation and before the mouse-down. After a failure, a pressed button is released and the
    /// activation ends without going through `dispatch`.
    func click(pid: pid_t, window: WindowRow, at point: CGPoint, state: Int64, flags: CGEventFlags, frontmost: pid_t?,
               check: () throws -> Void = {}, dispatch: (() -> Void) throws -> Void = { $0() },
               post: @escaping (CGEvent, pid_t) -> Void = { $0.postToPid($1) },
               sleep: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) throws -> Bool {
        guard let source = CGEventSource(stateID: .hidSystemState) else { return false }
        let local = CGPoint(x: point.x - window.bounds.minX, y: point.y - window.bounds.minY)
        let primer = CGPoint(x: -1, y: -1)
        let group = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)
        // A move to the target, a primer click outside every window, then the click itself.
        let steps: [(type: CGEventType, target: Bool, state: Int64, phase: Int64, pause: TimeInterval)] = [
            (.mouseMoved, true, 0, 2, 0.015), (.leftMouseDown, false, 1, 1, 0.001), (.leftMouseUp, false, 1, 2, 0.1),
            (.leftMouseDown, true, state, 3, 0.001), (.leftMouseUp, true, state, 3, 0),
        ]
        var events: [(CGEvent, TimeInterval)] = []
        for step in steps {
            guard let event = CGEvent(mouseEventSource: source, mouseType: step.type,
                                      mouseCursorPosition: step.target ? point : primer, mouseButton: .left) else { return false }
            event.flags = step.target && step.type != .mouseMoved ? flags : []
            let id = Int64(window.id)
            for (field, value) in [(0, step.phase), (1, step.state), (3, 0), (7, 3), (40, Int64(pid)), (51, id),
                                   (58, group), (91, id), (92, id)] as [(UInt32, Int64)] {
                setField(event, field, value)
            }
            setWindowLocation(event, step.target ? local : primer)
            events.append((event, step.pause))
        }
        let activate = frontmost != pid
        if activate {
            try check()
            var status: Int32 = 0
            try dispatch { status = postRecord(pid, Self.activation(window: window.id, active: true)) }
            guard status == 0 else {
                Self.log.error("Window Server refused the activation record (\(status, privacy: .public)). Using public events.")
                return false
            }
        }
        func send(_ event: CGEvent) {
            postEvent(event, pid)
            post(event, pid)
        }
        var release: CGEvent?
        do {
            if activate { sleep(0.01) }
            for (index, (event, pause)) in events.enumerated() {
                if index == 3 { try check() }
                try dispatch { send(event) }
                release = event.type == .leftMouseDown ? events[index + 1].0 : nil
                if pause > 0 { sleep(pause) }
            }
        } catch {
            if let release { send(release) }
            if activate { deactivate(pid: pid, window: window.id) }
            throw error
        }
        if activate {
            // Delivery is asynchronous. Chromium needs the active state until it handles the mouse-up.
            sleep(0.1)
            deactivate(pid: pid, window: window.id)
        }
        return true
    }

    /// Makes a window the key window inside a background app without raising it, then ends the
    /// activation. Returns false if Window Server refuses a record. It waits for the focus change
    /// outside `dispatch` for up to 300 ms and never past the deadline.
    func makeKey(pid: pid_t, window: CGWindowID, until focused: () -> Bool, deadline: TimeInterval,
                 now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                 dispatch: (() -> Void) throws -> Void = { $0() },
                 sleep: (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) throws -> Bool {
        var status: Int32 = 0
        try dispatch { status = postRecord(pid, Self.activation(window: window, active: true)) }
        guard status == 0 else {
            Self.log.error("Window Server refused the activation record. Using the main window attribute.")
            return false
        }
        defer {
            deactivate(pid: pid, window: window)
            sleep(0.01)
        }
        var made = false
        try dispatch { made = Self.keyWindow(window: window).allSatisfy { postRecord(pid, $0) == 0 } }
        guard made else {
            Self.log.error("Window Server refused the key-window record. Using the main window attribute.")
            return false
        }
        let end = min(deadline, now() + 0.3)
        while now() < end, !focused() { sleep(0.01) }
        return true
    }

    private func deactivate(pid: pid_t, window: CGWindowID) {
        if postRecord(pid, Self.activation(window: window, active: false)) != 0 {
            Self.log.error("Window Server refused the deactivation record.")
        }
    }
}
