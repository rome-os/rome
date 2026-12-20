package cc.romeos.mobile.widget

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * A card described as data, A2UI v0.9 as `checkWidgetUi` in `@rome-os/app-runtime` allows
 * it: components by id, drawn from `root`, reading and writing a JSON data model by JSON
 * Pointer. Everything here is pure, so the card's rules are tested without a screen.
 */
class WidgetModel(ui: JsonObject) {
    /** The components by id. */
    val components: Map<String, JsonObject> = (ui["components"] as? JsonArray).orEmpty()
        .mapNotNull { it as? JsonObject }
        .mapNotNull { c -> (c["id"] as? JsonPrimitive)?.contentOrNull?.let { it to c } }
        .toMap()

    /** The data model the card starts from, before any `bind` is read. */
    val initialData: JsonObject = ui["data"] as? JsonObject ?: JsonObject(emptyMap())

    companion object {
        /** Keeps a card's data model across its row leaving the screen, as JSON text. */
        val Saver: androidx.compose.runtime.saveable.Saver<JsonElement, String> = androidx.compose.runtime.saveable.Saver(
            save = { save(it) },
            restore = { restore(it) },
        )

        fun save(data: JsonElement): String = data.toString()

        fun restore(text: String): JsonElement? = runCatching { cc.romeos.mobile.net.RomeJson.parseToJsonElement(text) }.getOrNull()

        /** A path as a component names it, against `scope` (the item a `List` draws) when it has no leading `/`. */
        fun absolute(path: String, scope: String?): String =
            if (path.startsWith("/") || scope == null) path else "${scope.trimEnd('/')}/$path"

        private fun tokens(pointer: String): List<String> =
            pointer.removePrefix("/").takeIf { it.isNotEmpty() }?.split("/")?.map { it.replace("~1", "/").replace("~0", "~") }
                ?: emptyList()

        /** The value at a JSON Pointer, or null. */
        fun get(data: JsonElement, pointer: String): JsonElement? {
            var at: JsonElement = data
            for (token in tokens(pointer)) {
                at = when (at) {
                    is JsonObject -> at[token] ?: return null
                    is JsonArray -> token.toIntOrNull()?.let { at.getOrNull(it) } ?: return null
                    else -> return null
                }
            }
            return at
        }

        /** `data` with `value` written at a JSON Pointer, creating objects on the way. */
        fun set(data: JsonElement, pointer: String, value: JsonElement): JsonElement = setAt(data, tokens(pointer), value)

        private fun setAt(at: JsonElement?, tokens: List<String>, value: JsonElement): JsonElement {
            if (tokens.isEmpty()) return value
            val head = tokens.first()
            val rest = tokens.drop(1)
            return when {
                at is JsonArray && head.toIntOrNull() != null -> {
                    val index = head.toInt()
                    val list = at.toMutableList()
                    while (list.size <= index) list.add(JsonNull)
                    list[index] = setAt(list[index], rest, value)
                    JsonArray(list)
                }
                else -> {
                    val map = (at as? JsonObject)?.toMutableMap() ?: mutableMapOf()
                    map[head] = setAt(map[head], rest, value)
                    JsonObject(map)
                }
            }
        }

        /** A `{ path }` value's pointer, or null for a literal. */
        fun pathOf(value: JsonElement?): String? =
            ((value as? JsonObject)?.get("path") as? JsonPrimitive)?.contentOrNull

        /** Prompt cards keep English in `/romeStrings` for words this version does not know. */
        fun withRomeWords(data: JsonElement, host: Map<String, String>): JsonElement {
            val words = (data as? JsonObject)?.get("romeStrings") as? JsonObject ?: return data
            val localized = words.mapValues { (name, english) ->
                host[name]?.takeIf { it.isNotEmpty() }?.let(::JsonPrimitive) ?: english
            }
            return JsonObject(data + ("romeStrings" to JsonObject(localized)))
        }

        /**
         * A string a component shows: a literal, a `{ path }` into the data, or Rome's own
         * `{ string }` that each reader shows in the guardian's language (`host`).
         */
        fun string(value: JsonElement?, data: JsonElement, scope: String?, host: (String) -> String): String? = when (value) {
            null, JsonNull -> null
            is JsonPrimitive -> value.contentOrNull
            is JsonObject -> {
                val named = (value["string"] as? JsonPrimitive)?.contentOrNull
                if (named != null) host(named) else pathOf(value)?.let { p -> get(data, absolute(p, scope))?.let(::display) }
            }
            else -> null
        }

        /** A number a component shows: a literal or a `{ path }`. */
        fun number(value: JsonElement?, data: JsonElement, scope: String?): Double? = when (value) {
            is JsonPrimitive -> value.doubleOrNull
            is JsonObject -> pathOf(value)?.let { (get(data, absolute(it, scope)) as? JsonPrimitive)?.doubleOrNull }
            else -> null
        }

        /** A data value as text: a string as it is, a number without a needless `.0`. */
        fun display(value: JsonElement): String? = when (value) {
            is JsonPrimitive -> value.doubleOrNull?.takeIf { !value.isString }?.let { d ->
                if (d == Math.floor(d) && !d.isInfinite()) d.toLong().toString() else d.toString()
            } ?: value.contentOrNull
            else -> null
        }

        /**
         * Whether a condition holds: `required` (a non-blank string or a non-empty list at
         * `args.value`) or `or` (any of `args.values`). Anything else fails, so a card
         * whose rule this reader does not know cannot send.
         */
        fun holds(condition: JsonObject, data: JsonElement, scope: String?): Boolean {
            val args = condition["args"] as? JsonObject ?: return false
            return when ((condition["call"] as? JsonPrimitive)?.contentOrNull) {
                "required" -> when (val v = pathOf(args["value"])?.let { get(data, absolute(it, scope)) }) {
                    is JsonArray -> v.isNotEmpty()
                    is JsonPrimitive -> v.isString && v.content.isNotBlank()
                    else -> false
                }
                "or" -> (args["values"] as? JsonArray).orEmpty().any { (it as? JsonObject)?.let { c -> holds(c, data, scope) } == true }
                else -> false
            }
        }

        /** Whether every check of a button passes. */
        fun passes(checks: JsonElement?, data: JsonElement, scope: String?): Boolean =
            (checks as? JsonArray).orEmpty().all { check ->
                ((check as? JsonObject)?.get("condition") as? JsonObject)?.let { holds(it, data, scope) } == true
            }

        /** A button event's `context`, with each `{ path }` read from the data. */
        fun context(context: JsonElement?, data: JsonElement, scope: String?): JsonObject? {
            val obj = context as? JsonObject ?: return null
            return JsonObject(obj.mapValues { (_, v) -> pathOf(v)?.let { get(data, absolute(it, scope)) ?: JsonNull } ?: v })
        }

        /**
         * An app API path a card may call, such as `days/2026-11-11`: `/`-separated segments
         * of letters, digits and `-_.~`, none of them `.` or `..`.
         */
        fun isAppPath(path: String): Boolean = path.split("/").all { segment ->
            segment.isNotEmpty() && segment != "." && segment != ".." && segment.all { it.isLetterOrDigit() && it.code < 128 || it in "-_.~" }
        }

        /** A link a press may open: an `https:` page, or a place in the maps app. */
        fun isHref(href: String): Boolean = Regex("""^https://[^/]""").containsMatchIn(href) || Regex("""^maps://.""").containsMatchIn(href)
    }
}
