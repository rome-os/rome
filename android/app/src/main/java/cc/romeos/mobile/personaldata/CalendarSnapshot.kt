package cc.romeos.mobile.personaldata

import cc.romeos.mobile.node.CalendarEvent
import cc.romeos.mobile.node.WireTime
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * The phone's events around now, as the Rome stores them (ios/Rome/PersonalData/CalendarSource.swift):
 * from 7 days ago to 15 days ahead, sent whole. The Rome replaces what it holds of that window, so an
 * event deleted on the phone goes there too, and the phone keeps no list of what it sent.
 */
class CalendarSnapshot private constructor(val from: Instant, val to: Instant, val items: List<JsonObject>) {
    /** Tells whether anything changed since the last one: the window and every item in it. */
    val digest: String by lazy {
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update("${WireTime.utc(from)}|${WireTime.utc(to)}\n".toByteArray())
        for (item in items) hash.update("$item\n".toByteArray())
        hash.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        const val TYPE = "events"
        private const val PAST_DAYS = 7L
        private const val AHEAD_DAYS = 15L

        // The Rome's own cuts, and one below its 4,096 characters of JSON for an item, which it refuses whole.
        private const val TEXT = 200
        private const val NOTES = 1000
        private const val ATTENDEE = 100
        private const val ATTENDEES = 20
        private const val ITEM = 4000

        /** The Rome refuses an entry longer than this. */
        private val LONGEST = Duration.ofDays(366)

        /** Reads the window through `read`; whole days, so it moves once a day. */
        fun read(now: Instant, zone: ZoneId, read: (Instant, Instant) -> List<CalendarEvent>): CalendarSnapshot {
            val today = now.atZone(zone).toLocalDate()
            val from = today.minusDays(PAST_DAYS).atStartOfDay(zone).toInstant()
            val to = today.plusDays(AHEAD_DAYS + 1).atStartOfDay(zone).toInstant()
            // A day wider, then every event that touches the window, its edges included: the Rome
            // deletes what it holds inside the window, so it never deletes one the phone still has.
            val events = read(from.minus(Duration.ofDays(1)), to.plus(Duration.ofDays(1))).filter { it.start <= to && maxOf(it.end, it.start) >= from }
            val items = events.associate { event -> key(event) to item(event, from, zone) }.toSortedMap().values.toList()
            return CalendarSnapshot(from, to, items)
        }

        private fun key(event: CalendarEvent) = "$TYPE:${event.id}" + event.occurrence?.let { "@${WireTime.utc(it)}" }.orEmpty()

        private fun item(event: CalendarEvent, from: Instant, zone: ZoneId): JsonObject {
            val end = maxOf(event.end, event.start)
            // A longer one goes as its part from the window's start.
            val start = if (Duration.between(event.start, end) > LONGEST) maxOf(event.start, from) else event.start
            var notes = event.notes.orEmpty().take(NOTES)
            var attendees = event.attendees.take(ATTENDEES).map { it.take(ATTENDEE) }
            while (true) {
                val item = buildJsonObject {
                    put("key", key(event))
                    put("type", TYPE)
                    put("shape", "entry")
                    put("start", WireTime.utc(start))
                    put("end", WireTime.utc(minOf(end, start.plus(LONGEST))))
                    put("tz", zone.id)
                    putJsonObject("content") {
                        put("id", event.id)
                        put("title", event.title.take(TEXT))
                        put("calendar", event.calendar.take(TEXT))
                        put("allDay", event.allDay)
                        put("availability", event.availability)
                        put("status", event.status)
                        event.occurrence?.let {
                            put("occurrence", WireTime.iso(it, zone))
                            put("recurring", true)
                        }
                        event.location?.let { put("location", it.take(TEXT)) }
                        if (notes.isNotEmpty()) put("notes", notes)
                        if (attendees.isNotEmpty()) put("attendees", JsonArray(attendees.map(::JsonPrimitive)))
                    }
                }
                val over = "$item".length - ITEM
                when {
                    over <= 0 -> return item
                    notes.isNotEmpty() -> notes = notes.dropLast(over)
                    attendees.isNotEmpty() -> attendees = attendees.dropLast(1)
                    else -> return item
                }
            }
        }
    }
}
