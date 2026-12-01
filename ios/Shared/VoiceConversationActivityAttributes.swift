// Shared by the app and its widget: a voice conversation shown on the Lock
// Screen and in the Dynamic Island while it runs. It says that one runs and
// for how long: it holds no words and does not follow the voice. Live
// Activities are iPhone and iPad only, never Mac Catalyst.
#if canImport(ActivityKit) && !targetEnvironment(macCatalyst)
import ActivityKit
import Foundation

struct VoiceConversationActivityAttributes: ActivityAttributes {
    /// Nothing changes while it shows: the system counts the time up itself.
    struct ContentState: Codable, Hashable {}

    /// When the conversation started, which the time shown counts from.
    var startedAt: Date
}
#endif
