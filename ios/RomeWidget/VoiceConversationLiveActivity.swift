import ActivityKit
import SwiftUI
import WidgetKit

/// A running voice conversation on the Lock Screen and in the Dynamic Island:
/// Rome's mascot, the time since it started and a still wave, so the guardian
/// sees it goes on with the screen locked or another app in front. The system
/// counts the time up each second, as on a call, so the app never updates it.
/// A tap opens Rome.
struct VoiceConversationLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VoiceConversationActivityAttributes.self) { context in
            HStack(spacing: 14) {
                MascotMark(ink: .white, screen: .black)
                    .frame(width: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Voice conversation")
                        .font(.headline)
                        .foregroundStyle(.white)
                    ElapsedTime(since: context.attributes.startedAt, alignment: .leading)
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.7))
                }
                Spacer(minLength: 8)
                StillWave(height: 24)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
            .activityBackgroundTint(.black)
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    MascotMark(ink: .white, screen: .black)
                        .frame(width: 30)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    StillWave(height: 22)
                        .padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(spacing: 2) {
                        Text("Voice conversation")
                            .font(.headline)
                            .foregroundStyle(.white)
                        ElapsedTime(since: context.attributes.startedAt, alignment: .center)
                            .font(.subheadline)
                            .foregroundStyle(.white.opacity(0.7))
                    }
                }
            } compactLeading: {
                MascotMark(ink: .white, screen: .black)
                    .frame(width: 20)
            } compactTrailing: {
                ElapsedTime(since: context.attributes.startedAt, alignment: .trailing)
                    .font(.subheadline)
                    .foregroundStyle(.white)
            } minimal: {
                StillWave(height: 12)
            }
            .keylineTint(.white)
        }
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

/// The capsule's bars standing still: a voice, not a meter.
struct StillWave: View {
    var height: CGFloat

    /// The bars' shares of the height, from the capsule's shape.
    static let shape: [CGFloat] = [0.5, 0.85, 1, 0.7, 0.9, 0.55]

    var body: some View {
        HStack(alignment: .center, spacing: height / 8) {
            ForEach(Self.shape.indices, id: \.self) { index in
                Capsule()
                    .fill(.white)
                    .frame(width: max(2, height / 7), height: height * Self.shape[index])
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}
