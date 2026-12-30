import Foundation
import os

/// Which message field a voice input start came from.
enum VoiceInputField: String, Sendable {
    case chat
    case taskChat = "task-chat"
    case topicChat = "topic-chat"
}

/// Signpost intervals for voice input, in every build, so a UI test can time
/// them with `XCTOSSignpostMetric` against these names. `StartListening` runs
/// from the tap to the field showing that it listens. `StopListening` runs
/// from a stop, whatever its cause, until the microphone is released.
enum VoiceInputSignpost {
    static let subsystem = "cc.romeos.voice-input"
    static let category = "VoiceInput"
    static let name: StaticString = "StartListening"
    static let stopName: StaticString = "StopListening"

    private static let signposter = OSSignposter(subsystem: subsystem, category: category)

    static func begin(_ field: VoiceInputField) -> OSSignpostIntervalState {
        signposter.beginInterval(name, id: signposter.makeSignpostID(), "field=\(field.rawValue, privacy: .public)")
    }

    static func end(_ interval: OSSignpostIntervalState) {
        signposter.endInterval(name, interval)
    }

    static func beginStop(_ cause: String) -> OSSignpostIntervalState {
        signposter.beginInterval(stopName, id: signposter.makeSignpostID(), "cause=\(cause, privacy: .public)")
    }

    static func endStop(_ interval: OSSignpostIntervalState) {
        signposter.endInterval(stopName, interval)
    }
}

/// Times one dictation's stop. A port, so a test can see when the interval
/// ends against what the microphone did, and what is known of the start by then.
@MainActor
protocol VoiceStopTiming: AnyObject {
    func begin(cause: String)
    func end(_ start: VoiceInputTiming)
}

/// The `StopListening` signpost interval, and the log line on the start.
@MainActor
final class SignpostStopTiming: VoiceStopTiming {
    private var interval: OSSignpostIntervalState?

    func begin(cause: String) {
        guard interval == nil else { return }
        interval = VoiceInputSignpost.beginStop(cause)
    }

    func end(_ start: VoiceInputTiming) {
        guard let interval else { return }
        self.interval = nil
        VoiceInputSignpost.endStop(interval)
        start.log()
    }
}

/// How long a dictation took to start: each step in milliseconds since the
/// finger went down. Goes to the phone's log, and with the stop to the
/// guardian's own Rome, whose log a real phone's numbers can be read from.
struct VoiceInputTiming: Encodable, Sendable {
    /// Where the touch was.
    enum Touch: String, Encodable { case microphone, field }

    private(set) var touch: Touch?
    /// The app learned of the touch, and for the field that it has stayed.
    private(set) var handledMs: Int
    /// Capture runs: words are heard from here on.
    private(set) var capturingMs: Int?
    /// The hold started.
    private(set) var heldMs: Int?
    /// Of `capturingMs`, what the audio session and the engine took.
    private(set) var sessionMs: Int?
    private(set) var engineMs: Int?
    private(set) var input: String?

    private let downAt: Date
    private static let logger = Logger(subsystem: VoiceInputSignpost.subsystem, category: VoiceInputSignpost.category)

    private enum CodingKeys: String, CodingKey { case touch, handledMs, capturingMs, heldMs, sessionMs, engineMs, input }

    init(touch: Touch? = nil, downAt: Date = .now) {
        self.touch = touch
        self.downAt = downAt
        handledMs = Self.since(downAt)
    }

    mutating func captured(_ start: MicrophoneStart?) {
        capturingMs = Self.since(downAt)
        sessionMs = start?.sessionMs
        engineMs = start?.engineMs
        input = start?.input
    }

    mutating func held() {
        if heldMs == nil { heldMs = Self.since(downAt) }
    }

    var json: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }

    func log() {
        let line = json
        Self.logger.notice("start \(line, privacy: .public)")
    }

    private static func since(_ time: Date) -> Int { max(0, Int((Date.now.timeIntervalSince(time) * 1000).rounded())) }
}

extension Duration {
    var wholeMilliseconds: Int { Int((self / .milliseconds(1)).rounded()) }
}
