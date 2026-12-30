import SwiftUI
import UIKit

/// Whether a chat's header offers a voice conversation, with a phone as on the
/// dashboard: on an instance that offers one, outside a thread or a reply
/// (`replying`), since spoken turns go to the chat itself, where neither would
/// show them. One at a time: none while one runs, in any chat.
enum VoiceConversationOffer {
    /// Whether a tap on the phone or End counts: not the second tap of a double
    /// tap on what stood in its place until `last`, End or the fold button.
    @MainActor
    static func takesTap(at now: Date, after last: Date?) -> Bool {
        guard let last else { return true }
        return now.timeIntervalSince(last) >= Composer.slotDoubleTap
    }

    static func shows(available: Bool, replying: Bool, running: Bool) -> Bool {
        available && !replying && !running
    }

    @MainActor
    static func shows(in workspace: Workspace, store: TranscriptStore?) -> Bool {
        shows(available: workspace.voiceInput.conversationAvailable, replying: store?.composerReply != nil || store?.threadFocus != nil, running: workspace.voiceConversation.active)
    }
}

/// The phone's icon, drawn as the header's other buttons are.
struct VoiceConversationPhone: View {
    var body: some View {
        Image(systemName: "phone")
            .romeFont(17, .medium)
            .foregroundStyle(Palette.fg)
    }
}

/// A voice conversation as a card in its chat's header, as on the dashboard:
/// the avatar grown in place, with the agent, its name, how long the call has
/// run, Mute and End. It stands between the header's buttons, which stay in use.
/// Solid, like the avatar it grows out of. The mascot only blinks, whatever
/// the call does.
struct VoiceConversationCard: View {
    let call: VoiceConversationController
    let name: String
    /// An app chat's app icon, in place of the mascot.
    var tile: AnyView? = nil

    /// Its width where there is room: a narrow iPhone's is what is left
    /// between the header's buttons.
    static let width: CGFloat = 264
    /// What it leaves free on each side: the header's edge, a 44 pt button
    /// and a gap.
    static let sideRoom: CGFloat = 12 + 44 + 8
    static let figure: CGFloat = 76
    static let buttonSize: CGFloat = 48
    static let buttonSpacing: CGFloat = 28
    /// Between the card and the first message.
    static let gap: CGFloat = 20
    /// The largest text size the card grows to: past it a small iPhone would
    /// have no room left for the chat.
    private static let largest = DynamicTypeSize.accessibility1

    /// The card's height, with room for two lines under the name, so it
    /// stays as it is when they change.
    static func height(for size: DynamicTypeSize) -> CGFloat {
        func line(_ points: CGFloat, _ weight: UIFont.Weight = .regular) -> CGFloat {
            UIFont.systemFont(ofSize: ScaledFont.scaled(points, for: min(size, largest)), weight: weight).lineHeight
        }
        let agent: CGFloat = 24 + figure + 16 + line(17, .semibold)
        let words: CGFloat = 4 + 2 * line(15)
        let buttons: CGFloat = 20 + buttonSize + 4 + line(13) + 18
        return (agent + words + buttons).rounded(.up)
    }

    /// What the open card adds below the header row, whose top edge it shares.
    static func room(for size: DynamicTypeSize) -> CGFloat {
        height(for: size) + gap - ChatIdentity.restingHeight(for: size) - 4
    }

    /// Whether the header of `chat` shows the card: its conversation runs,
    /// not folded, and share mode does not cover the header.
    static func shows(in workspace: Workspace, chat: String, share: ChatShareFlow?) -> Bool {
        guard let call = workspace.voiceConversation(in: chat) else { return false }
        return !call.folded && !(share?.isSelecting ?? false)
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.callCardGrowth) private var growth

    /// From the avatar's own measure to the card's, as it grows.
    private func grown(from avatar: CGFloat, to card: CGFloat) -> CGFloat {
        avatar + (card - avatar) * growth
    }
    /// The figure's height inside the avatar.
    private var avatarFigure: CGFloat { tile == nil ? ChatIdentity.mascotSize : ChatIdentity.tileSize }
    /// All but the figure shows once the card has room for it.
    private var restOpacity: CGFloat { max(0, (growth - 0.5) * 2) }

    private var muteLabel: LocalizedStringKey { call.muted ? "Unmute" : "Mute" }

