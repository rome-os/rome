import EventKit
import Foundation

// The phone's calendars through EventKit, behind a protocol so the actions
// and the sync are tested with a fake. Every calendar on the phone counts,
// whichever account it comes from (iCloud, Google, Exchange).

/// One event, or one occurrence of a repeating one.
struct CalendarEventItem: Equatable, Sendable {
    /// EventKit's `eventIdentifier`: the same for every occurrence of a series.
    var id: String
    /// The occurrence's original start, for one of a repeating series: with
    /// the id it names that occurrence.
    var occurrence: Date?
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var location: String?
    var notes: String?
    var calendar: String
    var calendarId: String
    /// busy | free | tentative | unavailable | none
    var availability: String
    /// none | confirmed | tentative | canceled
    var status: String
    var attendees: [String] = []
    var url: String?
    /// Minutes before the start, longest first. Below 0 is after it, which an
    /// all-day event uses. Alerts at a place are left out.
    var alerts: [Int] = []
    /// The series' RRULE, for one of a repeating series.
    var rule: String?

    var recurring: Bool { occurrence != nil }
}

/// One calendar on the phone.
struct CalendarListItem: Equatable, Sendable {
    var id: String
    var title: String
    /// The account it belongs to, such as iCloud or Gmail.
    var account: String
    var writable: Bool
    var isDefault: Bool

    /// The calendar with this id, or the only one with this title in any case.
    /// Two accounts can each have a "Work", and a guess could put an event on
    /// a shared one.
    static func named(_ name: String, in lists: [CalendarListItem]) throws -> CalendarListItem {
        if let match = lists.first(where: { $0.id == name }) { return match }
        let titled = lists.filter { $0.title.localizedCaseInsensitiveCompare(name) == .orderedSame }
        guard let match = titled.first else { throw CalendarFailure.unknownList(name) }
        guard titled.count == 1 else {
            throw CalendarFailure.invalid("\(titled.count) calendars are named \"\(name)\", in \(titled.map(\.account).joined(separator: ", ")). Pass the id of the one the user means, from calendar.calendars.")
        }
        return match
    }
}

/// Whether iOS lets the app read the calendars.
enum CalendarAccessState: Equatable, Sendable {
    case granted
    case denied
    case notAsked
}

struct EventDraft: Equatable, Sendable {
    var title: String
    var start: Date
    var end: Date
    var allDay = false
    var location: String?
    var notes: String?
    var url: String?
    /// A calendar's id or title; nil for the default calendar.
    var calendar: String?
    var alerts: [Int]?
    var rule: RepeatRule?
    var availability: String?
}

/// What an edit changes; nil keeps the field.
struct EventChanges: Equatable, Sendable {
    var title: String?
    var start: Date?
    var end: Date?
    var allDay: Bool?
    var location: String?
    var notes: String?
    var url: String?
    var calendar: String?
    /// All its alerts; empty removes them.
    var alerts: [Int]?
    var rule: RuleChange?
    var availability: String?
    /// The whole series from this occurrence on, not only this one.
    var future = false
}

enum RuleChange: Equatable, Sendable {
    case stop
    case set(RepeatRule)
}

enum CalendarFailure: Error, Equatable {
    case denied
    case notFound(String)
    case readOnly(String)
    case unknownList(String)
    /// An edit or delete of a repeating event that names no occurrence.
    case needsOccurrence(String)
    /// An argument the event or its calendar cannot take, and why.
    case invalid(String)
    case failed(String)
}

protocol CalendarReading: Sendable {
    func access() -> CalendarAccessState
    /// iOS's own prompt, when it never asked.
    func requestAccess() async
    func events(in window: DateInterval) async throws -> [CalendarEventItem]
    func lists() async -> [CalendarListItem]
    func createEvent(_ draft: EventDraft) async throws -> CalendarEventItem
    func updateEvent(id: String, occurrence: Date?, changes: EventChanges) async throws -> CalendarEventItem
    /// Removes the event, or one occurrence and with `future` the later ones,
    /// and answers what it removed.
    func deleteEvent(id: String, occurrence: Date?, future: Bool) async throws -> CalendarEventItem
}

