package cc.romeos.mobile.personaldata

import android.content.SharedPreferences
import android.util.Log
import androidx.annotation.MainThread
import androidx.core.content.edit
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.node.CalendarCapability
import cc.romeos.mobile.node.CalendarFailure
import cc.romeos.mobile.node.PhoneCalendar
import cc.romeos.mobile.node.WireTime
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import kotlin.math.min
import kotlin.random.Random
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Calendar's Sync with Rome, as ios/Rome/PersonalData/CalendarSync.swift: the events around now go
 * to the open Rome's personal data, so its Agent has them while the app is closed. Each Rome has its
 * own switch and history, and only the one open now syncs: when the app comes to the front, after a
 * live change, and on Sync now.
 */
@MainThread
class CalendarSync(
    private val scope: CoroutineScope,
    private val calendar: PhoneCalendar,
    /** Every Rome's switch, and what it last took. */
    private val prefs: SharedPreferences,
    /** The histories, a file for each Rome. */
    private val folder: File,
    /** This phone among the Rome's origins: `{id, name, platform, appVersion}`. */
    private val origin: JsonObject,
    /** Nothing goes while this is false: the account did not agree to what the Rome does with its data yet. */
    private val allowed: () -> Boolean,
    private val zone: () -> ZoneId = ZoneId::systemDefault,
    private val now: () -> Instant = Instant::now,
    private val pause: suspend (Long) -> Unit = ::delay,
) {
    data class State(
        val enabled: Boolean = false,
        val syncing: Boolean = false,
        /** Uploaded data is being deleted: sync stays off until that is done. */
        val deleting: Boolean = false,
        /** Newest first. */
        val history: List<SyncLogEntry> = emptyList(),
    ) {
        val status: Status
            get() {
                val syncs = history.filter { it.outcome != SyncOutcome.Deleted }
                return when {
                    !enabled -> Status.Off
                    syncing -> Status.Syncing
                    syncs.firstOrNull()?.outcome == SyncOutcome.Error -> Status.Failed
                    else -> syncs.firstOrNull()?.let { Status.Synced(it.time) } ?: Status.Waiting
                }
            }
    }

    sealed interface Status {
        data object Off : Status

        /** On, with nothing sent yet. */
        data object Waiting : Status
        data object Syncing : Status
        data class Synced(val at: Instant) : Status
        data object Failed : Status
    }

    /** The Rome open now. */
    private class Open(val id: String, val rome: PersonalData, val log: SyncLog)

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var open: Open? = null
    private var running: Job? = null

    /** The newest trigger that came while a sync ran: one more sync serves them all. */
    private var waiting: SyncTrigger? = null
    private var lastRun: Instant? = null
    private var failures = 0
    private var retryAt: Instant? = null
    private var retry: Job? = null

    // The open Rome

    /** A Rome opened, or the same one again with a new session. */
    fun open(id: String, rome: PersonalData) {
        val same = open?.id == id
        val last = halt()
        val log = open?.log?.takeIf { same } ?: SyncLog(File(folder, "${UUID.nameUUIDFromBytes(id.toByteArray())}.jsonl"), now)
        val opened = Open(id, rome, log)
        open = opened
        if (!same) {
            lastRun = null
            _state.value = State(enabled = prefs.getBoolean(enabledKey(id), false))
        }
        waiting = SyncTrigger.Foreground
        running = after(last) {
            if (!same) {
                val history = withContext(Dispatchers.IO) { log.recent() }
                _state.update { it.copy(history = history) }
            }
            runAll(opened)
        }
    }

    /** Sign-out: every Rome's switch and history goes. */
    fun forgetAccount() {
        val last = halt()
        open = null
        _state.value = State()
        scope.launch {
            last?.join()
            withContext(Dispatchers.IO) {
                prefs.edit { clear() }
                folder.deleteRecursively()
            }
        }
    }

    // Triggers

    /** The app is in front: a catch-up, at most every 15 minutes. */
    fun foreground() = sync(SyncTrigger.Foreground)

    fun syncNow() = sync(SyncTrigger.Manual)

    /** Turning on one that is on syncs again: connecting the calendar after Android took it away. */
    fun setEnabled(on: Boolean) {
        val open = open ?: return
        if (_state.value.deleting) return
        prefs.edit { putBoolean(enabledKey(open.id), on) }
        _state.update { it.copy(enabled = on) }
        val last = if (on) null else halt()
        if (on) syncNow()
        val sent = running
        scope.launch {
            // The Rome learns of this phone from the first sync, and hears it paused after the last one.
            (last ?: sent)?.join()
            if (_state.value.enabled == on && this@CalendarSync.open?.id == open.id) tell(open, if (on) "active" else "paused")
        }
    }

    private suspend fun tell(open: Open, state: String) {
        try {
            open.rome.setState(SOURCE, originId, state)
        } catch (e: IOException) {
            Log.w(TAG, "$state not told: ${e.message}")
        }
    }

    /** Deletes everything this phone sent to the open Rome, and turns its sync off. False when the Rome could not be asked: then nothing changed. */
    suspend fun deleteUploaded(): Boolean {
        val open = open ?: return false
        val was = _state.value.enabled
        val last = halt()
        prefs.edit { putBoolean(enabledKey(open.id), false) }
        _state.update { it.copy(enabled = false, deleting = true) }
        // No batch may land after the delete.
        last?.join()
        val done = try {
            open.rome.deleteOrigin(SOURCE, originId)
            true
        } catch (e: IOException) {
            Log.w(TAG, "not deleted: ${e.message}")
            false
        }
        prefs.edit { if (done) remove(digestKey(open.id)).remove(sentKey(open.id)) else putBoolean(enabledKey(open.id), was) }
        if (this.open?.id == open.id) _state.update { it.copy(enabled = was && !done, deleting = false) }
        if (done) record(open, SyncLogEntry(now().toEpochMilli(), SyncTrigger.Manual, SyncOutcome.Deleted))
        return done
    }

    // Running

    /** Stops what runs and what waits, and returns the run that is ending: a request under way still finishes. */
    private fun halt(): Job? {
        // What did not get through is due again at once.
        if (running?.isActive == true || retryAt != null) lastRun = null
        retry?.cancel()
        retry = null
        retryAt = null
        failures = 0
        waiting = null
        _state.update { it.copy(syncing = false) }
        return running?.also { it.cancel() }
    }

    /** One sync at a time: a trigger that comes while one runs asks for one more after it. */
    private fun sync(trigger: SyncTrigger) {
        val open = open ?: return
        if (!isDue(trigger)) return
        waiting = maxOf(trigger, waiting ?: trigger)
        if (running?.isActive == true) return
        running = after(running) { runAll(open) }
    }

    /** Runs `work` once the run before it is over, a cancelled one's last request too. */
    private fun after(last: Job?, work: suspend () -> Unit): Job = scope.launch {
        withContext(NonCancellable) { last?.join() }
        ensureActive()
        work()
    }

    private suspend fun runAll(open: Open) {
        while (true) {
            val next = waiting ?: return
            waiting = null
            if (isDue(next)) run(open, next)
        }
    }

    private fun isDue(trigger: SyncTrigger): Boolean {
        if (!_state.value.enabled || !allowed()) return false
        if (trigger == SyncTrigger.Manual) return true
        if (retryAt?.let { now() < it } == true) return false
        return trigger != SyncTrigger.Foreground || lastRun?.let { Duration.between(it, now()) < THROTTLE } != true
    }

    private suspend fun run(open: Open, trigger: SyncTrigger) {
        val started = now()
        _state.update { it.copy(syncing = true) }
        val entry = SyncLogEntry(started.toEpochMilli(), trigger, SyncOutcome.Ok)
        val done = try {
            entry.copy(items = send(open, trigger, started)).also {
                failures = 0
                retryAt = null
                retry?.cancel()
            }
        } catch (e: PartlyRefused) {
            entry.copy(outcome = SyncOutcome.Partial, items = e.items)
        } catch (e: CalendarFailure) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = if (e is CalendarFailure.Denied) "calendar_denied" else "calendar_failed")
        } catch (e: IOException) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = failed(e))
        } catch (_: SerializationException) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = "server")
        }
        lastRun = started
        _state.update { it.copy(syncing = false) }
        record(open, done)
    }

    /** Words a failure for the history, and tries again later when that may help. */
    private fun failed(e: IOException): String {
        val status = (e as? ApiException)?.status
        val code = when {
            status == null -> "network"
            status == 401 -> "signed_out"
            status == 429 -> "rate_limited"
            status == 408 || status >= 500 -> "server"
            // The same snapshot would be refused again: the next sync tries.
            else -> return "http_$status"
        }
        if (status != 401) {
            val wait = (min(MAX_RETRY_SECONDS, 30L shl min(failures++, 10)) * 1000 * (0.75 + Random.nextDouble() * 0.5)).toLong()
            retryAt = now().plusMillis(wait)
            retry?.cancel()
            retry = scope.launch {
                pause(wait)
                retryAt = null
                sync(SyncTrigger.Retry)
            }
        }
        return code
    }

    private suspend fun record(open: Open, entry: SyncLogEntry) {
        if (this.open?.id == open.id) _state.update { it.copy(history = listOf(entry) + it.history) }
        withContext(NonCancellable + Dispatchers.IO) { open.log.append(entry) }
    }

    // Sending

    /** The Rome refused an event: it keeps its last snapshot, and gets the next one whole. */
    private class PartlyRefused(val items: Int) : Exception()

    /** Sends the events, or only a mark when the Rome already holds exactly these. Returns how many went. */
    private suspend fun send(open: Open, trigger: SyncTrigger, at: Instant): Int {
        val snapshot = withContext(Dispatchers.IO) { CalendarSnapshot.read(at, zone(), calendar::events) }
        val sent = prefs.getLong(sentKey(open.id), 0)
        if (prefs.getString(digestKey(open.id), null) == snapshot.digest && at.toEpochMilli() - sent in 0..RESEND.toMillis()) {
            open.rome.ingest(envelope(trigger, 0, last = true, at, emptyList()))
            return 0
        }
        // Forgotten first: should the answer be lost, the Rome may hold this one and not the last.
        prefs.edit { remove(digestKey(open.id)).remove(sentKey(open.id)) }
        val id = UUID.randomUUID().toString()
        val batches = batches(snapshot.items)
        var refused = false
        var committed = false
        batches.forEachIndexed { index, batch ->
            val last = index == batches.lastIndex
            val reply = open.rome.ingest(
                envelope(trigger, index, last, at, batch, marked = !refused) {
                    putJsonObject("snapshot") {
                        put("id", id)
                        put("readAt", WireTime.precise(at))
                        // On the last batch only, which commits them; none once an event was refused.
                        if (last) {
                            putJsonArray("windows") {
                                if (!refused) {
                                    addJsonObject {
                                        put("type", CalendarSnapshot.TYPE)
                                        put("start", WireTime.utc(snapshot.from))
                                        put("end", WireTime.utc(snapshot.to))
                                    }
                                }
                            }
                        }
                    }
                },
            )
            refused = refused || reply.rejected.isNotEmpty()
            committed = CalendarSnapshot.TYPE in reply.committed
        }
        if (refused) throw PartlyRefused(snapshot.items.size)
        if (committed) {
            prefs.edit {
                putString(digestKey(open.id), snapshot.digest)
                putLong(sentKey(open.id), at.toEpochMilli())
            }
        }
        return snapshot.items.size
    }

    private fun envelope(
        trigger: SyncTrigger,
        index: Int,
        last: Boolean,
        at: Instant,
        items: List<JsonObject>,
        marked: Boolean = true,
        snapshot: JsonObjectBuilder.() -> Unit = {},
    ) = buildJsonObject {
        put("version", 1)
        put("source", SOURCE)
        put("origin", origin)
        putJsonObject("batch") {
            put("id", UUID.randomUUID().toString())
            put("trigger", trigger.wire)
            put("index", index)
            put("last", last)
        }
        // Synced through now, once the last batch lands.
        putJsonArray("types") {
            if (last && marked) {
                addJsonObject {
                    put("type", CalendarSnapshot.TYPE)
                    put("syncedThrough", WireTime.utc(at))
                }
            }
        }
        snapshot()
        put("upserts", JsonArray(items))
        put("deletes", buildJsonArray {})
    }

    private val originId = (origin.getValue("id") as JsonPrimitive).content

    companion object {
        const val SOURCE = CalendarCapability.ID
        private const val TAG = "CalendarSync"
        private val THROTTLE: Duration = Duration.ofMinutes(15)

        /** An unchanged calendar still goes whole this often. */
        private val RESEND: Duration = Duration.ofDays(1)
        private const val MAX_RETRY_SECONDS = 6 * 3600L

        // What the Rome takes in one request.
        private const val MAX_ITEMS = 1000
        private const val MAX_BYTES = 512 * 1024

        /** One empty batch for an empty calendar: it still says that the window holds nothing. */
        fun batches(items: List<JsonObject>): List<List<JsonObject>> {
            val batches = mutableListOf(mutableListOf<JsonObject>())
            var bytes = 0
            for (item in items) {
                val size = "$item".toByteArray().size + 1
                if (batches.last().size >= MAX_ITEMS || bytes + size > MAX_BYTES && batches.last().isNotEmpty()) {
                    batches += mutableListOf<JsonObject>()
                    bytes = 0
                }
                batches.last() += item
                bytes += size
            }
            return batches
        }

        private fun enabledKey(id: String) = "$id.enabled"
        private fun digestKey(id: String) = "$id.digest"
        private fun sentKey(id: String) = "$id.sentAt"
    }
}
