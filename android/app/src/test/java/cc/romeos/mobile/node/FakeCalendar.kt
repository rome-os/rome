package cc.romeos.mobile.node

import java.time.Instant

/** A phone calendar in memory: answers what it was given, and keeps what it was asked to change. */
class FakeCalendar(@Volatile var events: List<CalendarEvent> = emptyList()) : PhoneCalendar {
    @Volatile var granted = true
    @Volatile var failure: CalendarFailure? = null
    var asked: Pair<Instant, Instant>? = null
    var draft: EventDraft? = null
    var changed: List<Any?> = emptyList()

    override fun granted() = granted
    override fun events(from: Instant, to: Instant): List<CalendarEvent> {
        failure?.let { throw it }
        asked = from to to
        return events.filter { it.start < to && it.end > from }
    }
    override fun calendars() = listOf(CalendarInfo("1", "Work", "sam@example.com", writable = true, isDefault = true))
    override fun create(draft: EventDraft): CalendarEvent {
        this.draft = draft
        return CalendarEvent("9", title = draft.title, start = draft.start, end = draft.end, allDay = draft.allDay, notes = draft.notes)
    }
    override fun update(id: String, occurrence: Instant?, changes: EventChanges, future: Boolean): CalendarEvent {
        failure?.let { throw it }
        changed = listOf(id, occurrence, changes, future)
        return events.first()
    }
    override fun delete(id: String, occurrence: Instant?, future: Boolean): CalendarEvent {
        changed = listOf(id, occurrence, future)
        return events.first()
    }
}