    var body: some View {
        VStack(spacing: 0) {
            Group {
                if let tile {
                    tile.clipShape(Circle())
                } else {
                    Mascot(blinks: true)
                }
            }
            .frame(height: Self.figure)
            // As the card grows, from its size and place in the avatar.
            .scaleEffect(grown(from: avatarFigure / Self.figure, to: 1), anchor: .top)
            .offset(y: grown(from: (ChatIdentity.avatarSize - avatarFigure) / 2 - 24, to: 0))
            .accessibilityHidden(true)
            rest.opacity(restOpacity)
            Spacer(minLength: 0)
        }
        .padding(.top, 24)
        .padding(.horizontal, 16)
        .frame(maxWidth: Self.width)
        .frame(height: Self.height(for: dynamicTypeSize))
        .background { surface }
        .overlay(alignment: .topTrailing) {
            Button { call.setFolded(true) } label: {
                Image(systemName: "arrow.down.right.and.arrow.up.left")
                    .romeFont(15, .medium)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(PressScaleStyle(scale: 0.9))
            .opacity(restOpacity)
            .accessibilityLabel("Fold the call")
            .accessibilityIdentifier("voice-conversation-fold")
        }
        .dynamicTypeSize(...Self.largest)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice-conversation-card")
        .padding(.horizontal, Self.sideRoom)
        .padding(.bottom, Self.gap)
    }

    /// The avatar's disc, grown into the card.
    private var surface: some View {
        GeometryReader { proxy in
            let shape = RoundedRectangle(cornerRadius: grown(from: ChatIdentity.avatarSize / 2, to: Metrics.groupRadius), style: .continuous)
            shape.fill(Palette.elevated)
                .overlay(shape.strokeBorder(Palette.hair, lineWidth: 0.5))
                .frame(width: grown(from: ChatIdentity.avatarSize, to: proxy.size.width),
                       height: grown(from: ChatIdentity.avatarSize, to: proxy.size.height))
                .shadow(color: Palette.cardShadow, radius: grown(from: 4, to: 16), x: 0, y: grown(from: 1, to: 10))
                .frame(maxWidth: .infinity, alignment: .top)
        }
    }

    /// The name, the line under it and the buttons.
    private var rest: some View {
        VStack(spacing: 0) {
            Text(verbatim: name)
                .romeFont(17, .semibold)
                .foregroundStyle(Palette.fg)
                .lineLimit(1)
                .truncationMode(.tail)
                .padding(.top, 16)
            VoiceConversationLine(call: call, inCard: true)
                .romeFont(15, monospacedDigits: true)
                .foregroundStyle(Palette.sub)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .minimumScaleFactor(0.6)
                .padding(.top, 4)
            HStack(alignment: .top, spacing: Self.buttonSpacing) {
                button("Mute", symbol: call.muted ? "mic.slash.fill" : "mic", ink: call.muted ? Palette.bg : Palette.fg, fill: call.muted ? Palette.fg : Palette.fillStrong) { call.toggleMute() }
                    .accessibilityLabel(muteLabel)
                    .accessibilityAddTraits(call.muted ? .isSelected : [])
                    .accessibilityIdentifier("voice-conversation-mute")
                button("End", symbol: "phone.down.fill", ink: .white, fill: Palette.destructive) { call.end() }
                    .accessibilityLabel("End the voice conversation")
                    .accessibilityIdentifier("voice-conversation-end")
            }
            .padding(.top, 20)
        }
    }

    private func button(_ caption: LocalizedStringKey, symbol: String, ink: Color, fill: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(ink)
                    .frame(width: Self.buttonSize, height: Self.buttonSize)
                    .background(fill, in: Circle())
                Text(caption)
                    .romeFont(13)
                    .foregroundStyle(Palette.sub)
                    .lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(PressScaleStyle(scale: 0.9))
    }
}

/// Grows `VoiceConversationCard` out of the avatar in place, and shrinks it
/// back: 0 is the avatar, 1 the card.
struct CallCardGrowth: ViewModifier, Animatable {
    var growth: CGFloat

    nonisolated var animatableData: CGFloat {
        get { growth }
        set { growth = newValue }
    }

    func body(content: Content) -> some View { content.environment(\.callCardGrowth, growth) }
}

extension EnvironmentValues {
    @Entry var callCardGrowth: CGFloat = 1
}

/// What a voice conversation waits on, or how long it has run: in its card,
/// and in the name's place under the avatar while the card is folded, where
/// it also says that the microphone is muted. The system counts the time up
/// each second, with no redraw from the app.
struct VoiceConversationLine: View {
    let call: VoiceConversationController
    var inCard = false

    /// The words in place of the time; nil once the time shows.
    static func words(_ connection: VoiceConversationConnection, muted: Bool, inCard: Bool) -> LocalizedStringKey? {
        switch connection {
        case .asking: inCard ? "Allow the microphone to talk with Rome" : "Connecting"
        case .connecting: "Connecting"
        case .reconnecting: "Reconnecting"
        // The card's own button says it is muted.
        case .connected: muted && !inCard ? "Muted" : nil
        }
    }

