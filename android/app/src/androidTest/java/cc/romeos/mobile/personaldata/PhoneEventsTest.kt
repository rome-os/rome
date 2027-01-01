package cc.romeos.mobile.personaldata

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.CALLER_IS_SYNCADAPTER
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/** What the sync reads from the device's own calendar store, in a calendar of the test's own, which it deletes. */
class PhoneEventsTest {
    @get:Rule val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

    private val resolver = InstrumentationRegistry.getInstrumentation().targetContext.contentResolver
    private val zone = ZoneId.of("Asia/Shanghai")
    private var calendar = 0L

    private fun Uri.asSync(): Uri = buildUpon().appendQueryParameter(CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, ACCOUNT).appendQueryParameter(Calendars.ACCOUNT_TYPE, "LOCAL").build()

    private fun insert(uri: Uri, vararg values: Pair<String, Any>): Long {
        val row = ContentValues().apply { for ((column, value) in values) put(column, "$value") }
        return ContentUris.parseId(resolver.insert(uri, row)!!)
    }

    private fun event(title: String, start: Instant, vararg values: Pair<String, Any>) = insert(
        Events.CONTENT_URI.asSync(),
        Events.CALENDAR_ID to calendar, Events.TITLE to title, Events.DTSTART to start.toEpochMilli(), Events.EVENT_TIMEZONE to "Asia/Shanghai", *values,
    )

    private fun nine(day: Int, hour: Int = 9): Instant = LocalDateTime.of(2031, 11, day, hour, 0).atZone(zone).toInstant()
    private fun midnight(day: Int, zone: ZoneId = this.zone): Instant = LocalDate.of(2031, 11, day).atStartOfDay(zone).toInstant()
    private fun read(from: Int, to: Int) = PhoneEvents.read(resolver, midnight(from), midnight(to), zone).filter { it.calendar == "Synced" }.sortedBy { it.start }

    @Before fun addCalendar() {
        deleteCalendar()
        calendar = insert(
            Calendars.CONTENT_URI.asSync(),
            Calendars.ACCOUNT_NAME to ACCOUNT, Calendars.ACCOUNT_TYPE to "LOCAL", Calendars.NAME to "Synced", Calendars.CALENDAR_DISPLAY_NAME to "Synced",
            Calendars.CALENDAR_COLOR to 255, Calendars.CALENDAR_ACCESS_LEVEL to Calendars.CAL_ACCESS_OWNER, Calendars.OWNER_ACCOUNT to "me@example.com",
            Calendars.VISIBLE to 1, Calendars.SYNC_EVENTS to 1,
        )
    }

    @After fun deleteCalendar() {
        resolver.delete(Calendars.CONTENT_URI.asSync(), "${Calendars.ACCOUNT_NAME}=?", arrayOf(ACCOUNT))
    }

    @Test fun readsAnEventWithItsGuests() {
        val id = event(
            "Review", nine(4), Events.DTEND to nine(4, 10).toEpochMilli(), Events.EVENT_LOCATION to "Room 4", Events.DESCRIPTION to "Agenda",
            Events.AVAILABILITY to Events.AVAILABILITY_FREE, Events.STATUS to Events.STATUS_CONFIRMED,
        )
        insert(Attendees.CONTENT_URI, Attendees.EVENT_ID to id, Attendees.ATTENDEE_NAME to "Sam", Attendees.ATTENDEE_EMAIL to "sam@example.com")
        insert(Attendees.CONTENT_URI, Attendees.EVENT_ID to id, Attendees.ATTENDEE_EMAIL to "lee@example.com")
        assertEquals(
            listOf(PhoneEvent(id, null, false, "Review", nine(4), nine(4, 10), false, "Room 4", "Agenda", "Synced", "free", "confirmed", listOf("Sam", "lee@example.com"))),
            read(3, 6),
        )
    }

    @Test fun oneDeclinedTakesNoTime() {
        val id = event("Party", nine(4), Events.DTEND to nine(4, 10).toEpochMilli())
        insert(
            Attendees.CONTENT_URI, Attendees.EVENT_ID to id, Attendees.ATTENDEE_EMAIL to "me@example.com",
            Attendees.ATTENDEE_STATUS to Attendees.ATTENDEE_STATUS_DECLINED,
        )
        assertEquals("free", read(3, 6).single().availability)
    }

    @Test fun eachOccurrenceIsNamedByItsStartAndAChangedOneByItsOwnId() {
        val id = event("Daily", nine(3), Events.DURATION to "P3600S", Events.RRULE to "FREQ=DAILY;COUNT=4", Events._SYNC_ID to "abc")
        val changed = insert(
            ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, id),
            Events.ORIGINAL_INSTANCE_TIME to nine(4).toEpochMilli(), Events.DTSTART to nine(4, 15).toEpochMilli(), Events.DURATION to "P3600S",
        )
        val events = read(3, 6)
        assertEquals(listOf(id, changed, id), events.map { it.id })
        assertEquals(listOf(nine(3), null, nine(5)), events.map { it.occurrence })
        assertEquals(listOf(nine(3), nine(4, 15), nine(5)), events.map { it.start })
        assertEquals(listOf(true, true, true), events.map { it.recurring })
    }

    @Test fun anAllDayEventIsWholeDaysWhereThePhoneIs() {
        event(
            "Trip", midnight(4, ZoneOffset.UTC), Events.DTEND to midnight(6, ZoneOffset.UTC).toEpochMilli(), Events.ALL_DAY to 1, Events.EVENT_TIMEZONE to "UTC",
        )
        val trip = read(3, 8).single()
        assertEquals(midnight(4) to midnight(6), trip.start to trip.end)
        // It touches the window's edge, and not a window apart from it.
        assertEquals(1, read(6, 8).size)
        assertEquals(0, read(7, 8).size)
    }

    /** What another app writes is told, and what the sync reads is not, or each sync would start the next. */
    @Test fun aChangeIsToldAndAReadIsNot() = runBlocking {
        val changes = Channel<Unit>(Channel.CONFLATED)
        val watching = launch(Dispatchers.IO) { PhoneEvents.changes(resolver).collect { changes.send(it) } }
        try {
            // Those of the calendar's own making, and the watch itself, settle first.
            while (withTimeoutOrNull(3_000) { changes.receive() } != null) Unit
            resolver.insert(
                Events.CONTENT_URI,
                ContentValues().apply {
                    put(Events.CALENDAR_ID, calendar)
                    put(Events.TITLE, "New")
                    put(Events.DTSTART, nine(4).toEpochMilli())
                    put(Events.DTEND, nine(4, 10).toEpochMilli())
                    put(Events.EVENT_TIMEZONE, "Asia/Shanghai")
                },
            )
            assertNotNull(withTimeoutOrNull(5_000) { changes.receive() })
            while (withTimeoutOrNull(3_000) { changes.receive() } != null) Unit
            assertEquals(1, read(3, 6).size)
            // A window no one asked for before, which the store has to work out first.
            read(20, 28)
            assertNull(withTimeoutOrNull(5_000) { changes.receive() })
        } finally {
            watching.cancel()
        }
    }

    private companion object {
        const val ACCOUNT = "rome-sync-test"
    }
}
