import SwiftUI

/// A Concierge chat's model and the ones to pick, for its composer.
@MainActor
struct ChatModel {
    let options: ModelOptionsStore
    let store: TranscriptStore

    /// Nil until the chat is read: it would name the wrong model.
    var choice: ChatModelChoice? {
        store.chatSession.map { ChatModelChoice.of($0, picking: store.pickingModel, options: options.options) }
    }

    /// The model's rows after Auto. Nil on an instance that lists none, where
    /// Auto alone still undoes a pin.
    func rows(_ choice: ChatModelChoice) -> (first: [ModelOptions.Option], more: [ModelOptions.Option])? {
        options.options.map(choice.rows)
    }

    /// Read each time the list opens: a login changes which models run, and
    /// another device may have picked one for this chat.
    func refresh() async {
        async let models: Void = options.refresh()
        async let chat: Void = store.readChatSession()
        _ = await (models, chat)
    }

    /// The marked row is sent too: another device may have changed the model
    /// since the mark was read.
    func pick(_ id: String) { store.pickModel(id) }
}

/// The chat's model in the composer's row of controls, while the field is
/// open: on Auto only the logo of the provider that runs, else the model's
/// name. It opens `ComposerModelPanel`. Short of room, the name is cut: the
/// other controls keep theirs.
struct ComposerModelButton: View {
    let model: ChatModel
    @Binding var open: Bool

    var body: some View {
        if let choice = model.choice {
            Button {
                if !open { Task { await model.refresh() } }
                open.toggle()
            } label: {
                Group {
                    if choice.isAuto {
                        AutoModelMark(provider: choice.autoProvider)
                            .foregroundStyle(open ? Palette.fg : Palette.faint)
                            .transition(.opacity)
                    } else {
                        HStack(spacing: 4) {
                            Text(verbatim: choice.label).lineLimit(1).truncationMode(.tail)
                                .contentTransition(.opacity)
                            Image(systemName: "chevron.up").romeFont(9, .semibold).foregroundStyle(Palette.faint)
                                .rotationEffect(.degrees(open ? 180 : 0))
                        }
                        .romeFont(13, .medium)
                        .foregroundStyle(open ? Palette.fg : Palette.sub)
                        .transition(.opacity)
                    }
                }
                .padding(.horizontal, 10)
                .frame(minWidth: 44)
                .frame(height: 44)
                .contentShape(Rectangle())
                .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                .animation(.easeOut(duration: 0.2), value: choice)
            }
            .buttonStyle(SoftPressStyle(shape: Capsule(), inset: 6))
            .accessibilityLabel("Model")
            .accessibilityValue(choice.isAuto ? choice.autoName.map { Text("Auto") + Text(verbatim: " (\($0))") } ?? Text("Auto") : Text(verbatim: choice.label))
            .accessibilityIdentifier("composer-model")
            .sensoryFeedback(.impact(weight: .light), trigger: open) { _, open in open }
        }
    }
}

/// The logo of the provider Auto runs on, in the color around it. A plain
/// sparkle stands in for a provider with no logo here.
private struct AutoModelMark: View {
    let provider: DefaultModelProvider?
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 16

    var body: some View {
        Group {
            switch provider {
            case .anthropic: Image("ClaudeMark").resizable()
            case .openai: Image("ChatGPTMark").resizable()
            default: Image(systemName: "sparkle").resizable()
            }
        }
        .scaledToFit()
        .frame(width: size, height: size)
    }
}

/// The models to pick, over the composer. Drawn here, not a system menu: a
/// system menu takes the keyboard's row of candidates away while it is open,
/// and the composer sinks and comes back with it.
struct ComposerModelPanel: View {
    let model: ChatModel
    var maxHeight: CGFloat = Self.tallest
    let close: () -> Void
    static let tallest: CGFloat = 340
    /// Auto, the first models and More models: what always shows.
    static let shortest: CGFloat = 212
    @State private var more = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if let choice = model.choice {
            let rows = model.rows(choice)
            ViewThatFits(in: .vertical) {
                list(choice, rows)
                ScrollView { list(choice, rows) }.scrollBounceBehavior(.basedOnSize)
            }
            .frame(width: 264)
            .frame(maxHeight: maxHeight, alignment: .bottom)
            .fixedSize(horizontal: false, vertical: true)
            .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
            .glassSurface(RoundedRectangle(cornerRadius: 24, style: .continuous), frost: 0.8)
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Palette.hair, lineWidth: 0.5))
            .shadow(color: .black.opacity(0.14), radius: 22, y: 8)
            .accessibilityAddTraits(.isModal)
            .accessibilityAction(.escape, close)
        }
    }

    private func list(_ choice: ChatModelChoice, _ rows: (first: [ModelOptions.Option], more: [ModelOptions.Option])?) -> some View {
        VStack(spacing: 0) {
            row(ModelOptions.auto, Text("Auto"), choice, runs: choice.autoName)
            if let rows {
                Palette.hair.frame(height: 0.5).padding(.vertical, 4).padding(.horizontal, 16)
                ForEach(rows.first) { row($0.id, Text(verbatim: $0.name), choice) }
                if more {
                    ForEach(rows.more) { row($0.id, Text(verbatim: $0.name), choice) }
                } else if !rows.more.isEmpty {
                    Button { withAnimation(reduceMotion ? nil : .smooth(duration: 0.28)) { more = true } } label: {
                        line(Text("More models"), marked: false, trailing: "chevron.down")
                    }
                }
            }
        }
        .buttonStyle(SoftPressStyle(shape: RoundedRectangle(cornerRadius: 14, style: .continuous), inset: 0))
        .padding(6)
    }

    private func row(_ id: String, _ name: Text, _ choice: ChatModelChoice, runs: String? = nil) -> some View {
        Button {
            model.pick(id)
            close()
        } label: {
            line(name, marked: choice.selected == id, runs: runs)
        }
        .accessibilityAddTraits(choice.selected == id ? .isSelected : [])
    }

    /// `runs`: the model behind Auto, smaller, after its name.
    private func line(_ name: Text, marked: Bool, runs: String? = nil, trailing: String? = nil) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark").romeFont(13, .semibold).opacity(marked ? 1 : 0)
                .frame(width: 20)
                .accessibilityHidden(true)
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                name.romeFont(16).layoutPriority(1)
                if let runs { Text(verbatim: "(\(runs))").romeFont(13).foregroundStyle(Palette.sub) }
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            if let trailing { Image(systemName: trailing).romeFont(11, .semibold).foregroundStyle(Palette.sub) }
        }
        .foregroundStyle(Palette.fg)
        .padding(.horizontal, 8)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

/// A pressed control shows a soft fill at once and lets go slowly, so a quick
/// tap is seen too.
private struct SoftPressStyle<S: Shape>: ButtonStyle {
    let shape: S
    let inset: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background { shape.fill(Palette.fg.opacity(configuration.isPressed ? 0.08 : 0)).padding(.vertical, inset) }
            .animation(configuration.isPressed ? nil : .easeOut(duration: 0.3), value: configuration.isPressed)
    }
}
