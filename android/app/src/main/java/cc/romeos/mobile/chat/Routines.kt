package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.RoutineRef
import cc.romeos.mobile.net.serverError
import java.io.IOException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * `routine_draft_card`: a routine the Chat proposed, and the key it is created with
 * (MessagePart.RoutineDraftPart on iOS).
 */
data class RoutineDraftPart(
    val toolUseId: String,
    val name: String,
    /** When it runs, in words: "Every Friday at 9:00 AM" or "Gmail · new email". */
    val watchLabel: String,
    val filterSummary: String?,
    /** What it does: the action's own preview title when it has one, else the Chat's summary. */
    val thenSummary: String,
    /** The action's preview is a message it sends: "Then" says so in the app's words. */
    val sendsMessage: Boolean = false,
    val trigger: Trigger,
    /** The key the routine is created with; null on a card written before keys. */
    val routineKey: String?,
    /** What `POST /routines` makes it from; null when the card lacks it, so it cannot be turned on here. */
    val spec: Spec? = null,
    /** What the action's own preview says it will do beyond its title: the message it sends or its summary. */
    val previewBody: String? = null,
    /** The preview's channel or fields, by label; a null label is the channel. */
    val previewFields: List<Pair<String?, String>> = emptyList(),
) {
    enum class Trigger { Schedule, Event, Manual }

    /** The trigger as written, the action it fires and its arguments. */
    data class Spec(val trigger: JsonObject, val actionName: String, val args: JsonElement)

    companion object {
        /** A card's part, or null when it names no routine (it then shows only on the web). */
        fun of(value: JsonObject): RoutineDraftPart? {
            val draft = value.obj("draft") ?: return null
            val name = draft.str("name") ?: return null
            val triggerObj = draft.obj("trigger")
            val trigger = when (triggerObj?.str("type")) {
                "schedule" -> Trigger.Schedule
                "manual" -> Trigger.Manual
                else -> Trigger.Event
            }
            // The action's own preview says what really fires; the Chat's prose is the fallback.
            val preview = draft.obj("preview")
            var then = draft.str("thenSummary").orEmpty()
            var sendsMessage = false
            var body: String? = null
            var fields: List<Pair<String?, String>> = emptyList()
            when (preview?.str("kind")) {
                "generic" -> {
                    preview.str("title")?.takeIf { it.isNotEmpty() }?.let { then = it }
                    body = preview.str("summary")
                    fields = preview.arr("fields").orEmpty().mapNotNull { field ->
                        val f = field as? JsonObject ?: return@mapNotNull null
                        val label = f.str("label") ?: return@mapNotNull null
                        val v = f.str("value") ?: return@mapNotNull null
                        label to v
                    }
                }
                "sensitive_message" -> {
                    sendsMessage = true
                    body = preview.str("text")
                    preview.str("channel")?.takeIf { it.isNotEmpty() }?.let { fields = listOf(null to it) }
                }
            }
            val action = draft.str("actionName")
            val spec = if (triggerObj?.str("type") != null && !action.isNullOrEmpty()) {
                Spec(triggerObj, action, draft["args"] ?: JsonObject(emptyMap()))
            } else {
                null
            }
            return RoutineDraftPart(
                toolUseId = value.str("toolUseId").orEmpty(),
                name = name,
                watchLabel = draft.str("watchLabel").orEmpty(),
                filterSummary = draft.str("filterSummary")?.takeIf { it.isNotEmpty() },
                thenSummary = then,
                sendsMessage = sendsMessage,
                trigger = trigger,
                routineKey = value.str("routineKey"),
                spec = spec,
                previewBody = body?.takeIf { it.isNotEmpty() },
                previewFields = fields,
            )
        }
    }
}

/** A routine card's state line. */
sealed interface RoutineStatus {
    /** The routine made from the card; null when none is. */
    val routineId: String?

    /** No routine was made from the card yet. */
    data object NotOn : RoutineStatus {
        override val routineId: String? get() = null
    }
    data class On(override val routineId: String) : RoutineStatus
    data class Paused(override val routineId: String) : RoutineStatus

    companion object {
        /**
         * The routine a card made, as the dashboard's card finds it: by the card's key, else,
         * for a card written before keys, by its name among routines without a key.
         */
        fun find(part: RoutineDraftPart, routines: List<RoutineRef>): RoutineStatus {
            val match = if (part.routineKey != null) {
                routines.firstOrNull { it.key == part.routineKey }
            } else {
                routines.firstOrNull { it.key == null && it.name == part.name }
            } ?: return NotOn
            return if (match.enabled == false) Paused(match.id) else On(match.id)
        }
    }
}

