package cc.romeos.mobile.node

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.R
import kotlin.math.roundToInt
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The phone's battery, network and temperature: `device.status`, with iOS's fields. It asks for no
 * Android permission and reads no Wi-Fi name, which would need the location.
 */
class DeviceCapability(private val kind: DeviceKind, private val read: () -> DeviceStatus) : NodeCapability {
    constructor(context: Context) : this(DeviceKind.of(context), { DeviceStatus.now(context) })

    override val id = ID
    override val prefix = "device"
    override val name = "Device"
    override val title = R.string.device_capability
    override val summary = R.string.device_capability_summary
    override val personal = false
    override val actions = listOf(
        NodeAction(
            name = STATUS,
            usage = "No arguments. The Android ${kind.word}'s battery and network now: batteryLevel (0 to 1), batteryState " +
                "(charging | not_charging, plugged in but held | unplugged | full | unknown), lowPowerMode, network (wifi | cellular | wired | none | other), " +
                "expensive (a metered network), constrained (Data Saver holds back that network), thermalState (nominal | fair | serious | critical), " +
                "osVersion, appVersion. Fails with live_off while Live access to Device is off: only the user can turn it on, " +
                "in the Rome app on the ${kind.word}: Settings → Connections → Device. Example: {}",
            input = buildJsonObject {
                put("type", "object")
                put("properties", JsonObject(emptyMap()))
                put("additionalProperties", false)
            },
            examples = listOf(JsonObject(emptyMap())),
        ),
    )

    override suspend fun run(action: String, args: JsonElement?): NodeResult =
        if (args == null || (args as? JsonObject)?.isEmpty() == true) {
            NodeResult.Ok(read().json)
        } else {
            NodeResult.Failed("invalid_args", "$STATUS takes no arguments.")
        }

    companion object {
        const val ID = "device"
        const val STATUS = "device.status"
    }
}

/** What `device.status` answers. A field the system does not tell is null, and left out: never a made-up value. */
data class DeviceStatus(
    val batteryLevel: Double?,
    val batteryState: String,
    val lowPowerMode: Boolean,
    val network: String,
    val expensive: Boolean,
    val constrained: Boolean,
    val thermalState: String?,
    val osVersion: String,
    val appVersion: String,
) {
    val json: JsonObject
        get() = buildJsonObject {
            batteryLevel?.let { put("batteryLevel", it) }
            put("batteryState", batteryState)
            put("lowPowerMode", lowPowerMode)
            put("network", network)
            put("expensive", expensive)
            put("constrained", constrained)
            thermalState?.let { put("thermalState", it) }
            put("osVersion", osVersion)
            put("appVersion", appVersion)
        }

    companion object {
        fun now(context: Context): DeviceStatus {
            // The system's last battery broadcast, which it keeps for whoever asks.
            val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val power = context.getSystemService(PowerManager::class.java)
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            val network = connectivity.activeNetwork?.let(connectivity::getNetworkCapabilities)
            val metered = network != null && !network.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            return DeviceStatus(
                batteryLevel = battery?.let { level(it.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), it.getIntExtra(BatteryManager.EXTRA_SCALE, -1)) },
                batteryState = batteryState(battery?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1, plugged = (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0),
                lowPowerMode = power.isPowerSaveMode,
                network = network(network),
                expensive = metered,
                // Data Saver holds back metered networks only.
                constrained = metered && connectivity.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED,
                thermalState = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) thermalState(power.currentThermalStatus) else null,
                osVersion = Build.VERSION.RELEASE,
                appVersion = BuildConfig.VERSION_NAME,
            )
        }

        fun level(level: Int, scale: Int): Double? = if (level < 0 || scale <= 0) null else (level * 100.0 / scale).roundToInt() / 100.0

        fun batteryState(status: Int, plugged: Boolean): String = when (status) {
            BatteryManager.BATTERY_STATUS_CHARGING -> "charging"
            BatteryManager.BATTERY_STATUS_FULL -> "full"
            // On the charger and not charging: held at a limit, or too hot or too weak a charger.
            BatteryManager.BATTERY_STATUS_NOT_CHARGING, BatteryManager.BATTERY_STATUS_DISCHARGING -> if (plugged) "not_charging" else "unplugged"
            else -> "unknown"
        }

        /** A VPN names the network it runs over too, so that one is told. */
        fun network(network: NetworkCapabilities?): String = when {
            network == null || !network.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) -> "none"
            network.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            network.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            network.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wired"
            else -> "other"
        }

        /** Android's seven steps as iOS's four: the two that leave the phone usable are fair. */
        fun thermalState(status: Int): String = when (status) {
            PowerManager.THERMAL_STATUS_NONE -> "nominal"
            PowerManager.THERMAL_STATUS_LIGHT, PowerManager.THERMAL_STATUS_MODERATE -> "fair"
            PowerManager.THERMAL_STATUS_SEVERE -> "serious"
            else -> "critical"
        }
    }
}
