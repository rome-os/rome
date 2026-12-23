import SwiftUI

/// A Concierge chat's model and the ones to pick, for the composer's
/// `ComposerModelButton` and the header's `ChatModelMenu`.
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

/// The model as one row of the header's "…", for a chat on a connection,
/// which has no composer to name it. It reads its state itself, so a change
/// in it never redraws the header.
struct ChatModelMenu: View {
    let model: ChatModel

    var body: some View {
        if let choice = model.choice {
            Menu {
                rows(choice)
            } label: {
                Text("Model")
                Text(verbatim: choice.label)
                Image(systemName: "sparkles")
            }
            .accessibilityIdentifier("chat-model")
        }
    }

    @ViewBuilder
    private func rows(_ choice: ChatModelChoice) -> some View {
        Toggle(isOn: marked(ModelOptions.auto, choice)) {
            // A system menu draws a row in one size.
            if let name = choice.autoName { Text("Auto (\(name))") } else { Text("Auto") }
        }
        if let rows = model.rows(choice) {
            Section {
                ForEach(rows.first) { row($0, choice) }
                if !rows.more.isEmpty {
                    Menu("More models") {
                        ForEach(rows.more) { row($0, choice) }
                    }
                }
            }
        }
    }

    private func row(_ option: ModelOptions.Option, _ choice: ChatModelChoice) -> some View {
        Toggle(isOn: marked(option.id, choice)) { Text(verbatim: option.name) }
    }

    private func marked(_ id: String, _ choice: ChatModelChoice) -> Binding<Bool> {
        Binding(get: { choice.selected == id }, set: { _ in model.pick(id) })
    }
}

/// The button of a menu that holds a `ChatModelMenu`: each press reads the
/// model again. An open menu takes the new list in place;
/// its content's `onAppear` does not run at each opening.
struct ModelMenuButtonStyle: ButtonStyle {
    let model: ChatModel?

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.5 : 1)
            .animation(configuration.isPressed ? nil : .easeOut(duration: 0.25), value: configuration.isPressed)
            .onChange(of: configuration.isPressed) { _, pressed in
                if pressed, let model { Task { await model.refresh() } }
            }
    }
}
