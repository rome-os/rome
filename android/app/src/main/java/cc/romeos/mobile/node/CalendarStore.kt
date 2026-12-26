package cc.romeos.mobile.node

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import android.provider.CalendarContract.Reminders
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit

/**
 * Android's calendar store, `CalendarContract`. It keeps an all-day event at midnights in UTC, which
 * this reads and writes as midnights in the phone's time zone, and an occurrence that was edited on
 * its own as an event apart, which this names by its series and its original start, as any other.
 */
class CalendarStore(private val context: Context, private val zone: () -> ZoneId = ZoneId::systemDefault) : PhoneCalendar {
    private val resolver: ContentResolver get() = context.contentResolver

    override fun granted(): Boolean = PERMISSIONS.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    /** Runs a read or a write; whatever the store throws is a refusal. */
    private fun <T> store(work: () -> T): T {
        if (!granted()) throw CalendarFailure.Denied()
        return try {
            work()
        } catch (e: CalendarFailure) {
            throw e
        } catch (_: SecurityException) {
            throw CalendarFailure.Denied()
        } catch (e: Exception) {
            throw CalendarFailure.Refused(e.message ?: "the calendar store failed.")
        }
    }

    // Reads

    override fun events(from: Instant, to: Instant): List<CalendarEvent> = store {
        // A day wider: an all-day event is stored in UTC, up to a day off the phone's own.
        val found = instances(from.minus(Duration.ofDays(1)), to.plus(Duration.ofDays(1))) { row -> event(row, row.at(Instances.BEGIN), row.at(Instances.END)) }
        withAttendees(found.filter { (_, event) -> event.start < to && (event.end > from || event.start >= from) })
    }

    override fun calendars(): List<CalendarInfo> = store {
        val rows = query(Calendars.CONTENT_URI, CALENDAR_COLUMNS) { row ->
            val writable = row.long(Calendars.CALENDAR_ACCESS_LEVEL) >= Calendars.CAL_ACCESS_CONTRIBUTOR
            val local = row.text(Calendars.ACCOUNT_TYPE) == CalendarContract.ACCOUNT_TYPE_LOCAL
            // Lower is better: an account's own calendar, shown in the Calendar app, that syncs.
            val rank = listOf(row.long(Calendars.IS_PRIMARY) != 1L, row.long(Calendars.VISIBLE) != 1L, local).fold(0) { sum, worse -> sum * 2 + if (worse) 1 else 0 }
            CalendarInfo(row.text(Calendars._ID).orEmpty(), row.text(Calendars.CALENDAR_DISPLAY_NAME).orEmpty(), row.text(Calendars.ACCOUNT_NAME).orEmpty(), writable, false) to rank
        }
        // Android names no default calendar for the whole phone, so this picks one.
        val default = rows.filter { it.first.writable }.minWithOrNull(compareBy({ it.second }, { it.first.id.toLong() }))?.first?.id
        rows.map { it.first.copy(isDefault = it.first.id == default) }
    }

    private fun <T> instances(from: Instant, to: Instant, where: String? = null, read: (Cursor) -> T): List<T> {
        val uri = Instances.CONTENT_URI.buildUpon()
        ContentUris.appendId(uri, from.toEpochMilli())
        ContentUris.appendId(uri, to.toEpochMilli())
        return query(uri.build(), EVENT_COLUMNS.filter { it != Events._ID && it != Events.DTEND } + INSTANCE_COLUMNS, where, read)
    }

    private fun <T> query(uri: Uri, columns: List<String>, where: String? = null, read: (Cursor) -> T): List<T> {
        val cursor = resolver.query(uri, columns.toTypedArray(), where, null, null) ?: throw CalendarFailure.Refused("the phone has no calendar store.")
        return cursor.use { buildList { while (it.moveToNext()) add(read(it)) } }
    }

