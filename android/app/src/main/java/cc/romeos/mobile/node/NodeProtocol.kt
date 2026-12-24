package cc.romeos.mobile.node

import cc.romeos.mobile.net.RomeJson
import java.net.URI
import kotlin.math.min
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

// The wire side of rome-node, as ios/Rome/Node/NodeProtocol.swift ports it from
// packages/rome-node-core. Text JSON envelopes only: this phone never offers binary
// frames, and ignores any it is sent.

/** A request the Gateway relays: `{id, from, payload: {type: "request", action, args}}`. */
data class NodeRequest(val id: String, val from: String, val action: String, val args: JsonElement? = null)

/** What an action came to. */
sealed interface NodeResult {
    /** `count`: how many items it answered, for the audit log. */
    data class Ok(val value: JsonObject, val count: Int? = null) : NodeResult
    data class Failed(val code: String, val message: String) : NodeResult

    companion object {
        /** Where a read of a window says which one it was. */
        const val WINDOW_START = "startISO"
        const val WINDOW_END = "endISO"
    }
}

object NodeProtocol {
    /** An id the Gateway accepts: 1 to 128 bytes, no controls or spaces. */
    fun isValidId(value: String): Boolean =
        value.isNotEmpty() && value.toByteArray().size <= 128 && value.none { it.code <= 0x20 || it.code == 0x7F }

    /**
     * The request in one inbound text frame. Null for anything else: a route error
     * (`target_unavailable` and the like) or a payload that is no request is not answered.
     */
    fun request(text: String): NodeRequest? {
        val frame = runCatching { RomeJson.parseToJsonElement(text) }.getOrNull() as? JsonObject ?: return null
        val id = frame.text("id")?.takeIf(::isValidId) ?: return null
        val from = frame.text("from")?.takeIf(::isValidId) ?: return null
        val payload = frame["payload"] as? JsonObject ?: return null
        if (payload.text("type") != "request") return null
        return NodeRequest(id, from, payload.text("action") ?: return null, payload["args"]?.takeIf { it != JsonNull })
    }

    /** `{id, to, payload: {type: "response", ok, result | error}}`. */
    fun reply(request: NodeRequest, result: NodeResult): String = buildJsonObject {
        put("id", request.id)
        put("to", request.from)
        putJsonObject("payload") {
            put("type", "response")
            put("ok", result is NodeResult.Ok)
            when (result) {
                is NodeResult.Ok -> put("result", result.value)
                is NodeResult.Failed -> putJsonObject("error") {
                    put("code", result.code)
                    put("message", result.message)
                }
            }
        }
    }.toString()

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
}

/**
 * The rules for the Gateway's address: WSS, or WS to this device only (a debug build against a
 * local Rome Cloud), and nothing that carries a credential.
 */
object GatewayUrl {
    fun parse(text: String?): String? {
        val uri = text?.let { runCatching { URI(it) }.getOrNull() } ?: return null
        val host = uri.host
        if (host.isNullOrEmpty() || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        return text.takeIf { uri.scheme == "wss" || (uri.scheme == "ws" && host in setOf("localhost", "127.0.0.1", "[::1]")) }
    }
}

/** The Gateway ended the connection for good: no reconnect. */
enum class NodeStop {
    /** The device was removed from the account. */
    Revoked,

    /** Another connection of this device took its place. */
    Superseded,
    ;

    companion object {
        /** What a close code says; null for one that reconnects. */
        fun of(code: Int?): NodeStop? = when (code) {
            4001 -> Revoked
            4002 -> Superseded
            else -> null
        }
    }
}

object NodeBackoff {
    /** 1 s, doubling to 60 s, scattered by 0.75 to 1.25 (`random` in 0..<1). */
    fun millis(attempt: Int, random: Double): Long = (min(60, 1 shl min(attempt, 6)) * 1000 * (0.75 + random * 0.5)).toLong()
}
