package cc.romeos.mobile.personaldata

import android.content.ContentResolver
import android.content.ContentUris
import android.database.ContentObserver
import android.database.Cursor
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

/** One event on the phone, or one occurrence of a repeating one, in the words the Rome keeps. */
data class PhoneEvent(
    /** Its row in Android's calendar store, as the live calendar actions name it. */
    val id: Long,
    /** The start the store gives this occurrence, for one of a repeating event. One changed on its own has a row, and so an `id`, of its own. */
    val occurrence: Instant? = null,
    val recurring: Boolean = false,
    val title: String,
    val start: Instant,
    /** An all-day event ends at the midnight after its last day. */
    val end: Instant,
    val allDay: Boolean = false,
    val location: String? = null,
    val notes: String? = null,
    val calendar: String = "",
    /** busy | free | tentative */
    val availability: String = "busy",
    /** none | confirmed | tentative | canceled */
    val status: String = "none",
    val attendees: List<String> = emptyList(),
)

/** The events of every calendar on the phone that touch a window. Off the main thread; a `SecurityException` without Android's permission. */
object PhoneEvents {
    /** Each change to the phone's calendars, whoever makes it. Needs Android's permission, as [read] does. */
    fun changes(resolver: ContentResolver): Flow<Unit> = callbackFlow {
        val observer = object : ContentObserver(null) {
            override fun onChange(selfChange: Boolean) {
                trySend(Unit)
            }
        }
        resolver.registerContentObserver(CalendarContract.CONTENT_URI, true, observer)
        awaitClose { resolver.unregisterContentObserver(observer) }
    }

    fun read(resolver: ContentResolver, from: Instant, to: Instant, zone: ZoneId): List<PhoneEvent> {
        // A day wider: an all-day event is stored in UTC, up to a day off the phone's own.
        val window = Instances.CONTENT_URI.buildUpon().also {
            ContentUris.appendId(it, from.minus(Duration.ofDays(1)).toEpochMilli())
            ContentUris.appendId(it, to.plus(Duration.ofDays(1)).toEpochMilli())
        }.build()
        val events = resolver.rows(window, COLUMNS) { event(it, zone) }.filter { it.start <= to && it.end >= from }
        val names = events.map { it.id }.distinct().chunked(500).flatMap { ids ->
            resolver.rows(Attendees.CONTENT_URI, listOf(Attendees.EVENT_ID, Attendees.ATTENDEE_NAME, Attendees.ATTENDEE_EMAIL), "${Attendees.EVENT_ID} IN (${ids.joinToString(",")})") {
                it.long(Attendees.EVENT_ID) to (it.text(Attendees.ATTENDEE_NAME) ?: it.text(Attendees.ATTENDEE_EMAIL))
            }
        }.groupBy({ it.first }, { it.second })
        return events.map { it.copy(attendees = names[it.id].orEmpty().filterNotNull()) }
    }

    private fun event(row: Cursor, zone: ZoneId): PhoneEvent {
        val allDay = row.long(Instances.ALL_DAY) == 1L
        // An all-day event is kept at midnights in UTC: they are the phone's own that day.
        fun shown(at: Instant) = if (allDay) at.atZone(ZoneOffset.UTC).toLocalDate().atStartOfDay(zone).toInstant() else at
        val begin = Instant.ofEpochMilli(row.long(Instances.BEGIN))
        val start = shown(begin)
        val repeats = row.text(Instances.RRULE) != null || row.text(Instances.RDATE) != null
        return PhoneEvent(
            id = row.long(Instances.EVENT_ID),
            occurrence = begin.takeIf { repeats },
            recurring = repeats || row.text(Instances.ORIGINAL_ID) != null,
            title = row.text(Instances.TITLE).orEmpty(),
            start = start,
            end = maxOf(start, shown(Instant.ofEpochMilli(row.long(Instances.END)))),
            allDay = allDay,
            location = row.text(Instances.EVENT_LOCATION),
            notes = row.text(Instances.DESCRIPTION),
            calendar = row.text(Instances.CALENDAR_DISPLAY_NAME).orEmpty(),
            availability = when {
                // An invitation the guardian declined takes no time.
                row.long(Instances.SELF_ATTENDEE_STATUS) == Attendees.ATTENDEE_STATUS_DECLINED.toLong() -> "free"
                row.long(Instances.AVAILABILITY) == Events.AVAILABILITY_FREE.toLong() -> "free"
                row.long(Instances.AVAILABILITY) == Events.AVAILABILITY_TENTATIVE.toLong() -> "tentative"
                else -> "busy"
            },
            status = when (row.text(Instances.STATUS)?.toIntOrNull()) {
                Events.STATUS_CONFIRMED -> "confirmed"
                Events.STATUS_TENTATIVE -> "tentative"
                Events.STATUS_CANCELED -> "canceled"
                else -> "none"
            },
        )
    }

    private val COLUMNS = listOf(
        Instances.EVENT_ID, Instances.BEGIN, Instances.END, Instances.TITLE, Instances.ALL_DAY, Instances.EVENT_LOCATION, Instances.DESCRIPTION,
        Instances.CALENDAR_DISPLAY_NAME, Instances.AVAILABILITY, Instances.STATUS, Instances.SELF_ATTENDEE_STATUS, Instances.RRULE, Instances.RDATE, Instances.ORIGINAL_ID,
    )

    private fun <T> ContentResolver.rows(uri: Uri, columns: List<String>, where: String? = null, read: (Cursor) -> T): List<T> {
        val cursor = query(uri, columns.toTypedArray(), where, null, null) ?: throw IOException("the phone has no calendar store")
        return cursor.use { buildList { while (it.moveToNext()) add(read(it)) } }
    }

    private fun Cursor.text(column: String): String? = getString(getColumnIndexOrThrow(column))?.ifEmpty { null }
    private fun Cursor.long(column: String): Long = getLong(getColumnIndexOrThrow(column))
}
