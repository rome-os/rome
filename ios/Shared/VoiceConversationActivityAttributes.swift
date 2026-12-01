// Shared by the app and its widget: a voice conversation shown on the Lock
// Screen and in the Dynamic Island while it runs. It says that one runs, for
// how long and whether the microphone is muted: it holds no words and does not
// follow the voice. Live Activities are iPhone and iPad only, never Mac
// Catalyst.
#if canImport(ActivityKit) && !targetEnvironment(macCatalyst)
import ActivityKit
import Foundation

struct VoiceConversationActivityAttributes: ActivityAttributes {
    /// Changes only when the guardian mutes or unmutes: the system counts the
    /// time up itself.
    struct ContentState: Codable, Hashable {
        var muted: Bool
    }

    /// When the conversation started, which the time shown counts from.
    var startedAt: Date
}
#endif