/** Why a card's Turn it on failed, as the line under the card says it. */
sealed interface TurnOnFailure {
    /** The server's own reason. */
    data class Said(val text: String) : TurnOnFailure
    data object Offline : TurnOnFailure
    /** Made already, by another press or device, and not read back. */
    data object AlreadyOn : TurnOnFailure
    data object Failed : TurnOnFailure

    companion object {
        fun of(error: Throwable): TurnOnFailure = when {
            error is ApiException -> error.serverError?.let(::Said) ?: Failed
            error is IOException -> Offline
            else -> Failed
        }
    }
}

/** What the routine cards of a chat show: the routines read, and the presses under way or failed. */
data class RoutineCards(
    /** Null until read, or when they could not be: the state line is left out and Turn it on waits. */
    val routines: List<RoutineRef>? = null,
    /** Cards turning their routine on, by tool use id. */
    val turningOn: Set<String> = emptySet(),
    /** Why a card could not turn its routine on, by tool use id. */
    val failures: Map<String, TurnOnFailure> = emptyMap(),
) {
    fun status(part: RoutineDraftPart): RoutineStatus? = routines?.let { RoutineStatus.find(part, it) }
}

/** The words of a routine card that do not depend on the language, kept apart from the view so tests read them. */
object RoutineCard {
    /** What a row of the card's table is: a fixed label, or a preview field's own. */
    sealed interface Label {
        data object Runs : Label
        data object Watches : Label
        data object OnlyWhen : Label
        data object Then : Label
        data object Details : Label
        data object Channel : Label
        data object Action : Label
        data class Field(val text: String) : Label
    }

    /** A row: its label, its value, and whether the value is an id drawn in a code face. */
    data class Line(val label: Label, val value: String, val code: Boolean = false)

    /** Values the app words itself: "When you run it" for a manual routine that names no time, "Send a message". */
    enum class Word { WhenYouRunIt, SendAMessage }

    /**
     * When it runs, what narrows it, and what it does, as the dashboard's card lists them.
     * `details`: also what the action's preview says, its channel or fields, and the action
     * itself, as the web's Details shows them before the routine is turned on.
     */
    fun lines(part: RoutineDraftPart, details: Boolean, words: (Word) -> String): List<Line> {
        val lines = mutableListOf<Line>()
        val whenText = if (part.trigger == RoutineDraftPart.Trigger.Manual && part.watchLabel.isEmpty()) words(Word.WhenYouRunIt) else part.watchLabel
        if (whenText.isNotEmpty()) {
            lines += Line(if (part.trigger == RoutineDraftPart.Trigger.Event) Label.Watches else Label.Runs, whenText)
        }
        part.filterSummary?.let { lines += Line(Label.OnlyWhen, it) }
        val then = if (part.sendsMessage) words(Word.SendAMessage) else part.thenSummary
        if (then.isNotEmpty()) lines += Line(Label.Then, then)
        if (!details) return lines
        part.previewBody?.let { lines += Line(Label.Details, it) }
        lines += part.previewFields.map { (label, value) -> Line(label?.let(Label::Field) ?: Label.Channel, value) }
        part.spec?.actionName?.let { lines += Line(Label.Action, it, code = true) }
        return lines
    }

    /** Turn it on shows while the routines were read and none was made from the card, and the card holds what to make it from. */
    fun offersTurnOn(part: RoutineDraftPart, status: RoutineStatus?): Boolean = status == RoutineStatus.NotOn && part.spec != null

    /**
     * What `POST /routines` makes the routine from, as the dashboard's card sends it: the card's
     * key, so a second press finds the first routine, and the chat it is in, which the routine
     * then works for. Null when the card cannot be turned on.
     */
    fun createBody(part: RoutineDraftPart, chatId: String?): JsonObject? {
        val spec = part.spec ?: return null
        val body = linkedMapOf<String, JsonElement>(
            "name" to JsonPrimitive(part.name),
            "trigger" to spec.trigger,
            "actionName" to JsonPrimitive(spec.actionName),
            "args" to spec.args,
            "enabled" to JsonPrimitive(true),
        )
        part.routineKey?.let { body["key"] = JsonPrimitive(it) }
        // The guardian's main chat is `concierge` on the server too.
        if (!chatId.isNullOrEmpty()) body["chatId"] = JsonPrimitive(chatId)
        return JsonObject(body)
    }
}
