package cc.romeos.mobile.personaldata

import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** Times as the Rome reads them: ISO 8601 in UTC, always in the Gregorian calendar, whatever the phone shows. */
object WireTime {
    private val seconds = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ssXXX", Locale.ROOT)

    /** To the second. */
    fun utc(at: Instant): String = seconds.format(at.atOffset(ZoneOffset.UTC))

    /** To the millisecond. */
    fun precise(at: Instant): String = at.truncatedTo(ChronoUnit.MILLIS).toString()
}
