package cc.romeos.mobile.net

import java.io.IOException
import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** Only the grant's scope goes into a chat row. The PIN belongs to the request alone. */
@ConsistentCopyVisibility
data class VaultGrant private constructor(val approvalId: String, val names: List<String>, val ttlMinutes: Int) {
    companion object {
        private val name = Regex("[A-Z_][A-Z0-9_]{0,63}")

        fun accepts(pin: String) = pin.length == 6 && pin.all { it in '0'..'9' }

        fun from(id: String, preview: JsonObject?): VaultGrant? {
            if (id.isEmpty() || preview?.get("kind") != JsonPrimitive("secret_access")) return null
            val minutes = (preview["ttlMinutes"] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull ?: return null
            if (minutes !in 1..180) return null
            val items = when (val requested = preview["names"]) {
                null -> listOf(preview["name"] ?: return null)
                is JsonArray -> requested
                else -> return null
            }
            if (items.size !in 1..10) return null
            val names = items.map {
                if (it !is JsonPrimitive || !it.isString || !name.matches(it.content)) return null
                it.content
            }
            if (names.distinct().size != names.size) return null
            return VaultGrant(id, names, minutes)
        }
    }
}

internal sealed interface VaultFailure {
    data class Wrong(val attemptsLeft: Int?) : VaultFailure
    data class Locked(val until: Instant?) : VaultFailure
    data object NotSet : VaultFailure
    data object Stale : VaultFailure
    data object Forbidden : VaultFailure
    data object Unconfirmed : VaultFailure
    data object Unavailable : VaultFailure

    companion object {
        fun from(error: Exception): VaultFailure {
            if (error !is ApiException) return if (error is IOException) Unconfirmed else Unavailable
            val body = runCatching { RomeJson.decodeFromString<JsonObject>(error.body) }.getOrNull()
            fun field(key: String) = body?.get(key) as? JsonPrimitive
            return when ((field("code") ?: field("error"))?.content) {
                "wrong_pin", "invalid_pin" -> Wrong(field("attemptsLeft")?.intOrNull)
                "locked" -> Locked(runCatching { Instant.parse(field("lockedUntil")?.content) }.getOrNull())
                "pin_not_set" -> NotSet
                "stale_request" -> Stale
                else -> when (error.status) {
                    408, 502, 504 -> Unconfirmed
                    409 -> Stale
                    403 -> Forbidden
                    else -> Unavailable
                }
            }
        }
    }
}
