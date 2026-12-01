import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// A running voice conversation on the Lock Screen and in the Dynamic Island:
/// Rome's mascot, the time since it started, and buttons to mute and end it,
/// so the guardian sees it goes on, and can stop it, with the screen locked or
/// another app in front. The system counts the time up each second, as on a
/// call; the app updates the activity only when the microphone is muted or
/// unmuted. A tap elsewhere opens Rome.
struct VoiceConversationLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VoiceConversationActivityAttributes.self) { context in
            HStack(spacing: 12) {
                ActivityMascot(size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Voice conversation")
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    ElapsedTime(since: context.attributes.startedAt, alignment: .leading)
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.7))
                }
                Spacer(minLength: 4)
                HStack(spacing: 10) {
                    ActivityMuteButton(muted: context.state.muted, size: 48)
                    ActivityEndButton(size: 48)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .activityBackgroundTint(ActivityColors.background)
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    ActivityMascot(size: 36)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ElapsedTime(since: context.attributes.startedAt, alignment: .trailing)
                        .font(.headline)
                        .foregroundStyle(.white)
                        .padding(.trailing, 6)
                        .frame(maxHeight: .infinity)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text("Voice conversation")
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .frame(maxHeight: .infinity)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(spacing: 28) {
                        ActivityMuteButton(muted: context.state.muted, size: 44)
                        ActivityEndButton(size: 44)
                    }
                    .padding(.top, 4)
                }
            } compactLeading: {
                ActivityMascot(size: 22)
            } compactTrailing: {
                ElapsedTime(since: context.attributes.startedAt, alignment: .trailing)
                    .font(.subheadline)
                    .foregroundStyle(.white)
            } minimal: {
                ActivityMascot(size: 22)
            }
            .keylineTint(ActivityColors.ember)
        }
    }
}

/// Rome's mascot in white on an ember circle.
struct ActivityMascot: View {
    var size: CGFloat

    var body: some View {
        Circle()
            .fill(ActivityColors.ember)
            .frame(width: size, height: size)
            .overlay {
                MascotMark(ink: .white, screen: ActivityColors.ember)
                    .frame(width: size * 0.6)
            }
            .accessibilityHidden(true)
    }
}

/// Mutes or unmutes the microphone: the microphone, struck through on a white
/// circle while muted, as the button beside the message field shows it.
struct ActivityMuteButton: View {
    var muted: Bool
    var size: CGFloat

    private var label: LocalizedStringKey { muted ? "Unmute" : "Mute" }

    var body: some View {
        Button(intent: SetVoiceConversationMutedIntent(muted: !muted)) {
            Image(systemName: muted ? "mic.slash.fill" : "mic.fill")
                .font(.title3.weight(.semibold))
                .foregroundStyle(muted ? Color.black : Color.white)
                .frame(width: size, height: size)
                .background(muted ? Color.white : ActivityColors.button, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(muted ? .isSelected : [])
    }
}

/// Ends the conversation, in ember as the End beside the message field.
struct ActivityEndButton: View {
    var size: CGFloat

    var body: some View {
        Button(intent: EndVoiceConversationIntent()) {
            Image(systemName: "xmark")
                .font(.title3.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: size, height: size)
                .background(ActivityColors.ember, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("End")
    }
}

/// The time since `since`, which the system counts up each second, with no
/// update from the app. Minutes go past 59 rather than an hour showing, so it
/// keeps the width of "000:00", room for conversations of 100 minutes or more,
/// which it takes: timer text otherwise takes all the width it is offered, and
/// would push the Dynamic Island wide. An archived view never lays out again
/// as the time grows, so the width has to fit the longest it will show.
struct ElapsedTime: View {
    var since: Date
    var alignment: HorizontalAlignment

    var body: some View {
        Text(verbatim: "000:00")
            .monospacedDigit()
            .hidden()
            .overlay(alignment: Alignment(horizontal: alignment, vertical: .center)) {
                Text(timerInterval: since...Date.distantFuture, countsDown: false, showsHours: false)
                    .monospacedDigit()
                    .multilineTextAlignment(textAlignment)
            }
    }

    private var textAlignment: TextAlignment {
        switch alignment {
        case .leading: return .leading
        case .trailing: return .trailing
        default: return .center
        }
    }
}

/// The activity's colors. They stay the same in light and dark: the Lock
/// Screen card sits on the wallpaper, and the Dynamic Island is always black.
private enum ActivityColors {
    /// Rome's ember (`Palette.primary`).
    static let ember = Color(red: 0xD8 / 255, green: 0x6F / 255, blue: 0x4C / 255)
    /// Behind the Lock Screen card: a deep ember, a little see-through.
    static let background = Color(red: 0x3A / 255, green: 0x20 / 255, blue: 0x18 / 255).opacity(0.88)
    /// A button's circle at rest.
    static let button = Color.white.opacity(0.16)
}
