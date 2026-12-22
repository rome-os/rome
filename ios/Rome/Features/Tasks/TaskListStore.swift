import SwiftUI
import Foundation
import Observation
import OSLog

let taskListLog = Logger(subsystem: "cc.romeos.mobile", category: "TaskList")

/// One Concierge chat's task list, the Agent page's Tasks tab: what runs for
/// the chat, in the one panel's groups the server makes, and its rows' actions. It reads again whenever the live socket
/// says something in it changed, and after a reconnect, one read at a time
/// (docs/domains/chats.md#task-list).
@MainActor
@Observable
final class TaskListStore {
    /// The chat's server id.
    let chatId: String
    private(set) var groups: [TaskListGroup] = []
    private(set) var loaded = false
    private(set) var loadFailed = false
    /// Rows whose menu action was pressed and has not shown its effect yet,
    /// by row id (`TaskListItem.id`): the row says so on its line.
    private(set) var pending: [String: TaskListAction] = [:]
    /// A brief notice after a press or a page read failed; the store clears
    /// it after a few seconds, so it never shows again when the tab reappears.
    private(set) var failure: String?
    @ObservationIgnored private var failureClear: Task<Void, Never>?
    /// The span a notice stays up.
    @ObservationIgnored var noticeSpan: Duration = .seconds(3)

    @ObservationIgnored private let backend: RomeBackend
    @ObservationIgnored private var tokens: [UUID] = []
    @ObservationIgnored private var reads = 0
    /// The read whose list is shown; 0 before any.
    @ObservationIgnored private var applied = 0

    /// How many ended rows a page holds, as the server pages them.
    nonisolated static let endedPage = 20

    /// Ended pages read with "Show more", after the list's own first page.
    private(set) var olderEnded: [TaskListItem] = []
    /// Where the next older page starts once one was read; nil before any.
    @ObservationIgnored private var olderCursor: String??
    /// Goes up when the first Ended page changes: older pages read before
    /// no longer follow it, and one still on its way is dropped.
    @ObservationIgnored private var endedGeneration = 0
    private(set) var loadingMore = false

    /// The Ended group as shown: its first page, then the older pages read
    /// since, each row once.
    var endedItems: [TaskListItem] {
        guard let first = groups.first(where: { $0.key == .ended }) else { return [] }
        // A row the latest read holds anywhere (a task that left Ended, one
        // now on the first page) is never also drawn from an older page.
        let current = Set(groups.flatMap { $0.items.map(\.id) })
        return first.items + olderEnded.filter { !current.contains($0.id) }
    }

    /// How many ended rows there are in all.
    var endedTotal: Int {
        groups.first(where: { $0.key == .ended })?.total ?? endedItems.count
    }

    /// The cursor of the next page to read, or nil when there is none.
    private var endedCursor: String? {
        if let olderCursor { return olderCursor }
        return groups.first(where: { $0.key == .ended })?.nextCursor
    }

    /// How many ended rows are still to read.
    var endedMore: Int { endedCursor == nil ? 0 : max(endedTotal - endedItems.count, 0) }

    /// "Show more": the next page of Ended, by the cursor the last page gave.
    func showMoreEnded() {
        guard let cursor = endedCursor, !loadingMore else { return }
        loadingMore = true
        let generation = endedGeneration
        Task {
            defer { loadingMore = false }
            do {
                let page = try await backend.endedTasks(chatId: chatId, endedBefore: cursor)
                guard generation == endedGeneration else { return }
                let ended = page.groups.first { $0.key == .ended }
                olderEnded += ended?.items ?? []
                olderCursor = .some(ended?.nextCursor)
            } catch {
                taskListLog.error("ended page of \(self.chatId, privacy: .public) failed: \(String(describing: error), privacy: .public)")
                fail(String(localized: "Failed to load tasks"))
            }
        }
    }

    init(chatId: String, backend: RomeBackend) {
        self.chatId = chatId
        self.backend = backend
    }