    /** The row as an event, beside its own row's id, which its attendees hang on. `begin` and `end` as the store keeps them. */
    private fun event(row: Cursor, begin: Instant, end: Instant): Pair<Long, CalendarEvent> {
        val rowId = row.long(if (row.getColumnIndex(Instances.EVENT_ID) >= 0) Instances.EVENT_ID else Events._ID)
        val allDay = row.long(Events.ALL_DAY) == 1L
        val series = row.text(Events.ORIGINAL_ID)
        val occurrence = when {
            series != null && !row.isNull(Events.ORIGINAL_INSTANCE_TIME) -> shown(row.at(Events.ORIGINAL_INSTANCE_TIME), row.long(Events.ORIGINAL_ALL_DAY) == 1L)
            row.repeats -> shown(begin, allDay)
            else -> null
        }
        return rowId to CalendarEvent(
            id = if (series != null && occurrence != null) series else "$rowId",
            occurrence = occurrence,
            title = row.text(Events.TITLE).orEmpty(),
            start = shown(begin, allDay),
            end = shown(end, allDay),
            allDay = allDay,
            location = row.text(Events.EVENT_LOCATION),
            notes = row.text(Events.DESCRIPTION),
            calendar = row.text(Events.CALENDAR_DISPLAY_NAME).orEmpty(),
            calendarId = row.text(Events.CALENDAR_ID).orEmpty(),
            availability = when {
                // An invitation the guardian declined takes no time.
                row.long(Events.SELF_ATTENDEE_STATUS) == Attendees.ATTENDEE_STATUS_DECLINED.toLong() -> "free"
                row.long(Events.AVAILABILITY) == Events.AVAILABILITY_FREE.toLong() -> "free"
                row.long(Events.AVAILABILITY) == Events.AVAILABILITY_TENTATIVE.toLong() -> "tentative"
                else -> "busy"
            },
            status = when (row.text(Events.STATUS)?.toIntOrNull()) {
                Events.STATUS_CONFIRMED -> "confirmed"
                Events.STATUS_TENTATIVE -> "tentative"
                Events.STATUS_CANCELED -> "canceled"
                else -> "none"
            },
        )
    }

    private fun withAttendees(events: List<Pair<Long, CalendarEvent>>): List<CalendarEvent> {
        val names = events.map { it.first }.distinct().chunked(500).flatMap { ids ->
            query(Attendees.CONTENT_URI, ATTENDEE_COLUMNS, "${Attendees.EVENT_ID} IN (${ids.joinToString(",")})") { row ->
                row.long(Attendees.EVENT_ID) to (row.text(Attendees.ATTENDEE_NAME) ?: row.text(Attendees.ATTENDEE_EMAIL))
            }
        }.groupBy({ it.first }, { it.second })
        return events.map { (row, event) -> event.copy(attendees = names[row].orEmpty().filterNotNull()) }
    }

    // Writes

    override fun create(draft: EventDraft): CalendarEvent = store {
        val calendar = calendarFor(draft.calendar)
        val values = ContentValues().apply {
            put(Events.CALENDAR_ID, calendar.id)
            put(Events.TITLE, draft.title)
            put(Events.EVENT_LOCATION, draft.location)
            put(Events.DESCRIPTION, draft.notes)
            putAll(Times(draft.start, draft.end, draft.allDay, zone()).values(repeats = false))
        }
        read(insert(Events.CONTENT_URI, values))
    }

