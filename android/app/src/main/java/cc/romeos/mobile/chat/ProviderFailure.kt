package cc.romeos.mobile.chat

import androidx.annotation.StringRes
import cc.romeos.mobile.R
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ROME_CREDITS
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

// A turn whose provider could not run, as iOS's ProviderFailure.swift reads and words it
// (docs/domains/agents.md#provider-failure). The server decides the card and its buttons; the
// app draws them. The decisions live here; the UI resolves the words.

/**
 * Words the UI resolves: a string resource and its arguments. A provider is named in the UI (Rome
 * credits are localized), and a time in the phone's locale.
 */
data class Words(@param:StringRes val res: Int, val args: List<Arg> = emptyList()) {
    constructor(@StringRes res: Int, vararg args: Arg) : this(res, args.toList())

    sealed interface Arg {
        data class Text(val text: String) : Arg

        /** A provider by its wire name: Claude, ChatGPT, Rome credits. */
        data class Provider(val wire: String) : Arg

        /** A time of day. */
        data class Time(val at: Instant) : Arg

        /** A short date: "Dec 19". */
        data class Day(val at: Instant) : Arg
    }
}

/** `provider_failure`: the provider a turn needed could not run, so the turn did not run. */
data class ProviderFailurePart(
    val provider: String,
    /** `quota`, `login`, `removed`, `temporary`, `capacity`, `model_unavailable`, `spend_cap` or `credits_used_up`. */
    val reason: String,
    /** When the usage limit ends, for a quota. */
    val until: String? = null,
    /** For a quota: Rome continues the stopped turn by itself once it ends. */
    val continues: Boolean = false,
    val alternatives: List<String> = emptyList(),
    /** The model each alternative runs this chat on, by its wire name, so its button names it. */
    val alternativeModels: Map<String, String> = emptyMap(),
    /** Their names, when the server sent them. */
    val alternativeModelNames: Map<String, String> = emptyMap(),
    val chatId: String = "",
    /** Absent on cards written before it: read from the reason. */
    val card: Kind? = null,
    /** The model the turn needed, for `capacity` and `model_unavailable`. */
    val model: String? = null,
    /** The model's name, when the server sent it. */
    val modelName: String? = null,
    val replacement: Replacement? = null,
    /** "Use Rome credits": no AI account is logged in and a balance is left. */
    val credits: Boolean = false,
    /** The provider's own error, behind Details. */
    val detail: String? = null,
    /** Rome retries this quietly: nothing shows yet. */
    val retrying: Boolean = false,
    val resolved: Resolution? = null,
) {
    /** What the guardian has to do: wait, fix the account, or pick another model. */
    enum class Kind { Wait, Account, Model }

    /** Another model of the same provider, for a `model` card. */
    data class Replacement(val selection: String, val model: String, val modelName: String? = null)

    /** How a card or notice was settled: `switched`, `recovered` or `moved`. */
    data class Resolution(val by: String, val provider: String? = null, val model: String? = null, val continued: Boolean? = null, val modelName: String? = null) {
        companion object {
            fun of(value: JsonObject?): Resolution? {
                val by = value?.str("by") ?: return null
                return Resolution(by, value.str("provider"), value.str("model"), value.flag("continued"), value.str("modelName"))
            }
        }
    }

    val kind: Kind get() = FailureCopy.kind(card, reason)

    /** A quiet retry, or a card a later turn carries now: nothing to show. */
    val drawsNothing: Boolean get() = retrying || resolved?.by == "moved"

    companion object {
        fun of(value: JsonObject): ProviderFailurePart? {
            val provider = value.str("provider") ?: return null
            val reason = value.str("reason") ?: return null
            val replacement = value.obj("replacement")?.let { r ->
                val selection = r.str("selection") ?: return@let null
                val model = r.str("model") ?: return@let null
                Replacement(selection, model, r.str("modelName"))
            }
            return ProviderFailurePart(
                provider = provider,
                reason = reason,
                until = value.str("until"),
                continues = value.bool("continues"),
                alternatives = value.arr("alternatives").strings(),
                alternativeModels = value.obj("alternativeModels").stringMap(),
                alternativeModelNames = value.obj("alternativeModelNames").stringMap(),
                chatId = value.str("chatId").orEmpty(),
                card = kindOf(value.str("card")),
                model = value.str("model"),
                modelName = value.str("modelName"),
                replacement = replacement,
                credits = value.bool("credits"),
                detail = value.str("detail"),
                retrying = value.bool("retrying"),
                resolved = Resolution.of(value.obj("resolved")),
            )
        }

        fun kindOf(wire: String?): Kind? = when (wire) {
            "wait" -> Kind.Wait
            "account" -> Kind.Account
            "model" -> Kind.Model
            else -> null
        }
    }
}

