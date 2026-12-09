import CoreMedia
import Foundation
import ScreenCaptureKit

protocol ControlCapture {
    var isActive: Bool { get }
    func start(check: () throws -> Void) throws
    func whileActive<T>(_ body: () throws -> T) throws -> T
    func stop()
}

// The stream delegate seals every window before its end notification runs. A deliberate
// release removes its ID first, so a late delegate callback cannot interrupt another session.
final class CaptureGroup: @unchecked Sendable {
    private let state = NSLock()
    private let dispatch = NSLock()
    private var members = Set<String>()
    private let notification = DispatchGroup()
    private var interrupted = false
    private var sealedAt = TimeInterval.infinity

    var ended: Bool { state.withLock { interrupted } }
    /// The system uptime at which a capture end sealed this group, or nil while it runs.
    var endedAt: TimeInterval? { state.withLock { interrupted ? sealedAt : nil } }

    func check() throws {
        try state.withLock {
            guard !interrupted else { throw Failure("capture_ended") }
        }
    }

    func whileRunning<T>(_ body: () throws -> T) throws -> T {
        try dispatch.withLock {
            try check()
            return try body()
        }
    }

    func register(_ id: String) throws {
        try state.withLock {
            guard !interrupted else { throw Failure("capture_ended") }
            members.insert(id)
        }
    }

    func release(_ id: String) { _ = state.withLock { members.remove(id) } }

    func waitForNotification() { notification.wait() }

    func interrupt(_ id: String, notify: () -> Void = {}) -> Bool {
        let first = state.withLock {
            guard !interrupted, members.contains(id) else { return false }
            notification.enter()
            interrupted = true
            sealedAt = ProcessInfo.processInfo.systemUptime
            return true
        }
        // Close admission before waiting for the dispatch already inside. Even a worker
        // that wins the dispatch lock ahead of the delegate now sees the interruption.
        if first {
            dispatch.withLock {}
            notify()
            notification.leave()
        }
        return first
    }
}

// Output serializes start completion, frame updates and revocation. Only the
// successful start path can issue a stop request, and it issues at most one.
final class ScreenControlCapture: ControlCapture, @unchecked Sendable {
    final class Output: NSObject, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
        private let lock = NSLock()
        private let dispatch = NSLock()
        private var ending = false
        private var started = false
        private var ended = false
        private var frame: CVPixelBuffer?
        private let onEnd: @Sendable () -> Void

        init(onEnd: @escaping @Sendable () -> Void) { self.onEnd = onEnd }

        var hasEnded: Bool { lock.withLock { ended } }
        var latestFrame: CVPixelBuffer? { lock.withLock { started && !ended ? frame : nil } }

        // Dispatch and delegate revocation share the lock to order their final checks.
        func whileActive<T>(_ body: () throws -> T) throws -> T {
            try dispatch.withLock {
                guard latestFrame != nil else { throw Failure("binding_unavailable") }
                return try body()
            }
        }

        // A successful start that completes after revocation still needs stopCapture.
        func didStart() -> Bool {
            lock.withLock {
                if ending { return false }
                started = true
                return true
            }
        }

        enum EndReason { case release, failure, systemStop }

        func end(_ reason: EndReason) -> Bool {
            let notify: Bool? = lock.withLock {
                guard !ending else { return nil }
                ending = true
                // A stream that ScreenCaptureKit confirmed ends every capture however it stops,
                // even before its first complete frame. A start request that failed ends nothing.
                return reason == .systemStop || (reason == .failure && started)
            }
            guard let notify else { return false }
            // A worker may hold this stream's lock for input. Seal the group before
            // waiting for that worker so another window cannot overtake the delegate.
            if notify { onEnd() }
            return dispatch.withLock {
                lock.withLock {
                    ended = true
                    frame = nil
                    return started
                }
            }
        }

        func failed(_ error: Error) {
            let reason = error as NSError
            var stopped = reason.domain == SCStreamErrorDomain && reason.code == SCStreamError.Code.userStopped.rawValue
            if #available(macOS 15.0, *), reason.domain == SCStreamErrorDomain,
               reason.code == SCStreamError.Code.systemStoppedStream.rawValue { stopped = true }
            _ = end(stopped ? .systemStop : .failure)
        }

        func stream(_ stream: SCStream, didStopWithError error: Error) {
            failed(error)
        }

        func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
            guard type == .screen, CMSampleBufferIsValid(sample), CMSampleBufferDataIsReady(sample),
                  let image = CMSampleBufferGetImageBuffer(sample),
                  let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                    as? [[SCStreamFrameInfo: Any]])?.first,
                  info[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
            lock.withLock {
                if !ending { frame = image }
            }
        }
    }

    private let output: Output
    private let stream: SCStream
    private let controlQueue = DispatchQueue(label: "rome.computer-use.capture-control")

    init(filter: SCContentFilter, onEnd: @escaping @Sendable () -> Void) throws {
        let output = Output(onEnd: onEnd)
        let config = try Self.configuration(rect: filter.contentRect, pixelScale: Double(filter.pointPixelScale))
        let stream = SCStream(filter: filter, configuration: config, delegate: output)
        try stream.addStreamOutput(output, type: .screen,
                                   sampleHandlerQueue: DispatchQueue(label: "rome.computer-use.capture-frames"))
        self.output = output
        self.stream = stream
    }

    static func configuration(rect: CGRect, pixelScale: Double) throws -> SCStreamConfiguration {
        guard validBounds(rect), pixelScale.isFinite, pixelScale > 0 else { throw Failure("capture_limit") }
        let scale = min(pixelScale, 640 / rect.width, 480 / rect.height)
        let config = SCStreamConfiguration()
        config.width = max(2, Int(rect.width * scale) / 2 * 2)
        config.height = max(2, Int(rect.height * scale) / 2 * 2)
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.queueDepth = 3
        config.showsCursor = false
        config.capturesAudio = false
        config.ignoreShadowsSingleWindow = true
        Windows.includeChildren(config)
        if #available(macOS 15.0, *) { config.captureMicrophone = false }
        return config
    }

    var latestFrame: CVPixelBuffer? { output.latestFrame }
    var isActive: Bool { latestFrame != nil }

    func start(check: () throws -> Void) throws {
        let ready = DispatchSemaphore(value: 0)
        controlQueue.async { [self] in
            guard !output.hasEnded else { ready.signal(); return }
            stream.startCapture { [self] error in
                if let error { output.failed(error) }
                else if !output.didStart() { stream.stopCapture() }
                ready.signal()
            }
        }

        let deadline = DispatchTime.now() + .seconds(3)
        while ready.wait(timeout: .now() + .milliseconds(25)) == .timedOut {
            try check()
            guard DispatchTime.now() < deadline else { throw Failure("capture_failed") }
        }
        while !isActive {
            try check()
            guard !output.hasEnded, DispatchTime.now() < deadline else { throw Failure("capture_failed") }
            Thread.sleep(forTimeInterval: 0.025)
        }
    }

    func whileActive<T>(_ body: () throws -> T) throws -> T {
        try output.whileActive(body)
    }

    func stop() {
        guard output.end(.release) else { return }
        stream.stopCapture()
    }

    deinit { stop() }
}
