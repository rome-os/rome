import Foundation

/// `GET /models`: what a chat's model menu offers, in the order to show it.
/// The wire type is `ModelOptionsResponse` in `packages/api-types/src/models.ts`.
struct ModelOptions: Decodable, Equatable, Sendable {
    /// What a chat's model is set to for it to follow the default.
    static let auto = "auto"

    struct Option: Decodable, Equatable, Identifiable, Sendable {
        /// The model's provider and its own id: `openai/gpt-6.3-astra`.
        let id: String
        var name: String
        /// Shown before "More models".
        var common: Bool
        /// False when no signed-in account runs it.
        var available: Bool

        /// The id a chat records for the model it runs.
        var model: String { id.split(separator: "/", maxSplits: 1).last.map(String.init) ?? id }
    }

    var models: [Option]

    /// A model by the name the instance gives it, else this build's own.
    func name(of model: String) -> String {
        ModelNames.display(model, sent: models.first { $0.model == model }?.name)
    }

    /// The provider that runs `model`: as the instance lists it, else as its
    /// id tells. Nil when neither does.
    static func provider(of model: String, in options: ModelOptions?) -> DefaultModelProvider? {
        if let listed = options?.models.first(where: { $0.model == model }) {
            return DefaultModelProvider(wire: String(listed.id.prefix { $0 != "/" }))
        }
        if model.hasPrefix("claude-") { return .anthropic }
        return model.hasPrefix("gpt-") ? .openai : nil
    }
}

/// What a chat's model entry shows and its menu marks.
struct ChatModelChoice: Equatable {
    /// The model that runs, or "Auto" when Rome cannot name it.
    let label: String
    /// The model Auto runs in this chat; nil when Rome cannot name it.
    let autoName: String?
    /// The provider Auto runs on in this chat; nil when Rome cannot name the model.
    var autoProvider: DefaultModelProvider? = nil
    /// The marked row: Auto, an option's id, or nil for a model not listed.
    let selected: String?

    var isAuto: Bool { selected == ModelOptions.auto }

    /// `picking`: a pick on its way, shown as if stored.
    static func of(_ session: ChatSession, picking: String?, options: ModelOptions?) -> ChatModelChoice {
        let name = { (model: String?, sent: String?) in
            model.map { ModelNames.display($0, sent: sent ?? options?.name(of: $0)) }
        }
        let stored = session.followsDefault == false ? session.pinnedModel : nil
        let follows = session.followsDefault != false
        let autoName = follows ? name(session.nextModel, session.nextModelName) : name(session.autoModel, session.autoModelName)
        let autoProvider = (follows ? session.nextModel : session.autoModel).flatMap { ModelOptions.provider(of: $0, in: options) }
        let onAuto = ChatModelChoice(label: autoName ?? String(localized: "Auto"), autoName: autoName, autoProvider: autoProvider, selected: ModelOptions.auto)
        if let picking, picking != ModelOptions.auto {
            let option = options?.models.first { $0.id == picking }
            return ChatModelChoice(label: option?.name ?? picking, autoName: autoName, autoProvider: autoProvider, selected: picking)
        }
        if picking != nil || follows { return onAuto }
        // The model that runs can differ from the pick, as on Rome credits.
        let label = name(session.nextModel, session.nextModelName) ?? stored?.modelLabel ?? stored.map { DefaultModelProvider(wire: $0.providerId).name }
        let model = stored?.model ?? session.nextModel
        return ChatModelChoice(
            label: label ?? String(localized: "Auto"),
            autoName: autoName,
            autoProvider: autoProvider,
            selected: options?.models.first { $0.id == stored?.selection || $0.model == model }?.id
        )
    }

    /// The menu's rows after Auto: the common models and the marked one, then
    /// the rest under "More models". A model no account runs shows only while
    /// the chat is on it.
    func rows(_ options: ModelOptions) -> (first: [ModelOptions.Option], more: [ModelOptions.Option]) {
        let offered = options.models.filter { $0.available || $0.id == selected }
        let isFirst = { (option: ModelOptions.Option) in option.common || option.id == selected }
        return (offered.filter(isFirst), offered.filter { !isFirst($0) })
    }
}

/// The instance's model options, read again each time a chat comes on screen,
/// since a login changes which ones run. One per workspace.
@MainActor
@Observable
final class ModelOptionsStore {
    @ObservationIgnored private let backend: RomeBackend
    /// Nil until read, and on an instance from before the list.
    private(set) var options: ModelOptions?

    init(backend: RomeBackend) {
        self.backend = backend
    }

    /// A failed read keeps what is shown.
    func refresh() async {
        if let read = try? await backend.modelOptions(), read != options { options = read }
    }
}