/** `provider_outage`: the main Chat's notice for unattended chats one provider failure stopped. It only informs. */
data class ProviderOutagePart(
    val outageId: String,
    val provider: String,
    val reason: String,
    val until: String? = null,
    /** The stopped chats: the task links. */
    val chatIds: List<String> = emptyList(),
    val card: ProviderFailurePart.Kind? = null,
    /** Set once every chat it lists has run again. */
    val resolvedAt: String? = null,
    val resolved: ProviderFailurePart.Resolution? = null,
) {
    /** Settled: one quiet line. A notice the server settled with no resolution reads as recovered. */
    val settled: ProviderFailurePart.Resolution?
        get() = resolved ?: resolvedAt?.let { ProviderFailurePart.Resolution("recovered") }

    companion object {
        fun of(value: JsonObject): ProviderOutagePart? {
            val id = value.str("outageId") ?: return null
            val provider = value.str("provider") ?: return null
            val reason = value.str("reason") ?: return null
            return ProviderOutagePart(
                outageId = id,
                provider = provider,
                reason = reason,
                until = value.str("until"),
                chatIds = value.arr("chatIds").strings(),
                card = ProviderFailurePart.kindOf(value.str("card")),
                resolvedAt = value.str("resolvedAt"),
                resolved = ProviderFailurePart.Resolution.of(value.obj("resolved")),
            )
        }
    }
}

/** The buttons a failure card offers, in the web's order. */
sealed interface FailureAction {
    /** Runs the stopped turn again at once. */
    data object Retry : FailureAction

    /** A quota's turn, once its reset passed. */
    data object ContinueTurn : FailureAction

    /** Opens the login of the card's account. */
    data object LogIn : FailureAction

    /** Moves this chat to another logged-in account. */
    data class SwitchTo(val provider: String) : FailureAction

    /** The confirm's other way: moves this chat and makes that account the default, moving the chats that follow it too. */
    data class SwitchAndMakeDefault(val provider: String) : FailureAction

    /** Every chat runs on Rome credits. */
    data object UseCredits : FailureAction

    /** Another model of the same provider. */
    data class SwitchModel(val replacement: ProviderFailurePart.Replacement) : FailureAction

    /** What the server switches to for this button; null for the rest. */
    val switchBody: JsonObject?
        get() = when (this) {
            // This chat only: it becomes pinned there.
            is SwitchTo -> body("kind" to "provider", "provider" to provider, "makeDefault" to false)
            is SwitchAndMakeDefault -> body("kind" to "provider", "provider" to provider, "makeDefault" to true, "moveExisting" to true)
            UseCredits -> body("kind" to "provider", "provider" to ROME_CREDITS, "makeDefault" to true)
            is SwitchModel -> body("kind" to "model", "selection" to replacement.selection)
            Retry, ContinueTurn, LogIn -> null
        }

    /** Asks first, as the web does for a move to another provider. */
    val confirms: Boolean get() = this is SwitchTo || this == UseCredits

    /** The button's title: a switch to another account names the model it runs this chat on, when the card says. */
    fun title(part: ProviderFailurePart): Words {
        if (this is SwitchTo) part.alternativeModels[provider]?.let { return Words(R.string.failure_switch_to_model, Words.Arg.Provider(provider), Words.Arg.Text(ModelNames.display(it, part.alternativeModelNames[provider]))) }
        return title
    }

    val title: Words
        get() = when (this) {
            Retry -> Words(R.string.retry)
            ContinueTurn -> Words(R.string.failure_continue)
            LogIn -> Words(R.string.ai_log_in)
            is SwitchTo -> Words(R.string.failure_switch_to, Words.Arg.Provider(provider))
            is SwitchAndMakeDefault -> Words(R.string.failure_switch_all)
            UseCredits -> Words(R.string.failure_use_credits)
            is SwitchModel -> Words(R.string.failure_switch_to, Words.Arg.Text(ModelNames.display(replacement.model, replacement.modelName)))
        }

