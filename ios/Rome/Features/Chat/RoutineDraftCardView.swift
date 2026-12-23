import SwiftUI

/// A routine Chat proposed: its name, when it runs, what it does, and
/// whether it is on. Turn it on makes it, as on the dashboard's card; pausing
/// or deleting it stays on the dashboard, which the card links to once made.
struct RoutineDraftCardView: View {
    let part: MessagePart.RoutineDraftPart
    /// Nil when the routines could not be read; the line is left out.
    let status: RoutineStatus?
    /// A visitor cannot turn a routine on, so gets neither the button nor the link.
    var canTurnOn = true
    /// The routine is being made.
    var turningOn = false
    /// Why the last Turn it on failed.
    var error: String? = nil
    var onTurnOn: () -> Void = {}

    @RowOpen("details") private var showsAction
    @Environment(AppModel.self) private var model
    @Environment(\.openInstancePage) private var openInstancePage

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: RoutineCardText.symbol(part.trigger))
                    .romeFont(CardScale.iconGlyph)
                    .foregroundStyle(Palette.primaryText)
                    .frame(width: CardScale.iconBox, height: CardScale.iconBox)
                    .background(Palette.primarySoft, in: RoundedRectangle(cornerRadius: CardScale.iconCorner, style: .continuous))
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: RoutineCardText.kind(part.trigger))
                        .romeFont(CardScale.label)
                        .foregroundStyle(Palette.sub)
                    Text(verbatim: part.name)
                        .romeFont(CardScale.title, .semibold)
                        .tracking(-0.3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if let status {
                    Text(verbatim: RoutineCardText.status(status))
                        .romeFont(CardScale.caption)
                        .foregroundStyle(Palette.sub)
                }
            }
            // Before it is on, the card also says exactly what will run.
            let details = canTurnOn && RoutineCardText.offersTurnOn(part, status: status)
            let rows = RoutineCardText.rows(part, details: details)
            let hasSummary = !part.thenSummary.isEmpty || part.previewBody != nil
            let hidesAction = details && hasSummary && !showsAction
            let visible = hidesAction ? rows.filter { !$0.code } : rows
            VStack(spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.offset) { index, row in
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(verbatim: row.label)
                            .romeFont(CardScale.caption)
                            .foregroundStyle(Palette.sub)
                            .frame(width: 64, alignment: .leading)
                        Text(verbatim: row.value)
                            .romeFont(CardScale.body, design: row.code ? .monospaced : .default)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, CardScale.fieldRowPadding)
                    .overlay(alignment: .top) {
                        if index > 0 { Rectangle().fill(Palette.hair).frame(height: 0.5) }
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 2)
            .background(Palette.fill, in: RoundedRectangle(cornerRadius: CardScale.fieldCorner, style: .continuous))
            if details {
                // Read the routines first: an unread state could hide one already made.
                VStack(alignment: .leading, spacing: 8) {
                    if let error {
                        Text(verbatim: error)
                            .romeFont(CardScale.caption, .medium)
                            .foregroundStyle(Palette.destructive)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack {
                        if hasSummary {
                            CardDetailsButton(expanded: $showsAction)
                        }
                        Spacer(minLength: 0)
                        Button(action: onTurnOn) {
                            Group {
                                if turningOn {
                                    Spinner(size: 16, lineWidth: 2.2, color: Palette.onPrimary, trackOpacity: 0.35)
                                        .accessibilityLabel(Text("Turning it on…"))
                                } else {
                                    Text("Turn it on")
                                }
                            }
                            .romeFont(CardScale.actionFont, .semibold)
                            .foregroundStyle(Palette.onPrimary)
                            .padding(.horizontal, 16)
                            .frame(minWidth: 88, minHeight: CardScale.actionHeight)
                            .background(Palette.primary, in: Capsule())
                        }
                        .buttonStyle(PressScaleStyle(scale: 0.97))
                        .disabled(turningOn)
                        .accessibilityIdentifier("routine-turn-on")
                    }
                }
            } else if canTurnOn, let routineId = status?.routineId, let origin = model.webURL {
                // Pausing or deleting it stays on the dashboard.
                Button {
                    openInstancePage(InstancePages.routines(origin: origin, routineId: routineId))
                } label: {
                    HStack(spacing: 4) {
                        Text("Open in Routines")
                        Image(systemName: "chevron.right").romeFont(12, .semibold)
                    }
                    .romeFont(CardScale.body, .medium)
                    .foregroundStyle(Palette.primaryText)
                }
                .buttonStyle(PressScaleStyle())
            }
        }
        .cardPadding()
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.bigCardRadius, style: .continuous))
        .hairline(radius: Metrics.bigCardRadius)
        .accessibilityElement(children: .contain)
    }
}

