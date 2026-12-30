package cc.romeos.mobile.personaldata

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarSnapshotTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = Instant.parse("2026-11-18T03:00:00Z")
    private fun at(local: String): Instant = LocalDateTime.parse(if ('T' in local) local else "${local}T00:00").atZone(zone).toInstant()
    private fun event(id: Long, start: String, end: String) = PhoneEvent(id, title = "$id", start = at(start), end = at(end), calendar = "Work")
    private fun snapshot(vararg events: PhoneEvent, now: Instant = this.now) = CalendarSnapshot.read(now, zone) { _, _ -> events.toList() }
    private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content
    private val JsonObject.content get() = getValue("content").jsonObject

    @Test fun coversWholeDaysFromAWeekBackToFifteenAhead() {
        var asked: Pair<Instant, Instant>? = null
        val snapshot = CalendarSnapshot.read(now, zone) { from, to ->
            asked = from to to
            listOf(event(2, "2026-12-03T23:00", "2026-12-04T01:00"), event(1, "2026-11-10T23:00", "2026-11-11T00:00"))
        }
        assertEquals(at("2026-11-11") to at("2026-12-04"), asked)
        assertEquals(asked, snapshot.from to snapshot.to)
        assertEquals(listOf("events:1", "events:2"), snapshot.items.map { it.text("key") })
    }

    @Test fun namesEachOccurrenceByItsOriginalStart() {
        val item = snapshot(event(7, "2026-11-18T11:00", "2026-11-18T12:00").copy(occurrence = at("2026-11-18T10:00"), recurring = true, notes = "Agenda", attendees = listOf("Sam"))).items.single()
        assertEquals("events:7@2026-11-18T02:00:00Z", item.text("key"))
        assertEquals("entry", item.text("shape"))
        assertEquals("2026-11-18T03:00:00Z", item.text("start"))
        assertEquals("2026-11-18T04:00:00Z", item.text("end"))
        assertEquals("Asia/Shanghai", item.text("tz"))
        assertEquals("2026-11-18T02:00:00Z", item.content.text("occurrence"))
        assertEquals("true", item.content.text("recurring"))
        assertEquals("Agenda", item.content.text("notes"))
        assertEquals("Sam", item.content.getValue("attendees").jsonArray.single().jsonPrimitive.content)
    }

    @Test fun cutsWhatTheRomeWouldRefuse() {
        val long = event(7, "2026-11-18T11:00", "2026-11-18T12:00").copy(
            title = "t".repeat(500),
            // Quotes take two characters each in JSON.
            notes = "\"".repeat(3000),
            attendees = List(40) { "\"".repeat(200) },
        )
        val item = snapshot(long).items.single()
        assertEquals(200, item.content.text("title").length)
        assertTrue("$item".length <= 4000)
        val years = snapshot(event(8, "2024-01-01", "2030-01-01")).items.single()
        assertEquals("2026-11-10T16:00:00Z", years.text("start"))
        assertEquals("2027-11-11T16:00:00Z", years.text("end"))
    }

    @Test fun theDigestChangesWithAnEventOrTheDay() {
        val standup = event(7, "2026-11-18T11:00", "2026-11-18T12:00")
        val digest = snapshot(standup).digest
        assertEquals(digest, snapshot(standup, now = now.plusSeconds(3600)).digest)
        assertNotEquals(digest, snapshot(standup.copy(title = "Other")).digest)
        assertNotEquals(digest, snapshot(standup, now = now.plusSeconds(86_400)).digest)
    }
}