    companion object {
        /**
         * Every card runs its turn again on a click: a quota reads Continue once its reset has
         * passed (or with no reset known), anything else Retry. It leads only on a wait it may get
         * past; elsewhere it comes last. A member of the Rome gets every button but Log in.
         */
        fun of(part: ProviderFailurePart, now: Instant = Instant.now(), member: Boolean = false): List<FailureAction> {
            val kind = part.kind
            val quota = part.reason == "quota"
            val resetPassed = part.until == null || FailureCopy.instant(part.until)?.let { !it.isAfter(now) } == true
            val again = if (quota && resetPassed) ContinueTurn else Retry
            val againLeads = kind == ProviderFailurePart.Kind.Wait && (again == ContinueTurn || !quota)
            val actions = mutableListOf<FailureAction>()
            if (againLeads) actions += again
            if (kind == ProviderFailurePart.Kind.Account && !member) actions += LogIn
            if (kind != ProviderFailurePart.Kind.Model) {
                actions += part.alternatives.filter { it != ROME_CREDITS }.map(::SwitchTo)
                if (kind == ProviderFailurePart.Kind.Account && part.credits) actions += UseCredits
            }
            if (kind == ProviderFailurePart.Kind.Model && part.replacement != null) actions += SwitchModel(part.replacement)
            if (!againLeads) actions += again
            return actions
        }

        private fun body(vararg fields: Pair<String, Any>) = JsonObject(
            fields.associate { (k, v) -> k to if (v is Boolean) JsonPrimitive(v) else JsonPrimitive(v.toString()) },
        )
    }
}

/** The words of failure cards and outage notices, as the web and iOS write them. */
object FailureCopy {
    fun kind(card: ProviderFailurePart.Kind?, reason: String): ProviderFailurePart.Kind = card ?: when (reason) {
        "quota", "temporary", "capacity" -> ProviderFailurePart.Kind.Wait
        "model_unavailable" -> ProviderFailurePart.Kind.Model
        else -> ProviderFailurePart.Kind.Account
    }

    fun instant(text: String?): Instant? = text?.let { runCatching { Instant.parse(it) }.getOrNull() }

    /** When a limit ends: today, tomorrow or a later date. */
    enum class Day { Today, Tomorrow, Date }

    fun day(at: Instant, now: Instant, zone: ZoneId): Day {
        val days = ChronoUnit.DAYS.between(now.atZone(zone).toLocalDate(), at.atZone(zone).toLocalDate())
        return if (days <= 0) Day.Today else if (days == 1L) Day.Tomorrow else Day.Date
    }

    /** The open card's status line: whether the turn waits, needs the guardian, or needs another model. */
    fun status(part: ProviderFailurePart, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): Words = when (part.kind) {
        ProviderFailurePart.Kind.Account -> Words(R.string.failure_needs_you)
        ProviderFailurePart.Kind.Model -> Words(R.string.failure_model_unavailable)
        ProviderFailurePart.Kind.Wait -> {
            val until = instant(part.until)?.takeIf { it.isAfter(now) }
            if (until == null) {
                Words(R.string.failure_paused)
            } else {
                val time = Words.Arg.Time(until)
                when (day(until, now, zone)) {
                    Day.Today -> Words(if (part.continues) R.string.failure_paused_continues else R.string.failure_paused_until, time)
                    Day.Tomorrow -> Words(if (part.continues) R.string.failure_paused_continues_tomorrow else R.string.failure_paused_until_tomorrow, time)
                    Day.Date -> Words(if (part.continues) R.string.failure_paused_continues_date else R.string.failure_paused_until_date, Words.Arg.Day(until), time)
                }
            }
        }
    }

    /** The open card's reason, under its status line. */
    fun reason(part: ProviderFailurePart, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): Words {
        val provider = Words.Arg.Provider(part.provider)
        return when (part.reason) {
            "quota" -> Words(R.string.failure_quota_used_up, provider)
            "temporary" -> Words(R.string.failure_unavailable_for_now, provider)
            "capacity" -> Words(R.string.failure_unavailable_for_now, part.model?.let { Words.Arg.Text(ModelNames.display(it, part.modelName)) } ?: provider)
            else -> if (part.kind == ProviderFailurePart.Kind.Wait) {
                Words(R.string.failure_unavailable_for_now, provider)
            } else {
                text(part.provider, part.reason, part.until, part.continues, part.card, part.model, now, zone, part.modelName)
            }
        }
    }

