import A2UICore
import A2UISwiftUI
import SwiftUI

/// A card described as data, drawn natively. Google's A2UI engine reads the
/// card, resolves its paths and keeps its data; `WidgetCatalog` draws it.
/// Each `bind` is read from the app's API when the card appears, so it shows
/// the app's data as it stands. Every event goes to core, which decides what it
/// means; the card only sends it. A card the agent waits on is sent once core
/// takes the event, and its turn reaches the chat with the next read.
struct WidgetUICardView: View {
    /// A card the agent waits on: the stored answer once there is one, which
    /// locks the card.
    struct Waiting {
        let answered: Rome.JSONValue?
    }

    let part: WidgetUIPart
    /// A read of the card's own app: method, path in its API, JSON body.
    let call: (String, String, Rome.JSONValue?) async throws -> ConnectReply
    /// A press on a button, sent to core: event name and context.
    var press: (String, Rome.JSONValue) async throws -> WidgetEventReply = { _, _ in throw APIError.notFound }
    var waiting: Waiting? = nil

    /// Used where no list keeps the card's surface.
    @State private var own = OwnSurface()
    @Environment(\.widgetSurfaces) private var kept

    var body: some View {
        if let answer = waiting?.answered, LocationCard.isLocationCard(part) {
            let outcome = LocationCard.outcome(answer)
            if answer["auto"]?.bool == true {
                NoticeLine(text: outcome)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: answer["status"]?.string == "shared" ? "location.fill" : "location.slash")
                        .accessibilityHidden(true)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 10) { locationResult(outcome) }
                        VStack(alignment: .leading, spacing: 3) { locationResult(outcome) }
                    }
                }
                .romeFont(CardScale.caption)
                .foregroundStyle(Palette.sub)
                .padding(.horizontal, CardScale.paddingH)
                .padding(.vertical, 9)
                .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
                .hairline(radius: Metrics.cardRadius)
                .accessibilityElement(children: .combine)
            }
        } else {
            WidgetCardBody(part: part, call: call, press: press, waiting: waiting, surface: kept?.surface(for: part) ?? own.surface(for: part))
                .fixedSize(horizontal: false, vertical: waiting != nil && LocationCard.isLocationCard(part))
        }
    }

    @ViewBuilder
    private func locationResult(_ outcome: String) -> some View {
        Text(verbatim: outcome)
            .romeFont(CardScale.body, .medium)
            .foregroundStyle(Palette.fg)
        if let reason = LocationCard.reason(part) {
            Text(verbatim: reason)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// The surface of a card no list keeps, built the first time the card
/// draws, from its part, so that first layout has the card at its height.
@MainActor
private final class OwnSurface {
    private var surface: WidgetSurface?

    func surface(for part: WidgetUIPart) -> WidgetSurface {
        if let surface { return surface }
        let surface = WidgetSurface(part)
        self.surface = surface
        return surface
    }
}

/// Cards whose surfaces outlive their views. A list that rebuilds a row
/// scrolled away (a reused cell) would otherwise lose the guardian's unsent
/// answers, and a sent card would unlock again.
@MainActor
final class WidgetSurfaces {
    private var surfaces: [String: WidgetSurface] = [:]
    private var opened: [String: OpenPart] = [:]

    /// Whether a part of a row, such as a card's details, is open.
    func opened(row: String, part: String, at first: Bool) -> OpenPart {
        let key = "\(row)/\(part)"
        if let open = opened[key] { return open }
        let open = OpenPart(first)
        opened[key] = open
        return open
    }

    /// A tool use id repeats across turns, so a card is known by its row too.
    /// A new surface is built from `part` at once, so the row's first layout
    /// has the card at its height.
    func surface(row: String, card part: WidgetUIPart) -> WidgetSurface {
        let key = "\(row)/\(part.toolUseId)"
        if let surface = surfaces[key] { return surface }
        let surface = WidgetSurface(part)
        surfaces[key] = surface
        return surface
    }

    /// The surfaces of the cards in one row.
    func row(_ id: String) -> Row { Row(surfaces: self, id: id) }

    @MainActor
    struct Row {
        let surfaces: WidgetSurfaces
        let id: String

        func surface(for card: WidgetUIPart) -> WidgetSurface { surfaces.surface(row: id, card: card) }
        func opened(_ part: String, at first: Bool) -> OpenPart { surfaces.opened(row: id, part: part, at: first) }
    }
}

@MainActor
@Observable
final class OpenPart {
    var isOpen: Bool
    init(_ isOpen: Bool) { self.isOpen = isOpen }
}

/// Whether a part of a transcript row is open, kept by the list and not by
/// the view: a reused cell opens it again, and a reply chain's copy of the
/// row draws the same. `part` names it inside its row.
@MainActor
@propertyWrapper
struct RowOpen: DynamicProperty {
    private let part: String
    private let first: Bool
    /// Used where no list keeps it.
    @State private var own: OpenPart
    @Environment(\.widgetSurfaces) private var kept

    init(_ part: String, at first: Bool = false) {
        self.part = part
        self.first = first
        _own = State(initialValue: OpenPart(first))
    }

    private var open: OpenPart { kept?.opened(part, at: first) ?? own }
    var wrappedValue: Bool {
        get { open.isOpen }
        nonmutating set { open.isOpen = newValue }
    }
    var projectedValue: Binding<Bool> { Bindable(open).isOpen }
}

extension EnvironmentValues {
    @Entry var widgetSurfaces: WidgetSurfaces.Row? = nil
}

private struct WidgetCardBody: View {
    let part: WidgetUIPart
    let call: (String, String, Rome.JSONValue?) async throws -> ConnectReply
    let press: (String, Rome.JSONValue) async throws -> WidgetEventReply
    let waiting: WidgetUICardView.Waiting?
    @ObservedObject var surface: WidgetSurface
    @Environment(\.openURL) private var openURL
    @Environment(\.connectDevice) private var connectDevice

    private var locked: Bool { waiting?.answered != nil || surface.sent }

    var body: some View {
        card
            .task(id: part) {
                surface.answered = waiting?.answered != nil
                surface.show(part, call: call, press: press, open: { openURL($0) }, connectDevice: { [connectDevice] url in
                    await connectDevice?.run(url)
                })
                surface.showAnswered(waiting?.answered)
                await surface.load()
            }
            .onChange(of: waiting?.answered) {
                surface.answered = waiting?.answered != nil
                surface.showAnswered(waiting?.answered)
            }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let viewModel = surface.viewModel {
                Surface(viewModel: viewModel, catalog: WidgetCatalog.catalog)
                    .environment(\.widgetBusy, surface.busy || !surface.loaded)
                    .environment(\.widgetLocked, locked)
                    .environment(\.widgetClears, surface.clears)
            } else if surface.undrawable {
                Text("Could not show this card. \(part.text)")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let answered = waiting?.answered {
                Text(answered["dismissed"]?.bool == true ? "Dismissed" : answered["status"]?.string == "connected" ? "Connected" : "Answered")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.sub)
            } else if surface.locating {
                Text("Finding your location…")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.sub)
            } else if surface.sent {
                Text("Sent")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.sub)
            }
            // An answered card shows how it ended, never a failed send: the
            // answer landed, whichever press or client sent it.
            if waiting?.answered != nil {
                EmptyView()
            } else if surface.sendFailed, let why = surface.refusal {
                Text(verbatim: why)
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            } else if surface.sendFailed {
                Text("Couldn't send your answer. Your choices are kept")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            } else if surface.failed {
                Text("Could not read this card's data. \(part.text)")
                    .romeFont(CardScale.caption)
                    .foregroundStyle(Palette.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
        .hairline(radius: Metrics.cardRadius)
        .padding(.top, 4)
        .redacted(reason: surface.loaded || surface.failed || surface.undrawable ? [] : .placeholder)
    }
}

/// One card's A2UI surface: the engine that holds it, the reads that fill it,
/// and the presses it posts.
@MainActor
final class WidgetSurface: ObservableObject, ActionHandling {
    @Published private(set) var viewModel: SurfaceViewModel?
    @Published private(set) var loaded = false
    @Published private(set) var failed = false
    /// Core did not take the last event the card sent.
    @Published private(set) var sendFailed = false
    /// Why core or the card's owner refused the last event, when it said.
    @Published private(set) var refusal: String?
    @Published private(set) var undrawable = false
    @Published private(set) var busy = false
    @Published private(set) var clears = WidgetClears()
    /// Set once core takes an event on a card the agent waits on.
    @Published private(set) var sent = false
    /// The share-location card is reading the phone's position.
    @Published private(set) var locating = false
    /// Where Share on the share-location card reads the position.
    var locator: DeviceLocating = CoreLocationLocator.shared
    /// Whether the card the agent waits on is answered, as stored.
    var answered = false

    private var processor: MessageProcessor?
    private var part: WidgetUIPart?
    private var call: ((String, String, Rome.JSONValue?) async throws -> ConnectReply)?
    private var send: ((String, Rome.JSONValue) async throws -> WidgetEventReply)?
    private var open: (URL) -> Void = { _ in }
    /// Runs the app's own authorization for a device connection's link: nil
    /// for any other link, else whether it was connected.
    private var connectDevice: (URL) async -> Bool? = { _ in nil }
    /// Only the newest read writes the data: a slow read must not land after
    /// a newer one and put back an older value.
    private var reads = 0

    init() {}

    /// A surface with `part` drawn already: a view that shows it has the
    /// card's content, and its height, in its first layout.
    init(_ part: WidgetUIPart) {
        build(part)
    }

    func show(
        _ part: WidgetUIPart,
        call: @escaping (String, String, Rome.JSONValue?) async throws -> ConnectReply,
        press: @escaping (String, Rome.JSONValue) async throws -> WidgetEventReply = { _, _ in throw APIError.notFound },
        open: @escaping (URL) -> Void = { _ in },
        connectDevice: @escaping (URL) async -> Bool? = { _ in nil }
    ) {
        self.open = open
        self.connectDevice = connectDevice
        self.call = call
        self.send = press
        guard self.part != part else { return }
        build(part)
    }

    /// Draws `part` into a new surface. A card that reads nothing from its
    /// app is loaded at once, so it never shows as a placeholder.
    private func build(_ part: WidgetUIPart) {
        self.part = part
        loaded = part.bind.isEmpty
        failed = false
        sendFailed = false
        // A stored part is read back as data, so it is checked again here.
        guard part.isDrawable else {
            undrawable = true
            return
        }
        let processor = MessageProcessor(catalogs: [WidgetCatalog.catalog], actionHandler: self)
        self.processor = processor
        let surfaceId = Rome.JSONValue.string(part.toolUseId)
        var targets: [String: String] = [:]
        let components = part.components.map { component -> Rome.JSONValue in
            guard case .object(var fields) = Self.withHostStrings(component) else { return component }
            if let id = fields["id"]?.string, let target = fields["clears"]?["path"]?.string { targets[id] = target }
            fields["clears"] = nil
            return .object(fields)
        }
        let created = send("createSurface", [
            "surfaceId": surfaceId, "catalogId": .string(WidgetCatalog.id),
        ]) && send("updateComponents", [
            "surfaceId": surfaceId, "components": .array(components),
        ]) && (part.data.object ?? [:]).allSatisfy { key, value in
            // A key is one JSON Pointer token: `~` and `/` are escaped.
            let token = key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1")
            let value = key == Self.romeStringsKey ? Self.withRomeWords(value) : value
            return send("updateDataModel", ["surfaceId": surfaceId, "path": .string("/\(token)"), "value": value])
        }
        viewModel = created ? processor.surfaceGroupModel.surfacesMap[part.toolUseId] : nil
        undrawable = viewModel == nil
        clears = WidgetClears(targets: targets) { [weak self] path, list in
            self?.viewModel?.dataModel.set(path, value: list ? .array([]) : .string(""))
        }
    }

    /// An answered card shows what the guardian sent, which core keeps as
    /// `card`. A dismissed card was never answered, so it shows nothing
    /// picked rather than its defaults.
    func showAnswered(_ answered: Rome.JSONValue?) {
        guard let part, viewModel != nil else { return }
        let dismissed = answered?["dismissed"]?.bool == true
        guard let card = answered?["card"] ?? Self.sentCard(answered) ?? (dismissed ? .array([]) : nil) else { return }
        _ = send("updateDataModel", ["surfaceId": .string(part.toolUseId), "path": .string("/answers"), "value": card])
    }

    /// What the card sent, before core has stored it as `card`: answers in the
    /// card's own shape (`values` and `text`, no `questionId`).
    static func sentCard(_ answered: Rome.JSONValue?) -> Rome.JSONValue? {
        guard let answers = answered?["answers"]?.array, !answers.isEmpty,
              answers.allSatisfy({ $0["questionId"] == nil && $0["values"] != nil })
        else { return nil }
        return .array(answers)
    }

    /// Where a card keeps Rome's own words with their English, in its data
    /// model (`/romeStrings/<name>`), as `promptCardUi` writes them.
    static let romeStringsKey = "romeStrings"

    /// Rome's own words in the guardian's language where this app knows the
    /// name, else the English the card carries. An older app, which knows
    /// no such key, draws the English.
    static func withRomeWords(_ value: Rome.JSONValue) -> Rome.JSONValue {
        guard case .object(let words) = value else { return value }
        return .object(Dictionary(uniqueKeysWithValues: words.map { name, english in
            let word = WidgetPaths.hostString(name)
            return (name, word.isEmpty ? english : .string(word))
        }))
    }

    /// The card's components with each `{ string }` replaced by Rome's own
    /// string in the guardian's language. A button's `action` is the app's
    /// data, not something shown, so it is sent as written, as the web does.
    static func withHostStrings(_ value: Rome.JSONValue) -> Rome.JSONValue {
        switch value {
        case .object(let fields):
            if fields.count == 1, let name = fields["string"]?.string { return .string(WidgetPaths.hostString(name)) }
            return .object(Dictionary(uniqueKeysWithValues: fields.map { key, field in
                (key, key == "action" ? field : withHostStrings(field))
            }))
        case .array(let items):
            return .array(items.map(withHostStrings))
        default:
            return value
        }
    }

    func load() async {
        guard let part, let call, viewModel != nil else { return }
        reads += 1
        let read = reads
        var values: [(String, Rome.JSONValue)] = []
        do {
            for (pointer, path) in part.bind.sorted(by: { $0.key < $1.key }) {
                let reply = try await call("GET", path, nil)
                guard reply.ok else { throw APIError.server(status: 500, message: nil) }
                values.append((pointer, reply.body))
            }
            guard read == reads, !Task.isCancelled else { return }
            for (pointer, value) in values {
                _ = send("updateDataModel", [
                    "surfaceId": .string(part.toolUseId), "path": .string(pointer), "value": value,
                ])
            }
            failed = false
        } catch {
            // A card whose view went away mid-read keeps its last state.
            if Task.isCancelled { return }
            if read == reads { failed = true }
        }
        loaded = true
    }

    nonisolated func handle(action: ResolvedAction, from surfaceID: String) {
        guard case .event(let name, let context, _) = action.identity else { return }
        let body = Self.romeJSON(context ?? [:])
        Task { @MainActor in await self.press(name, body: body) }
    }

    nonisolated func handle(error: RendererError, from surfaceID: String) {}

    private func press(_ name: String, body: Rome.JSONValue) async {
        // Core decides what every event means; the card only sends it.
        let waits = part?.waits == true
        guard let send, !busy, !(waits && (answered || sent)) else { return }
        busy = true
        defer { busy = false }
        var body = body
        // Share on the share-location card carries the phone's position, read
        // on the press so iOS asks for permission then.
        if name == LocationCard.shareEvent, let part, LocationCard.isLocationCard(part) {
            locating = true
            let read = await locator.currentPosition()
            locating = false
            switch read {
            case .success(let position):
                if case .object(var fields) = body, case .object(let fix) = position.json {
                    fields.merge(fix) { _, new in new }
                    body = .object(fields)
                } else {
                    body = position.json
                }
            case .failure(let failure):
                sendFailed = true
                refusal = LocationCard.failureText(failure)
                return
            }
        }
        do {
            var reply = try await send(name, body)
            // A device connection's link runs the app's own authorization,
            // and the card checks once it is done: core reads the report.
            // The card is busy only while it posts: during the authorization
            // its Not now stays usable, and a card answered meanwhile checks
            // nothing.
            if let url = reply.open {
                busy = false
                let connected = await connectDevice(url)
                if let connected {
                    guard connected, !(waits && (answered || sent)), !busy else { return }
                    busy = true
                    reply = try await send("check", body)
                } else {
                    busy = true
                }
            }
            // A link the reply names opens; a card core says is answered is
            // sent, and any other card reads its data again, and that read
            // says whether the card's data failed.
            sendFailed = false
            refusal = nil
            failed = false
            if let url = reply.open { open(url) }
            if waits && reply.answered { sent = true } else { await load() }
        } catch {
            // Answered already, by another press or client: nothing failed.
            if waits, case APIError.server(400, let message?) = error, message.contains("already answered") {
                sent = true
                return
            }
            sendFailed = true
            if case APIError.server(_, let message?) = error, !message.isEmpty { refusal = message } else { refusal = nil }
        }
    }

    /// Hands one A2UI v0.9 message to the engine; false when it refuses it.
    private func send(_ kind: String, _ body: [String: Rome.JSONValue]) -> Bool {
        let message = Rome.JSONValue.object(["version": .string("v0.9"), kind: .object(body)])
        guard let processor,
              let data = try? JSONEncoder().encode(message),
              let text = String(data: data, encoding: .utf8),
              let parsed = try? MessageParser().parse(jsonString: text) else { return false }
        processor.process(message: parsed)
        return true
    }

    /// The engine's JSON as the app's, through their shared encoding.
    private nonisolated static func romeJSON<T: Encodable>(_ value: T) -> Rome.JSONValue {
        guard let data = try? JSONEncoder().encode(value),
              let json = try? JSONDecoder().decode(Rome.JSONValue.self, from: data) else { return .object([:]) }
        return json
    }
}
