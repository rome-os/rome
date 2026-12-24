package cc.romeos.mobile.node

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * A repeating event's RRULE (RFC 5545), changed as "this and later events" needs it. Everything it
 * does not understand stays as it is.
 */
class RepeatRule private constructor(private val parts: Map<String, String>) {
    constructor(text: String) : this(
        text.removePrefix("RRULE:").split(';').filter { '=' in it }.associate { it.substringBefore('=').uppercase(Locale.ROOT) to it.substringAfter('=') },
    )

    override fun toString() = parts.entries.joinToString(";") { "${it.key}=${it.value}" }

    val count: Int? get() = parts["COUNT"]?.toIntOrNull()

    /** The rule's part before `at`, an occurrence's start: that one and the later ones are gone. */
    fun endingBefore(at: Instant, allDay: Boolean): RepeatRule {
        val last = at.minusSeconds(1).atOffset(ZoneOffset.UTC)
        return RepeatRule(parts - "COUNT" + ("UNTIL" to if (allDay) DATE.format(last) else DATE_TIME.format(last)))
    }

    fun counting(count: Int) = RepeatRule(parts + ("COUNT" to "$count"))

    /**
     * The rule once its occurrence on `from` is on `to` instead: a rule for one weekday or one day of
     * the month follows it there. Null for one that says no single day to move, such as every weekday.
     */
    fun moved(from: LocalDate, to: LocalDate): RepeatRule? {
        if (from == to) return this
        val until = parts["UNTIL"]?.let { mapOf("UNTIL" to (shifted(it, ChronoUnit.DAYS.between(from, to)) ?: return null)) }.orEmpty()
        val fixed = parts.keys.filter { it.startsWith("BY") }
        return when {
            fixed.isEmpty() -> RepeatRule(parts + until)
            fixed == listOf("BYDAY") && parts["FREQ"] == "WEEKLY" && parts["BYDAY"] == from.weekday -> RepeatRule(parts + until + ("BYDAY" to to.weekday))
            fixed == listOf("BYMONTHDAY") && parts["FREQ"] == "MONTHLY" && parts["BYMONTHDAY"] == "${from.dayOfMonth}" ->
                RepeatRule(parts + until + ("BYMONTHDAY" to "${to.dayOfMonth}"))
            else -> null
        }
    }

    /** An UNTIL `days` later, its time of day kept. */
    private fun shifted(until: String, days: Long): String? = runCatching {
        DATE.format(LocalDate.parse(until.take(8), DATE).plusDays(days)) + until.drop(8)
    }.getOrNull()

    private val LocalDate.weekday get() = dayOfWeek.name.take(2)

    companion object {
        private val DATE = DateTimeFormatter.ofPattern("uuuuMMdd", Locale.ROOT)
        private val DATE_TIME = DateTimeFormatter.ofPattern("uuuuMMdd'T'HHmmss'Z'", Locale.ROOT)

        /** EXDATE's list: the occurrences a series leaves out. */
        fun leftOut(at: List<Instant>, allDay: Boolean): String =
            at.joinToString(",") { (if (allDay) DATE else DATE_TIME).format(it.atOffset(ZoneOffset.UTC)) }

        /**
         * [leftOut] the other way, also as other apps write it: lines of `[zone;]date,date`, a date
         * without a `Z` being in that zone. Null when a date cannot be read.
         */
        fun datesLeftOut(text: String?): List<Instant>? = runCatching {
            text.orEmpty().lines().flatMap { line ->
                val zone = line.substringBefore(';', "").ifEmpty { null }?.let(ZoneId::of) ?: ZoneOffset.UTC
                line.substringAfter(';').split(',').map { it.trim() }.filter { it.isNotEmpty() }.map { date ->
                    when {
                        date.endsWith('Z') -> LocalDateTime.parse(date, DATE_TIME).toInstant(ZoneOffset.UTC)
                        'T' in date -> LocalDateTime.parse(date + "Z", DATE_TIME).atZone(zone).toInstant()
                        else -> LocalDate.parse(date, DATE).atStartOfDay(ZoneOffset.UTC).toInstant()
                    }
                }
            }
        }.getOrNull()
    }
}