    /** The one line on what stopped, for a notice and an account or model card. */
    fun text(
        provider: String,
        reason: String,
        until: String?,
        continues: Boolean,
        card: ProviderFailurePart.Kind?,
        model: String?,
        now: Instant = Instant.now(),
        zone: ZoneId = ZoneId.systemDefault(),
        sentName: String? = null,
    ): Words {
        val name = Words.Arg.Provider(provider)
        val modelName = model?.let { Words.Arg.Text(ModelNames.display(it, sentName)) } ?: name
        return when (reason) {
            "quota" -> {
                val at = instant(until) ?: return Words(R.string.failure_limit_once_resets, name)
                val time = Words.Arg.Time(at)
                when (day(at, now, zone)) {
                    Day.Today -> Words(if (continues) R.string.failure_limit_rome_continues else R.string.failure_limit_you_continue, name, time)
                    Day.Tomorrow -> Words(if (continues) R.string.failure_limit_rome_continues_tomorrow else R.string.failure_limit_you_continue_tomorrow, name, time)
                    Day.Date -> Words(if (continues) R.string.failure_limit_rome_continues_date else R.string.failure_limit_you_continue_date, name, Words.Arg.Day(at), time)
                }
            }
            "temporary" -> Words(R.string.failure_unavailable_for_now_end, name)
            "capacity" -> Words(R.string.failure_unavailable_for_now_end, modelName)
            "login" -> Words(R.string.failure_log_in_again, name)
            "removed" -> Words(R.string.failure_not_logged_in, name)
            "credits_used_up" -> Words(R.string.failure_credits_used_up)
            "spend_cap" -> Words(R.string.failure_spend_cap, name)
            "model_unavailable" -> Words(R.string.failure_model_is_unavailable, modelName)
            else -> when (kind(card, reason)) {
                ProviderFailurePart.Kind.Wait -> Words(R.string.failure_unavailable_for_now_end, name)
                ProviderFailurePart.Kind.Model -> Words(R.string.failure_model_is_unavailable, modelName)
                ProviderFailurePart.Kind.Account -> Words(R.string.failure_cannot_run, name)
            }
        }
    }

    /** The one line a settled card or notice reads as. */
    fun resolved(resolution: ProviderFailurePart.Resolution): Words {
        val target = resolution.model?.let { Words.Arg.Text(ModelNames.display(it, resolution.modelName)) } ?: resolution.provider?.let(Words.Arg::Provider)
        val ran = resolution.continued != false
        if (resolution.by == "switched" && target != null) {
            return Words(if (ran) R.string.failure_switched_continued else R.string.switch_to, target)
        }
        return Words(if (ran) R.string.failure_recovered_continued else R.string.failure_recovered)
    }

    fun outage(part: ProviderOutagePart, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): Words =
        text(part.provider, part.reason, part.until, continues = false, card = part.card, model = null, now = now, zone = zone)
}

/**
 * What a chat that does not follow the default says in its last row (docs/domains/agents.md#pinned-chat):
 * "You picked Haiku 5.5" for its owner's pick, "On ChatGPT" for a kept chat.
 */
data class PinnedHint(val text: Words) {
    companion object {
        /** Null while the chat follows the default, or the server does not say. */
        fun of(session: ChatSession?): PinnedHint? {
            if (session?.followsDefault != false) return null
            val pin = session.pinnedModel
            val model = pin?.model?.let { ModelNames.display(it, pin.modelName) }?.takeIf { it.isNotEmpty() }
            if (pin?.by == "owner") {
                val name = model?.let(Words.Arg::Text) ?: Words.Arg.Provider(pin.providerId)
                return PinnedHint(Words(R.string.pinned_you_picked, name))
            }
            // A held fork names only its provider.
            pin ?: return null
            return PinnedHint(Words(R.string.pinned_on, Words.Arg.Provider(pin.providerId)))
        }

        /** What the confirm before Back to default says: where the chat moves from, and the default it follows. */
        fun confirm(session: ChatSession?, defaultProvider: String?): Words {
            defaultProvider ?: return Words(R.string.pinned_confirm_follows)
            val pin = session?.pinnedModel
            val to = Words.Arg.Provider(defaultProvider)
            if (pin?.by == "owner") {
                val name = pin.model?.let { ModelNames.display(it, pin.modelName) }?.takeIf { it.isNotEmpty() }?.let(Words.Arg::Text) ?: Words.Arg.Provider(pin.providerId)
                return Words(R.string.pinned_confirm_stops, name, to)
            }
            val from = pin?.let { Words.Arg.Provider(it.providerId) } ?: to
            return Words(R.string.pinned_confirm_moves, from, to)
        }
    }
}

private fun JsonObject?.stringMap(): Map<String, String> =
    this?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.takeIf { it.isString }?.content?.let { k to it } }?.toMap().orEmpty()

private fun JsonArray?.strings(): List<String> = this?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty()

/** A boolean field, or null when it is absent. */
private fun JsonObject.flag(key: String): Boolean? = (this[key] as? JsonPrimitive)?.contentOrNull?.toBooleanStrictOrNull()
