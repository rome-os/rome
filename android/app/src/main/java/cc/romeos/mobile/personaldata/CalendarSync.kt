package cc.romeos.mobile.personaldata

import android.content.SharedPreferences
import android.util.Log
import androidx.annotation.MainThread
import androidx.core.content.edit
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.node.CalendarCapability
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import kotlin.math.min
import kotlin.random.Random
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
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
 * own switch and history, and only the one [serve] runs for syncs: when it starts and the app
 * comes to the front, when the phone's calendar changes, and on Sync now.
 *
 * The switch is the user's: the first connect turns it on, Delete uploaded data turns it off, and
 * nothing else moves it.
 *
 * What is asked of the Rome goes one after the other, so no batch lands after a delete.
 */
@MainThread
class CalendarSync(
    private val read: (from: Instant, to: Instant, zone: ZoneId) -> List<PhoneEvent>,
    /** Every Rome's switch, and what it last took. */
    private val prefs: SharedPreferences,
    /** The histories, a file for each Rome. */
    private val folder: File,
    /** This phone among the Rome's origins: `{id, name, platform, appVersion}`. */
    private val origin: JsonObject,
    private val zone: () -> ZoneId = ZoneId::systemDefault,
    private val now: () -> Instant = Instant::now,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) {
    data class State(
        val enabled: Boolean = false,
        val syncing: Boolean = false,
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

    /** The Rome open now, and what it is still to be asked. */
    private class Open(val id: String, val rome: PersonalData, val log: SyncLog, val scope: CoroutineScope) {
        val work = Channel<suspend () -> Unit>(Channel.UNLIMITED)

        /** The newest reason for the sync that waits: one serves all that came meanwhile. */
        var waiting: SyncTrigger? = null
        var failures = 0
        var retry: Job? = null
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var open: Open? = null

    /** Syncs with a Rome, until cancelled: a request under way still finishes, and nothing goes after it. */
    suspend fun serve(id: String, rome: PersonalData) = coroutineScope {
        val log = SyncLog(File(folder, "${UUID.nameUUIDFromBytes(id.toByteArray())}.jsonl"), now)
        val history = withContext(io) { log.recent() }
        val opened = Open(id, rome, log, this)
        open = opened
        _state.value = State(enabled = prefs.getBoolean(enabledKey(id), false), history = history)
        try {
            foreground()
            while (true) opened.work.receive().invoke()
        } finally {
            open = null
            _state.update { it.copy(syncing = false) }
        }
    }

    /** The account is over, and nothing is served: its switches and histories leave the phone. */
    suspend fun forgetAccount() {
        _state.value = State()
        withContext(io) {
            prefs.edit { clear() }
            folder.deleteRecursively()
        }
    }

    /** The app is in front: syncs, unless it just did. */
    fun foreground() {
        val open = open ?: return
        val last = _state.value.history.firstOrNull { it.outcome != SyncOutcome.Deleted }
        val recent = last != null && last.outcome != SyncOutcome.Error && Duration.between(last.time, now()) < THROTTLE
        if (!recent && !_state.value.syncing) sync(open, SyncTrigger.Foreground)
    }

    /** Syncs a few seconds after the last of the calendar's `changes`, in the background too, until cancelled. */
    suspend fun follow(changes: Flow<Unit>) = changes.collectLatest {
        delay(SETTLE_MILLIS)
        open?.let { sync(it, SyncTrigger.Observer) }
    }

    fun syncNow() {
        open?.let { sync(it, SyncTrigger.Manual) }
    }

    /** The calendar was connected. The first time turns the switch on; after that it stays as the user left it. */
    fun connected() {
        val open = open ?: return
        if (enabledKey(open.id) in prefs) syncNow() else setEnabled(true)
    }

    fun setEnabled(on: Boolean) {
        val open = open ?: return
        prefs.edit { putBoolean(enabledKey(open.id), on) }
        _state.update { it.copy(enabled = on) }
        if (on) syncNow()
        // The Rome learns of this phone from the first sync, and hears it paused after the last one.
        open.work.trySend { if (_state.value.enabled == on) tell(open, if (on) "active" else "paused") }
    }

    private suspend fun tell(open: Open, state: String) {
        try {
            open.rome.setState(SOURCE, originId, state)
        } catch (e: IOException) {
            Log.w(TAG, "$state not told: ${e.message}")
        }
    }

    /**
     * Turns the sync off, then deletes everything this phone sent to the open Rome. False when the
     * Rome did not say that it did: the user may ask again. It goes on when the page that asked is gone.
     */
    suspend fun deleteUploaded(): Boolean {
        val open = open ?: return false
        setEnabled(false)
        // Over with the session too, should that end first.
        val done = CompletableDeferred<Boolean>(open.scope.coroutineContext.job)
        open.work.trySend { done.complete(delete(open)) }
        done.join()
        return !done.isCancelled && done.await()
    }

    private suspend fun delete(open: Open): Boolean {
        // The Rome may do it and its answer be lost: a sync turned on later sends everything.
        forgetSent(open)
        try {
            open.rome.deleteOrigin(SOURCE, originId)
        } catch (e: IOException) {
            Log.w(TAG, "not deleted: ${e.message}")
            return false
        }
        record(open, SyncLogEntry(now().toEpochMilli(), SyncTrigger.Manual, SyncOutcome.Deleted))
        return true
    }

    private fun forgetSent(open: Open) = prefs.edit { remove(digestKey(open.id)).remove(sentKey(open.id)) }

    // Running

    private fun sync(open: Open, trigger: SyncTrigger) {
        val waits = open.waiting != null
        open.waiting = maxOf(trigger, open.waiting ?: trigger)
        if (!waits) open.work.trySend { run(open) }
    }

    private suspend fun run(open: Open) {
        val trigger = open.waiting ?: return
        open.waiting = null
        if (!_state.value.enabled) return
        open.retry?.cancel()
        val started = now()
        _state.update { it.copy(syncing = true) }
        val entry = SyncLogEntry(started.toEpochMilli(), trigger, SyncOutcome.Ok)
        val done = try {
            entry.copy(items = send(open, trigger, started)).also { open.failures = 0 }
        } catch (e: PartlyRefused) {
            entry.copy(outcome = SyncOutcome.Partial, items = e.items)
        } catch (e: CalendarUnread) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = if (e.cause is SecurityException) "calendar_denied" else "calendar_failed")
        } catch (e: IOException) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = failed(open, e))
        } catch (_: SerializationException) {
            entry.copy(outcome = SyncOutcome.Error, errorCode = "server")
        }
        _state.update { it.copy(syncing = false) }
        record(open, done)
    }

    /** Words a failure for the history, and tries again later when that may help. */
    private fun failed(open: Open, e: IOException): String {
        val status = (e as? ApiException)?.status
        val code = when {
            // A 401 is a session that could not be renewed: a sign-out ends all of this.
            status == null || status == 401 -> "network"
            status == 429 -> "rate_limited"
            status == 408 || status >= 500 -> "server"
            // The same snapshot would be refused again: the next sync tries.
            else -> return "http_$status"
        }
        val wait = (min(MAX_RETRY_SECONDS, 30L shl min(open.failures++, 10)) * 1000 * (0.75 + Random.nextDouble() * 0.5)).toLong()
        open.retry = open.scope.launch {
            delay(wait)
            sync(open, SyncTrigger.Retry)
        }
        return code
    }

    private suspend fun record(open: Open, entry: SyncLogEntry) {
        _state.update { it.copy(history = listOf(entry) + it.history) }
        withContext(io) { open.log.append(entry) }
    }

    // Sending

    /** The Rome refused an event: it keeps its last snapshot, and gets the next one whole. */
    private class PartlyRefused(val items: Int) : Exception()

    private class CalendarUnread(cause: Exception) : Exception(cause)

    /** Sends the events, or only a mark when the Rome already holds exactly these. Returns how many went. */
    private suspend fun send(open: Open, trigger: SyncTrigger, at: Instant): Int {
        val zone = zone()
        val snapshot = withContext(io) {
            try {
                CalendarSnapshot.read(at, zone) { from, to -> read(from, to, zone) }
            } catch (e: Exception) {
                throw CalendarUnread(e)
            }
        }
        val sent = prefs.getLong(sentKey(open.id), 0)
        if (prefs.getString(digestKey(open.id), null) == snapshot.digest && at.toEpochMilli() - sent in 0..RESEND.toMillis()) {
            open.rome.ingest(envelope(trigger, 0, last = true, at, emptyList()))
            return 0
        }
        // Forgotten first: should the answer be lost, the Rome may hold this one and not the last.
        forgetSent(open)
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

        /** One change is often several writes. */
        private const val SETTLE_MILLIS = 5_000L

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