    override fun update(id: String, occurrence: Instant?, changes: EventChanges, future: Boolean): CalendarEvent = store {
        val target = find(id, occurrence)
        val times = target.times(changes)
        val values = ContentValues().apply {
            changes.title?.let { put(Events.TITLE, it) }
            changes.location?.let { put(Events.EVENT_LOCATION, it.ifEmpty { null }) }
            changes.notes?.let { put(Events.DESCRIPTION, it.ifEmpty { null }) }
        }
        when {
            target.series == null -> {
                times?.let { values.putAll(it.values(repeats = false)) }
                change(target.row.id, values)
                read(target.row.id)
            }
            future -> read(split(target.series, target.at, values, times))
            // Edited on its own before: that event is the one to change.
            target.row.id != target.series.id -> {
                times?.let { values.putAll(it.values(repeats = false)) }
                change(target.row.id, values)
                read(target.row.id)
            }
            !target.series.synced -> {
                val own = ContentValues(target.series.copied).apply {
                    remove(Events.RRULE)
                    remove(Events.EXDATE)
                    putAll((times ?: Times(target.event.start, target.event.end, target.event.allDay, if (target.event.allDay) zone() else target.row.zone)).values(repeats = false))
                    putAll(values)
                }
                read(added(copyOf(target.series, own) + leavingOut(target.series, target.at)))
            }
            else -> {
                values.put(Events.ORIGINAL_INSTANCE_TIME, target.at.toEpochMilli())
                times?.let { values.putAll(it.values(repeats = true)) }
                read(insert(exceptions(target.series.id), values))
            }
        }
    }

    override fun delete(id: String, occurrence: Instant?, future: Boolean): CalendarEvent = store {
        val target = find(id, occurrence)
        when {
            target.series == null -> remove(target.row.id)
            future -> if (target.at <= target.series.start) {
                remove(target.series.id)
            } else {
                apply(listOf(cut(target.series, target.at)) + editedFrom(target.series, target.at).map { deletion(it.id) })
            }
            // Gone rather than deleted: without its own event, the series would show it again.
            target.row.id != target.series.id -> change(target.row.id, ContentValues().apply { put(Events.STATUS, Events.STATUS_CANCELED) })
            !target.series.synced -> apply(listOf(leavingOut(target.series, target.at)))
            else -> insert(
                exceptions(target.series.id),
                ContentValues().apply {
                    put(Events.ORIGINAL_INSTANCE_TIME, target.at.toEpochMilli())
                    put(Events.STATUS, Events.STATUS_CANCELED)
                },
            )
        }
        target.event
    }

    /** An event's own row, as far as an edit needs it. */
    private class Row(
        val id: Long,
        val start: Instant,
        val allDay: Boolean,
        val zone: ZoneId,
        val rule: String?,
        val repeats: Boolean,
        val duration: String?,
        val canceled: Boolean,
        /** Whether its account knows it. A calendar kept on the phone alone never says so. */
        val synced: Boolean,
        /** The original start of an occurrence edited on its own. */
        val original: Instant?,
        /** Every column a copy of the event keeps. */
        val copied: ContentValues,
    )

    /**
     * What an edit acts on: the event as it is now, its row, and for a repeating one the series and
     * the occurrence's start there, as the store keeps it.
     */
    private class Target(val event: CalendarEvent, val row: Row, val series: Row?, val at: Instant)

    private fun find(id: String, occurrence: Instant?): Target {
        val row = id.toLongOrNull()?.let { rows("${Events._ID}=$it AND ${Events.DELETED}=0") }?.firstOrNull() ?: throw CalendarFailure.NotFound(id)
        if (!calendars().any { it.id == row.copied.getAsString(Events.CALENDAR_ID) && it.writable }) {
            throw CalendarFailure.ReadOnly(read(row.id).calendar)
        }
        if (!row.repeats) {
            val event = read(row.id)
            if (occurrence != null && !event.start.sameSecond(occurrence)) throw CalendarFailure.NotFound(id)
            return Target(event, row, null, row.start)
        }
        // Without an occurrence the edit would land on the series' first one, long past.
        if (occurrence == null) throw CalendarFailure.NeedsOccurrence(id)
        val at = kept(occurrence, row.allDay)
        val edited = editedFrom(row, at).firstOrNull { it.original!!.sameSecond(at) }
        if (edited != null) {
            if (edited.canceled) throw CalendarFailure.NotFound(id)
            return Target(read(edited.id), edited, row, edited.original!!)
        }
        // An occurrence that is not there finds nothing, so that no other one is changed.
        val (event, begin) = instances(at, at.plusSeconds(1), "${Instances.EVENT_ID}=${row.id}") { event(it, it.at(Instances.BEGIN), it.at(Instances.END)) to it.at(Instances.BEGIN) }
            .firstOrNull { (_, begin) -> begin.sameSecond(at) } ?: throw CalendarFailure.NotFound(id)
        return Target(withAttendees(listOf(event)).single(), row, row, begin)
    }