/// EventKit, on one store. An actor, since `EKEventStore` is not thread-safe.
actor LiveCalendar: CalendarReading {
    private let store = EKEventStore()

    nonisolated func access() -> CalendarAccessState { Self.state() }

    private nonisolated static func state() -> CalendarAccessState {
        switch EKEventStore.authorizationStatus(for: .event) {
        case .fullAccess: return .granted
        case .notDetermined: return .notAsked
        // Write-only cannot read, which the sync and every read need.
        default: return .denied
        }
    }

    func requestAccess() async {
        if Self.state() == .notAsked { _ = try? await store.requestFullAccessToEvents() }
        // A store made before access sees no calendars until it is reset.
        store.reset()
    }

    func events(in window: DateInterval) throws -> [CalendarEventItem] {
        guard Self.state() == .granted else { throw CalendarFailure.denied }
        let predicate = store.predicateForEvents(withStart: window.start, end: window.end, calendars: nil)
        return store.events(matching: predicate).compactMap(Self.item)
    }

    func lists() -> [CalendarListItem] {
        guard Self.state() == .granted else { return [] }
        let main = store.defaultCalendarForNewEvents?.calendarIdentifier
        return store.calendars(for: .event).map {
            CalendarListItem(id: $0.calendarIdentifier, title: $0.title, account: $0.source?.title ?? "", writable: $0.allowsContentModifications, isDefault: $0.calendarIdentifier == main)
        }
    }

    func createEvent(_ draft: EventDraft) throws -> CalendarEventItem {
        guard Self.state() == .granted else { throw CalendarFailure.denied }
        let event = EKEvent(eventStore: store)
        event.calendar = try calendar(draft.calendar)
        event.title = draft.title
        event.startDate = draft.start
        event.endDate = draft.end
        event.isAllDay = draft.allDay
        event.location = draft.location
        event.notes = draft.notes
        event.url = draft.url.flatMap(URL.init(string:))
        if let availability = draft.availability { try Self.set(availability, on: event) }
        if let alerts = draft.alerts { try Self.set(alerts, on: event) }
        if let rule = draft.rule { try Self.set(rule, on: event) }
        do {
            try store.save(event, span: draft.rule == nil ? .thisEvent : .futureEvents, commit: true)
        } catch {
            throw CalendarFailure.failed(error.localizedDescription)
        }
        guard let item = Self.item(event) else { throw CalendarFailure.failed("The event was saved without an id.") }
        return item
    }

    func updateEvent(id: String, occurrence: Date?, changes: EventChanges) throws -> CalendarEventItem {
        guard Self.state() == .granted else { throw CalendarFailure.denied }
        guard let event = find(id: id, occurrence: occurrence) else { throw CalendarFailure.notFound(id) }
        // Without an occurrence, EventKit hands back the series' first one:
        // the edit would land on a meeting long past, or re-anchor the series.
        if occurrence == nil, Self.repeats(event) { throw CalendarFailure.needsOccurrence(id) }
        guard event.calendar.allowsContentModifications else { throw CalendarFailure.readOnly(event.calendar.title) }
        if changes.rule != nil, Self.repeats(event), !changes.future {
            throw CalendarFailure.invalid("A new repeat applies to this and later occurrences: pass future: true.")
        }
        // EventKit moves every occurrence, whichever one it is asked to move.
        if changes.calendar != nil, Self.repeats(event), !changes.future {
            throw CalendarFailure.invalid("A repeating event moves to another calendar whole, earlier occurrences included: pass future: true if the user wants that.")
        }
        do {
            try apply(changes, to: event)
            // A rule on an event that did not repeat makes the later occurrences.
            try store.save(event, span: changes.future || changes.rule != nil ? .futureEvents : .thisEvent, commit: true)
        } catch {
            // The store hands out the same object again: a refused change must not stay on it.
            event.rollback()
            throw (error as? CalendarFailure) ?? CalendarFailure.failed(error.localizedDescription)
        }
        guard let item = Self.item(event) else { throw CalendarFailure.failed("The event has no id.") }
        return item
    }

    private func apply(_ changes: EventChanges, to event: EKEvent) throws {
        if let name = changes.calendar { event.calendar = try calendar(name) }
        if let title = changes.title { event.title = title }
        if let allDay = changes.allDay { event.isAllDay = allDay }
        if let start = changes.start {
            // A new start alone keeps the event's length.
            let length = event.endDate.timeIntervalSince(event.startDate)
            event.startDate = start
            if changes.end == nil { event.endDate = start.addingTimeInterval(length) }
        }
        if let end = changes.end { event.endDate = end }
        if let location = changes.location { event.location = location.isEmpty ? nil : location }
        if let notes = changes.notes { event.notes = notes.isEmpty ? nil : notes }
        if let url = changes.url { event.url = url.isEmpty ? nil : URL(string: url) }
        if let availability = changes.availability { try Self.set(availability, on: event) }
        if let alerts = changes.alerts { try Self.set(alerts, on: event) }
        switch changes.rule {
        case .stop: event.recurrenceRules = nil
        case .set(let rule): try Self.set(rule, on: event)
        case nil: break
        }
    }

    // MARK: Fields that need a check

    private static func set(_ alerts: [Int], on event: EKEvent) throws {
        guard event.isAllDay || alerts.allSatisfy({ $0 >= 0 }) else {
            throw CalendarFailure.invalid("Only an all-day event takes an alert after its start.")
        }
        let places = (event.alarms ?? []).filter { $0.proximity != .none }
        event.alarms = places + Set(alerts).sorted(by: >).map { EKAlarm(relativeOffset: TimeInterval(-$0 * 60)) }
    }

    private static func set(_ rule: RepeatRule, on event: EKEvent) throws {
        if let problem = rule.problem(start: event.startDate, zone: event.timeZone ?? .current) { throw CalendarFailure.invalid("repeat: \(problem)") }
        event.recurrenceRules = [rule.eventKit]
    }

    private static let availabilities: [(name: String, value: EKEventAvailability, mask: EKCalendarEventAvailabilityMask)] = [
        ("busy", .busy, .busy), ("free", .free, .free), ("tentative", .tentative, .tentative), ("unavailable", .unavailable, .unavailable),
    ]
    static var availabilityNames: [String] { availabilities.map(\.name) }

    private static func set(_ name: String, on event: EKEvent) throws {
        // EventKit drops a value the calendar does not support without an error.
        guard let match = availabilities.first(where: { $0.name == name }), event.calendar.supportedEventAvailabilities.contains(match.mask) else {
            throw CalendarFailure.invalid("The calendar \"\(event.calendar.title)\" does not support availability \"\(name)\".")
        }
        event.availability = match.value
    }

    func deleteEvent(id: String, occurrence: Date?, future: Bool) throws -> CalendarEventItem {
        guard Self.state() == .granted else { throw CalendarFailure.denied }
        guard let event = find(id: id, occurrence: occurrence) else { throw CalendarFailure.notFound(id) }
        // As for an edit: without an occurrence, EventKit hands back the
        // series' first one, and `.thisEvent` would remove that one instead.
        if occurrence == nil, Self.repeats(event) { throw CalendarFailure.needsOccurrence(id) }
        guard event.calendar.allowsContentModifications else { throw CalendarFailure.readOnly(event.calendar.title) }
        guard let item = Self.item(event) else { throw CalendarFailure.failed("The event has no id.") }
        do {
            try store.remove(event, span: future ? .futureEvents : .thisEvent, commit: true)
        } catch {
            throw CalendarFailure.failed(error.localizedDescription)
        }
        return item
    }

    /// One event, or the one occurrence of a series that started at
    /// `occurrence`. An occurrence that is not there (moved, detached or
    /// deleted) finds nothing: `event(withIdentifier:)` would return the
    /// series' first occurrence, and the edit would land on another meeting.
    private func find(id: String, occurrence: Date?) -> EKEvent? {
        guard let occurrence else { return store.event(withIdentifier: id) }
        let predicate = store.predicateForEvents(withStart: occurrence.addingTimeInterval(-86_400), end: occurrence.addingTimeInterval(86_400), calendars: nil)
        return store.events(matching: predicate).first { $0.eventIdentifier == id && $0.occurrenceDate == occurrence }
    }

    /// The calendar a new event goes in: one named by id or title, else the default.
    private func calendar(_ name: String?) throws -> EKCalendar {
        guard let name, !name.isEmpty else {
            guard let main = store.defaultCalendarForNewEvents else { throw CalendarFailure.unknownList("default") }
            return main
        }
        let id = try CalendarListItem.named(name, in: lists()).id
        guard let match = store.calendar(withIdentifier: id) else { throw CalendarFailure.unknownList(name) }
        guard match.allowsContentModifications else { throw CalendarFailure.readOnly(match.title) }
        return match
    }

    // MARK: Items

    /// One of a series, including an occurrence edited on its own, which
    /// may no longer report the series' rules but shares its id.
    private static func repeats(_ event: EKEvent) -> Bool {
        event.hasRecurrenceRules || event.isDetached
    }

    private static func item(_ event: EKEvent) -> CalendarEventItem? {
        guard let id = event.eventIdentifier, let start = event.startDate, let end = event.endDate else { return nil }
        return CalendarEventItem(
            id: id,
            occurrence: repeats(event) ? event.occurrenceDate : nil,
            title: event.title ?? "",
            start: start,
            end: end,
            allDay: event.isAllDay,
            location: event.location?.nilIfEmpty,
            notes: event.notes?.nilIfEmpty,
            calendar: event.calendar?.title ?? "",
            calendarId: event.calendar?.calendarIdentifier ?? "",
            availability: availability(event.availability),
            status: status(event.status),
            attendees: (event.attendees ?? []).compactMap { $0.name?.nilIfEmpty },
            url: event.url?.absoluteString,
            alerts: alerts(event, start: start),
            rule: event.recurrenceRules?.first.map(RepeatRule.text)
        )
    }

    private static func alerts(_ event: EKEvent, start: Date) -> [Int] {
        (event.alarms ?? []).filter { $0.proximity == .none }.map { alarm in
            let before = alarm.absoluteDate.map { start.timeIntervalSince($0) } ?? -alarm.relativeOffset
            return Int((before / 60).rounded())
        }.sorted(by: >)
    }

    private static func availability(_ value: EKEventAvailability) -> String {
        availabilities.first { $0.value == value }?.name ?? "none"
    }

    private static func status(_ value: EKEventStatus) -> String {
        switch value {
        case .confirmed: return "confirmed"
        case .tentative: return "tentative"
        case .canceled: return "canceled"
        default: return "none"
        }
    }
}

extension String {
    fileprivate var nilIfEmpty: String? { isEmpty ? nil : self }
}