    /// The page opened: listen for changes and read the list now. The read
    /// is the store's own, so no view going away can cancel it. A list read
    /// before shows at once; a tab that failed shows its spinner again while
    /// this read runs, so "Failed to load tasks" only ever follows a read
    /// that failed.
    func open() {
        start()
        if groups.isEmpty, loadFailed {
            loadFailed = false
            loaded = false
        }
        Task { await load() }
    }

    /// Whether a task waits on the guardian: the dot on a header's Tasks.
    var needsYou: Bool {
        groups.contains { $0.key == .needsYou && !$0.items.isEmpty }
    }

    /// How many views read the list live: the Agent page and the header of
    /// the chat on screen. It is listened to while one does.
    @ObservationIgnored private var holds = 0

    /// A view starts reading the list live: it is read now, and listened to.
    func hold() {
        holds += 1
        open()
    }

    /// A view stops reading it; the last one stops the listening.
    func release() {
        holds = max(holds - 1, 0)
        if holds == 0 { stop() }
    }

    /// Listens for changes; `open` reads.
    func start() {
        guard tokens.isEmpty else { return }
        tokens.append(backend.events.subscribe(LiveTopic.chatTasks(chatId)) { [weak self] event in
            self?.handle(event)
        })
    }

    func stop() {
        for token in tokens { backend.events.unsubscribe(token) }
        tokens = []
    }

    /// The read on its way, with any that was asked for while it ran.
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var readAgain = false

    /// Reads the list: one read at a time, and the changes that come while
    /// it runs share one read after it. Returns once the list read covers
    /// what had changed when it was called.
    func load() async {
        if let loading {
            readAgain = true
            await loading.value
            return
        }
        let reading = Task {
            repeat {
                readAgain = false
                await read()
            } while readAgain
            // In the same step as the last check: a load from now on starts anew.
            loading = nil
        }
        loading = reading
        await reading.value
    }

    private func read() async {
        reads += 1
        let mine = reads
        taskListLog.notice("read \(mine) of \(self.chatId, privacy: .public)")
        do {
            let list = try await backend.taskList(chatId: chatId)
            // A newer read already put its list up: this older one gives way.
            guard mine > applied else { return }
            applied = mine
            let newGroups = TaskListGroup.ordered(list.groups)
            // A first Ended page that moved (a task ended, rows shifted)
            // leaves the older pages read before with gaps or repeats: they go,
            // and "Show more" reads on from the new first page.
            let firstEnded = { (groups: [TaskListGroup]) in groups.first { $0.key == .ended }.map { $0.items.map(\.id) } ?? [] }
            if firstEnded(newGroups) != firstEnded(groups) {
                endedGeneration += 1
                olderEnded = []
                olderCursor = nil
            }
            groups = newGroups
            loadFailed = false
            loaded = true
            // A stop or a mark done shows its effect once the task reads as ended.
            pending = pending.filter { id, action in
                guard action.holdsUntilEnded else { return true }
                return task(row: id).map { !TaskListWords.isEnded($0.task) } ?? false
            }
        } catch is CancellationError {
            // A read given up on says nothing about the list.
            taskListLog.notice("read \(mine) cancelled")
        } catch {
            taskListLog.error("read \(mine) of \(self.chatId, privacy: .public) failed: \(String(describing: error), privacy: .public)")
            // What is shown stays. Only with no list at all, and no other read
            // on its way that could still bring one, does the tab say it failed.
            guard groups.isEmpty, applied == 0, mine == reads, !readAgain else { return }
            loadFailed = true
            loaded = true
        }
    }

    private func handle(_ event: LiveEvent) {
        switch event {
        case .taskListChanged(let id, _, _, let list) where id == chatId:
            // Only a task of another chat changed, which the list does not show.
            guard list else { return }
            Task { await load() }
        case .reconnected:
            Task { await load() }
        default:
            break
        }
    }

