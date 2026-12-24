package cc.romeos.mobile.personaldata

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.node.CalendarEvent
import cc.romeos.mobile.node.CalendarFailure
import cc.romeos.mobile.node.FakeCalendar
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CalendarSyncTest {
    @get:Rule val folder = TemporaryFolder()
    private val main = Dispatchers.Default.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + main)
    private val prefs = ApplicationProvider.getApplicationContext<Context>().getSharedPreferences("calendar_sync", Context.MODE_PRIVATE)
    private var now = Instant.parse("2026-11-18T03:00:00Z")
    @Volatile private var allowed = true
    private val calendar = FakeCalendar(listOf(event("1"), event("2")))

    /** Each retry waits here until the test lets it go. */
    private val waits = CopyOnWriteArrayList<Long>()
    private val hold = CompletableDeferred<Unit>()

    private fun event(id: String) = CalendarEvent(id, title = id, start = Instant.parse("2026-11-18T05:00:00Z"), end = Instant.parse("2026-11-18T06:00:00Z"))

    private class FakeRome : PersonalData {
        val batches = CopyOnWriteArrayList<JsonObject>()
        val calls = CopyOnWriteArrayList<String>()
        @Volatile var failure: IOException? = null
        @Volatile var refuses = false
        @Volatile var gate: CompletableDeferred<Unit>? = null

        override suspend fun ingest(envelope: JsonObject): IngestReply {
            batches += envelope
            gate?.await()
            failure?.let { throw it }
            return when {
                refuses -> IngestReply(rejected = listOf(IngestReply.Rejected(0, "too_large")))
                envelope["snapshot"]?.jsonObject?.get("windows") != null -> IngestReply(committed = listOf("events"))
                else -> IngestReply()
            }
        }

        override suspend fun setState(source: String, origin: String, state: String) {
            calls += "$source/$origin $state"
        }

        override suspend fun deleteOrigin(source: String, origin: String) {
            failure?.let { throw it }
            calls += "$source/$origin delete"
        }
    }

    private val rome = FakeRome()

    private fun sync() = CalendarSync(
        scope = scope,
        calendar = calendar,
        prefs = prefs,
        folder = File(folder.root, "sync"),
        origin = buildJsonObject { put("id", "install-1") },
        allowed = { allowed },
        zone = { ZoneOffset.UTC },
        now = { now },
        pause = {
            waits.add(it)
            hold.await()
        },
    )

    private fun <T> on(work: suspend () -> T): T = runBlocking { withContext(main) { withTimeout(5000) { work() } } }
    private suspend fun CalendarSync.until(what: (CalendarSync.State) -> Boolean) = state.first(what)
    private suspend fun CalendarSync.untilSynced(syncs: Int) = until { !it.syncing && it.history.size == syncs }

    /** A sync that is on for one Rome, and has run once. */
    private fun started(): CalendarSync = sync().also { sync ->
        on {
            sync.open("rome-1", rome)
            sync.setEnabled(true)
            sync.untilSynced(1)
        }
    }

    @After fun stop() {
        scope.cancel()
        prefs.edit().clear().commit()
    }

    @Test fun sendsNothingUntilItIsTurnedOn() {
        val sync = sync()
        on {
            sync.open("rome-1", rome)
            sync.syncNow()
        }
        assertEquals(CalendarSync.Status.Off, sync.state.value.status)
        assertTrue(rome.batches.isEmpty())
    }

    @Test fun sendsTheWholeWindowAndTellsTheRomeItIsActive() {
        val sync = started()
        val batch = rome.batches.single()
        assertEquals("apple_calendar", batch.getValue("source").jsonPrimitive.content)
        assertEquals(2, batch.getValue("upserts").jsonArray.size)
        assertEquals("events", batch.getValue("types").jsonArray.single().jsonObject.getValue("type").jsonPrimitive.content)
        val window = batch.getValue("snapshot").jsonObject.getValue("windows").jsonArray.single().jsonObject
        assertEquals("2026-11-11T00:00:00Z", window.getValue("start").jsonPrimitive.content)
        assertEquals("2026-12-04T00:00:00Z", window.getValue("end").jsonPrimitive.content)
        assertEquals(CalendarSync.Status.Synced(now), sync.state.value.status)
        assertEquals(2, sync.state.value.history.single().items)
        on { while (rome.calls.isEmpty()) delay(10) }
        assertEquals(listOf("apple_calendar/install-1 active"), rome.calls)
    }

    @Test fun connectingAgainSyncsAgain() {
        val sync = started()
        calendar.failure = CalendarFailure.Denied()
        on {
            sync.syncNow()
            sync.untilSynced(2)
        }
        calendar.failure = null
        on {
            sync.setEnabled(true)
            sync.untilSynced(3)
        }
        assertEquals(CalendarSync.Status.Synced(now), sync.state.value.status)
    }

    @Test fun anUnchangedCalendarSendsOnlyItsMark() {
        val sync = started()
        now += Duration.ofMinutes(20)
        on {
            sync.foreground()
            sync.untilSynced(2)
        }
        assertNull(rome.batches.last()["snapshot"])
        assertEquals(0, rome.batches.last().getValue("upserts").jsonArray.size)
        assertEquals(1, rome.batches.last().getValue("types").jsonArray.size)
        calendar.events = listOf(event("1"))
        on {
            sync.syncNow()
            sync.untilSynced(3)
        }
        assertEquals(1, rome.batches.last().getValue("upserts").jsonArray.size)
        assertTrue(rome.batches.last()["snapshot"] != null)
    }

    @Test fun comingToTheFrontSyncsAtMostEveryFifteenMinutes() {
        val sync = started()
        now += Duration.ofMinutes(10)
        on { sync.foreground() }
        assertFalse(sync.state.value.syncing)
        assertEquals(1, rome.batches.size)
    }

    @Test fun syncsAskedForMeanwhileShareOneMore() {
        val gate = CompletableDeferred<Unit>()
        val sync = started()
        rome.gate = gate
        on {
            sync.syncNow()
            while (rome.batches.size < 2) delay(10)
            sync.syncNow()
            sync.foreground()
            sync.syncNow()
            gate.complete(Unit)
            sync.untilSynced(3)
        }
        assertEquals(3, rome.batches.size)
        assertEquals(SyncTrigger.Manual, sync.state.value.history.first().trigger)
    }

    @Test fun aLostRomeIsTriedAgainAndASignedOutOneIsNot() {
        val sync = started()
        rome.failure = IOException("offline")
        on {
            sync.syncNow()
            sync.untilSynced(2)
            while (waits.isEmpty()) delay(10)
        }
        assertEquals("network", sync.state.value.history.first().errorCode)
        assertEquals(CalendarSync.Status.Failed, sync.state.value.status)
        assertTrue(waits.single() in 22_500..37_500)
        rome.failure = null
        on {
            hold.complete(Unit)
            sync.untilSynced(3)
        }
        assertEquals(SyncTrigger.Retry, sync.state.value.history.first().trigger)
        rome.failure = ApiException(401, "")
        on {
            sync.syncNow()
            sync.untilSynced(4)
        }
        assertEquals("signed_out", sync.state.value.history.first().errorCode)
        assertEquals(1, waits.size)
    }

    @Test fun aRefusedEventLeavesTheNextSyncWhole() {
        rome.refuses = true
        val sync = started()
        assertEquals(SyncOutcome.Partial, sync.state.value.history.single().outcome)
        rome.refuses = false
        on {
            sync.syncNow()
            sync.untilSynced(2)
        }
        assertEquals(2, rome.batches.last().getValue("upserts").jsonArray.size)
    }

    @Test fun aCalendarThatCannotBeReadSendsNothing() {
        calendar.failure = CalendarFailure.Denied()
        val sync = started()
        assertEquals("calendar_denied", sync.state.value.history.single().errorCode)
        assertTrue(rome.batches.isEmpty())
    }

    @Test fun turnedOffItStopsAndTellsTheRome() {
        val sync = started()
        on {
            sync.setEnabled(false)
            while (rome.calls.lastOrNull()?.endsWith("paused") != true) delay(10)
            sync.syncNow()
        }
        assertEquals(1, rome.batches.size)
        assertEquals(CalendarSync.Status.Off, sync.state.value.status)
    }

    @Test fun deletingTurnsItOffOnlyWhenTheRomeDidIt() {
        val sync = started()
        rome.failure = IOException("offline")
        assertFalse(on { sync.deleteUploaded() })
        assertTrue(sync.state.value.enabled)
        rome.failure = null
        assertTrue(on { sync.deleteUploaded() })
        assertFalse(sync.state.value.enabled)
        assertEquals("apple_calendar/install-1 delete", rome.calls.last())
        assertEquals(SyncOutcome.Deleted, sync.state.value.history.first().outcome)
        // The Rome holds nothing now: the next one goes whole.
        on {
            sync.setEnabled(true)
            sync.untilSynced(3)
        }
        assertEquals(2, rome.batches.last().getValue("upserts").jsonArray.size)
    }

    @Test fun eachRomeHasItsOwnSwitchAndHistory() {
        val sync = started()
        val other = FakeRome()
        on { sync.open("rome-2", other) }
        assertFalse(sync.state.value.enabled)
        assertTrue(other.batches.isEmpty())
        now += Duration.ofHours(1)
        on {
            sync.open("rome-1", rome)
            sync.until { it.history.size >= 1 && !it.syncing }
        }
        assertTrue(sync.state.value.enabled)
    }

    @Test fun signOutForgetsEveryRome() {
        val sync = started()
        on {
            sync.forgetAccount()
            while (File(folder.root, "sync").exists()) delay(10)
            sync.open("rome-1", rome)
        }
        assertFalse(sync.state.value.enabled)
        assertTrue(sync.state.value.history.isEmpty())
    }

    @Test fun historyIsKeptThirtyDays() {
        val log = SyncLog(File(folder.root, "log.jsonl")) { now }
        log.append(SyncLogEntry(now.toEpochMilli(), SyncTrigger.Manual, SyncOutcome.Ok, items = 2))
        now += Duration.ofDays(31)
        log.append(SyncLogEntry(now.toEpochMilli(), SyncTrigger.Foreground, SyncOutcome.Error, "network"))
        assertEquals(listOf("network"), log.recent().map { it.errorCode })
        assertEquals(1, File(folder.root, "log.jsonl").readLines().size)
    }

    @Test fun splitsWhatOneRequestCannotTake() {
        val item = buildJsonObject { put("key", "x".repeat(3000)) }
        assertEquals(listOf(1000, 1), CalendarSync.batches(List(1001) { buildJsonObject { put("key", "$it") } }).map { it.size })
        assertTrue(CalendarSync.batches(List(400) { item }).all { JsonArray(it).toString().toByteArray().size <= 512 * 1024 + 2 })
        assertEquals(listOf(0), CalendarSync.batches(emptyList()).map { it.size })
    }
}