    /** The occurrences of a series from `at` on that were edited or deleted on their own. */
    private fun editedFrom(series: Row, at: Instant): List<Row> =
        rows("${Events.ORIGINAL_ID}=${series.id} AND ${Events.ORIGINAL_INSTANCE_TIME}>=${at.truncatedTo(ChronoUnit.SECONDS).toEpochMilli()} AND ${Events.DELETED}=0")

    private fun rows(where: String): List<Row> = query(Events.CONTENT_URI, (EVENT_COLUMNS + COPIED_COLUMNS + Events._SYNC_ID).distinct(), where) { row ->
        val allDay = row.long(Events.ALL_DAY) == 1L
        Row(
            id = row.long(Events._ID),
            start = row.at(Events.DTSTART),
            allDay = allDay,
            zone = if (allDay) ZoneOffset.UTC else row.text(Events.EVENT_TIMEZONE)?.let { runCatching { ZoneId.of(it) }.getOrNull() } ?: zone(),
            rule = row.text(Events.RRULE),
            repeats = row.repeats,
            duration = row.text(Events.DURATION),
            canceled = row.text(Events.STATUS)?.toIntOrNull() == Events.STATUS_CANCELED,
            synced = row.text(Events._SYNC_ID) != null,
            original = if (row.isNull(Events.ORIGINAL_INSTANCE_TIME)) null else row.at(Events.ORIGINAL_INSTANCE_TIME),
            copied = ContentValues().apply { for (column in COPIED_COLUMNS) row.text(column)?.let { put(column, it) } },
        )
    }

    /**
     * Changes a series from its occurrence at `at` on, and returns the row that then holds it. From
     * the first occurrence that is the series itself; from a later one the series ends before it and
     * a new one, a copy with the changes, goes on from there. Occurrences deleted on their own stay
     * deleted, and ones edited on their own go back to the series.
     */
    private fun split(series: Row, at: Instant, values: ContentValues, times: Times?): Long {
        if (series.rule == null) throw CalendarFailure.Refused(ON_DATES)
        val whole = at <= series.start
        val start = times?.start() ?: at
        val zone = times?.zone ?: series.zone
        val edited = if (whole && times == null) emptyList() else editedFrom(series, at)
        val from = at.atZone(series.zone).toLocalDateTime()
        val to = start.atZone(zone).toLocalDateTime()
        var rule = RepeatRule(series.rule).moved(from.toLocalDate(), to.toLocalDate())
            ?: throw CalendarFailure.Refused("the event repeats on several days, so moving it to another day would leave its rule behind. Move one occurrence, or keep the day.")
        val skipped = (series.leftOut().filter { whole || it >= at } + edited.filter { it.canceled }.map { it.original!! }).map {
            it.atZone(series.zone).toLocalDateTime().plus(Duration.between(from, to)).atZone(zone).toInstant()
        }
        val exdate = RepeatRule.leftOut(skipped, times?.allDay ?: series.allDay).ifEmpty { null }
        val written = ContentValues(values).apply {
            times?.let { putAll(it.values(repeats = true)) }
            put(Events.EXDATE, exdate)
        }
        if (whole) {
            apply(listOf(repeating(series, "$rule", written)) + edited.map { deletion(it.id) })
            return series.id
        }
        rule.count?.let { rule = rule.counting((it - occurrencesBefore(series, at)).coerceAtLeast(1)) }
        val copy = ContentValues(series.copied).apply {
            put(Events.DTSTART, at.toEpochMilli())
            put(Events.DURATION, series.duration)
            putAll(written)
            put(Events.RRULE, "$rule")
        }
        return added(copyOf(series, copy) + cut(series, at) + edited.map { deletion(it.id) })
    }

