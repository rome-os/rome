package cc.romeos.mobile.node

import java.time.Instant

// The phone's calendars, behind an interface so the actions and the sync are tested with a fake
// (`CalendarStore` is Android's own). Every calendar on the phone counts, whichever account it
// comes from (Google, Exchange, the phone maker's).

/** One event, or one occurrence of a repeating one. */
data class CalendarEvent(
    /** The same for every occurrence of a series, one edited on its own included. */
    val id: String,
    /** The occurrence's original start, for one of a repeating series: with the id it names that occurrence. */
    val occurrence: Instant? = null,
    val title: String,
    val start: Instant,
    /** An all-day event ends at the midnight after its last day. */
    val end: Instant,
    val allDay: Boolean = false,
    val location: String? = null,
    val notes: String? = null,
    val calendar: String = "",
    val calendarId: String = "",
    /** busy | free | tentative */
    val availability: String = "busy",
    /** none | confirmed | tentative | canceled */
    val status: String = "none",
    val attendees: List<String> = emptyList(),
)

/** One calendar on the phone. */
data class CalendarInfo(
    val id: String,
    val title: String,
    /** The account it belongs to, such as a Google address. */
    val account: String,
    val writable: Boolean,
    val isDefault: Boolean,
)

data class EventDraft(
    val title: String,
    val start: Instant,
    val end: Instant,
    val allDay: Boolean = false,
    val location: String? = null,
    val notes: String? = null,
    /** A calendar's id or title; null for the default calendar. */
    val calendar: String? = null,
)

/** What an edit changes; null keeps the field, an empty text clears it. */
data class EventChanges(
    val title: String? = null,
    val start: Instant? = null,
    val end: Instant? = null,
    val allDay: Boolean? = null,
    val location: String? = null,
    val notes: String? = null,
)

/** Why the calendar could not do it. */
sealed class CalendarFailure(message: String) : Exception(message) {
    class Denied : CalendarFailure("denied")
    class NotFound(val id: String) : CalendarFailure("not found")
    class ReadOnly(val calendar: String) : CalendarFailure("read only")

    /** `name` is null when the phone has no calendar a new event could go in. */
    class UnknownCalendar(val name: String?) : CalendarFailure("unknown calendar")

    /** An edit or delete of a repeating event that names no occurrence. */
    class NeedsOccurrence(val id: String) : CalendarFailure("needs occurrence")
    class Refused(message: String) : CalendarFailure(message)
}

/** Every call reads or writes the phone's calendar store: off the main thread. A [CalendarFailure] when it cannot. */
interface PhoneCalendar {
    /** Android lets the app read and change the calendars. */
    fun granted(): Boolean

    /** The events that overlap the window, each occurrence of a repeating one on its own. */
    fun events(from: Instant, to: Instant): List<CalendarEvent>

    fun calendars(): List<CalendarInfo>

    fun create(draft: EventDraft): CalendarEvent

    /** Changes the event, or one occurrence and with `future` the later ones too. */
    fun update(id: String, occurrence: Instant?, changes: EventChanges, future: Boolean): CalendarEvent

    /** Removes the event, or one occurrence and with `future` the later ones too, and answers what it removed. */
    fun delete(id: String, occurrence: Instant?, future: Boolean): CalendarEvent
}
