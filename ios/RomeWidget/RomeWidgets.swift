import SwiftUI
import WidgetKit

/// The widget extension: it holds no home-screen widget, only the Live
/// Activity of a running voice conversation.
@main
struct RomeWidgets: WidgetBundle {
    var body: some Widget {
        VoiceConversationLiveActivity()
    }
}