    /** Adds an event written from a series, `values`, with the series' reminders and guests. */
    private fun copyOf(series: Row, values: ContentValues): List<ContentProviderOperation> {
        val operations = arrayListOf(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(values).build())
        for ((table, columns) in listOf(Reminders.CONTENT_URI to REMINDER_COLUMNS, Attendees.CONTENT_URI to GUEST_COLUMNS)) {
            // The two tables name their event by the same column.
            val copies = query(table, columns, "${Reminders.EVENT_ID}=${series.id}") { row -> ContentValues().apply { for (column in columns) put(column, row.text(column)) } }
            copies.mapTo(operations) { ContentProviderOperation.newInsert(table).withValues(it).withValueBackReference(Reminders.EVENT_ID, 0).build() }
        }
        return operations
    }

    /** Runs the operations and returns the row the first of them added. */
    private fun added(operations: List<ContentProviderOperation>): Long =
        ContentUris.parseId(apply(operations).first().uri ?: throw CalendarFailure.Refused("the event was not saved."))

    /**
     * Leaves an occurrence out of a series its account does not know. Android keeps an occurrence's own
     * event with its series by the id the account gave it, and without one it loses the other occurrences.
     */
    private fun leavingOut(series: Row, at: Instant): ContentProviderOperation {
        val values = ContentValues().apply { put(Events.EXDATE, RepeatRule.leftOut(series.leftOut() + at, series.allDay)) }
        return repeating(series, series.rule ?: throw CalendarFailure.Refused(ON_DATES), values)
    }

    /** Changes when a series repeats. Android works its occurrences out again only for an edit that names its start. */
    private fun repeating(series: Row, rule: String, values: ContentValues = ContentValues()): ContentProviderOperation {
        val written = ContentValues(values).apply {
            if (!containsKey(Events.DTSTART)) put(Events.DTSTART, series.start.toEpochMilli())
            put(Events.RRULE, rule)
        }
        return ContentProviderOperation.newUpdate(uri(series.id)).withValues(written).build()
    }

    private fun Row.leftOut(): List<Instant> = RepeatRule.datesLeftOut(copied.getAsString(Events.EXDATE))
        ?: throw CalendarFailure.Refused("the dates this event leaves out cannot be read.")

    /** Ends a series before its occurrence at `at`. */
    private fun cut(series: Row, at: Instant): ContentProviderOperation {
        val rule = series.rule ?: throw CalendarFailure.Refused(ON_DATES)
        return repeating(series, "${RepeatRule(rule).endingBefore(at, series.allDay)}")
    }

    /** How many of a counted series' occurrences come before `at`, the ones edited, deleted or left out too: the rule counts them all. */
    private fun occurrencesBefore(series: Row, at: Instant): Int {
        val own = instances(series.start, at, "${Instances.EVENT_ID}=${series.id}") { it.at(Instances.BEGIN) }.count { it < at }
        val edited = editedFrom(series, Instant.EPOCH).count { it.original!! < at }
        return own + edited + series.leftOut().count { it < at }
    }

    private fun calendarFor(name: String?): CalendarInfo {
        val all = calendars()
        if (name == null) return all.firstOrNull { it.isDefault } ?: throw CalendarFailure.UnknownCalendar(null)
        val match = all.firstOrNull { it.id == name }
            ?: all.filter { it.title.equals(name, ignoreCase = true) }.let { same -> same.firstOrNull { it.writable } ?: same.firstOrNull() }
            ?: throw CalendarFailure.UnknownCalendar(name)
        return match.takeIf { it.writable } ?: throw CalendarFailure.ReadOnly(match.title)
    }

    /** The event a row holds: for a series, its first occurrence. */
    private fun read(row: Long): CalendarEvent =
        withAttendees(
            query(Events.CONTENT_URI, EVENT_COLUMNS, "${Events._ID}=$row") {
                val begin = it.at(Events.DTSTART)
                val end = if (it.isNull(Events.DTEND)) begin.plus(length(it.text(Events.DURATION))) else it.at(Events.DTEND)
                event(it, begin, end)
            },
        ).firstOrNull() ?: throw CalendarFailure.NotFound("$row")

