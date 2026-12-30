package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.VaultGrant
import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/** A string field of a JSON object, or null. */
internal fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
internal fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
internal fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray
internal fun JsonObject.bool(key: String): Boolean = (this[key] as? JsonPrimitive)?.contentOrNull == "true"

/** What a reply quotes, as the server snapshotted it (`reply_to`). */
data class Quote(val messageId: String, val author: String?, val name: String?, val text: String) {
    /** The quote's one line: the first line of the quoted message with words in it, as plain text. */
    val line: String
        get() {
            for (raw in text.lines()) {
                val trimmed = raw.trim()
                if (trimmed.isEmpty() || trimmed.startsWith("```") || trimmed.startsWith("~~~")) continue
                val plain = trimmed.replace(Regex("""^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)"""), "")
                    .replace(Regex("""!?\[([^\]]*)]\([^)]*\)"""), "$1")
                    .replace(Regex("""[*_`~]+"""), "")
                    .trim()
                if (plain.isNotEmpty()) return if (author == "automated" && name != null) "$name · $plain" else plain
            }
            return ""
        }
}

/** An `approval_card` part, as a card shows it. */
data class ApprovalPart(
    val approvalId: String,
    val title: String,
    val summary: String?,
    val fields: List<Pair<String, String>>,
    val status: ApprovalStatus? = null,
    val needsPin: Boolean = false,
    val vault: VaultGrant? = null,
)

/**
 * A card described as data (A2UI v0.9 subset, `checkWidgetUi` in `@rome-os/app-runtime`):
 * a `widget` part with `ui`, or a `pending_interaction` whose `render.ui` is set, which the
 * agent waits on. The question card is one of them, with `question` set.
 */
data class WidgetPart(
    val toolUseId: String,
    val appId: String,
    val text: String,
    val ui: JsonObject,
    val bind: Map<String, String>,
    val waits: Boolean,
    val componentId: String?,
    /** Its title once answered: the question card's questions, joined, or why Rome asks for the location. */
    val question: String?,
) {
    /** Rome's own card that asks for the phone's position. An app's card that looks like it gets none. */
    val asksLocation: Boolean get() = waits && appId == "core" && componentId == "location-card"
}

/** The parts of a message this version draws. */
sealed interface Part {
    data class Text(val text: String) : Part
    /** A turn that failed before it ran, as it stored its error. */
    data class Error(val error: TurnError) : Part
    /** A quiet line: the chat moving to another model (`quota_switch`). */
    data class Notice(val switch: ModelSwitch) : Part
    /**
     * Something that happened in the chat and is only words (`status_line`), or a voice
     * conversation that took place (`voice_call`).
     */
    data class StatusLine(val text: Words) : Part
    /** A task the Chat started, and the question or approval of it a card shows (`card`, filled by the server on each read). */
    data class TaskChat(val chatId: String, val title: String, val show: String?, val card: JsonObject?) : Part
    data class Approval(val part: ApprovalPart) : Part
    data class Widget(val part: WidgetPart) : Part
    /** A routine the Chat proposed (`routine_draft_card`). */
    data class RoutineDraft(val part: RoutineDraftPart) : Part
    /** The guardian's answer to a card; `messageId` is the message that holds the card. */
    data class Answer(val toolUseId: String, val messageId: String?, val output: JsonElement) : Part
    data class ReplyTo(val quote: Quote) : Part
    /** The provider a turn needed could not run (`provider_failure`): a card with the ways forward. */
    data class ProviderFailure(val part: ProviderFailurePart) : Part
    /** Unattended chats one provider failure stopped (`provider_outage`), in the main Chat. */
    data class ProviderOutage(val part: ProviderOutagePart) : Part
    /** The Concierge's card to connect a service (`connect_card`). */
    data class Connect(val part: ConnectCardPart) : Part
    /** Chat's card to connect Claude or ChatGPT (`ai-tools-card`), which the turn waits on. */
    data class AiTools(val toolUseId: String) : Part
    /**
     * A part only the web draws: an app's own web component, or a kind newer than this version.
     * `toolUseId` is set when the turn waits on it.
     */
    data class WebOnly(val toolUseId: String? = null) : Part
    /** A part that draws nothing in the transcript. */
    data object Hidden : Part