    func task(_ id: String) -> TaskListItem.Task? {
        for group in groups {
            for case .task(let item) in group.items where item.task.id == id { return item }
        }
        return nil
    }

    /// The task of row `id` (`task:<id>`), when the list holds it.
    private func task(row id: String) -> TaskListItem.Task? {
        id.hasPrefix("task:") ? task(String(id.dropFirst("task:".count))) : nil
    }

    /// Runs `action` from `item`'s menu at once: the row says it is under way
    /// until the list reads again (a stop or a mark done, until its task
    /// reads as ended). A failure takes the row back and says so briefly.
    /// An action the row's menu does not offer, or a second one while one
    /// is under way, does nothing.
    func perform(_ action: TaskListAction, on item: TaskListItem) {
        guard pending[item.id] == nil, TaskListAction.menu(for: item).contains(action) else { return }
        pending[item.id] = action
        Task {
            do {
                try await send(action, on: item)
                await load()
                if !action.holdsUntilEnded { pending[item.id] = nil }
            } catch {
                taskListLog.error("\(action.rawValue, privacy: .public) on \(item.id, privacy: .public) failed: \(String(describing: error), privacy: .public)")
                pending[item.id] = nil
                fail(TaskListWords.failure(action, on: item))
            }
        }
    }

    private func send(_ action: TaskListAction, on item: TaskListItem) async throws {
        switch (action, item) {
        case (.stop, .task(let task)):
            try await backend.stopListedTask(chatId: chatId, taskId: task.task.id)
        case (.markDone, .task(let task)):
            try await backend.markListedTaskDone(chatId: chatId, taskId: task.task.id)
        case (.cancel, .check(let check)):
            try await backend.cancelListedCheck(chatId: chatId, checkId: check.check.id)
        case (.unfollow, .follow(let follow)):
            try await backend.unfollowListed(chatId: chatId, source: follow.source, target: follow.target)
        case (.pause, .routine(let routine)), (.resume, .routine(let routine)):
            try await backend.setListedRoutineEnabled(chatId: chatId, routineId: routine.id, enabled: action == .resume)
        case (.delete, .routine(let routine)):
            try await backend.deleteListedRoutine(chatId: chatId, routineId: routine.id)
        case (.pause, .brief), (.resume, .brief):
            try await backend.setListedBriefEnabled(chatId: chatId, enabled: action == .resume)
        default:
            // `perform` passes only what the row's menu offers.
            break
        }
    }

    /// A brief notice on the list.
    func fail(_ text: String) {
        failure = text
        failureClear?.cancel()
        failureClear = Task { [weak self, span = noticeSpan] in
            try? await Task.sleep(for: span)
            guard !Task.isCancelled else { return }
            self?.failure = nil
        }
    }
}