    private fun insert(uri: Uri, values: ContentValues): Long =
        resolver.insert(uri, values)?.let(ContentUris::parseId)?.takeIf { it > 0 } ?: throw CalendarFailure.Refused("the event was not saved.")

    private fun change(row: Long, values: ContentValues) {
        if (resolver.update(uri(row), values, null, null) == 0) throw CalendarFailure.Refused("the event was not saved.")
    }

    private fun remove(row: Long) {
        if (resolver.delete(uri(row), null, null) == 0) throw CalendarFailure.Refused("the event was not deleted.")
    }

    /** All of them or none. */
    private fun apply(operations: List<ContentProviderOperation>) = resolver.applyBatch(CalendarContract.AUTHORITY, ArrayList(operations))

    private fun deletion(row: Long) = ContentProviderOperation.newDelete(uri(row)).build()

    private fun uri(row: Long) = ContentUris.withAppendedId(Events.CONTENT_URI, row)

    private fun exceptions(series: Long) = ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, series)

    // Times

    /** When an event is, as it was asked for, and the columns that say so. */
    private class Times(private val begin: Instant, to: Instant, val allDay: Boolean, given: ZoneId) {
        val zone: ZoneId = if (allDay) ZoneOffset.UTC else given
        private val first: LocalDate = begin.atZone(given).toLocalDate()
        private val length = Duration.between(begin, to)

        // An all-day event ends at a midnight, and one that was given a time that day lasts through it.
        private val days: Long = to.atZone(given).let { end ->
            val last = if (end.toLocalDate().atStartOfDay(given).toInstant() < to) end.toLocalDate().plusDays(1) else end.toLocalDate()
            ChronoUnit.DAYS.between(first, last).coerceAtLeast(1)
        }

        fun start(): Instant = if (allDay) first.atStartOfDay(ZoneOffset.UTC).toInstant() else begin

        /** A repeating event keeps its length, any other one its end. */
        fun values(repeats: Boolean) = ContentValues().apply {
            put(Events.DTSTART, start().toEpochMilli())
            put(Events.ALL_DAY, if (allDay) 1 else 0)
            put(Events.EVENT_TIMEZONE, if (allDay) "UTC" else zone.id)
            if (repeats) {
                put(Events.DURATION, if (allDay) "P${days}D" else "P${length.seconds}S")
            } else {
                put(Events.DTEND, (if (allDay) start().plus(Duration.ofDays(days)) else begin.plus(length)).toEpochMilli())
                putNull(Events.DURATION)
            }
        }
    }

    /** When the event is after `changes`; null when they leave its time alone. A new start alone keeps the length. */
    private fun Target.times(changes: EventChanges): Times? {
        if (changes.start == null && changes.end == null && changes.allDay == null) return null
        val phone = zone()
        val allDay = changes.allDay ?: event.allDay
        val start = changes.start ?: event.start
        val end = changes.end ?: if (event.allDay) {
            // Counted in days, which are not all as long.
            val days = ChronoUnit.DAYS.between(event.start.atZone(phone).toLocalDate(), event.end.atZone(phone).toLocalDate())
            start.atZone(phone).plusDays(days).toInstant()
        } else {
            start.plus(Duration.between(event.start, event.end))
        }
        if (end < start) throw CalendarFailure.Refused("the event would end before it starts.")
        // An event at a time keeps its own time zone, where a repeating one keeps its hour.
        return Times(start, end, allDay, if (allDay || event.allDay) phone else row.zone)
    }

    /** A stored time as the app tells it: an all-day event's UTC midnight as the phone's own that day. */
    private fun shown(at: Instant, allDay: Boolean): Instant =
        if (allDay) at.atZone(ZoneOffset.UTC).toLocalDate().atStartOfDay(zone()).toInstant() else at

    /** [shown] the other way. */
    private fun kept(at: Instant, allDay: Boolean): Instant =
        if (allDay) at.atZone(zone()).toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant() else at

    /** Times go out to the second. */
    private fun Instant.sameSecond(other: Instant) = epochSecond == other.epochSecond

    companion object {
        private const val ON_DATES = "this event repeats on a list of dates. Change one occurrence at a time."

        val PERMISSIONS = listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

        /** RFC 5545's duration, such as `P3600S` (which Android writes), `PT1H` or `P1D`. */
        fun length(text: String?): Duration {
            val parts = Regex("""(\d+)([WDHMS])""").findAll(text.orEmpty())
            return parts.fold(Duration.ZERO) { sum, part ->
                val number = part.groupValues[1].toLong()
                sum + when (part.groupValues[2]) {
                    "W" -> Duration.ofDays(7 * number)
                    "D" -> Duration.ofDays(number)
                    "H" -> Duration.ofHours(number)
                    "M" -> Duration.ofMinutes(number)
                    else -> Duration.ofSeconds(number)
                }
            }
        }

        private val EVENT_COLUMNS = listOf(
            Events._ID, Events.DTSTART, Events.DTEND, Events.DURATION, Events.TITLE, Events.ALL_DAY, Events.EVENT_LOCATION, Events.DESCRIPTION,
            Events.CALENDAR_ID, Events.CALENDAR_DISPLAY_NAME, Events.AVAILABILITY, Events.STATUS, Events.SELF_ATTENDEE_STATUS,
            Events.RRULE, Events.RDATE, Events.ORIGINAL_ID, Events.ORIGINAL_INSTANCE_TIME, Events.ORIGINAL_ALL_DAY, Events.EVENT_TIMEZONE,
        )
        private val INSTANCE_COLUMNS = listOf(Instances.EVENT_ID, Instances.BEGIN, Instances.END)
        private val CALENDAR_COLUMNS = listOf(
            Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME, Calendars.ACCOUNT_TYPE,
            Calendars.CALENDAR_ACCESS_LEVEL, Calendars.IS_PRIMARY, Calendars.VISIBLE,
        )
        private val ATTENDEE_COLUMNS = listOf(Attendees.EVENT_ID, Attendees.ATTENDEE_NAME, Attendees.ATTENDEE_EMAIL)

        /** What the second half of a split series keeps of the first. */
        private val COPIED_COLUMNS = listOf(
            Events.CALENDAR_ID, Events.TITLE, Events.EVENT_LOCATION, Events.DESCRIPTION, Events.EVENT_COLOR_KEY, Events.STATUS,
            Events.ALL_DAY, Events.EVENT_TIMEZONE, Events.RRULE, Events.EXDATE, Events.ACCESS_LEVEL, Events.AVAILABILITY, Events.HAS_ATTENDEE_DATA,
            Events.GUESTS_CAN_MODIFY, Events.GUESTS_CAN_INVITE_OTHERS, Events.GUESTS_CAN_SEE_GUESTS,
        )
        private val REMINDER_COLUMNS = listOf(Reminders.MINUTES, Reminders.METHOD)
        private val GUEST_COLUMNS = listOf(
            Attendees.ATTENDEE_NAME, Attendees.ATTENDEE_EMAIL, Attendees.ATTENDEE_RELATIONSHIP, Attendees.ATTENDEE_TYPE, Attendees.ATTENDEE_STATUS,
        )

        private fun Cursor.isNull(column: String) = isNull(getColumnIndexOrThrow(column))
        private fun Cursor.text(column: String): String? = getString(getColumnIndexOrThrow(column))?.ifEmpty { null }
        private fun Cursor.long(column: String): Long = getLong(getColumnIndexOrThrow(column))
        private fun Cursor.at(column: String): Instant = Instant.ofEpochMilli(long(column))
        private val Cursor.repeats: Boolean get() = text(Events.RRULE) != null || text(Events.RDATE) != null
    }
}