    companion object {
        /** A message's parts: its JSON array of parts, or the text itself on old rows. */
        fun parse(content: String): List<Part> {
            val items = runCatching { RomeJson.parseToJsonElement(content) as? JsonArray }.getOrNull()
                ?: return if (content.isBlank()) emptyList() else listOf(Text(content))
            return items.mapNotNull { (it as? JsonObject)?.let(::part) }
        }

        private fun part(value: JsonObject): Part? = when (value.str("type")) {
            null -> null
            "text" -> Text(value.str("content") ?: value.str("text") ?: "")
            "error" -> Error(TurnError(value.str("error").orEmpty(), value.str("code"), value.str("provider"), value.str("reason")))
            "quota_switch" -> ModelSwitch.of(value)?.let(::Notice) ?: WebOnly()
            // One without its words or its length draws nothing, as on the web.
            "status_line" -> statusLine(value.obj("text")) ?: Hidden
            "voice_call" -> (value["seconds"] as? JsonPrimitive)?.doubleOrNull
                ?.let { StatusLine(Words(R.string.voice_conversation_took, Words.Arg.Text(callTime(it.toLong())))) } ?: Hidden
            "task_chat" -> value.str("chatId")?.let { TaskChat(it, value.str("title").orEmpty(), value.str("show"), value.obj("card")) }
            "approval_card" -> value.str("approvalId")?.let { Approval(approval(value, it)) }
            "pending_interaction" -> widget(value, value.obj("render")?.obj("ui"), value.obj("render")?.obj("bind"), waits = true)
                ?.let(::Widget) ?: aiTools(value) ?: WebOnly(value.str("toolUseId"))
            "connect_card" -> ConnectCardPart.of(value)?.let(::Connect)
            "widget" -> widget(value, value.obj("ui"), value.obj("bind"), waits = false)?.let(::Widget) ?: WebOnly()
            "routine_draft_card" -> RoutineDraftPart.of(value)?.let(::RoutineDraft) ?: WebOnly()
            "interaction_result" -> value.str("toolUseId")?.let { Answer(it, value.str("messageId"), value["output"] ?: JsonObject(emptyMap())) }
            "reply_to" -> value.str("messageId")?.let { ReplyTo(Quote(it, value.str("author"), value.str("name"), value.str("text").orEmpty())) }
            "provider_failure" -> ProviderFailurePart.of(value)?.let(::ProviderFailure) ?: WebOnly()
            "provider_outage" -> ProviderOutagePart.of(value)?.let(::ProviderOutage) ?: WebOnly()
            "comment", "turn_recap" -> Hidden
            in UNDRAWN -> Hidden
            else -> WebOnly()
        }

        /**
         * Kinds the web leaves out of a transcript too, so a line that sends the guardian there
         * would show them nothing: a turn's steps, and cards Rome no longer has (iOS `hiddenTypes`).
         */
        private val UNDRAWN = setOf(
            "tool_use", "tool_result", "thinking", "result", "usage", "session_init", "turn_start", "turn_end",
            "structured_output", "system_input", "plan_update", "subagent_start", "subagent_result",
            "handoff", "submission_card", "computer_access",
        )

        /** The words as the instance wrote them, by language; the UI picks the app's. English is always there. */
        private fun statusLine(text: JsonObject?): StatusLine? {
            val words = text?.keys?.mapNotNull { language -> text.str(language)?.takeIf(String::isNotBlank)?.let { language to it } }?.toMap().orEmpty()
            return if ("en" in words) StatusLine(Words(R.string.status_line, Words.Arg.Written(words))) else null
        }

        /** How long a voice conversation ran: 2:05, or 1:02:05 from an hour on. */
        fun callTime(seconds: Long): String {
            val whole = seconds.coerceAtLeast(0)
            val (hours, minutes, rest) = Triple(whole / 3600, whole / 60 % 60, whole % 60)
            return if (hours > 0) "%d:%02d:%02d".format(Locale.ROOT, hours, minutes, rest) else "%d:%02d".format(Locale.ROOT, minutes, rest)
        }

        /** Chat's built-in card to connect Claude or ChatGPT, which only names its component. */
        private fun aiTools(value: JsonObject): AiTools? =
            value.str("toolUseId")?.takeIf { value.obj("render")?.str("componentId") == "ai-tools-card" }?.let(::AiTools)

        private fun widget(value: JsonObject, ui: JsonObject?, bind: JsonObject?, waits: Boolean): WidgetPart? {
            val toolUseId = value.str("toolUseId") ?: return null
            val appId = value.str("appId") ?: return null
            val components = ui?.arr("components") ?: return null
            if (components.none { (it as? JsonObject)?.str("id") == "root" }) return null
            val render = value.obj("render")
            val componentId = render?.str("componentId")
            val props = render?.obj("props")
            val question = when (componentId) {
                "question-card" -> props?.arr("questions")?.mapNotNull { (it as? JsonObject)?.str("question") }?.joinToString(" · ")
                "location-card" -> props?.str("reason")
                else -> null
            }
            return WidgetPart(
                toolUseId = toolUseId,
                appId = appId,
                text = value.str("text").orEmpty(),
                ui = ui,
                bind = bind?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.contentOrNull?.let { k to it } }?.toMap().orEmpty(),
                waits = waits,
                componentId = componentId,
                question = question,
            )
        }

