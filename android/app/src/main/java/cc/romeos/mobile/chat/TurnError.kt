package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import kotlinx.serialization.json.JsonObject

/**
 * A failed turn, or a model error a turn stored: what the instance said, and which next step
 * the guardian has (iOS `TurnError`).
 */
data class TurnError(
    /** What the instance said, as it said it. */
    val text: String,
    val code: String? = null,
    val provider: String? = null,
    val reason: String? = null,
    /** A turn that ended in error, as its trace says it: "Didn't finish", then the instance's text. */
    val didntFinish: Boolean = false,
) {
    enum class Kind { NotSignedIn, Limit, AllAtLimit, ModelDenied, NoProvider, Other }

    val kind: Kind
        get() = when {
            reason == "not_logged_in" -> Kind.NotSignedIn
            code == "usage_limit" -> Kind.Limit
            reason == "quota_exhausted" -> if (provider == null) Kind.AllAtLimit else Kind.Limit
            reason == "model_access_denied" -> Kind.ModelDenied
            reason == "no_available_provider" || code in NO_PROVIDER_CODES -> Kind.NoProvider
            else -> Kind.Other
        }

    /** The error is about the AI tools' accounts, which Settings shows. */
    val offersUsage: Boolean get() = kind != Kind.Other

    private companion object {
        val NO_PROVIDER_CODES = setOf("model_unavailable", "model_provider_unavailable", "no_model_provider_available")
    }
}

/** The AI tool a provider id names, or null for one this app does not know. */
fun providerName(provider: String?): String? = when (provider) {
    "openai" -> "Codex"
    "anthropic" -> "Claude"
    else -> null
}

/** The chat moving to another model (`quota_switch`), as its notice line says it (iOS `modelSwitchText`). */
sealed interface ModelSwitch {
    /** A model-limit swap for this turn only: the next one tries the chat's own model again. */
    data class OneTurn(val model: String) : ModelSwitch
    data class ModelLimit(val fromModel: String, val model: String) : ModelSwitch
    data class SignInFailed(val from: String, val to: String) : ModelSwitch
    data class Unavailable(val from: String, val to: String) : ModelSwitch
    data class QuotaRanOut(val from: String, val to: String) : ModelSwitch
    data class Switched(val model: String) : ModelSwitch

    /** The notice line's words. */
    val words: Words
        get() = when (this) {
            is OneTurn -> Words(R.string.switch_one_turn, Words.Arg.Text(model))
            is ModelLimit -> Words(R.string.switch_model_limit, Words.Arg.Text(fromModel), Words.Arg.Text(model))
            is SignInFailed -> Words(R.string.switch_sign_in_failed, Words.Arg.Text(from), Words.Arg.Text(to))
            is Unavailable -> Words(R.string.switch_unavailable, Words.Arg.Text(from), Words.Arg.Text(to))
            is QuotaRanOut -> Words(R.string.switch_quota, Words.Arg.Text(from), Words.Arg.Text(to))
            is Switched -> Words(R.string.switch_to, Words.Arg.Text(model))
        }

    companion object {
        /** Null for a part without a model, which the web alone draws. */
        fun of(value: JsonObject): ModelSwitch? {
            val model = value.str("model")?.takeIf(String::isNotEmpty) ?: return null
            val from = value.str("from")
            val to = value.str("to")
            val reason = value.str("reason")
            val toModel = ModelNames.display(model, value.str("modelName"))
            val fromModel = ModelNames.display(value.str("fromModel").orEmpty(), value.str("fromModelName"))
            if (value.bool("oneTurn")) return OneTurn(toModel)
            // Within one provider, or with no provider named, the model limit is what ran out.
            if (from != null && (from == to || reason == "model_limit") && fromModel.isNotEmpty()) return ModelLimit(fromModel, toModel)
            val fromName = providerName(from)
            val toName = providerName(to)
            if (fromName != null && toName != null) {
                return when (reason) {
                    "login" -> SignInFailed(fromName, toName)
                    "temporary" -> Unavailable(fromName, toName)
                    "model_limit" -> ModelLimit(fromModel, toModel)
                    else -> QuotaRanOut(fromName, toName)
                }
            }
            return Switched(toModel)
        }
    }
}

/**
 * A model id as people say it (iOS `ModelNames`): `claude-opus-5-5[1m]` is Opus 5.5. The server
 * sends a model's name beside its id; the table names it when an older server does not.
 * `lint/fixed-model-identity.test.ts` checks that every model has a row.
 */
object ModelNames {
    private val names = mapOf(
        "claude-opus-5-6[1m]" to "Opus 5.6",
        "claude-opus-5-5[1m]" to "Opus 5.5",
        "claude-opus-5-6" to "Opus 5.6",
        "claude-opus-5-5" to "Opus 5.5",
        "claude-opus-5[1m]" to "Opus 5",
        "claude-opus-5" to "Opus 5",
        "claude-opus-4-8[1m]" to "Opus 4.8",
        "claude-opus-4-8" to "Opus 4.8",
        "claude-opus-4-6[1m]" to "Opus 4.6",
        "claude-opus-4-6" to "Opus 4.6",
        "claude-sonnet-5-6" to "Sonnet 5.6",
        "claude-sonnet-5-5" to "Sonnet 5.5",
        "claude-sonnet-5" to "Sonnet 5",
        "claude-sonnet-4-6" to "Sonnet 4.6",
        "claude-sonnet-4-5" to "Sonnet 4.5",
        "claude-haiku-5-5" to "Haiku 5.5",
        "claude-haiku-4-5" to "Haiku 4.5",
        "claude-fable-5-2[1m]" to "Fable 5.2",
        "claude-fable-5-2" to "Fable 5.2",
        "claude-fable-5-1[1m]" to "Fable 5.1",
        "claude-fable-5-1" to "Fable 5.1",
        "claude-fable-5[1m]" to "Fable 5",
        "gpt-6.3-astra" to "GPT-6.3 Astra",
        "gpt-6-astra" to "GPT-6 Astra",
        "gpt-6.2-sol" to "GPT-6.2 Sol",
        "gpt-6.1-sol" to "GPT-6.1 Sol",
        "gpt-6.1-terra" to "GPT-6.1 Terra",
        "gpt-6-sol" to "GPT-6 Sol",
        "gpt-6-luna" to "GPT-6 Luna",
        "gpt-5.6-sol" to "GPT-5.6 Sol",
        "gpt-5.6-terra" to "GPT-5.6 Terra",
        "gpt-5.6-luna" to "GPT-5.6 Luna",
        "gpt-5.5" to "GPT-5.5",
        "gpt-5.4" to "GPT-5.4",
        "gpt-5.4-mini" to "GPT-5.4 Mini",
        "gpt-5.3-codex" to "GPT-5.3 Codex",
    )

    /** The name the server sent, else the table's; an id neither names comes back unchanged. */
    fun display(model: String, sent: String? = null): String = sent?.takeIf(String::isNotEmpty) ?: names[model] ?: model
}
