package cc.romeos.mobile.chat

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ModelOptions

/** What a chat's model button shows and its menu marks (iOS `ChatModelChoice`). */
data class ChatModelChoice(
    /** The model picked, or that the chat was kept on; null on Auto, or when Rome cannot name it. */
    val name: Words.Arg?,
    /** The model Auto runs in this chat; null when Rome cannot name it. */
    val autoName: String?,
    /** The provider Auto runs on in this chat, by its wire name; null when Rome cannot name the model. */
    val autoProvider: String?,
    /** The marked row: Auto, an option's id, or null for a model not listed. */
    val selected: String?,
) {
    val isAuto: Boolean get() = selected == ModelOptions.AUTO

    /**
     * The menu's rows after Auto: the common models and the marked one, then the rest under "More
     * models". A model no account runs shows only while the chat is on it.
     */
    fun rows(options: ModelOptions): Pair<List<ModelOptions.Option>, List<ModelOptions.Option>> =
        options.models.filter { it.available || it.id == selected }.partition { it.common || it.id == selected }

    companion object {
        /** `picking`: a pick on its way, shown as if stored. */
        fun of(session: ChatSession, picking: String?, options: ModelOptions?): ChatModelChoice {
            fun name(model: String?, sent: String?): String? =
                model?.let { ModelNames.display(it, sent ?: options?.models?.firstOrNull { option -> option.model == it }?.name) }

            val follows = session.followsDefault != false
            val autoModel = if (follows) session.nextModel else session.autoModel
            val auto = ChatModelChoice(
                name = null,
                autoName = name(autoModel, if (follows) session.nextModelName else session.autoModelName),
                autoProvider = autoModel?.let { provider(it, options) },
                selected = ModelOptions.AUTO,
            )
            if (picking != null && picking != ModelOptions.AUTO) {
                val option = options?.models?.firstOrNull { it.id == picking }
                return auto.copy(name = Words.Arg.Text(option?.name ?: picking), selected = picking)
            }
            if (picking != null || follows) return auto
            val stored = session.pinnedModel
            val model = stored?.model ?: session.nextModel
            return auto.copy(
                // The model that runs can differ from the pick, as on Rome credits.
                name = name(session.nextModel, session.nextModelName)?.let(Words.Arg::Text) ?: stored?.label,
                selected = options?.models?.firstOrNull { it.id == stored?.selection || it.model == model }?.id,
            )
        }

        /** The provider that runs `model`: as the instance lists it, else as its id tells. Null when neither does. */
        private fun provider(model: String, options: ModelOptions?): String? =
            options?.models?.firstOrNull { it.model == model }?.provider ?: when {
                model.startsWith("claude-") -> AiAccount.Claude.wire
                model.startsWith("gpt-") -> AiAccount.ChatGpt.wire
                else -> null
            }
    }
}

/** The model as people say it, else its provider. */
private val ChatSession.PinnedModel.label: Words.Arg
    get() = model?.let { ModelNames.display(it, modelName) }?.takeIf(String::isNotEmpty)?.let(Words.Arg::Text) ?: Words.Arg.Provider(providerId)

/** What a task chat's next turn runs on, for its menu; null when Rome cannot tell. */
val ChatSession.runsOn: Words.Arg?
    get() = nextModel?.let { Words.Arg.Text(ModelNames.display(it, nextModelName)) } ?: pinnedModel?.takeIf { followsDefault == false }?.label
