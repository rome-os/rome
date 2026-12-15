import Foundation

/// The phone's capabilities in display order. It routes an action by its
/// prefix, answers `system.info`, and gives Settings its list.
struct NodeCapabilityRegistry: Sendable {
    let capabilities: [any NodeCapability]

    /// The capability an action belongs to: the text before its first dot.
    func capability(for action: String) -> (any NodeCapability)? {
        guard let dot = action.firstIndex(of: ".") else { return nil }
        let prefix = action[..<dot]
        return capabilities.first { $0.prefix == prefix }
    }

    func capability(prefix: String) -> (any NodeCapability)? {
        capabilities.first { $0.prefix == prefix }
    }

    /// Every action, `system.info` first: the flat list `system.info` has
    /// always given, so `rome-node device describe` keeps working.
    var actions: [String] {
        ["system.info"] + capabilities.flatMap { $0.actions.map(\.name) }
    }

    var usage: [String: String] {
        var usage = ["system.info": "No arguments."]
        for capability in capabilities {
            for action in capability.actions { usage[action.name] = action.usage }
        }
        return usage
    }

    /// `system.info`'s `capabilities`: each one, with its state.
    func info() async -> JSONValue {
        var list: [JSONValue] = []
        for capability in capabilities {
            list.append(.object([
                "id": .string(capability.id),
                "prefix": .string(capability.prefix),
                "title": .string(capability.name),
                "state": .string(await capability.state().wire),
                "personal": .bool(capability.personal),
                "actions": .array(capability.actions.map { .string($0.name) }),
            ]))
        }
        return .array(list)
    }

    func capability(id: String) -> (any NodeCapability)? {
        capabilities.first { $0.id == id }
    }

    /// Each capability as a device connection, for the report to the Rome:
    /// what it is, what it can do, its permission, and whether a live request
    /// would be answered now.
    func connections() async -> [DeviceConnectionReport.Connection] {
        var list: [DeviceConnectionReport.Connection] = []
        for capability in capabilities {
            list.append(DeviceConnectionReport.Connection(
                capability: capability.id,
                title: capability.name,
                prefix: capability.prefix,
                personal: capability.personal,
                operations: capability.actions.map(\.reportedOperation),
                feeds: capability.syncSource,
                permission: await capability.permission().rawValue,
                // Live as the phone would answer now: Health whose iOS
                // permission was never asked refuses, so it reports off.
                live: await capability.state() == .on,
                summary: Self.words(capability.summary, in: Self.languages[0].locale),
                labels: Dictionary(uniqueKeysWithValues: Self.languages.map { language in
                    (language.code, DeviceConnectionReport.Label(
                        title: Self.words(capability.title, in: language.locale),
                        summary: Self.words(capability.summary, in: language.locale)
                    ))
                }),
                icon: capability.cardIcon,
                suggestion: capability.suggestion.map(Self.reported),
                intro: capability.introExamples.isEmpty
                    ? nil
                    : .object(["examples": .array(capability.introExamples.map(Self.texts))])
            ))
        }
        return list
    }

    /// Words in every language the app has, by the Rome's code for each.
    static func texts(_ resource: LocalizedStringResource) -> JSONValue {
        .object(Dictionary(uniqueKeysWithValues: languages.map { language in
            (language.code, JSONValue.string(words(resource, in: language.locale)))
        }))
    }

    /// A suggestion as the report carries it.
    static func reported(_ suggestion: CapabilitySuggestion) -> JSONValue {
        .object([
            "id": .string(suggestion.id),
            "title": texts(suggestion.title),
            "note": texts(suggestion.note),
            "examples": .array(suggestion.examples.map(texts)),
            "schedule": .object([
                "name": texts(suggestion.name),
                "brief": .string(suggestion.brief),
                "at": .string(suggestion.at),
                "report": .string(suggestion.report),
            ]),
        ])
    }

    /// The languages the app has, by the Rome's code for each, as
    /// `LanguageSync` names them: a connect card reads in the guardian's.
    static let languages: [(code: String, locale: Locale)] = [
        ("en", Locale(identifier: "en")),
        ("zh-CN", Locale(identifier: "zh-Hans")),
    ]

    /// A capability's words in one language, whatever the phone's is.
    static func words(_ resource: LocalizedStringResource, in locale: Locale) -> String {
        var resource = resource
        resource.locale = locale
        return String(localized: resource)
    }

    /// Settings' list: each capability with its state.
    func rows() async -> [(capability: any NodeCapability, state: NodeCapabilityState)] {
        var rows: [(capability: any NodeCapability, state: NodeCapabilityState)] = []
        for capability in capabilities { rows.append((capability, await capability.state())) }
        return rows
    }
}

extension NodeActionSpec {
    /// The operation as the connection report carries it, so the Rome lists
    /// and runs it from the registry alone.
    var reportedOperation: DeviceConnectionReport.Operation {
        .init(
            name: name,
            access: access.rawValue,
            description: usage.isEmpty ? nil : usage,
            input: input,
            examples: examples.isEmpty ? nil : examples
        )
    }
}
