package cc.romeos.mobile.node

import java.io.File
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NodeAuditTest {
    @get:Rule val folder = TemporaryFolder()
    private var now = Instant.parse("2026-12-24T04:00:00Z")
    private val file get() = File(folder.root, "node-audit.jsonl")
    private fun log() = NodeAuditLog(file) { now }
    private fun request(action: String = "device.status", args: kotlinx.serialization.json.JsonElement? = null) = NodeRequest("r", "inst-1", action, args)

    @Test fun aRequestIsWrittenBeforeItRunsAndThenHowItEnded() {
        val log = log()
        val seq = log.begin(request())!!
        assertTrue(file.readText().contains("\"start\""))
        assertNull(log.recent(5).single().outcome)
        log.end(seq, NodeOutcome.Error, "invalid_args", 3)
        assertEquals(listOf(NodeAuditEntry(1, now, "device.status", NodeOutcome.Error, "invalid_args")), log.recent(5))
        assertEquals(JsonPrimitive("ok"), log.status()["state"])
    }

    @Test fun listsNewestFirstAndCountsOnAcrossRestarts() {
        repeat(3) { log().begin(request()) }
        assertEquals(listOf(3, 2), log().recent(2).map { it.seq })
    }

    @Test fun manyRequestsOfOneGroupLeaveAnothersListed() {
        val log = log()
        log.begin(request("calendar.apply_batch"))
        repeat(3) { log.begin(request()) }
        assertEquals(listOf(4, 3, 1), log.recent(2) { it.substringBefore('.') }.map { it.seq })
    }

    @Test fun emptiedItCountsOnSoALateEndLandsOnNothing() {
        val log = log()
        val first = log.begin(request())!!
        log.removeAll()
        assertFalse(file.exists())
        log.end(first, NodeOutcome.Ok, null, 1)
        assertEquals(emptyList<NodeAuditEntry>(), log.recent(5))
        assertEquals(first + 1, log.begin(request()))
    }

    @Test fun linesPastThirtyDaysGoWhenTheLogOpens() {
        log().begin(request("old.action"))
        now += Duration.ofDays(20)
        log().begin(request())
        now += Duration.ofDays(11)
        val log = log()
        assertEquals(listOf(2), log.recent(5).map { it.seq })
        assertFalse(file.readText().contains("old.action"))
        assertEquals(3, log.begin(request()))
    }

    @Test fun longArgsAreNotKept() {
        log().begin(request(args = buildJsonObject { put("note", "x".repeat(5000)) }))
        assertTrue(file.readText().contains("\"truncated\":true"))
        assertTrue(file.length() < 1000)
    }

    @Test fun aLogThatCannotBeWrittenTakesNoRequestUntilItWorksAgain() {
        val log = log()
        assertEquals(1, log.begin(request()))
        file.delete()
        file.mkdir()
        assertNull(log.begin(request()))
        assertEquals(JsonPrimitive("unavailable"), log.status()["state"])
        file.delete()
        assertEquals(2, log.begin(request()))
        assertEquals(JsonPrimitive("ok"), log.status()["state"])
    }
}
