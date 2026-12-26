package cc.romeos.mobile.node

import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RepeatRuleTest {
    private val wednesday = LocalDate.parse("2026-11-18")

    @Test fun endsJustBeforeAnOccurrence() {
        val at = Instant.parse("2026-11-18T02:00:00Z")
        assertEquals("FREQ=WEEKLY;BYDAY=WE;UNTIL=20261118T015959Z", "${RepeatRule("FREQ=WEEKLY;COUNT=10;BYDAY=WE").endingBefore(at, allDay = false)}")
        assertEquals("FREQ=DAILY;UNTIL=20261117", "${RepeatRule("RRULE:FREQ=DAILY;UNTIL=20301231").endingBefore(Instant.parse("2026-11-18T00:00:00Z"), allDay = true)}")
    }

    @Test fun followsItsOccurrenceToAnotherDay() {
        assertEquals("FREQ=WEEKLY;BYDAY=TH", "${RepeatRule("FREQ=WEEKLY;BYDAY=WE").moved(wednesday, wednesday.plusDays(1))}")
        assertEquals("FREQ=MONTHLY;BYMONTHDAY=20", "${RepeatRule("FREQ=MONTHLY;BYMONTHDAY=18").moved(wednesday, wednesday.plusDays(2))}")
        assertEquals("FREQ=WEEKLY;UNTIL=20261231T015959Z", "${RepeatRule("FREQ=WEEKLY;UNTIL=20261230T015959Z").moved(wednesday, wednesday.plusDays(1))}")
        assertEquals("FREQ=WEEKLY;BYDAY=MO,WE", "${RepeatRule("FREQ=WEEKLY;BYDAY=MO,WE").moved(wednesday, wednesday)}")
    }

    @Test fun refusesARuleWithNoSingleDayToMove() {
        assertNull(RepeatRule("FREQ=WEEKLY;BYDAY=MO,WE,FR").moved(wednesday, wednesday.plusDays(1)))
        assertNull(RepeatRule("FREQ=MONTHLY;BYDAY=3WE").moved(wednesday, wednesday.plusDays(7)))
        assertNull(RepeatRule("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR").moved(wednesday, wednesday.plusDays(1)))
    }

    @Test fun readsTheDatesItLeavesOut() {
        val at = Instant.parse("2027-01-07T08:00:00Z")
        for (text in listOf("20270107T080000Z", "Asia/Shanghai;20270107T160000", "20270107T080000Z\n")) assertEquals(listOf(at), RepeatRule.datesLeftOut(text))
        assertEquals(listOf(at, at.plusSeconds(3600)), RepeatRule.datesLeftOut(RepeatRule.leftOut(listOf(at, at.plusSeconds(3600)), allDay = false)))
        assertEquals(listOf(Instant.parse("2027-01-07T00:00:00Z")), RepeatRule.datesLeftOut("20270107"))
        assertEquals(emptyList<Instant>(), RepeatRule.datesLeftOut(null))
        assertNull(RepeatRule.datesLeftOut("soon"))
    }

    @Test fun readsTheLengthsAppsWrite() {
        assertEquals(Duration.ofHours(1), CalendarStore.length("P3600S"))
        assertEquals(Duration.ofMinutes(90), CalendarStore.length("PT1H30M"))
        assertEquals(Duration.ofDays(1), CalendarStore.length("P1D"))
        assertEquals(Duration.ZERO, CalendarStore.length(null))
    }
}
