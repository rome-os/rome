import AVFoundation
import Foundation

/// Where a dictation's audio comes from: the microphone, or in a Debug build a
/// recording that UI tests play in its place.
@MainActor
protocol VoiceAudioSource: AnyObject {
    /// Asks for the microphone when the guardian has not answered yet. The
    /// system prompt shows the app's usage description.
    func requestAccess() async -> Bool
    /// Starts capture: `onChunk` gets PCM s16le mono at `VoiceInputWire.sampleRate`,
    /// about 100 ms at a time, on any thread. Throws when capture cannot start.
    /// `onLost` runs once if capture stops by itself after it started, as
    /// when the input changes and capture cannot go on from the new one.
    /// Returns once capture runs, which on a phone can take longer than a hold's
    /// delay. `finish` and `close` may come before that: they take effect after it.
    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) async throws -> MicrophoneStart?
    /// Hands over the audio still buffered, then releases the microphone.
    /// `released` runs once both are done.
    func finish(released: @escaping @MainActor () -> Void)
    /// Releases the microphone. Safe to call more than once.
    func close(released: @escaping @MainActor () -> Void)
}

/// What starting the microphone took, for `VoiceInputTiming`.
struct MicrophoneStart: Sendable {
    /// Setting up and activating the audio session.
    var sessionMs: Int
    /// Starting capture from the input.
    var engineMs: Int
    /// The kind of input, as iOS names it, such as `MicrophoneBuiltIn`.
    var input: String?
}

enum VoiceAudioSources {
    /// The microphone. A Debug build launched with a recording plays that instead.
    @MainActor
    static func make() -> VoiceAudioSource {
        #if DEBUG
        if let recording = RecordingAudioSource.fromLaunchArguments() { return recording }
        #endif
        return MicrophoneSource()
    }

    /// Whether starting now would first show the system's question about the
    /// microphone, which takes the finger's touch.
    @MainActor
    static var asksFirst: Bool {
        #if DEBUG
        if RecordingAudioSource.fromLaunchArguments() != nil { return false }
        #endif
        return AVAudioApplication.shared.recordPermission == .undetermined
    }
}

/// The microphone through `AVAudioEngine`, brought down to 16 kHz mono.
/// Audio is never written anywhere: each chunk goes to `onChunk` and is dropped.
@MainActor
final class MicrophoneSource: VoiceAudioSource {
    /// What voice input does with the audio session now.
    enum Use { case none, changing, recording }
    /// Other audio leaves the session alone unless this is `none`. It is
    /// `changing` while the microphone starts or is being released.
    private(set) static var use = Use.none
    /// The source `use` is about: the last one that started.
    private static weak var user: MicrophoneSource?

    /// Starting and stopping the microphone blocks the calling thread, on a
    /// phone for longer than a frame, so both run here and never on main. The
    /// queue is shared: a release always ends before the next start.
    nonisolated static let queue = DispatchQueue(label: "cc.romeos.voice-input.microphone", qos: .userInteractive)

    private let capture: any MicrophoneCapture
    private var started = false

    init(capture: any MicrophoneCapture = EngineCapture()) { self.capture = capture }

    func requestAccess() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    func start(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @MainActor () -> Void) async throws -> MicrophoneStart? {
        started = true
        Self.user = self
        Self.use = .changing
        do {
            // Queued from main, as the release is, so that a stop right after
            // this never gets ahead of it and leaves the microphone on.
            let start = try await withCheckedThrowingContinuation { [capture] started in
                Self.queue.async {
                    started.resume(with: Result { try capture.begin(onChunk: onChunk, onLost: { Task { @MainActor in onLost() } }) })
                }
            }
            // Not when it was closed meanwhile: its release is on its way.
            if started { now(.recording) }
            return start
        } catch {
            started = false
            now(.none)
            throw error
        }
    }

    func finish(released: @escaping @MainActor () -> Void) { end(flushing: true, released) }
    func close(released: @escaping @MainActor () -> Void) { end(flushing: false, released) }

    private func end(flushing: Bool, _ released: @escaping @MainActor () -> Void) {
        guard started else { return released() }
        started = false
        now(.changing)
        Self.queue.async { [capture] in
            capture.end(flushing: flushing)
            Task { @MainActor in
                self.now(.none)
                released()
            }
        }
    }

    private func now(_ use: Use) {
        if Self.user === self { Self.use = use }
    }

    /// Returns once every microphone closed before this call is released, so
    /// that its release does not end the audio that comes next.
    static func allReleased() async {
        await withCheckedContinuation { done in queue.async { done.resume() } }
    }
}

/// What `MicrophoneSource` runs on its queue. A port, so a test can see the
/// order without a microphone.
protocol MicrophoneCapture: AnyObject, Sendable {
    /// `onLost` as for `VoiceAudioSource.start`, on the queue.
    func begin(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @Sendable () -> Void) throws -> MicrophoneStart
    /// Releases the microphone, after handing over the audio still buffered when `flushing`.
    func end(flushing: Bool)
}

/// The engine and its use of the audio session.
private final class EngineCapture: MicrophoneCapture, @unchecked Sendable {
    private lazy var engine = AVAudioEngine()
    private var chunker: PCMChunker?
    private var running = false
    private var observers: [NSObjectProtocol] = []

    func end(flushing: Bool) {
        if flushing, running { chunker?.flush() }
        release()
    }

