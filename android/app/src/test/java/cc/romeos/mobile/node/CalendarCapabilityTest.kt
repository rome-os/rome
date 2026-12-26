package cc.romeos.mobile.node

import cc.romeos.mobile.net.RomeJson
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarCapabilityTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = Instant.parse("2026-11-18T03:00:00Z")
    private val calendar = FakeCalendar()

    private fun at(local: String, zone: ZoneId = this.zone): Instant = WireTime.parse(local, false, zone)!!
    private fun event(id: String, start: String, end: String, title: String = id) = CalendarEvent(id, title = title, start = at(start), end = at(end), calendar = "Work", calendarId = "1")

    private fun run(action: String, args: String? = null, zone: ZoneId = this.zone): NodeResult = runBlocking {
        CalendarCapability(DeviceKind.Phone, calendar, { zone }, { now }).run(action, args?.let(RomeJson::parseToJsonElement))
    }

    private fun ok(action: String, args: String? = null, zone: ZoneId = this.zone): JsonObject =
        (run(action, args, zone) as? NodeResult.Ok ?: throw AssertionError("failed: ${run(action, args, zone)}")).value

    private fun refusal(action: String, args: String? = null) = run(action, args) as NodeResult.Failed
    private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content
    private fun JsonArray.texts(key: String) = map { it.jsonObject.text(key) }

    @Test fun readsTodayWithoutArguments() {
        calendar.events = listOf(event("b", "2026-11-18T14:00", "2026-11-18T15:00"), event("a", "2026-11-18T09:00", "2026-11-18T10:00"))
        val answer = ok("calendar.events")
        assertEquals("2026-11-18T00:00:00+08:00", answer.text("startISO"))
        assertEquals("2026-11-19T00:00:00+08:00", answer.text("endISO"))
        assertEquals("Asia/Shanghai", answer.text("timeZoneIdentifier"))
        assertEquals(listOf("a", "b"), answer.getValue("events").jsonArray.texts("id"))
        assertEquals("2026-11-18T09:00:00+08:00", answer.getValue("events").jsonArray[0].jsonObject.text("start"))
        assertNull(answer["more"])
    }

    @Test fun narrowsAndCutsTheEvents() {
        calendar.events = listOf(
            event("a", "2026-11-18T09:00", "2026-11-18T10:00", "Standup"),
            event("b", "2026-11-18T14:00", "2026-11-18T15:00").copy(attendees = listOf("Sam Lee")),
            event("c", "2026-11-18T16:00", "2026-11-18T17:00").copy(calendar = "Home", calendarId = "2"),
        )
        assertEquals(listOf("b"), ok("calendar.events", """{"search":"sam"}""").getValue("events").jsonArray.texts("id"))
        assertEquals(listOf("c"), ok("calendar.events", """{"calendars":["Home"]}""").getValue("events").jsonArray.texts("id"))
        assertEquals(listOf("a", "b"), ok("calendar.events", """{"calendars":["1"]}""").getValue("events").jsonArray.texts("id"))
        val cut = ok("calendar.events", """{"limit":1}""")
        assertEquals(1, cut.getValue("events").jsonArray.size)
        assertEquals("true", cut.text("more"))
    }

    @Test fun namesAnOccurrenceByItsOriginalStart() {
        calendar.events = listOf(event("7", "2026-11-18T11:00", "2026-11-18T12:00").copy(occurrence = at("2026-11-18T10:00")))
        assertEquals("2026-11-18T10:00:00+08:00", ok("calendar.events").getValue("events").jsonArray[0].jsonObject.text("occurrence"))
        ok("calendar.update_event", """{"id":"7","occurrence":"2026-11-18T10:00:00+08:00","title":"New","future":true}""")
        assertEquals(listOf("7", at("2026-11-18T10:00"), EventChanges(title = "New"), true), calendar.changed)
        ok("calendar.delete_event", """{"id":"7","occurrence":"2026-11-18T02:00:00Z"}""")
        assertEquals(listOf("7", at("2026-11-18T10:00"), false), calendar.changed)
    }

    @Test fun aDateEndsAtTheEndOfThatDay() {
        ok("calendar.events", """{"start":"2026-11-20","end":"2026-11-21"}""")
        assertEquals(at("2026-11-20") to at("2026-11-22"), calendar.asked)
        ok("calendar.events", """{"end":"2026-11-21"}""")
        assertEquals(at("2026-11-21") to at("2026-11-22"), calendar.asked)
    }

    @Test fun refusesArgumentsItDoesNotKnowOrCannotRead() {
        for ((action, args) in listOf(
            "calendar.events" to """{"from":"2026-11-18"}""",
            "calendar.events" to """{"start":"2026-02-30"}""",
            "calendar.events" to """{"start":"2026-11-19","end":"2026-11-18"}""",
            "calendar.events" to """{"start":"2026-01-01","end":"2027-06-01"}""",
            "calendar.events" to """{"limit":0}""",
            "calendar.events" to """{"limit":1e100}""",
            "calendar.events" to """{"calendars":[]}""",
            "calendar.events" to "[]",
            "calendar.free_busy" to """{"dayStart":"09:00"}""",
            "calendar.free_busy" to """{"dayStart":"18:00","dayEnd":"09:00"}""",
            "calendar.free_busy" to """{"dayStart":"9","dayEnd":"18:00"}""",
            "calendar.free_busy" to """{"includeTentative":"yes"}""",
            "calendar.calendars" to """{"all":true}""",
            "calendar.create_event" to """{"title":"No start"}""",
            "calendar.create_event" to """{"title":"","start":"2026-11-20T15:00"}""",
            "calendar.create_event" to """{"title":"Backwards","start":"2026-11-20T15:00","end":"2026-11-20T14:00"}""",
            "calendar.update_event" to """{"id":"7"}""",
            "calendar.update_event" to """{"id":"7","future":true}""",
            "calendar.delete_event" to """{}""",
        )) assertEquals("$action $args", "invalid_args", refusal(action, args).code)
        assertTrue(refusal("calendar.events", """{"from":"2026-11-18"}""").message.contains("Allowed: start, end, search, calendars, limit."))
    }

    @Test fun wordsWhatTheCalendarRefuses() {
        calendar.events = listOf(event("7", "2026-11-18T11:00", "2026-11-18T12:00"))
        for ((failure, code) in listOf(
            CalendarFailure.Denied() to "permission_denied",
            CalendarFailure.NotFound("7") to "not_found",
            CalendarFailure.ReadOnly("Holidays") to "read_only",
            CalendarFailure.UnknownCalendar("Gym") to "invalid_args",
            CalendarFailure.NeedsOccurrence("7") to "invalid_args",
            CalendarFailure.Refused("no") to "calendar_failed",
        )) {
            calendar.failure = failure
            assertEquals(code, refusal("calendar.update_event", """{"id":"7","title":"New"}""").code)
        }
    }

    @Test fun addsAnHourOrADayByDefault() {
        ok("calendar.create_event", """{"title":"Dentist","start":"2026-11-20T15:00","notes":"Bring the card","url":"https://example.com"}""")
        assertEquals(EventDraft("Dentist", at("2026-11-20T15:00"), at("2026-11-20T16:00"), notes = "Bring the card\nhttps://example.com"), calendar.draft)
        ok("calendar.create_event", """{"title":"Trip","start":"2026-11-20","end":"2026-11-22"}""")
        assertEquals(EventDraft("Trip", at("2026-11-20"), at("2026-11-23"), allDay = true), calendar.draft)
        ok("calendar.create_event", """{"title":"Day off","start":"2026-11-20"}""")
        assertEquals(EventDraft("Day off", at("2026-11-20"), at("2026-11-21"), allDay = true), calendar.draft)
    }

    @Test fun anEmptyTextClearsAField() {
        calendar.events = listOf(event("7", "2026-11-18T11:00", "2026-11-18T12:00"))
        ok("calendar.update_event", """{"id":"7","location":"","notes":""}""")
        assertEquals(EventChanges(location = "", notes = ""), calendar.changed[2])
    }

    @Test fun mergesBusyTimesAndLeavesOutFreeOnes() {
        calendar.events = listOf(
            event("a", "2026-11-18T10:00", "2026-11-18T11:00"),
            event("b", "2026-11-18T10:30", "2026-11-18T12:00"),
            event("c", "2026-11-18T14:00", "2026-11-18T15:00").copy(availability = "free"),
            event("d", "2026-11-18T15:00", "2026-11-18T16:00").copy(status = "canceled"),
            event("e", "2026-11-18T16:00", "2026-11-18T17:00").copy(status = "tentative"),
            event("f", "2026-11-18", "2026-11-19").copy(allDay = true),
        )
        val answer = ok("calendar.free_busy", """{"dayStart":"09:00","dayEnd":"18:00","includeTentative":false}""")
        val busy = answer.getValue("busy").jsonArray
        assertEquals(listOf("2026-11-18T10:00:00+08:00"), busy.texts("start"))
        assertEquals(listOf("2026-11-18T12:00:00+08:00"), busy.texts("end"))
        assertEquals("""["a","b"]""", "${busy[0].jsonObject["titles"]}")
        assertEquals("""["f"]""", "${answer["allDay"]}")
        assertEquals(listOf("60", "360"), answer.getValue("free").jsonArray.texts("minutes"))
        assertEquals(2, ok("calendar.free_busy").getValue("busy").jsonArray.size)
    }

    @Test fun hoursFollowTheClockWhenItChanges() {
        val newYork = ZoneId.of("America/New_York")
        val free = ok("calendar.free_busy", """{"start":"2026-10-31","end":"2026-11-01","dayStart":"09:00","dayEnd":"24:00"}""", newYork).getValue("free").jsonArray
        assertEquals(listOf("2026-10-31T09:00:00-04:00", "2026-11-01T09:00:00-05:00"), free.texts("start"))
        assertEquals(listOf("2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00"), free.texts("end"))
    }
}
