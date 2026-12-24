package cc.romeos.mobile.node

import java.io.File
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.JsonObject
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
        log.end(seq, NodeOutcome.Error, NodeResult.Failed("invalid_args", "no"), 3)
        assertEquals(listOf(NodeAuditEntry(1, now, "device.status", NodeOutcome.Error, "invalid_args")), log.recent(5))
        assertEquals(JsonPrimitive("ok"), log.status()["state"])
    }

    @Test fun listsNewestFirstAndCountsOnAcrossRestarts() {
        repeat(3) { log().begin(request()) }
        assertEquals(listOf(3, 2), log().recent(2).map { it.seq })
    }

    @Test fun emptiedItCountsOnSoALateEndLandsOnNothing() {
        val log = log()
        val first = log.begin(request())!!
        log.removeAll()
        assertFalse(file.exists())
        log.end(first, NodeOutcome.Ok, NodeResult.Ok(JsonObject(emptyMap())), 1)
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

    @Test fun keepsHowManyItAnsweredAndTheWindowButNoValue() {
        val log = log()
        val answer = buildJsonObject {
            put("startISO", "2026-11-18T00:00:00+08:00")
            put("endISO", "2026-11-19T00:00:00+08:00")
            put("events", "Standup")
        }
        log.end(log.begin(request("calendar.events"))!!, NodeOutcome.Ok, NodeResult.Ok(answer, count = 3), 5)
        val entry = log.recent(1).single()
        assertEquals(3, entry.count)
        assertEquals(Instant.parse("2026-11-17T16:00:00Z") to Instant.parse("2026-11-18T16:00:00Z"), entry.window)
        assertFalse(file.readText().contains("Standup"))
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