/// How the task list words its rows: one line of state, then the time that
/// goes with it. Pure, so the wording is tested without a view.
enum TaskListWords {
    /// "Waiting for your answer · 5 min ago": the parts that are there, joined.
    static func line(_ parts: String?...) -> String {
        parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// The four statuses the server derives; without one, the row's own state decides.
    static func status(_ task: ConciergeTask) -> String {
        if let status = task.status, ["needs_you", "active", "later", "ended"].contains(status) { return status }
        switch task.state {
        case .needsUser: return "needs_you"
        case .next, .watching: return "later"
        case .done, .dropped: return "ended"
        case .doing: return "active"
        }
    }

    static func isEnded(_ task: ConciergeTask) -> Bool { status(task) == "ended" }

    /// What a row's line says while its menu action is under way.
    static func pending(_ action: TaskListAction) -> String {
        switch action {
        case .stop: return String(localized: "Stopping…")
        case .markDone: return String(localized: "Marking done…")
        case .cancel: return String(localized: "Cancelling…")
        case .unfollow: return String(localized: "Unfollowing…")
        case .pause: return String(localized: "Pausing…")
        case .resume: return String(localized: "Resuming…")
        case .delete: return String(localized: "Deleting…")
        }
    }

    /// What a failed action on `item` says: the daily briefs name themselves.
    static func failure(_ action: TaskListAction, on item: TaskListItem) -> String {
        guard case .brief = item else { return failure(action) }
        return action == .resume
            ? String(localized: "Failed to resume the daily briefs")
            : String(localized: "Failed to pause the daily briefs")
    }

    /// The notice after a menu action failed.
    static func failure(_ action: TaskListAction) -> String {
        switch action {
        case .stop: return String(localized: "Failed to stop the task")
        case .markDone: return String(localized: "Failed to mark the task done")
        case .cancel: return String(localized: "Failed to cancel the reminder")
        case .unfollow: return String(localized: "Failed to unfollow")
        case .pause: return String(localized: "Failed to pause the routine")
        case .resume: return String(localized: "Failed to resume the routine")
        case .delete: return String(localized: "Failed to delete the routine")
        }
    }

    /// What a task's line says: what it waits for, that it runs, when it
    /// runs next, or how it ended.
    static func task(_ item: TaskListItem.Task, now: Date, pending: TaskListAction? = nil) -> String {
        if let pending { return Self.pending(pending) }
        let task = item.task
        let repeats = item.schedule.map(schedule)
        switch status(task) {
        case "needs_you":
            let what = task.openWait?["kind"]?.string == "approval"
                ? String(localized: "Waiting for your approval")
                : String(localized: "Waiting for your answer")
            return line(what, task.waitingSince.map { time($0, now: now) })
        case "later":
            if let check = item.check, let at = check.at {
                return check.recurring
                    ? line(repeats, time(at, now: now))
                    : String(localized: "Checks \(time(at, now: now))")
            }
            if let repeats { return repeats }
            if let at = task.laterAt { return String(localized: "Checks \(time(at, now: now))") }
            return ""
        case "ended":
            let how: String
            switch task.endReason {
            case "failed": how = String(localized: "Failed")
            case "stopped": how = String(localized: "Stopped")
            case "no_response": how = String(localized: "No response")
            default: how = String(localized: "Done")
            }
            return line(how, time(task.completedAt ?? task.updatedAt, now: now))
        default:
            // Active, with how long ago it began.
            return line(repeats, String(localized: "Active"), time(task.updatedAt, now: now))
        }
    }

    static func check(_ item: TaskListItem.Check, now: Date) -> String {
        let when = item.check.at.map { time($0, now: now) }
        if let what = item.check.waitingFor, !what.isEmpty {
            return line(String(localized: "Waiting for \(what)"), when)
        }
        return when.map { String(localized: "Checks \($0)") } ?? ""
    }

    static func follow(_ item: TaskListItem.Follow, now: Date = .now) -> String {
        let state: String?
        switch item.state {
        case "unavailable": state = String(localized: "Not available")
        case "off": state = String(localized: "Off")
        default: state = nil
        }
        let digest = item.digestTimes.isEmpty ? nil : String(localized: "Digest daily at \(list(item.digestTimes.map(clock)))")
        // The service is the title already when nothing else names the follow.
        return line(item.target.isEmpty ? nil : item.label, state, digest, item.nextAt.map { time($0, now: now) })
    }

    /// "Daily at 9:00 AM and 6:00 PM · in 3 hr", or "… · Paused".
    static func brief(_ item: TaskListItem.Brief, now: Date) -> String {
        line(
            String(localized: "Daily at \(item.times.map(clock).formatted(.list(type: .and)))"),
            item.enabled ? nil : String(localized: "Paused"),
            item.nextAt.map { time($0, now: now) }
        )
    }

    static func routine(_ item: TaskListItem.Routine, now: Date) -> String {
        line(
            trigger(item.trigger),
            item.enabled ? nil : String(localized: "Paused"),
            item.nextRunAt.map { time($0, now: now) },
            item.lastRun?.status == "error" ? String(localized: "Last run failed") : nil,
            item.fromTask.map { String(localized: "From \($0.title)") }
        )
    }

    /// "Daily at 3:47 PM", "Mon, Wed at 9:00 AM".
    static func schedule(_ schedule: TaskListItem.Schedule) -> String {
        let at = clock(schedule.at)
        guard let days = schedule.days, days.count < 7 else { return String(localized: "Daily at \(at)") }
        return String(localized: "\(weekdays(days)) at \(at)")
    }

    /// When a routine fires, as its row says it.
    static func trigger(_ trigger: TaskListItem.Routine.Trigger) -> String {
        switch trigger.type {
        case "manual":
            return String(localized: "Only when run by hand")
        case "event-bus":
            return String(localized: "When \(trigger.eventName ?? "") arrives")
        case "schedule":
            let at = clock(trigger.localTime ?? "")
            if let date = trigger.date {
                return String(localized: "\(day(date)) at \(at)")
            }
            var rule: [String: String] = [:]
            for part in (trigger.rrule ?? "").uppercased().split(separator: ";") {
                let pair = part.split(separator: "=", maxSplits: 1).map(String.init)
                if pair.count == 2 { rule[pair[0]] = pair[1] }
            }
            let interval = rule["INTERVAL"].flatMap(Int.init) ?? 1
            if rule["FREQ"] == "DAILY", interval == 1 {
                let times = dailyClockTimes(rule, fallback: trigger.localTime ?? "")
                let dailyAt = times.isEmpty ? at : times.map(clock).formatted(.list(type: .and))
                return String(localized: "Daily at \(dailyAt)")
            }
            if rule["FREQ"] == "WEEKLY", interval == 1, let byDay = rule["BYDAY"] {
                let codes = ["MO": "mon", "TU": "tue", "WE": "wed", "TH": "thu", "FR": "fri", "SA": "sat", "SU": "sun"]
                let days = byDay.split(separator: ",").compactMap { codes[String($0)] }
                if days.count == 7 { return String(localized: "Daily at \(at)") }
                return String(localized: "\(weekdays(days)) at \(at)")
            }
            return String(localized: "On a schedule")
        default:
            return String(localized: "On a schedule")
        }
    }

    /// Selects exact clock pairs before formatting a multi-occurrence daily rule.
    static func dailyClockTimes(_ rule: [String: String], fallback: String) -> [String] {
        let parts = fallback.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return [] }
        func values(_ field: String?, fallback: Int, maximum: Int) -> [Int]? {
            let raw = field?.split(separator: ",").map(String.init) ?? [String(fallback)]
            let parsed = raw.compactMap(Int.init)
            guard !raw.isEmpty, parsed.count == raw.count, parsed.allSatisfy({ (0...maximum).contains($0) }) else { return nil }
            return Set(parsed).sorted()
        }
        guard let hours = values(rule["BYHOUR"], fallback: parts[0], maximum: 23),
              let minutes = values(rule["BYMINUTE"], fallback: parts[1], maximum: 59) else { return [] }
        let grid = hours.flatMap { hour in minutes.map { minute in String(format: "%02d:%02d", hour, minute) } }
        guard let positions = rule["BYSETPOS"] else { return grid }
        let raw = positions.split(separator: ",")
        let parsed = raw.compactMap { Int($0) }
        guard parsed.count == raw.count, parsed.allSatisfy({ $0 != 0 }) else { return [] }
        let indices = Set(parsed.map { $0 > 0 ? $0 - 1 : grid.count + $0 })
        return grid.enumerated().compactMap { indices.contains($0.offset) ? $0.element : nil }
    }

