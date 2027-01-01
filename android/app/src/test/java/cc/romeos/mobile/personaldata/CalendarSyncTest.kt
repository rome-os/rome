package cc.romeos.mobile.personaldata

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.net.ApiException
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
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

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CalendarSyncTest {
    @get:Rule val folder = TemporaryFolder()
    private var now = Instant.parse("2026-11-18T03:00:00Z")
    private var events = listOf(event(1), event(2))
    private var failure: Exception? = null

    private fun event(id: Long) = PhoneEvent(id, title = "$id", start = Instant.parse("2026-11-18T05:00:00Z"), end = Instant.parse("2026-11-18T06:00:00Z"))

    private class FakeRome : PersonalData {
        val batches = ArrayList<JsonObject>()
        val calls = ArrayList<String>()
        var failure: IOException? = null
        var refuses = false
        var gate: CompletableDeferred<Unit>? = null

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
            gate?.await()
            failure?.let { throw it }
            calls += "$source/$origin delete"
        }
    }

    private val rome = FakeRome()

    private fun TestScope.sync() = CalendarSync(
        read = { _, _, _ -> failure?.let { throw it } ?: events },
        prefs = ApplicationProvider.getApplicationContext<Context>().getSharedPreferences("calendar_sync", Context.MODE_PRIVATE),
        folder = File(folder.root, "sync"),
        origin = buildJsonObject { put("id", "install-1") },
        zone = { ZoneOffset.UTC },
        now = { now },
        io = StandardTestDispatcher(testScheduler),
    )

    private fun TestScope.serve(sync: CalendarSync, id: String = "rome-1", rome: PersonalData = this@CalendarSyncTest.rome): Job =
        backgroundScope.launch { sync.serve(id, rome) }.also { runCurrent() }

    /** On for one Rome, where it has run once. */
    private fun TestScope.turnOn(sync: CalendarSync): Job = serve(sync).also {
        sync.setEnabled(true)
        runCurrent()
    }

    private val CalendarSync.history get() = state.value.history

    @Test fun sendsNothingUntilItIsTurnedOn() = runTest {
        val sync = sync()
        serve(sync)
        sync.syncNow()
        runCurrent()
        assertEquals(CalendarSync.Status.Off, sync.state.value.status)
        assertTrue(rome.batches.isEmpty())
    }

    @Test fun sendsTheWholeWindowAndThenSaysItIsActive() = runTest {
        val sync = sync()
        turnOn(sync)
        val batch = rome.batches.single()
        assertEquals("apple_calendar", batch.getValue("source").jsonPrimitive.content)
        assertEquals(2, batch.getValue("upserts").jsonArray.size)
        assertEquals("events", batch.getValue("types").jsonArray.single().jsonObject.getValue("type").jsonPrimitive.content)
        val window = batch.getValue("snapshot").jsonObject.getValue("windows").jsonArray.single().jsonObject
        assertEquals("2026-11-11T00:00:00Z", window.getValue("start").jsonPrimitive.content)
        assertEquals("2026-12-04T00:00:00Z", window.getValue("end").jsonPrimitive.content)
        assertEquals(CalendarSync.Status.Synced(now), sync.state.value.status)
        assertEquals(2, sync.history.single().items)
        assertEquals(listOf("apple_calendar/install-1 active"), rome.calls)
    }

    @Test fun anUnchangedCalendarSendsOnlyItsMark() = runTest {
        val sync = sync()
        turnOn(sync)
        sync.syncNow()
        runCurrent()
        assertNull(rome.batches.last()["snapshot"])
        assertEquals(0, rome.batches.last().getValue("upserts").jsonArray.size)
        assertEquals(1, rome.batches.last().getValue("types").jsonArray.size)
        events = listOf(event(1))
        sync.syncNow()
        runCurrent()
        assertEquals(1, rome.batches.last().getValue("upserts").jsonArray.size)
        assertTrue(rome.batches.last()["snapshot"] != null)
    }

    @Test fun eachStartSyncsUnlessOneWentInTheLastFifteenMinutes() = runTest {
        val sync = sync()
        turnOn(sync).cancel()
        runCurrent()
        now += Duration.ofMinutes(10)
        serve(sync).cancel()
        runCurrent()
        assertEquals(1, rome.batches.size)
        now += Duration.ofMinutes(10)
        serve(sync)
        assertEquals(2, rome.batches.size)
        assertEquals(SyncTrigger.Foreground, sync.history.first().trigger)
    }

    @Test fun soDoesComingToTheFrontInOneSession() = runTest {
        val sync = sync()
        turnOn(sync)
        now += Duration.ofMinutes(10)
        sync.foreground()
        runCurrent()
        assertEquals(1, rome.batches.size)
        now += Duration.ofMinutes(10)
        rome.gate = CompletableDeferred()
        sync.foreground()
        runCurrent()
        // Not once more for one that is under way.
        sync.foreground()
        rome.gate?.complete(Unit)
        runCurrent()
        assertEquals(2, rome.batches.size)
    }

    @Test fun oneSyncFollowsABurstOfChangesOnceItSettles() = runTest {
        val sync = sync()
        turnOn(sync)
        val changes = MutableSharedFlow<Unit>(extraBufferCapacity = 8)
        backgroundScope.launch { sync.follow(changes) }
        runCurrent()
        events = listOf(event(1))
        repeat(3) {
            changes.tryEmit(Unit)
            advanceTimeBy(4_000)
        }
        assertEquals(1, rome.batches.size)
        advanceTimeBy(2_000)
        assertEquals(2, rome.batches.size)
        assertEquals("observer", rome.batches.last().getValue("batch").jsonObject.getValue("trigger").jsonPrimitive.content)
        assertEquals(SyncTrigger.Observer, sync.history.first().trigger)
        sync.setEnabled(false)
        changes.tryEmit(Unit)
        advanceTimeBy(6_000)
        assertEquals(2, rome.batches.size)
    }

    @Test fun syncsAskedForMeanwhileShareOneMore() = runTest {
        val sync = sync()
        turnOn(sync)
        val gate = CompletableDeferred<Unit>()
        rome.gate = gate
        repeat(4) {
            sync.syncNow()
            runCurrent()
        }
        assertEquals(CalendarSync.Status.Syncing, sync.state.value.status)
        gate.complete(Unit)
        runCurrent()
        assertEquals(3, rome.batches.size)
        assertEquals(3, sync.history.size)
    }

    @Test fun aLostRomeIsTriedAgainAndSoIsASessionThatWasNotRenewed() = runTest {
        val sync = sync()
        turnOn(sync)
        rome.failure = IOException("offline")
        sync.syncNow()
        runCurrent()
        assertEquals("network", sync.history.first().errorCode)
        assertEquals(CalendarSync.Status.Failed, sync.state.value.status)
        advanceTimeBy(22_000)
        assertEquals(2, sync.history.size)
        rome.failure = ApiException(401, "")
        advanceTimeBy(20_000)
        assertEquals(SyncTrigger.Retry, sync.history.first().trigger)
        assertEquals("network", sync.history.first().errorCode)
        rome.failure = null
        advanceTimeBy(80_000)
        assertEquals(CalendarSync.Status.Synced(now), sync.state.value.status)
        assertEquals(4, sync.history.size)
    }

    @Test fun nothingIsTriedOnceTheSessionIsOver() = runTest {
        val sync = sync()
        val session = turnOn(sync)
        rome.failure = IOException("offline")
        sync.syncNow()
        runCurrent()
        session.cancel()
        advanceTimeBy(86_400_000)
        sync.syncNow()
        runCurrent()
        assertEquals(2, rome.batches.size)
    }

    @Test fun aSyncCutOffGoesAgainAtTheNextStart() = runTest {
        val sync = sync()
        val session = turnOn(sync)
        events = listOf(event(1))
        rome.gate = CompletableDeferred()
        now += Duration.ofMinutes(20)
        sync.syncNow()
        runCurrent()
        session.cancel()
        runCurrent()
        assertFalse(sync.state.value.syncing)
        rome.gate = null
        serve(sync)
        assertEquals(1, rome.batches.last().getValue("upserts").jsonArray.size)
        assertEquals(2, sync.history.size)
    }

    @Test fun aRefusedEventLeavesTheNextSyncWhole() = runTest {
        rome.refuses = true
        val sync = sync()
        turnOn(sync)
        assertEquals(SyncOutcome.Partial, sync.history.single().outcome)
        rome.refuses = false
        sync.syncNow()
        runCurrent()
        assertEquals(2, rome.batches.last().getValue("upserts").jsonArray.size)
    }

    @Test fun aCalendarThatCannotBeReadSendsNothingAndConnectingItAgainSyncs() = runTest {
        failure = SecurityException()
        val sync = sync()
        turnOn(sync)
        assertEquals("calendar_denied", sync.history.single().errorCode)
        assertTrue(rome.batches.isEmpty())
        failure = null
        sync.connected()
        runCurrent()
        assertEquals(CalendarSync.Status.Synced(now), sync.state.value.status)
    }

    @Test fun turnedOffItStopsAndTellsTheRome() = runTest {
        val sync = sync()
        turnOn(sync)
        sync.setEnabled(false)
        sync.syncNow()
        runCurrent()
        assertEquals(1, rome.batches.size)
        assertEquals("apple_calendar/install-1 paused", rome.calls.last())
        assertEquals(CalendarSync.Status.Off, sync.state.value.status)
    }

    @Test fun onlyTheFirstConnectTurnsItOn() = runTest {
        val sync = sync()
        val session = serve(sync)
        sync.connected()
        runCurrent()
        assertTrue(sync.state.value.enabled)
        assertEquals(1, rome.batches.size)
        sync.setEnabled(false)
        sync.connected()
        session.cancel()
        serve(sync)
        sync.connected()
        runCurrent()
        assertFalse(sync.state.value.enabled)
        assertEquals(1, rome.batches.size)
    }

    @Test fun deletingTurnsItOffWhetherTheRomeDidItOrNot() = runTest {
        val sync = sync()
        turnOn(sync)
        rome.failure = IOException("offline")
        assertFalse(sync.deleteUploaded())
        assertFalse(sync.state.value.enabled)
        rome.failure = null
        assertTrue(sync.deleteUploaded())
        assertEquals("apple_calendar/install-1 delete", rome.calls.last())
        assertEquals(SyncOutcome.Deleted, sync.history.first().outcome)
        // The Rome holds nothing now: the next one goes whole.
        sync.setEnabled(true)
        runCurrent()
        assertEquals(2, rome.batches.last().getValue("upserts").jsonArray.size)
    }

    @Test fun deletingWaitsForTheSyncUnderWayAndGoesOnWithoutThePage() = runTest {
        val sync = sync()
        turnOn(sync)
        val gate = CompletableDeferred<Unit>()
        rome.gate = gate
        sync.syncNow()
        runCurrent()
        val page = launch { sync.deleteUploaded() }
        runCurrent()
        assertFalse(sync.state.value.enabled)
        page.cancel()
        runCurrent()
        assertEquals("apple_calendar/install-1 active", rome.calls.last())
        gate.complete(Unit)
        runCurrent()
        assertEquals("apple_calendar/install-1 delete", rome.calls.last())
    }

    @Test fun aDeleteTheSessionEndedBeforeIsNotDoneAndLeavesItOff() = runTest {
        val sync = sync()
        val session = turnOn(sync)
        rome.gate = CompletableDeferred()
        sync.syncNow()
        runCurrent()
        var done: Boolean? = null
        launch { done = sync.deleteUploaded() }
        runCurrent()
        session.cancel()
        runCurrent()
        assertEquals(false, done)
        rome.gate = null
        serve(sync)
        assertFalse(sync.state.value.enabled)
        assertEquals(2, rome.batches.size)
    }

    @Test fun eachRomeHasItsOwnSwitchAndHistory() = runTest {
        val sync = sync()
        turnOn(sync).cancel()
        val other = FakeRome()
        val session = serve(sync, "rome-2", other)
        assertFalse(sync.state.value.enabled)
        assertTrue(sync.history.isEmpty())
        assertTrue(other.batches.isEmpty())
        session.cancel()
        serve(sync)
        assertTrue(sync.state.value.enabled)
        assertEquals(1, sync.history.size)
    }

    @Test fun signOutForgetsEveryRome() = runTest {
        val sync = sync()
        turnOn(sync).cancel()
        runCurrent()
        sync.forgetAccount()
        assertFalse(File(folder.root, "sync").exists())
        serve(sync)
        assertFalse(sync.state.value.enabled)
        assertTrue(sync.history.isEmpty())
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
