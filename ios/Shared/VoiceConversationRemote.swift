// Shared by the app and its widget: the Lock Screen's mute and end buttons on
// a running voice conversation. The widget only draws the buttons. iOS runs a
// `LiveActivityIntent` in the app's own process, where the conversation runs,
// so a tap reaches it there even with the screen locked.
#if canImport(ActivityKit) && !targetEnvironment(macCatalyst)
import AppIntents
#endif

/// What the Lock Screen's buttons do to the running conversation.
@MainActor
protocol VoiceConversationRemoteControl: AnyObject {
    func toggleMute()
    func end()
}

/// Where the Lock Screen's buttons find the running conversation: the app's
/// controller sets itself here while it runs. In the widget it stays empty.
@MainActor
final class VoiceConversationRemote {
    static let shared = VoiceConversationRemote()

    weak var current: VoiceConversationRemoteControl?

    /// The running conversation stops answering the buttons, unless another
    /// has taken them since.
    func release(_ control: VoiceConversationRemoteControl) {
        if current === control { current = nil }
    }
}

#if canImport(ActivityKit) && !targetEnvironment(macCatalyst)
/// The Lock Screen's mute button. Not offered in Shortcuts.
struct ToggleVoiceConversationMuteIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Mute or unmute the voice conversation"
    static let isDiscoverable = false

    func perform() async throws -> some IntentResult {
        await MainActor.run { VoiceConversationRemote.shared.current?.toggleMute() }
        return .result()
    }
}

/// The Lock Screen's end button. Not offered in Shortcuts.
struct EndVoiceConversationIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "End the voice conversation"
    static let isDiscoverable = false

    func perform() async throws -> some IntentResult {
        await MainActor.run { VoiceConversationRemote.shared.current?.end() }
        return .result()
    }
}
#endif
