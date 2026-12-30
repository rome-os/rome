import Foundation

/// What `GET /api/voice-conversation` answers: true only for the guardian of an
/// instance whose account Rome Cloud lets use voice input.
struct VoiceConversationInfo: Decodable, Equatable, Sendable {
    var available: Bool
}

/// The voice a voice conversation speaks in, and how fast, as Settings picks
/// them on the web and here. Every conversation reads them as it starts.
struct VoiceSpeaking: Codable, Hashable, Sendable {
    var voice: String
    var speed: Double

    /// What Rome speaks with until one is picked.
    static let standard = VoiceSpeaking(voice: "Iris", speed: 1)

    /// The speech provider's voices Settings offers, as the web lists them.
    static let voices = ["Iris", "Grace", "Nina", "Adrian", "Daniel", "Reid"]
    /// Multiples of the voice's own pace; the provider takes 0.7 to 1.3.
    static let speeds: [Double] = [0.9, 1, 1.1, 1.2, 1.3]

    /// What each voice sounds like, in the web's words.
    static func describe(_ voice: String) -> String {
        switch voice {
        case "Iris": String(localized: "Female · clear and patient")
        case "Grace": String(localized: "Female · calm, unhurried American")
        case "Nina": String(localized: "Female · young and upbeat, British")
        case "Adrian": String(localized: "Male · deep and composed")
        case "Daniel": String(localized: "Male · low, steady British baritone")
        case "Reid": String(localized: "Male · low, unhurried American")
        default: ""
        }
    }

    /// "1.1×".
    static func speedText(_ speed: Double) -> String {
        let number = speed == speed.rounded() ? String(Int(speed)) : String(format: "%.1f", speed)
        return "\(number)×"
    }

    var json: JSONValue { .object(["voice": .string(voice), "speed": .number(speed)]) }
}

/// What Rome is doing in a voice conversation: waiting for the guardian,
/// working on their turn, or playing the reply.
enum VoiceConversationState: String, Sendable, Equatable {
    case listening
    case thinking
    case speaking
}

/// How a voice conversation's call to Rome stands, as its card says it.
enum VoiceConversationConnection: Sendable, Equatable {
    /// The system asks the guardian for the microphone.
    case asking
    /// Rome has not answered yet.
    case connecting
    case connected
    /// The connection dropped, and the phone calls Rome again.
    case reconnecting
}

/// Why a voice conversation ended without the guardian's End. The raw values
/// are the instance's reasons on `/ws/voice-conversation`, plus the phone's own.
enum VoiceConversationStopReason: String, Sendable, Equatable {
    // The instance's.
    case unavailable
    case listeningFailed = "listening-failed"
    case speakingFailed = "speaking-failed"
    case chatRefused = "chat-refused"
    case timeLimit = "time-limit"
    case badRequest = "bad-request"
    /// Rome hung up a call no one spoke on, after saying so: an `ended` with this reason.
    case idle
    // The phone's.
    case microphoneBlocked = "microphone-blocked"
    case microphoneFailed = "microphone-failed"
    case connectionLost = "connection-lost"
    case interrupted

    /// The line the field shows, in the dashboard's words.
    var notice: String {
        switch self {
        case .unavailable: String(localized: "Voice conversation is not available right now")
        case .listeningFailed: String(localized: "Rome could not listen. The voice conversation ended")
        case .speakingFailed: String(localized: "Rome could not speak. The voice conversation ended")
        case .chatRefused: String(localized: "This chat can't take a voice conversation")
        case .timeLimit: String(localized: "The voice conversation reached its time limit")
        case .badRequest: String(localized: "The voice conversation ended after an error")
        case .idle: String(localized: "No one spoke for a while, so the voice conversation ended")
        case .microphoneBlocked: String(localized: "Microphone blocked. Allow it in Settings")
        case .microphoneFailed: String(localized: "The microphone could not start")
        case .connectionLost: String(localized: "Connection to Rome lost. The voice conversation ended")
        case .interrupted: String(localized: "The voice conversation ended when another app used the microphone")
        }
    }

    /// A call or another app kept the microphone, or no one spoke: nothing
    /// went wrong, so the line goes by itself once seen.
    var endsWithoutFault: Bool { self == .interrupted || self == .idle }
}

/// A message from the instance on `/ws/voice-conversation`. The reply's
/// text reaches the chat as ordinary messages; the guardian's words show as
/// they are heard, then as the message Rome sent them as.
enum VoiceConversationServerMessage: Equatable, Sendable {
    /// Listening started; the reply's audio comes at this rate.
    case ready(sampleRate: Int)
    case state(VoiceConversationState)
    /// What Rome has heard of the guardian's turn so far, settled and
    /// pending together. Empty once nothing is to show.
    case heard(String)
    /// The guardian's turn ended, and Rome sent `text` to the chat as the
    /// message `inputId`.
    case turn(text: String, inputId: String)
    /// The guardian spoke over the reply: drop what has not played.
    case clear
    case alive
    /// The conversation ended: nil when the guardian ended it, `.idle` when
    /// Rome hung up as no one spoke.
    case ended(VoiceConversationStopReason?)
    case error(VoiceConversationStopReason)

    /// nil for anything the phone does not act on (`caption`) or does not
    /// know, which it ignores.
    init?(json data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String
        else { return nil }
        switch type {
        case "ready":
            guard let rate = object["sampleRate"] as? Int, rate > 0 else { return nil }
            self = .ready(sampleRate: rate)
        case "state":
            guard let state = (object["state"] as? String).flatMap(VoiceConversationState.init(rawValue:)) else { return nil }
            self = .state(state)
        case "heard":
            self = .heard((object["settled"] as? String ?? "") + (object["pending"] as? String ?? ""))
        case "turn":
            guard let text = object["text"] as? String, let inputId = object["inputId"] as? String, !inputId.isEmpty else { return nil }
            self = .turn(text: text, inputId: inputId)
        case "clear": self = .clear
        case "alive": self = .alive
        case "ended":
            // A reason added after this build ends it as the guardian's own end.
            self = .ended(object["reason"] as? String == VoiceConversationStopReason.idle.rawValue ? .idle : nil)
        case "error":
            // A reason added after this build still ends the conversation.
            let reason = (object["reason"] as? String).flatMap(VoiceConversationStopReason.init(rawValue:)) ?? .badRequest
            self = .error(reason)
        default: return nil
        }
    }
}

enum VoiceConversationWire {
    static let socketPath = "/ws/voice-conversation"
    /// The microphone's audio goes up as dictation's does.
    static let sampleRate = VoiceInputWire.sampleRate
    /// Rome says it is there every second; silence this long means the connection is gone.
    static let quietLimit: Duration = .seconds(3)
    /// Opening the socket on a slow mobile network gets this long first.
    static let openLimit: Duration = .seconds(10)
    /// After the connection drops, the phone calls Rome again for this long.
    static let reconnectWindow: Duration = .seconds(30)
    /// How long it waits between two calls.
    static let reconnectEvery: Duration = .seconds(2)
    /// A call or Siri that never says it ended ends the conversation after this long.
    static let interruptionLimit: Duration = .seconds(600)

    /// The first message: the chat to talk in, and the microphone's rate.
    static func start(chatId: String, sampleRate: Int) -> String {
        let object: [String: Any] = ["type": "start", "chatId": chatId, "sampleRate": sampleRate]
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    static let stop = #"{"type":"stop"}"#
}