    /// "today", "yesterday", "3 days ago": a not-started task's age, by calendar day.
    static func age(_ createdAt: Double, now: Date, calendar: Calendar = .current, locale: Locale = RelativeTime.locale) -> String {
        let made = Date(timeIntervalSince1970: createdAt / 1000)
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: made), to: calendar.startOfDay(for: now)).day ?? 0
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.dateTimeStyle = .named
        formatter.unitsStyle = .full
        return formatter.localizedString(from: DateComponents(day: -max(days, 0)))
    }

    /// A row's menu title: "Created Today 09:12", in the message menu's date style.
    static func created(_ date: Date, now: Date = .now) -> String {
        String(localized: "Created \(RelativeTime.separator(date, now: now))")
    }

    // MARK: Times

    /// "in 17 hr", "2 hr ago", "now": the time as a row says it.
    static func time(_ at: Double, now: Date) -> String {
        let seconds = (at / 1000 - now.timeIntervalSince1970).rounded()
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = RelativeTime.locale
        formatter.unitsStyle = .short
        formatter.dateTimeStyle = .named
        var components = DateComponents()
        if abs(seconds) >= 86_400 { components.day = Int((seconds / 86_400).rounded()) }
        else if abs(seconds) >= 3_600 { components.hour = Int((seconds / 3_600).rounded()) }
        else if abs(seconds) >= 60 { components.minute = Int((seconds / 60).rounded()) }
        else { components.second = 0 }
        // The short style dots its abbreviations ("in 25 min."), which reads as noise in a row.
        return formatter.localizedString(from: components).replacingOccurrences(of: ".", with: "")
    }

    /// "3:47 PM" from a stored `HH:mm`, as the guardian's locale writes it.
    static func clock(_ hhmm: String) -> String {
        let parts = hhmm.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return hhmm }
        var components = DateComponents()
        components.year = 2024
        components.month = 1
        components.day = 1
        components.hour = parts[0]
        components.minute = parts[1]
        guard let date = Calendar(identifier: .gregorian).date(from: components) else { return hhmm }
        let formatter = DateFormatter()
        formatter.locale = RelativeTime.locale
        formatter.setLocalizedDateFormatFromTemplate("jmm")
        return formatter.string(from: date)
    }

    /// "Mon, Wed": weekdays by short name, in week order.
    static func weekdays(_ days: [String]) -> String {
        let order = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
        let formatter = DateFormatter()
        formatter.locale = RelativeTime.locale
        // `shortWeekdaySymbols` starts on Sunday.
        let symbols = formatter.shortWeekdaySymbols ?? []
        let names = order.enumerated().compactMap { index, day -> String? in
            guard days.contains(day), symbols.count == 7 else { return nil }
            return symbols[(index + 1) % 7]
        }
        return list(names)
    }

    private static func day(_ date: String) -> String {
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.dateFormat = "yyyy-MM-dd"
        guard let parsed = parser.date(from: date) else { return date }
        let formatter = DateFormatter()
        formatter.locale = RelativeTime.locale
        formatter.setLocalizedDateFormatFromTemplate("MMMd")
        return formatter.string(from: parsed)
    }

    private static func list(_ items: [String]) -> String {
        let formatter = ListFormatter()
        formatter.locale = RelativeTime.locale
        return formatter.string(from: items) ?? items.joined(separator: ", ")
    }
}

extension View {
    /// Reads `store` live while this view shows (`TaskListStore.hold`), and
    /// moves to another store when it changes.
    func holdsTaskList(_ store: TaskListStore?) -> some View {
        modifier(HoldsTaskList(store: store))
    }
}

private struct HoldsTaskList: ViewModifier {
    let store: TaskListStore?
    @State private var held: TaskListStore?

    func body(content: Content) -> some View {
        content
            .onAppear { take(store) }
            .onDisappear { take(nil) }
            .onChange(of: store.map(ObjectIdentifier.init)) { take(store) }
    }

    private func take(_ next: TaskListStore?) {
        guard next !== held else { return }
        held?.release()
        held = next
        next?.hold()
    }
}