    var body: some View {
        if let words = Self.words(call.connection, muted: call.muted, inCard: inCard) {
            Text(words)
        } else if let startedAt = call.startedAt {
            // Timer text takes all the width it is offered, so it is laid over
            // the longest time there is: Rome ends a conversation at 30 minutes.
            Text(verbatim: "00:00")
                .hidden()
                .overlay {
                    Text(timerInterval: startedAt...Date.distantFuture, countsDown: false, showsHours: false)
                        .multilineTextAlignment(.center)
                }
        }
    }
}

/// Ends the voice conversation from the header while its card is folded, in
/// the phone's place.
struct VoiceConversationHangUp: View {
    var body: some View {
        Image(systemName: "phone.down.fill")
            .romeFont(17, .medium)
            .foregroundStyle(Palette.destructive)
    }
}

extension Workspace {
    /// The voice conversation while it talks in `chat`, whose header shows it.
    func voiceConversation(in chat: String) -> VoiceConversationController? {
        let call = voiceConversation
        return Composer.conversationTalksHere(running: call.active, in: call.chatId, chat: chat) ? call : nil
    }
}

/// On another page while a voice conversation runs, in that page's banner
/// column (`VoiceConversationReturnSlot`): it goes on there. A tap on the line returns to its chat; the × ends it, the
/// only End outside that chat. While
/// a new topic chat's conversation is still making its chat, there is no chat
/// to return to yet: the line offers only the ×.
struct VoiceConversationReturnBanner: View {
    /// Read here, so a mute redraws the line, not the page under it.
    let call: VoiceConversationController
    let onReturn: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onReturn) {
                HStack(spacing: 7) {
                    Image(systemName: call.muted ? "mic.slash.fill" : "waveform")
                        .romeFont(13, .semibold)
                        .foregroundStyle(Palette.primary)
                    Text("Voice conversation in progress")
                        .romeFont(14, .medium)
                        .foregroundStyle(Palette.fg)
                        .lineLimit(1)
                    if !call.makingChat {
                        Text("Back")
                            .romeFont(13, .semibold)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(Palette.primary, in: Capsule())
                    }
                }
                .padding(.leading, 12)
                .frame(minHeight: 34)
                .contentShape(Capsule())
            }
            .buttonStyle(PressScaleStyle())
            .disabled(call.makingChat)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Back to the voice conversation")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("voice-conversation-return")
            Button { call.end() } label: {
                Image(systemName: "xmark")
                    .romeFont(12, .bold)
                    .foregroundStyle(Palette.sub)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(PressScaleStyle(scale: 0.9))
            .accessibilityLabel("End the voice conversation")
            .accessibilityIdentifier("voice-conversation-return-end")
        }
        .padding(.trailing, 4)
        .background(Palette.elevated.opacity(0.9), in: Capsule())
        .background(.ultraThinMaterial, in: Capsule())
    }
}

/// A page's place for `VoiceConversationReturnBanner`, in the column where
/// that page shows its own banners, so it covers neither the header nor what
/// sits under it. It shows while a voice conversation talks in a chat other
/// than the page's own (`chat`; nil for a page with none, such as Apps).
/// Where the shell sets no way back, as in a task chat inside the Agent
/// page's cover, it shows nothing, as over Settings or an app.
struct VoiceConversationReturnSlot: View {
    let workspace: Workspace
    let chat: String?
    /// Room below the line, on a page whose next row sits right under it.
    var gap: CGFloat = 0
    @Environment(\.returnToVoiceConversation) private var returnToChat

    /// Whether a page whose chat is `chat` shows the line.
    static func shows(running: Bool, in talking: String?, page chat: String?) -> Bool {
        guard running, let talking else { return false }
        return talking != chat
    }

    var body: some View {
        let call = workspace.voiceConversation
        if let returnToChat, Self.shows(running: call.active, in: call.chatId, page: chat), let talking = call.chatId {
            VoiceConversationReturnBanner(call: call) { returnToChat.run(talking) }
                .padding(.bottom, gap)
                .transition(.move(edge: .top).combined(with: .opacity))
        }
    }
}

extension EnvironmentValues {
    /// Shows the chat a voice conversation talks in; the shell sets it.
    @Entry var returnToVoiceConversation: ShellAction<String, Void>? = nil
}

/// Why the last voice conversation ended on its own, above the field. A
/// blocked microphone's line opens the app's page in Settings.
struct VoiceConversationNotice: View {
    let reason: VoiceConversationStopReason

    var body: some View {
        Group {
            if reason == .microphoneBlocked, let settings = URL(string: UIApplication.openSettingsURLString) {
                Link(destination: settings) { line }
            } else {
                line
            }
        }
        .accessibilityIdentifier("voice-conversation-notice")
    }

    private var line: some View {
        Text(verbatim: reason.notice)
            .romeFont(13)
            .foregroundStyle(Palette.sub)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