    func begin(onChunk: @escaping @Sendable (Data) -> Void, onLost: @escaping @Sendable () -> Void) throws -> MicrophoneStart {
        let session = AVAudioSession.sharedInstance()
        let began = ContinuousClock.now
        do {
            try MicrophoneChoice.prepare(session)
            MicrophoneChoice.allowHaptics(session)
            try session.setActive(true)
            MicrophoneChoice().apply(to: session)
        } catch {
            MicrophoneChoice.release(session)
            throw error
        }
        let active = ContinuousClock.now
        do {
            try startEngine(onChunk: onChunk)
        } catch {
            engine.inputNode.removeTap(onBus: 0)
            MicrophoneChoice.release(session)
            throw error
        }
        let ran = ContinuousClock.now
        running = true
        // Each goes on to the queue by itself: iOS may post them from a thread
        // that a call on the queue waits for.
        observers = [
            NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] note in
                let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init)
                MicrophoneSource.queue.async {
                    guard self?.running == true else { return }
                    MicrophoneChoice().routeChanged(reason, connected: (AVAudioSession.sharedInstance().availableInputs ?? []).map(\.uid))
                }
            },
            NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
                MicrophoneSource.queue.async { self?.restart(onChunk: onChunk, onLost: onLost) }
            },
        ]
        return MicrophoneStart(sessionMs: (active - began).wholeMilliseconds, engineMs: (ran - active).wholeMilliseconds,
                               input: session.currentRoute.inputs.first?.portType.rawValue)
    }

    /// Captures from the input in the format it has now.
    private func startEngine(onChunk: @escaping @Sendable (Data) -> Void) throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard let chunker = PCMChunker(from: format, onChunk: onChunk) else { throw VoiceAudioError.noInput }
        self.chunker = chunker
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in chunker.take(buffer) }
        engine.prepare()
        try engine.start()
    }

    /// iOS stops the engine when the input's format changes, as when a
    /// Bluetooth microphone is taken off and the built-in one, at another
    /// sample rate, takes over. Capture goes on from the input that took over.
    private func restart(onChunk: @escaping @Sendable (Data) -> Void, onLost: @Sendable () -> Void) {
        guard running else { return }
        chunker?.flush()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        do {
            try startEngine(onChunk: onChunk)
        } catch {
            release()
            onLost()
        }
    }

    private func release() {
        guard running else { return }
        running = false
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        chunker = nil
        // Lets the system's microphone indicator go off, and videos play.
        MicrophoneChoice.release()
    }
}

enum VoiceAudioError: Error {
    case noInput
}

/// Converts the input's buffers to 16 kHz Int16 and hands them on in chunks of
/// about 100 ms. Runs on the audio thread; the lock covers `flush` from main.
final class PCMChunker: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let target: AVAudioFormat
    private let onChunk: @Sendable (Data) -> Void
    private let lock = NSLock()
    private var pending = Data()
    /// 100 ms of 16-bit mono samples.
    private let chunkBytes = VoiceInputWire.sampleRate / 10 * 2

    init(converter: AVAudioConverter, target: AVAudioFormat, onChunk: @escaping @Sendable (Data) -> Void) {
        self.converter = converter
        self.target = target
        self.onChunk = onChunk
    }

    /// A chunker for input in `format`, or nil when the format has no audio.
    convenience init?(from format: AVAudioFormat, onChunk: @escaping @Sendable (Data) -> Void) {
        guard format.sampleRate > 0, format.channelCount > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(VoiceInputWire.sampleRate), channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: target)
        else { return nil }
        self.init(converter: converter, target: target, onChunk: onChunk)
    }

    /// Converts `buffer` and hands on every full chunk. The lock covers the
    /// whole pipeline, so chunks go out in the order the audio came in, even
    /// while `flush` runs on main.
    func take(_ buffer: AVAudioPCMBuffer) {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate) + 16
        let given = Flag()
        nonisolated(unsafe) let input = buffer
        lock.withLock {
            pending.append(convert(capacity: capacity) { _, status in
                // The converter asks for input until told there is none for now.
                if given.value {
                    status.pointee = .noDataNow
                    return nil
                }
                given.value = true
                status.pointee = .haveData
                return input
            })
            while pending.count >= chunkBytes {
                onChunk(Data(pending.prefix(chunkBytes)))
                pending.removeFirst(chunkBytes)
            }
        }
    }

    /// Hands over the audio still held, the converter's included. The
    /// converter holds back part of the input to resample it, and gives it
    /// out only when told the input has ended.
    func flush() {
        lock.withLock {
            pending.append(convert(capacity: AVAudioFrameCount(target.sampleRate / 10)) { _, status in
                status.pointee = .endOfStream
                return nil
            })
            converter.reset()
            if !pending.isEmpty { onChunk(pending) }
            pending = Data()
        }
    }

    /// Everything the converter gives out for the input `next` supplies,
    /// taken as long as it fills each output buffer. Call it under `lock`.
    private func convert(capacity: AVAudioFrameCount, _ next: @escaping AVAudioConverterInputBlock) -> Data {
        var bytes = Data()
        while let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) {
            var error: NSError?
            let status = converter.convert(to: out, error: &error, withInputFrom: next)
            if error == nil, out.frameLength > 0, let samples = out.int16ChannelData {
                bytes.append(Data(bytes: samples[0], count: Int(out.frameLength) * 2))
            }
            if status != .haveData { break }
        }
        return bytes
    }
}

private final class Flag: @unchecked Sendable {
    var value = false
}