        /** An approval as its card shows it, from its stored part. */
        fun approval(value: JsonObject, id: String): ApprovalPart {
            val preview = value.obj("preview")
            val fields = mutableListOf<Pair<String, String>>()
            var title: String? = preview?.str("title")
            var summary: String? = preview?.str("summary")
            when (preview?.str("kind")) {
                "generic", "secret_access" -> preview.arr("fields")?.forEach { field ->
                    val f = field as? JsonObject ?: return@forEach
                    val label = f.str("label")
                    val v = f.str("value")
                    if (label != null && v != null) fields += label to v
                }
                "sensitive_message" -> {
                    title = null
                    summary = preview.str("text")
                    preview.str("channel")?.let { fields += "channel" to it }
                }
                "connection_access" -> {
                    (preview.str("appName") ?: preview.str("appId"))?.let { fields += "app" to it }
                    (preview.str("connectionLabel") ?: preview.str("connectionId"))?.let { fields += "connection" to it }
                    preview.arr("operations")?.mapNotNull { (it as? JsonObject)?.str("name") }?.takeIf { it.isNotEmpty() }
                        ?.let { fields += "operations" to it.joinToString(", ") }
                }
            }
            val needsPin = value.str("actionName") == "system:vault_apply"
            return ApprovalPart(
                approvalId = id,
                title = title?.takeIf { it.isNotBlank() } ?: actionTitle(value.str("actionName")),
                summary = if (needsPin) preview?.str("reason") ?: summary else summary,
                fields = fields,
                status = ApprovalStatus.shown(value.str("status"), value.str("resolvedBy")),
                needsPin = needsPin,
                vault = if (needsPin) VaultGrant.from(id, preview) else null,
            )
        }

        /** An action's name as a title: `core:send_message` → "send message". */
        fun actionTitle(name: String?): String =
            name?.takeIf { it.isNotEmpty() }?.substringAfterLast(':')?.replace('_', ' ') ?: "Run action"
    }
}

/** A message attachment. Only a local preview carries the picked original. */
data class Upload(val name: String, val link: String, val picked: OutgoingFile? = null) {
    fun picture(thumb: String) = Picture(link, thumb, name, picked = picked)

    val isImage: Boolean get() = name.substringAfterLast('.', "").lowercase() in IMAGE_EXTENSIONS

    companion object {
        val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "heic", "gif", "webp")
        private val LINE = Regex("""^- File \d+: \[(.*)]\(<(.+)>\)$""")
        private val ASSET = Regex("""^/api/assets/[0-9a-f]{32}\.[a-z0-9]{1,8}$""")

        fun fromParts(parts: List<Part>) = split(parts.filterIsInstance<Part.Text>().joinToString("\n\n") { it.text })

        /**
         * The text the guardian wrote, and the files listed after it. Only the server's own
         * list counts: lines linking under `/api/assets/` or `/projects/`, at the very end,
         * with a blank line (or nothing) before them.
         */
        fun split(text: String): Pair<String, List<Upload>> {
            val lines = text.split("\n").toMutableList()
            val uploads = mutableListOf<Upload>()
            while (lines.isNotEmpty()) {
                val match = LINE.matchEntire(lines.last()) ?: break
                val link = match.groupValues[2]
                if (!link.startsWith("/projects/") && !ASSET.matches(link)) break
                uploads.add(0, Upload(match.groupValues[1].replace("\\", ""), link))
                lines.removeAt(lines.lastIndex)
            }
            if (uploads.isEmpty()) return text to emptyList()
            if (lines.isNotEmpty() && lines.last().isNotBlank()) return text to emptyList()
            return lines.joinToString("\n").trim() to uploads
        }
    }
}
