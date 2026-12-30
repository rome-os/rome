package cc.romeos.mobile.node

import android.Manifest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * The calendar actions against the device's own calendar store, as an Agent calls them. Each rule
 * `CalendarCapability.HOW` gives the Agent has its test here, so a rule Android does not follow
 * shows. It keeps to calendars of its own, which it deletes.
 *
 * `_sync_id`, which an account's sync gives an event, is written here as that sync would.
 */
class CalendarProviderTest {
    @get:Rule val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

    private val calendar = CalendarCapability(DeviceKind.Phone, InstrumentationRegistry.getInstrumentation().targetContext)
    private val zone = ZoneId.of("Asia/Shanghai")
    private var home = 0L
    private var other = 0L

    private fun run(action: String, args: String) = runBlocking { calendar.run(action, Json.parseToJsonElement(args)) }
    private fun NodeResult.ok(): JsonObject = (this as? NodeResult.Ok)?.value ?: throw AssertionError("$this")
    private fun query(args: String): List<JsonObject> = run("calendar.query", args).ok().getValue("rows").jsonArray.map { it.jsonObject }
    private fun apply(vararg operations: String): List<JsonObject> =
        run("calendar.apply_batch", """{"operations":[${operations.joinToString(",")}]}""").ok().getValue("results").jsonArray.map { it.jsonObject }

    private val JsonObject.newId get() = getValue("uri").jsonPrimitive.content.substringBefore('?').substringAfterLast('/').toLong()
    private fun JsonObject.text(column: String) = get(column)?.jsonPrimitive?.content
    private fun JsonObject.number(column: String) = get(column)?.jsonPrimitive?.longOrNull

    /** 09:00 in Shanghai on a day of November 2026. */
    private fun nine(day: Int, hour: Int = 9): Long = LocalDateTime.of(2026, 11, day, hour, 0).atZone(zone).toInstant().toEpochMilli()

    @Before fun addCalendars() {
        deleteCalendars()
        val (first, second) = listOf("Home", "Other").map { name ->
            apply(
                """{"type":"insert","uri":"$BASE/calendars$AS_SYNC","values":{"account_name":"rome-test","account_type":"LOCAL","name":"$name",
                "calendar_displayName":"$name","calendar_color":255,"calendar_access_level":700,"ownerAccount":"rome-test","visible":1,"sync_events":1}}""",
            ).single().newId
        }
        home = first
        other = second
    }

    @After fun deleteCalendars() {
        apply("""{"type":"delete","uri":"$BASE/calendars$AS_SYNC","selection":"account_name=?","selectionArgs":["rome-test"]}""")
    }

    /** 09:00 to 10:00 each day from 2 to 7 November. `synced`: its account knows it. */
    private fun daily(synced: Boolean): Long = apply(
        """{"type":"insert","uri":"$BASE/events$AS_SYNC","values":{"calendar_id":$home,"title":"Daily","dtstart":${nine(2)},"duration":"P3600S",
        "rrule":"FREQ=DAILY;COUNT=6","eventTimezone":"Asia/Shanghai"${if (synced) ""","_sync_id":"abc"""" else ""}}}""",
        """{"type":"insert","uri":"$BASE/reminders","values":{"minutes":10,"method":1},"valueBackReferences":{"event_id":0}}""",
    ).first().newId

    /** What is on in November, as `day title`, in this test's calendars. */
    private fun november(): List<String> = query(
        """{"uri":"$BASE/instances/when/${nine(1)}/${nine(30)}","projection":["title","begin"],"selection":"calendar_id IN ($home,$other)","sortOrder":"begin ASC, title ASC"}""",
    ).map { "${Instant.ofEpochMilli(it.number("begin")!!).atZone(zone).dayOfMonth} ${it.text("title")}" }

    private fun alerts(event: Long) = query("""{"uri":"$BASE/reminders","selection":"event_id=$event"}""").map { it.number("minutes") }

    private fun days(range: IntRange, title: String) = range.map { "$it $title" }
    private fun change(series: Long, day: Int, values: String) = """{"type":"insert","uri":"$BASE/exception/$series","values":{"originalInstanceTime":${nine(day)},$values}}"""

