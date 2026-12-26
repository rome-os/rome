package cc.romeos.mobile.node

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * Times as an Agent and the Rome read and write them, as iOS's `HealthDates`: ISO 8601, always in
 * the Gregorian calendar, whatever the phone shows.
 */
object WireTime {
    private val local = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ssXXX", Locale.ROOT)
    private val dateTime = Regex("""\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?""")
    private val date = Regex("""\d{4}-\d{2}-\d{2}""")

    fun isDate(text: String): Boolean = date.matches(text)

    /**
     * An instant (`Z` or an offset), a date-time without offset or a `YYYY-MM-DD` date: the last two
     * in `zone`. A time that happens twice when the clocks go back is its first one; one that never
     * happens moves on. `endOfDay`: a date means the start of the next day, the end of that one.
     */
    fun parse(text: String, endOfDay: Boolean, zone: ZoneId): Instant? = try {
        when {
            isDate(text) -> LocalDate.parse(text).plusDays(if (endOfDay) 1 else 0).atStartOfDay(zone).toInstant()
            dateTime.matches(text) -> LocalDateTime.parse(text).atZone(zone).toInstant()
            else -> OffsetDateTime.parse(text).toInstant()
        }
    } catch (_: DateTimeParseException) {
        null
    }

    /** With the zone's offset then, to the second. */
    fun iso(at: Instant, zone: ZoneId): String = local.format(at.atZone(zone))

    /** In UTC, to the second. */
    fun utc(at: Instant): String = local.format(at.atOffset(ZoneOffset.UTC))

    /** In UTC, to the millisecond. */
    fun precise(at: Instant): String = at.truncatedTo(ChronoUnit.MILLIS).toString()
}
