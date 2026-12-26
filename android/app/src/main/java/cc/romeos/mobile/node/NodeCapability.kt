package cc.romeos.mobile.node

import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import androidx.annotation.StringRes
import java.util.Locale
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** What the app calls this device, in Settings and in what an agent reads. */
enum class DeviceKind(val word: String) {
    Phone("phone"),
    Tablet("tablet"),
    ;

    companion object {
        /** A tablet by its width, but never a phone that unfolds to one. */
        fun of(context: Context): DeviceKind {
            val folds = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_SENSOR_HINGE_ANGLE)
            return if (context.resources.configuration.smallestScreenWidthDp >= 600 && !folds) Tablet else Phone
        }
    }
}

/** One action of a capability. */
class NodeAction(
    /** Starts with the capability's prefix and a dot, such as `device.status`. */
    val name: String,
    /** English, for the Agent: what `system.info` gives in `usage`. */
    val usage: String,
    /** The JSON schema of its arguments. */
    val input: JsonObject,
    /** Argument objects that work as they are. */
    val examples: List<JsonObject>,
    /** It changes something on the phone. */
    val writes: Boolean = false,
)

/**
 * One thing the Rome can do with this phone, such as reading its battery: one device connection
 * ("Device · Pixel 9"). The node is only the channel and the audit log; a capability answers its
 * own actions and says what the connection report carries about it.
 */
interface NodeCapability {
    /** The connection's id, the same on every phone, iPhones too: `device`. */
    val id: String

    /** The action names' prefix. */
    val prefix: String

    /** The name an Agent reads, in English. */
    val name: String

    @get:StringRes val title: Int

    /** What the connection lets the Rome do, in one line. */
    @get:StringRes val summary: Int

    /** Reads the guardian's personal data: the Rome refuses it in a shared chat. */
    val personal: Boolean

    val actions: List<NodeAction>

    /** The Android permissions it needs, asked for when the guardian connects it. */
    val permissions: List<String> get() = emptyList()

    /** Android gave them all, now. */
    val granted: Boolean get() = true

    /** The personal-data source its data also syncs to, if it does. */
    val syncSource: String? get() = null

    /** The icon a chat's connect card draws, by a name the Rome knows. */
    val cardIcon: String? get() = null

    /** Called off the main thread, once the audit record is written and its Live access is on. */
    suspend fun run(action: String, args: JsonElement?): NodeResult

    fun handles(action: String): Boolean = actions.any { it.name == action }
}

/**
 * What Rome is told of one connection (`PUT /api/device-connections`), its words in every language
 * the app has. `asked`: the guardian went through Connect, so a permission that is missing was refused.
 */
fun NodeCapability.report(context: Context, live: Boolean, asked: Boolean): JsonObject = buildJsonObject {
    put("capability", id)
    put("title", name)
    put("prefix", prefix)
    put("personal", personal)
    putJsonArray("operations") {
        for (action in actions) {
            add(
                buildJsonObject {
                    put("name", action.name)
                    put("access", if (action.writes) "write" else "read")
                    put("description", action.usage)
                    put("input", action.input)
                    put("examples", buildJsonArray { action.examples.forEach(::add) })
                },
            )
        }
    }
    put(
        "permission",
        when {
            permissions.isEmpty() -> "not_needed"
            granted -> "granted"
            asked -> "denied"
            else -> "unknown"
        },
    )
    put("live", live && granted)
    syncSource?.let { put("feeds", it) }
    cardIcon?.let { put("icon", it) }
    put("summary", context.wordsIn("en", summary))
    putJsonObject("labels") {
        // The app's languages, by the Rome's code for each (as `LanguageSync` names them).
        for ((code, tag) in listOf("en" to "en", "zh-CN" to "zh-Hans")) {
            putJsonObject(code) {
                put("title", context.wordsIn(tag, title))
                put("summary", context.wordsIn(tag, summary))
            }
        }
    }
}

/** A string in one of the app's languages, whatever the phone's is. */
private fun Context.wordsIn(tag: String, @StringRes id: Int): String {
    val configuration = Configuration(resources.configuration).apply { setLocale(Locale.forLanguageTag(tag)) }
    return createConfigurationContext(configuration).getString(id)
}