    @Test fun addsAnEventWithItsAlertAndReadsItBack() {
        val results = apply(
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"Dentist","dtstart":${nine(20)},"dtend":${nine(20, 10)},"eventTimezone":"Asia/Shanghai","availability":1}}""",
            """{"type":"insert","uri":"$BASE/reminders","values":{"minutes":30,"method":1},"valueBackReferences":{"event_id":0}}""",
        )
        val id = results.first().newId
        assertEquals("$BASE/events/$id", results.first().text("uri"))
        val event = query("""{"uri":"$BASE/events/$id","projection":["title","dtstart","dtend","availability","eventTimezone","rrule"]}""").single()
        assertEquals(setOf("title", "dtstart", "dtend", "availability", "eventTimezone"), event.keys)
        assertEquals(nine(20), event.number("dtstart"))
        assertEquals(1L, event.number("availability"))
        assertEquals(30L, query("""{"uri":"$BASE/reminders","selection":"event_id=?","selectionArgs":["$id"]}""").single().number("minutes"))
        assertEquals("Home", query("""{"uri":"$BASE/instances/when/${nine(20)}/${nine(21)}","projection":["calendar_displayName"],"selection":"event_id=$id"}""").single().text("calendar_displayName"))

        assertEquals(1L, apply("""{"type":"update","uri":"$BASE/events/$id","values":{"title":"Dentist, Dr. Li","eventLocation":"Room 3"}}""").single().number("count"))
        assertEquals(listOf("20 Dentist, Dr. Li"), november())
        assertEquals(1L, apply("""{"type":"delete","uri":"$BASE/events/$id"}""").single().number("count"))
        assertEquals(emptyList<String>(), november())
    }

    @Test fun aLimitSaysThatThereIsMore() {
        repeat(3) { apply("""{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"E$it","dtstart":${nine(20)},"dtend":${nine(20, 10)},"eventTimezone":"UTC"}}""") }
        val ask = """"uri":"$BASE/events","selection":"calendar_id=$home","projection":["title"],"sortOrder":"title ASC""""
        val part = run("calendar.query", "{$ask,\"limit\":2}").ok()
        assertEquals(listOf("E0", "E1"), part.getValue("rows").jsonArray.map { it.jsonObject.text("title") })
        assertEquals("true", part.text("more"))
        assertNull(run("calendar.query", "{$ask,\"limit\":3}").ok()["more"])
    }

    @Test fun anAllDayEventIsKeptAtMidnightsInUtc() {
        val day = Instant.parse("2026-11-18T00:00:00Z").toEpochMilli()
        apply("""{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"Off","dtstart":$day,"dtend":${day + DAY},"allDay":true,"eventTimezone":"UTC"}}""")
        val found = query("""{"uri":"$BASE/instances/when/$day/${day + 1}","projection":["begin","end","allDay"],"selection":"calendar_id=$home"}""").single()
        assertEquals(listOf(day, day + DAY, 1L), listOf("begin", "end", "allDay").map { found.number(it) })
    }

    @Test fun aBatchIsAllOrNothingAndAndroidSaysWhy() {
        val failed = run(
            "calendar.apply_batch",
            """{"operations":[{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"A","dtstart":${nine(20)},"dtend":${nine(20, 10)},"eventTimezone":"UTC"}},
            {"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"B","dtstart":${nine(20)},"dtend":${nine(20, 10)}}}]}""",
        ) as NodeResult.Failed
        assertEquals("calendar_failed", failed.code)
        assertTrue(failed.message, "eventTimezone" in failed.message)
        assertEquals(emptyList<String>(), november())
        // An error Android does not pass on: without a start.
        val silent = run("calendar.apply_batch", """{"operations":[{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"A"}}]}""")
        assertEquals("calendar_failed", (silent as NodeResult.Failed).code)
        val gone = run("calendar.apply_batch", """{"operations":[{"type":"update","uri":"$BASE/events/999999","values":{"title":"x"},"expectedCount":1}]}""")
        assertEquals("calendar_failed", (gone as NodeResult.Failed).code)
        assertEquals("calendar_failed", (run("calendar.query", """{"uri":"$BASE/events","projection":["nope"]}""") as NodeResult.Failed).code)
    }

    @Test fun aWriteWithoutARowOrASelectionIsRefused() {
        fun refusal(operation: String) = (run("calendar.apply_batch", """{"operations":[{$operation}]}""") as NodeResult.Failed).message
        // The count undoes it, should Android ever take it: then every calendar on the phone would go.
        val args = refusal(""""type":"delete","uri":"$BASE/calendars","selectionArgs":["$home"],"expectedCount":0""")
        assertTrue(args, "bind" in args)
        assertEquals(1, query("""{"uri":"$BASE/calendars/$home"}""").size)
        val events = refusal(""""type":"delete","uri":"$BASE/events","expectedCount":0""")
        assertTrue(events, "Selection must be specified" in events)
    }

    @Test fun anEventForACalendarThatIsNotThereShowsNowhere() {
        val id = apply(
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":999999,"title":"Lost","dtstart":${nine(20)},"dtend":${nine(20, 10)},"eventTimezone":"UTC"}}""",
        ).single().newId
        assertEquals(emptyList<JsonObject>(), query("""{"uri":"$BASE/events/$id"}"""))
    }

    // What HOW says of a repeating event.

    @Test fun oneOccurrenceOfASyncedSeriesIsAnException() {
        val series = daily(synced = true)
        apply(change(series, 4, """"title":"Moved","dtstart":${nine(4, 15)},"duration":"P1800S""""), change(series, 6, """"eventStatus":2"""))
        assertEquals(listOf("2 Daily", "3 Daily", "4 Moved", "5 Daily", "7 Daily"), november())
        // Its time is a start and a duration, as the series'.
        val refused = run("calendar.apply_batch", """{"operations":[${change(series, 5, """"dtend":${nine(5, 12)}""")}]}""")
        assertTrue("$refused", "dtend" in (refused as NodeResult.Failed).message)
        // Changed before: it is a row of its own, which keeps the series' alert.
        val own = query("""{"uri":"$BASE/events","selection":"original_id=$series AND originalInstanceTime=${nine(4)}","projection":["_id"]}""").single().number("_id")
        assertEquals(1, query("""{"uri":"$BASE/reminders","selection":"event_id=$own"}""").size)
        apply("""{"type":"update","uri":"$BASE/events/$own","values":{"title":"Moved again"}}""")
        assertEquals("4 Moved again", november()[2])
    }

    @Test fun oneOccurrenceOfASeriesWithoutASyncIdIsLeftOutAndAddedAlone() {
        val series = daily(synced = false)
        val own = apply(
            """{"type":"update","uri":"$BASE/events/$series","values":{"exdate":"20261104T010000Z","dtstart":${nine(2)},"rrule":"FREQ=DAILY;COUNT=6"}}""",
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"Moved","dtstart":${nine(4, 15)},"dtend":${nine(4, 16)},"eventTimezone":"Asia/Shanghai"}}""",
            """{"type":"insert","uri":"$BASE/reminders","values":{"minutes":10,"method":1},"valueBackReferences":{"event_id":1}}""",
        )[1].newId
        assertEquals(listOf(10L), alerts(own))
        assertEquals(listOf("2 Daily", "3 Daily", "4 Moved", "5 Daily", "6 Daily", "7 Daily"), november())
        // An exception, as an event its account knows takes, does not come out right.
        apply("""{"type":"delete","uri":"$BASE/events","selection":"calendar_id=?","selectionArgs":["$home"]}""")
        apply(change(daily(synced = false), 5, """"title":"Own""""))
        assertNotEquals(days(2..4, "Daily") + "5 Own" + days(6..7, "Daily"), november())
    }

    @Test fun aNewRuleCountsOnlyWithItsStart() {
        val series = daily(synced = true)
        // Read once: Android works occurrences out when they are first asked for.
        assertEquals(days(2..7, "Daily"), november())
        apply("""{"type":"update","uri":"$BASE/events/$series","values":{"rrule":"FREQ=DAILY;COUNT=3"}}""")
        assertEquals(days(2..7, "Daily"), november())
        apply("""{"type":"update","uri":"$BASE/events/$series","values":{"rrule":"FREQ=DAILY;COUNT=3","dtstart":${nine(2)}}}""")
        assertEquals(days(2..4, "Daily"), november())
        apply("""{"type":"update","uri":"$BASE/events/$series","values":{"dtstart":${nine(3)}}}""")
        assertTrue("the start alone loses the others", november().size == 1)
    }

    @Test fun thisAndLaterIsTheOldRuleEndedAndANewEvent() {
        for (synced in listOf(true, false)) {
            val series = daily(synced)
            if (synced) apply(change(series, 6, """"title":"Own""""))
            val results = apply(
                """{"type":"update","uri":"$BASE/events/$series","values":{"rrule":"FREQ=DAILY;UNTIL=20261103T010000Z","dtstart":${nine(2)}},"expectedCount":1}""",
                """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$home,"title":"New","dtstart":${nine(4)},"duration":"P3600S","rrule":"FREQ=DAILY;COUNT=4","eventTimezone":"Asia/Shanghai"}}""",
                """{"type":"insert","uri":"$BASE/reminders","values":{"minutes":10,"method":1},"valueBackReferences":{"event_id":1}}""",
                """{"type":"delete","uri":"$BASE/events","selection":"original_id=? AND originalInstanceTime>=?","selectionArgs":["$series","${nine(4)}"]}""",
            )
            assertEquals(days(2..3, "Daily") + days(4..7, "New"), november())
            assertNull(query("""{"uri":"$BASE/events/${results[1].newId}"}""").single()["_sync_id"])
            apply("""{"type":"delete","uri":"$BASE/events","selection":"calendar_id=?","selectionArgs":["$home"]}""")
        }
    }

    @Test fun anotherCalendarIsACopyAndADelete() {
        val series = daily(synced = true)
        val copy = apply(
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$other,"title":"Daily","dtstart":${nine(2)},"duration":"P3600S","rrule":"FREQ=DAILY;COUNT=6","eventTimezone":"Asia/Shanghai"}}""",
            """{"type":"insert","uri":"$BASE/reminders","values":{"minutes":10,"method":1},"valueBackReferences":{"event_id":0}}""",
            """{"type":"delete","uri":"$BASE/events/$series"}""",
        ).first().newId
        assertEquals(listOf(10L), alerts(copy))
        assertEquals(days(2..7, "Daily"), november())
        assertEquals(other, query("""{"uri":"$BASE/events/$copy","projection":["calendar_id"]}""").single().number("calendar_id"))
    }

    @Test fun aMovedSeriesTakesItsOwnOccurrencesAlong() {
        val series = daily(synced = true)
        apply(change(series, 4, """"title":"Moved","dtstart":${nine(4, 15)},"duration":"P3600S""""), change(series, 6, """"eventStatus":2"""))
        val own = query("""{"uri":"$BASE/events","selection":"original_id=$series","projection":["originalInstanceTime","eventStatus","dtstart"],"sortOrder":"originalInstanceTime"}""")
        assertEquals(listOf(nine(4), nine(6)), own.map { it.number("originalInstanceTime") })
        assertEquals(listOf(nine(4, 15), 2L), listOf(own[0].number("dtstart"), own[1].number("eventStatus")))
        apply(
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$other,"title":"Daily","dtstart":${nine(2)},"duration":"P3600S","rrule":"FREQ=DAILY;COUNT=6",
            "exdate":"20261104T010000Z,20261106T010000Z","eventTimezone":"Asia/Shanghai"}}""",
            """{"type":"insert","uri":"$BASE/events","values":{"calendar_id":$other,"title":"Moved","dtstart":${nine(4, 15)},"dtend":${nine(4, 16)},"eventTimezone":"Asia/Shanghai"}}""",
            """{"type":"delete","uri":"$BASE/events/$series"}""",
        )
        assertEquals(listOf("2 Daily", "3 Daily", "4 Moved", "5 Daily", "7 Daily"), november())
    }

    private companion object {
        const val BASE = "content://com.android.calendar"
        const val AS_SYNC = "?caller_is_syncadapter=true&account_name=rome-test&account_type=LOCAL"
        const val DAY = 86_400_000L
    }
}
