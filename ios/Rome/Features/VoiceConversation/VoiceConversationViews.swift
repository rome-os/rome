import SwiftUI
import UIKit

/// Whether a chat's header offers a voice conversation, with a phone as on the
/// dashboard: on an instance that offers one, outside a thread or a reply
/// (`replying`), since spoken turns go to the chat itself, where neither would
/// show them. One at a time: none while one runs, in any chat.
enum VoiceConversationOffer {
    /// Whether a tap in the header counts: not the second tap of a double tap
    /// on what stood in its place until `last`, as End in the phone's or the
    /// open card in the avatar's.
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

/// A voice conversation as a card in its chat's header: a low bar as long as
/// the message field, under the header's buttons, with the agent sitting on it
/// in the avatar's place. It holds Mute, the agent's name over how long the
/// call has run, and End; a tap on the agent or its name folds it. Solid, like
/// the avatar it grows out of. The mascot only blinks, whatever the call does.
struct VoiceConversationCard: View {
    let call: VoiceConversationController
    let name: String
    /// An app chat's app icon, in place of the mascot, `tileSize` wide.
    var tile: AnyView? = nil
    /// Folds the card back into the avatar.
    let onFold: () -> Void

    /// The bar's most width: as long as the message field on every iPhone. On
    /// an iPad the field runs on, and the bar keeps Mute and End close.
    static let width: CGFloat = 440
    static let buttonSize: CGFloat = 48
    /// Between a button and the bar's end.
    static let buttonInset: CGFloat = 10
    /// The mascot's size, in the paths' own proportions.
    static let mascot = CGSize(width: 62.5, height: 62.5 * MascotPaths.viewBox.height / MascotPaths.viewBox.width)
    /// The mascot's head leans right of its body: this centers the two.
    private static let mascotShift: CGFloat = -1.25
    /// An app icon's side.
    static let tileSize: CGFloat = 54
    private static let tileRadius: CGFloat = 13
    /// Between the card and the first message.
    static let gap: CGFloat = 20
    /// Between the name and the line under it.
    private static let lineGap: CGFloat = 2
    /// The largest text size the card grows to: past it a small iPhone would
    /// have no room left for the chat.
    private static let largest = DynamicTypeSize.accessibility1

    /// From the avatar's top edge to the bar's: 12 pt below the header's
    /// buttons, which are 44 pt and centered on the avatar and its name tag.
    static func barTop(for size: DynamicTypeSize) -> CGFloat {
        (ChatIdentity.restingHeight(for: size) / 2 + 22 + 12).rounded()
    }

    /// The bar's height: it grows only once larger text needs the room.
    static func barHeight(for size: DynamicTypeSize) -> CGFloat {
        func line(_ points: CGFloat, _ weight: UIFont.Weight = .regular) -> CGFloat {
            UIFont.systemFont(ofSize: ScaledFont.scaled(points, for: min(size, largest)), weight: weight).lineHeight
        }
        return max(buttonSize + 2 * buttonInset, (line(17, .semibold) + lineGap + line(15) + 24).rounded(.up))
    }

    static func height(for size: DynamicTypeSize) -> CGFloat { barTop(for: size) + barHeight(for: size) }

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

    @State private var pressed = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.callCardGrowth) private var growth

    /// From the avatar's own measure to the card's, as it grows.
    private func grown(from avatar: CGFloat, to card: CGFloat) -> CGFloat {
        avatar + (card - avatar) * growth
    }
    /// All but the figure shows once the bar has room for it.
    private var restOpacity: CGFloat { max(0, (growth - 0.5) * 2) }
    private var barTop: CGFloat { Self.barTop(for: dynamicTypeSize) }
    private var barHeight: CGFloat { Self.barHeight(for: dynamicTypeSize) }

    private var muteLabel: LocalizedStringKey { call.muted ? "Unmute" : "Mute" }
    /// Mute's disc: `fillStrong` is nearly the bar's own color in dark.
    private var muteFill: Color {
        if call.muted { return Palette.fg }
        return colorScheme == .dark ? Palette.secondaryFill : Palette.fillStrong
    }

    var body: some View {
        ZStack(alignment: .top) {
            foldArea
            figure
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            bar
                .frame(height: barHeight)
                .padding(.top, barTop)
                .opacity(restOpacity)
        }
        .frame(maxWidth: Self.width)
        .frame(height: Self.height(for: dynamicTypeSize), alignment: .top)
        .background { surface }
        .dynamicTypeSize(...Self.largest)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice-conversation-card")
        .padding(.horizontal, Metrics.pagePadding)
        .padding(.bottom, Self.gap)
    }

    /// The mascot or the app's icon on the bar's upper edge. As the card
    /// grows, from its size and place in the avatar.
    @ViewBuilder private var figure: some View {
        if let tile {
            tile
                .frame(width: Self.tileSize, height: Self.tileSize)
                // Cut round in the avatar, its own shape on the bar.
                .clipShape(RoundedRectangle(cornerRadius: grown(from: Self.tileSize / 2, to: Self.tileRadius), style: .continuous))
                .scaleEffect(grown(from: ChatIdentity.tileSize / Self.tileSize, to: 1), anchor: .top)
                .offset(y: grown(from: (ChatIdentity.avatarSize - ChatIdentity.tileSize) / 2, to: barTop - Self.tileSize))
        } else {
            Mascot(blinks: true)
                .frame(width: Self.mascot.width, height: Self.mascot.height)
                .scaleEffect(grown(from: ChatIdentity.mascotSize / Self.mascot.height, to: 1), anchor: .top)
                // Half a point into the bar, so no line shows between them.
                .offset(x: grown(from: 0, to: Self.mascotShift),
                        y: grown(from: (ChatIdentity.avatarSize - ChatIdentity.mascotSize) / 2, to: barTop - Self.mascot.height + 0.5))
        }
    }