/// The words on a routine card, kept apart from the view so tests read them.
enum RoutineCardText {
    struct Row: Hashable {
        let label: String
        let value: String
        /// An id, such as the action's, drawn in a code face.
        var code = false
    }

    static func kind(_ trigger: MessagePart.RoutineDraftPart.Trigger) -> String {
        switch trigger {
        case .schedule: return String(localized: "Scheduled routine")
        case .event: return String(localized: "Event routine")
        case .manual: return String(localized: "Manual routine")
        }
    }

    static func symbol(_ trigger: MessagePart.RoutineDraftPart.Trigger) -> String {
        switch trigger {
        case .schedule: return "calendar.badge.clock"
        case .event: return "bell"
        case .manual: return "play"
        }
    }

    /// When it runs, what narrows it, and what it does, as the dashboard's
    /// card lists them. `details`: also the message or summary the action's
    /// preview gives, its channel or fields, and the action itself, as the
    /// web's Details shows them before the routine is turned on.
    static func rows(_ part: MessagePart.RoutineDraftPart, details: Bool = false) -> [Row] {
        var rows: [Row] = []
        let when = part.trigger == .manual && part.watchLabel.isEmpty ? String(localized: "When you run it") : part.watchLabel
        if !when.isEmpty {
            rows.append(Row(label: part.trigger == .event ? String(localized: "Watches") : String(localized: "Runs"), value: when))
        }
        if let filter = part.filterSummary {
            rows.append(Row(label: String(localized: "Only when"), value: filter))
        }
        if !part.thenSummary.isEmpty {
            rows.append(Row(label: String(localized: "Then"), value: part.thenSummary))
        }
        guard details else { return rows }
        if let body = part.previewBody {
            rows.append(Row(label: String(localized: "Details"), value: body))
        }
        rows += part.previewFields.map { Row(label: $0.label, value: $0.value) }
        if let action = part.spec?.actionName {
            rows.append(Row(label: String(localized: "Action"), value: action, code: true))
        }
        return rows
    }

    static func status(_ status: RoutineStatus) -> String {
        switch status {
        case .notOn: return String(localized: "Not on")
        case .on: return String(localized: "On")
        case .paused: return String(localized: "Paused")
        }
    }

    /// Turn it on shows while the routines were read and none was made from
    /// the card, and the card holds what to make it from.
    static func offersTurnOn(_ part: MessagePart.RoutineDraftPart, status: RoutineStatus?) -> Bool {
        status == .notOn && part.spec != nil
    }

    /// What `POST /routines` makes the routine from, as the dashboard's card
    /// sends it: the card's key, so a second press finds the first routine,
    /// and the chat it is in, which the routine then works for. Nil when the
    /// card cannot be turned on.
    static func createBody(_ part: MessagePart.RoutineDraftPart, chatId: String?) -> JSONValue? {
        guard let spec = part.spec else { return nil }
        var body: [String: JSONValue] = [
            "name": .string(part.name),
            "trigger": spec.trigger,
            "actionName": .string(spec.actionName),
            "args": spec.args,
            "enabled": .bool(true),
        ]
        if let key = part.routineKey { body["key"] = .string(key) }
        // The guardian's main chat is `concierge` on the server too.
        if let chatId, !chatId.isEmpty { body["chatId"] = .string(chatId) }
        return .object(body)
    }

    /// The line under a card whose routine could not be made: the server's
    /// reason when it gave one.
    static func failure(_ error: Error) -> String {
        if case APIError.server(_, let message?) = error, !message.isEmpty { return message }
        if let error = error as? APIError, error == .offline || error == .network {
            return error.errorDescription ?? String(localized: "Could not turn it on")
        }
        return String(localized: "Could not turn it on")
    }
}
