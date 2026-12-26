import EventKit
import Foundation

// How an event repeats, as an iCalendar RRULE: the part of it that the
// calendar writes take, and any rule on the phone as text for the reads.

struct RepeatRule: Equatable, Sendable {
    enum Frequency: String, Sendable {
        case daily = "DAILY"
        case weekly = "WEEKLY"
        case monthly = "MONTHLY"
        case yearly = "YEARLY"
    }

    enum End: Equatable, Sendable {
        case count(Int)
        /// The last moment an occurrence may start.
        case until(Date)
    }

    static let dayNames = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

    var frequency: Frequency
    var interval = 1
    /// `Calendar`'s weekdays, 1 for Sunday. Only for a weekly rule.
    var weekdays: [Int] = []
    var end: End?

    /// What the rule would do wrong for an event that starts at `start`, or nil.
    /// `zone` is the event's own time zone, which BYDAY goes by.
    func problem(start: Date, zone: TimeZone) -> String? {
        if case .until(let last) = end, last < start { return "UNTIL is before the event starts." }
        // EventKit adds the event on its start day too, one more than the rule asks for.
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        if !weekdays.isEmpty, !weekdays.contains(calendar.component(.weekday, from: start)) {
            return "The event must start on one of the days in BYDAY, in its time zone (\(zone.identifier))."
        }
        return nil
    }

    // MARK: Text

    /// Reads such as `FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270110`. A date in UNTIL
    /// includes that day, in the calendar's time zone. Throws
    /// `CalendarFailure.invalid` for a part it does not support, so no event
    /// repeats otherwise than asked.
    static func parse(_ text: String, calendar: Calendar) throws -> RepeatRule {
        func invalid(_ reason: String) -> CalendarFailure {
            .invalid("repeat: \(reason) It takes FREQ (DAILY, WEEKLY, MONTHLY or YEARLY), INTERVAL, BYDAY (days such as MO,WE, with WEEKLY only) and either COUNT or UNTIL, such as FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270110.")
        }
        var parts: [String: String] = [:]
        for part in text.uppercased().split(separator: ";") {
            let pair = part.split(separator: "=", omittingEmptySubsequences: false).map(String.init)
            guard pair.count == 2, parts[pair[0]] == nil else { throw invalid("\"\(part)\" is not valid.") }
            parts[pair[0]] = pair[1]
        }
        guard let frequency = parts.removeValue(forKey: "FREQ").flatMap(Frequency.init(rawValue:)) else { throw invalid("FREQ is missing or not supported.") }
        func whole(_ name: String) throws -> Int? {
            guard let value = parts.removeValue(forKey: name) else { return nil }
            guard let number = Int(value), (1...999).contains(number) else { throw invalid("\(name) must be a whole number from 1 to 999.") }
            return number
        }
        var rule = RepeatRule(frequency: frequency)
        rule.interval = try whole("INTERVAL") ?? 1
        if let days = parts.removeValue(forKey: "BYDAY") {
            guard frequency == .weekly else { throw invalid("BYDAY goes with WEEKLY only.") }
            rule.weekdays = try days.split(separator: ",", omittingEmptySubsequences: false).map { day in
                guard let index = dayNames.firstIndex(of: String(day)) else { throw invalid("\"\(day)\" is not a day.") }
                return index + 1
            }
        }
        if let count = try whole("COUNT") { rule.end = .count(count) }
        if let until = parts.removeValue(forKey: "UNTIL") {
            guard rule.end == nil else { throw invalid("Send COUNT or UNTIL, not both.") }
            guard let last = lastMoment(until, calendar: calendar) else { throw invalid("UNTIL must be such as 20270110 or 20270110T090000Z.") }
            rule.end = .until(last)
        }
        if let other = parts.keys.sorted().first { throw invalid("\(other) is not supported.") }
        return rule
    }

    private static func lastMoment(_ text: String, calendar: Calendar) -> Date? {
        guard let match = text.wholeMatch(of: /(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?/) else { return nil }
        let date = "\(match.1)-\(match.2)-\(match.3)"
        guard let hour = match.4, let minute = match.5, let second = match.6 else {
            return HealthDates.parse(date, endOfDay: true, calendar: calendar)?.addingTimeInterval(-1)
        }
        return HealthDates.parse("\(date)T\(hour):\(minute):\(second)\(match.7 ?? "")", endOfDay: false, calendar: calendar)
    }

    // MARK: EventKit

    var eventKit: EKRecurrenceRule {
        let frequency: EKRecurrenceFrequency = switch frequency {
        case .daily: .daily
        case .weekly: .weekly
        case .monthly: .monthly
        case .yearly: .yearly
        }
        let end: EKRecurrenceEnd? = switch end {
        case .count(let count): EKRecurrenceEnd(occurrenceCount: count)
        case .until(let date): EKRecurrenceEnd(end: date)
        case nil: nil
        }
        return EKRecurrenceRule(
            recurrenceWith: frequency, interval: interval,
            daysOfTheWeek: weekdays.isEmpty ? nil : weekdays.compactMap { EKWeekday(rawValue: $0).map { EKRecurrenceDayOfWeek($0) } },
            daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end
        )
    }

    /// Any rule on the phone, with the parts the writes do not take.
    static func text(_ rule: EKRecurrenceRule) -> String {
        let frequency: Frequency = switch rule.frequency {
        case .daily: .daily
        case .weekly: .weekly
        case .monthly: .monthly
        case .yearly: .yearly
        @unknown default: .daily
        }
        var parts = ["FREQ=\(frequency.rawValue)"]
        if rule.interval > 1 { parts.append("INTERVAL=\(rule.interval)") }
        if let days = rule.daysOfTheWeek, !days.isEmpty {
            parts.append("BYDAY=" + days.map { ($0.weekNumber == 0 ? "" : "\($0.weekNumber)") + dayNames[$0.dayOfTheWeek.rawValue - 1] }.joined(separator: ","))
        }
        let lists = [
            ("BYMONTHDAY", rule.daysOfTheMonth), ("BYMONTH", rule.monthsOfTheYear), ("BYWEEKNO", rule.weeksOfTheYear),
            ("BYYEARDAY", rule.daysOfTheYear), ("BYSETPOS", rule.setPositions),
        ]
        for (name, numbers) in lists {
            if let numbers, !numbers.isEmpty { parts.append("\(name)=" + numbers.map(\.stringValue).joined(separator: ",")) }
        }
        if let end = rule.recurrenceEnd {
            if let date = end.endDate {
                let stamp = date.formatted(.iso8601.dateSeparator(.omitted).timeSeparator(.omitted))
                parts.append("UNTIL=\(stamp)")
            } else {
                parts.append("COUNT=\(end.occurrenceCount)")
            }
        }
        return parts.joined(separator: ";")
    }
}
