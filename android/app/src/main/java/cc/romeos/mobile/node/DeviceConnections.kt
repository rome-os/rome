package cc.romeos.mobile.node

import android.content.Context
import android.util.Log
import androidx.annotation.MainThread
import cc.romeos.mobile.auth.SecretStore
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.Http
import cc.romeos.mobile.net.InstanceApi
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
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
    private val node: NodeHost,
    private val store: SecretStore,
    private val deviceName: String,
    /** This install's id, the same across sign-ins while the device's is not. */
    private val installId: String,
    /** The guardian just connected a capability. */
    private val onConnected: (NodeCapability) -> Unit = {},
    private val pause: suspend (Long) -> Unit = ::delay,
) {
    private val _request = MutableStateFlow<DeviceConnectRequest?>(null)

    /** A card waiting on its sheet. */
    val request: StateFlow<DeviceConnectRequest?> = _request.asStateFlow()

    private val _connected = MutableStateFlow(emptySet<String>())

    /**
     * The connections the guardian set up, by id. One without an Android permission is connected while
     * its Live access is on; one with a permission stays so with its switches off, until Android takes
     * the permission back.
     */
    val connected: StateFlow<Set<String>> = _connected.asStateFlow()

    /** Every connection as it is now, and as the open Rome was last told; null before the first report to it lands. */
    private val listed = MutableStateFlow(emptyList<JsonObject>())
    private val told = MutableStateFlow<List<JsonObject>?>(null)

    init {
        refresh()
    }

    private fun asked(capability: NodeCapability) = store.get(key(capability.id)) != null

    /**
     * Reads the switches and Android's permissions again, each time the app is in front: Android says
     * nothing when one changes in its Settings. Live access goes off with the permission it needs.
     */
    fun refresh() {
        for (capability in node.capabilities) if (!capability.granted && node.live.value[capability.id] == true) node.setLive(capability.id, false)
        val live = node.live.value
        _connected.value = node.capabilities.filter {
            if (it.permissions.isEmpty()) live[it.id] == true else asked(it) && it.granted
        }.map { it.id }.toSet()
        listed.value = node.capabilities.map { it.report(context, live = live[it.id] == true, asked = asked(it)) }
    }

    /**
     * Connected, with Live access on, and the Rome told, which it waits for: a card checks the Rome
     * right after. Without an answer in ten seconds the card finds it not connected yet. The caller
     * asked for the Android permissions before.
     */
    suspend fun connect(id: String) {
        val capability = node.capability(id) ?: return
        if (capability.permissions.isNotEmpty()) store.set(key(id), "1")
        if (node.live.value[id] != true) node.setLive(id, true)
        refresh()
        onConnected(capability)
        withTimeoutOrNull(CONNECT_MILLIS) { told.first { it == listed.value } }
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
     * Keeps the open Rome told, until cancelled: now, and at each change, one report after the
     * other, so it ends on the newest. One that does not land goes again. `send` says whether it did.
     */
    suspend fun serve(device: String, send: suspend (JsonObject) -> Boolean): Nothing = coroutineScope {
        told.value = null
        refresh()
        launch { node.live.collect { refresh() } }
        listed.collectLatest { connections ->
            while (!send(body(device, connections))) pause(RETRY_MILLIS)
            told.value = connections
        }
    }

    /** The report for a device id that is over: it has no connection any more. */
    fun none(device: String): JsonObject = body(device, emptyList())

    fun forgetAccount() {
        for (capability in node.capabilities) store.set(key(capability.id), null)
        refresh()
        _request.value?.finish(false)
    }

    private fun body(device: String, connections: List<JsonObject>) = buildJsonObject {
        put("version", 1)
        putJsonObject("device") {
            put("id", device)
            put("name", deviceName)
            put("platform", NodeHost.PLATFORM)
            put("originId", installId)
        }
        put("connections", JsonArray(connections))
    }

    companion object {
        private const val CONNECT_MILLIS = 10_000L
        private const val RETRY_MILLIS = 30_000L

        private fun key(id: String) = "connections.connected.$id"

        /** The capability a connect card's link names, `/connections/device/<capability>` on the open Rome; null for any other link. */
        fun linked(link: String, origin: HttpUrl): String? {
            val url = link.toHttpUrlOrNull()?.takeIf { it.host == origin.host } ?: return null
            val path = url.pathSegments.filter { it.isNotEmpty() }
            return path.takeIf { it.size == 3 && it[0] == "connections" && it[1] == "device" }?.get(2)
        }
    }
}

/**
 * Sends a report, and says whether that is done: false when it may land later. One the Rome refuses
 * would be refused again, but a 401 is a session that could not be renewed, often for want of a network.
 */
suspend fun InstanceApi.lands(report: JsonObject): Boolean = try {
    reportDeviceConnections(report)
    true
} catch (e: IOException) {
    Log.w("DeviceConnections", "report failed: ${e.message}")
    e is ApiException && e.status != 401 && !Http.isServiceUnavailable(e.status)
}
