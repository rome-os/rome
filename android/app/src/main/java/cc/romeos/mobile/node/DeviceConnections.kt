package cc.romeos.mobile.node

import android.content.Context
import android.os.SystemClock
import androidx.annotation.MainThread
import cc.romeos.mobile.auth.SecretStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** A card asked to connect a capability: its sheet shows until the guardian connects it or declines. */
class DeviceConnectRequest(val capability: String) {
    internal val done = CompletableDeferred<Boolean>()
    fun finish(connected: Boolean) {
        done.complete(connected)
    }
}

/**
 * This phone's device connections, one per capability, as the open Rome is told of them
 * (`PUT /api/device-connections`), as ios/Rome/Node/DeviceConnections.swift. Each report is the
 * full list: a connection it leaves out is deleted on the Rome.
 */
@MainThread
class DeviceConnections(
    private val context: Context,
    private val scope: CoroutineScope,
    private val node: NodeHost,
    private val store: SecretStore,
    private val deviceName: String,
    /** This install's id, the same across sign-ins while the device's is not. */
    private val installId: String,
    /** The rome-node device id; null while signed out. */
    private val deviceId: () -> String?,
    /** Sends a report to the open Rome; false when it did not land. */
    private val send: suspend (JsonObject) -> Boolean,
    /** The guardian just connected a capability. */
    private val onConnected: (NodeCapability) -> Unit,
    private val now: () -> Long = SystemClock::elapsedRealtime,
) {
    private val _request = MutableStateFlow<DeviceConnectRequest?>(null)

    /** A card waiting on its sheet. */
    val request: StateFlow<DeviceConnectRequest?> = _request.asStateFlow()

    private var reporting: Job? = null

    /** The newest report did not reach the Rome. */
    private var unsent = false

    /** The newest report that landed, and when. */
    private var landed: Pair<JsonObject, Long>? = null

    private val _connected = MutableStateFlow(emptySet<String>())

    /**
     * The connections the guardian set up, by id. One without an Android permission is connected while
     * its Live access is on; one with a permission stays so with its switches off, until Android takes
     * the permission back.
     */
    val connected: StateFlow<Set<String>> = _connected.asStateFlow()

    init {
        refresh()
        node.onLiveChanged = { report() }
    }

    private fun asked(capability: NodeCapability) = store.get(key(capability.id)) != null

    private fun refresh() {
        _connected.value = node.capabilities.filter {
            if (it.permissions.isEmpty()) node.live.value[it.id] == true else asked(it) && it.granted
        }.map { it.id }.toSet()
    }

    /**
     * Connected, with Live access on, and reported, which it waits for: a card checks the Rome right
     * after. The caller asked for the Android permissions before.
     */
    suspend fun connect(id: String) {
        val capability = node.capability(id) ?: return
        if (capability.permissions.isNotEmpty()) store.set(key(id), "1")
        if (node.live.value[id] != true) node.setLive(id, true)
        refresh()
        onConnected(capability)
        report().join()
    }

    /** Shows the sheet for a capability this app has, and waits until it is connected (true) or declined. */
    suspend fun ask(capability: String): Boolean {
        _request.value?.finish(false)
        val request = DeviceConnectRequest(capability)
        _request.value = request
        try {
            return request.done.await()
        } finally {
            _request.compareAndSet(request, null)
        }
    }

    /**
     * Reports every connection, after the reports before it, so the Rome ends on the newest. The same
     * report again within [RESEND_AFTER_MILLIS] is not sent; `force` sends it anyway, as for a Rome
     * just opened. Past it an unchanged one goes too: the Rome stops choosing a device it has not
     * heard from for 7 days.
     */
    fun report(force: Boolean = false): Job {
        // A permission may have changed in Android's Settings meanwhile.
        refresh()
        val previous = reporting
        return scope.launch {
            previous?.join()
            val device = deviceId() ?: return@launch
            val report = body(device, node.capabilities)
            if (!force && landed?.let { (sent, at) -> sent == report && now() - at < RESEND_AFTER_MILLIS } == true) return@launch
            val sent = send(report)
            unsent = !sent
            landed = if (sent) report to now() else null
        }.also { reporting = it }
    }

    /** Sends the report again when the newest did not land. */
    fun reportIfUnsent() {
        if (unsent) report()
    }

    /**
     * The account ends: the Rome keeps no connection of a device id that is over. `send` is bound to
     * the Rome being left. Gives up after [GOODBYE_MILLIS]: the Rome drops a device it no longer
     * hears from anyway.
     */
    suspend fun reportNone(device: String, send: suspend (JsonObject) -> Boolean) {
        val last = reporting
        reporting = null
        unsent = false
        landed = null
        withTimeoutOrNull(GOODBYE_MILLIS) {
            // One already on its way lands first, never after this one.
            last?.cancelAndJoin()
            send(body(device, emptyList()))
        }
    }

    fun forgetAccount() {
        for (capability in node.capabilities) store.set(key(capability.id), null)
        refresh()
        _request.value?.finish(false)
    }

    private fun body(device: String, capabilities: List<NodeCapability>) = buildJsonObject {
        put("version", 1)
        putJsonObject("device") {
            put("id", device)
            put("name", deviceName)
            put("platform", NodeHost.PLATFORM)
            put("originId", installId)
        }
        put("connections", JsonArray(capabilities.map { it.report(context, live = node.live.value[it.id] == true, asked = asked(it)) }))
    }

    companion object {
        const val RESEND_AFTER_MILLIS = 60 * 60 * 1000L
        private const val GOODBYE_MILLIS = 3_000L

        private fun key(id: String) = "connections.connected.$id"

        /** The capability a connect card's link names, `/connections/device/<capability>` on the open Rome; null for any other link. */
        fun linked(link: String, origin: HttpUrl): String? {
            val url = link.toHttpUrlOrNull()?.takeIf { it.host == origin.host } ?: return null
            val path = url.pathSegments.filter { it.isNotEmpty() }
            return path.takeIf { it.size == 3 && it[0] == "connections" && it[1] == "device" }?.get(2)
        }
    }
}
