package cc.romeos.mobile.apps

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.AppUpgrade
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The app menu's state on one Rome (AppActionsStore on iOS): the upgrades on offer, the apps
 * pinned to the dashboard sidebar, and the write under way. Writes go to the routes the web's
 * app menu uses, and the apps list is read again after each, so every screen shows what the
 * server now says.
 */
class AppActionsStore(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    /** Reads the apps list again and keeps it where the screens read it; answers it, or null when the read failed. */
    private val reloadApps: suspend () -> List<InstalledApp>?,
    /** How long a read of the upgrades holds: each asks Rome Cloud once per app, so it is the web's five minutes. */
    private val upgradesSpan: Long = 300_000,
    private val noticeSpan: Long = 3_000,
    private val now: () -> Long = System::currentTimeMillis,
) {
    data class Acting(val appId: String, val action: AppAction)

    /** Why a write failed, with the app's name; the screen says it. */
    data class Failure(val action: AppAction, val name: String)

    private val _upgrades = MutableStateFlow<Map<String, AppUpgrade>>(emptyMap())
    /** The upgrade of each app that has one, by app id. */
    val upgrades: StateFlow<Map<String, AppUpgrade>> = _upgrades.asStateFlow()

    private val _pinned = MutableStateFlow<Set<String>>(emptySet())
    /** The ids of the apps pinned to the dashboard sidebar, as last read or written. */
    val pinned: StateFlow<Set<String>> = _pinned.asStateFlow()

    private val _acting = MutableStateFlow<Acting?>(null)
    /** The write under way; one at a time. */
    val acting: StateFlow<Acting?> = _acting.asStateFlow()

    private val _failure = MutableStateFlow<Failure?>(null)
    /** A brief notice after a write failed; cleared after a few seconds. */
    val failure: StateFlow<Failure?> = _failure.asStateFlow()

    /** Whether the server lists and writes pins one app at a time; null until the pins are read. */
    private var pinsOneApp: Boolean? = null
    private var upgradesRead: Long? = null
    private var readingUpgrades = false
    private var failureClear: Job? = null

    fun menu(app: InstalledApp): List<List<AppAction>> = AppAction.menu(app, _upgrades.value[app.id], app.id in _pinned.value)

    /** Reads the pins, and the upgrades once they are older than the span; with `apps`, the apps list too. */
    suspend fun refresh(apps: Boolean = false) {
        if (apps) reloadApps()
        readPins()
        readUpgrades()
    }

    /** The server's list of pinned apps. An older server has none (a 404, or the dashboard's page): the dashboard's stored pins then. */
    private suspend fun readPins() {
        try {
            _pinned.value = api.appPins().toSet()
            pinsOneApp = true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!olderServer(e)) return
            pinsOneApp = false
            val stored = runCatching { api.sidebarPins() }.getOrNull() ?: return
            _pinned.value = pinnedIds(stored)
        }
    }

    private suspend fun readUpgrades() {
        if (readingUpgrades) return
        upgradesRead?.let { if (now() - it < upgradesSpan) return }
        readingUpgrades = true
        try {
            _upgrades.value = api.appUpgrades().associateBy { it.appId }
            upgradesRead = now()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // As on the web, a failed read offers no upgrade rather than an old one.
            _upgrades.value = emptyMap()
            upgradesRead = null
        } finally {
            readingUpgrades = false
        }
    }

    /**
     * Runs a write of the menu on `app`, and the read of the list after it, in the Rome's scope:
     * leaving the screen that asked does not stop them. Answers whether it went through. The
     * details entries are the screen's to open.
     */
    fun perform(action: AppAction, app: InstalledApp): Deferred<Boolean> = scope.async { act(action, app) }

    private suspend fun act(action: AppAction, app: InstalledApp): Boolean = when (action) {
        AppAction.Pin, AppAction.Unpin -> setPinned(action == AppAction.Pin, app)
        is AppAction.Upgrade, AppAction.Disable, AppAction.Enable, AppAction.Uninstall, AppAction.UninstallAndErase -> {
            if (_acting.value != null) {
                false
            } else {
                _acting.value = Acting(app.id, action)
                try {
                    write(action, app)
                } finally {
                    _acting.value = null
                }
            }
        }
        else -> false
    }

    private suspend fun write(action: AppAction, app: InstalledApp): Boolean {
        var wrote = true
        when (action) {
            is AppAction.Upgrade -> {
                val upgrade = AppAction.fresh(_upgrades.value[app.id], app) ?: return false
                if (!attempt { api.upgradeApp(upgrade.targetSource) }) wrote = false
                val apps = reloadApps()
                // An upgrade can outlast the request: when the list shows the new release, it went through.
                if (!wrote && apps?.firstOrNull { it.id == app.id }?.version == upgrade.availableVersion) wrote = true
                if (wrote) {
                    _upgrades.value = _upgrades.value - app.id
                    upgradesRead = null
                }
            }
            AppAction.Disable, AppAction.Enable -> {
                val enabled = action == AppAction.Enable
                if (!attempt { api.setAppEnabled(app.id, enabled) }) wrote = false
                val apps = reloadApps()
                if (!wrote && apps?.firstOrNull { it.id == app.id }?.isEnabled == enabled) wrote = true
            }
            AppAction.Uninstall, AppAction.UninstallAndErase -> {
                if (!attempt { api.uninstallApp(app.id, purge = action == AppAction.UninstallAndErase) }) wrote = false
                val apps = reloadApps()
                // A plain uninstall is done once the list no longer has the app. An erase is not: the
                // server removes the app before its data, so only its own answer says the data is gone.
                if (!wrote && action == AppAction.Uninstall && apps != null && apps.none { it.id == app.id }) wrote = true
                if (wrote) _upgrades.value = _upgrades.value - app.id
            }
            else -> return false
        }
        if (!wrote) fail(Failure(action, app.name))
        return wrote
    }

    /**
     * Pins or unpins the app on the dashboard's sidebar; the server keeps every other pin. An older
     * server has no such write, so the whole list is written there, read again first so a pin made
     * elsewhere since is kept.
     */
    private suspend fun setPinned(pin: Boolean, app: InstalledApp): Boolean {
        if (pinsOneApp == null) readPins()
        val done = attempt {
            when (pinsOneApp) {
                true -> _pinned.value = api.setAppPinned(app.id, pin).toSet()
                // The pins could not be read, so which write the server takes is unknown.
                null -> throw java.io.IOException("pins unread")
                false -> {
                    val next = pins(api.sidebarPins() ?: JsonArray(emptyList()), app.id, pin)
                    api.saveSidebarPins(next)
                    _pinned.value = pinnedIds(next)
                }
            }
        }
        if (!done) fail(Failure(if (pin) AppAction.Pin else AppAction.Unpin, app.name))
        return done
    }

    private suspend fun attempt(block: suspend () -> Unit): Boolean = try {
        block()
        true
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    private fun fail(failure: Failure) {
        _failure.value = failure
        failureClear?.cancel()
        failureClear = scope.launch {
            delay(noticeSpan)
            if (_failure.value === failure) _failure.value = null
        }
    }

    companion object {
        /** A refusal that says the server predates the route: a 404, or its dashboard page in place of JSON. */
        fun olderServer(error: Throwable): Boolean =
            (error is ApiException && error.status == 404) || error is SerializationException || error is IllegalArgumentException

        private fun JsonObject.text(key: String): String? = (get(key) as? JsonPrimitive)?.contentOrNull

        /** The ids of the apps in the dashboard's stored pins. */
        fun pinnedIds(pins: JsonArray): Set<String> =
            pins.mapNotNull { (it as? JsonObject)?.takeIf { pin -> pin.text("type") == "app" }?.text("id") }.toSet()

        /** `pins` with the app's pin added at the end or removed; the rest stays as it is. */
        fun pins(pins: JsonArray, appId: String, pinned: Boolean): JsonArray {
            val others = pins.filterNot { (it as? JsonObject)?.let { pin -> pin.text("type") == "app" && pin.text("id") == appId } == true }
            val pin = JsonObject(mapOf("type" to JsonPrimitive("app"), "id" to JsonPrimitive(appId)))
            return JsonArray(if (pinned) others + pin else others)
        }
    }
}