    /// A tap on the figure, or on the bar between its buttons, folds the card.
    /// It never reaches beside the figure, where the header's buttons are. The
    /// name and the time stay elements of their own for VoiceOver.
    private var foldArea: some View {
        Button(action: onFold) {
            VStack(spacing: 0) {
                Color.clear
                    .frame(width: Self.mascot.width, height: barTop)
                    .contentShape(Rectangle())
                Color.clear
                    .frame(height: barHeight)
                    .contentShape(Rectangle())
                    .padding(.horizontal, Self.buttonInset + Self.buttonSize)
            }
        }
        .buttonStyle(PressReportingStyle(pressed: $pressed))
        .accessibilityLabel("Fold the call")
        .accessibilityIdentifier("voice-conversation-fold")
    }

    /// The avatar's disc, drawn out into the bar.
    private var surface: some View {
        GeometryReader { proxy in
            let shape = RoundedRectangle(cornerRadius: grown(from: ChatIdentity.avatarSize / 2, to: (Self.buttonSize + 2 * Self.buttonInset) / 2), style: .continuous)
            let fill = Palette.blend(Palette.elevated, Palette.holdPanel, growth)
            shape.fill(fill)
                .overlay(shape.strokeBorder(Palette.hair, lineWidth: 0.5))
                .background {
                    // Drawn in from the bar's edges, so the shadow stays under it.
                    shape.inset(by: grown(from: 0, to: 4))
                        .fill(fill)
                        .shadow(color: Palette.cardShadow, radius: grown(from: 4, to: 10), x: 0, y: grown(from: 1, to: 6))
                }
                .frame(width: grown(from: ChatIdentity.avatarSize, to: proxy.size.width),
                       height: grown(from: ChatIdentity.avatarSize, to: barHeight))
                .offset(y: grown(from: 0, to: barTop))
                .frame(maxWidth: .infinity, alignment: .top)
        }
    }

    /// Mute, the name over its line, and End.
    private var bar: some View {
        HStack(spacing: 4) {
            button(symbol: call.muted ? "mic.slash.fill" : "mic", ink: call.muted ? Palette.bg : Palette.fg, fill: muteFill) { call.toggleMute() }
                // Nothing to mute until the microphone is allowed.
                .disabled(call.connection == .asking)
                .opacity(call.connection == .asking ? 0.4 : 1)
                .accessibilityLabel(muteLabel)
                .accessibilityAddTraits(call.muted ? .isSelected : [])
                .accessibilityIdentifier("voice-conversation-mute")
            words
                .frame(maxWidth: .infinity)
                .opacity(pressed ? 0.55 : 1)
                .allowsHitTesting(false)
            button(symbol: "phone.down.fill", ink: .white, fill: Palette.destructive) { call.end() }
                .accessibilityLabel("End the voice conversation")
                .accessibilityIdentifier("voice-conversation-end")
        }
        .padding(.horizontal, Self.buttonInset)
    }

    private var words: some View {
        VStack(spacing: Self.lineGap) {
            HStack(spacing: 5) {
                // As wide as the chevron, so the name stays in the middle.
                chevron.hidden()
                Text(verbatim: name)
                    .romeFont(17, .semibold)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(1)
                    .truncationMode(.tail)
                chevron
            }
            VoiceConversationLine(call: call, inCard: true)
                .romeFont(15, monospacedDigits: true)
                .foregroundStyle(Palette.sub)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.up")
            .romeFont(11, .semibold)
            .foregroundStyle(Palette.sub)
            .accessibilityHidden(true)
    }

    private func button(symbol: String, ink: Color, fill: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(ink)
                .frame(width: Self.buttonSize, height: Self.buttonSize)
                .background(fill, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(PressScaleStyle(scale: 0.9))
    }
}

/// Draws its label as it is and tells whether it is pressed, for a button
/// whose words are drawn beside it.
private struct PressReportingStyle: ButtonStyle {
    @Binding var pressed: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .onChange(of: configuration.isPressed) { _, isPressed in pressed = isPressed }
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
/// and in the name's place under the avatar while the card is folded. Muted,
/// the card says so beside the time, and the folded line in its place. The
/// system counts the time up each second, with no redraw from the app.
struct VoiceConversationLine: View {
    let call: VoiceConversationController
    var inCard = false

    /// The words in place of the time; nil once the time shows.
    static func words(_ connection: VoiceConversationConnection, muted: Bool, inCard: Bool) -> LocalizedStringKey? {
        switch connection {
        case .asking: inCard ? "Allow microphone" : "Connecting"
        case .connecting: "Connecting"
        case .reconnecting: "Reconnecting"
        // The card says it beside the time.
        case .connected: muted && !inCard ? "Muted" : nil
        }
    }

    var body: some View {
        if let words = Self.words(call.connection, muted: call.muted, inCard: inCard) {
            Text(words)
        } else if let startedAt = call.startedAt {
            // Timer text takes all the width it is offered, so it is laid over
            // the longest time there is: Rome ends a conversation at 30 minutes.
            line(Text(verbatim: "00:00"))
                .hidden()
                .overlay {
                    line(Text(timerInterval: startedAt...Date.distantFuture, countsDown: false, showsHours: false))
                        .multilineTextAlignment(.center)
                }
        }
    }

    /// `time`, after "Muted" while the card's microphone is.
    private func line(_ time: Text) -> Text {
        call.muted && inCard ? Text("Muted · \(time)") : time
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
