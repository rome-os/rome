package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class TaskMarkToneTest {
    @Test
    fun eachStatusTakesTheToneIosGivesIt() {
        assertEquals(TaskMarkTone.NeedsYou, TaskMarkTone.of("needs_you", null))
        assertEquals(TaskMarkTone.Running, TaskMarkTone.of("active", null))
        assertEquals(TaskMarkTone.Quiet, TaskMarkTone.of("later", null))
        assertEquals(TaskMarkTone.Done, TaskMarkTone.of("ended", "done"))
        assertEquals(TaskMarkTone.Failed, TaskMarkTone.of("ended", "failed"))
        assertEquals(TaskMarkTone.Quiet, TaskMarkTone.of("ended", "stopped"))
        assertEquals(TaskMarkTone.Quiet, TaskMarkTone.of("ended", "no_response"))
    }

    @Test
    fun anUnknownStatusIsActiveAndAnEndWithNoReasonIsDone() {
        assertEquals(TaskMarkTone.Running, TaskMarkTone.of("paused", null))
        assertEquals(TaskMarkTone.Done, TaskMarkTone.of("ended", null))
    }
}
