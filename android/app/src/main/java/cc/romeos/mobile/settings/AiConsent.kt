package cc.romeos.mobile.settings

import cc.romeos.mobile.auth.SecretStore
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.ROME_CREDITS
import cc.romeos.mobile.net.VoiceInputInfo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Whether the guardian agreed to send what they share to the AI companies behind Rome, as iOS's
 * `AIConsent`: once for the signed-in account, whichever Rome it opens. It lives in the sign-in's
 * store, which sign-out clears, so the next account to sign in is asked again. Kept on this phone
 * only: no server holds it.
 */
class AiConsent(private val store: SecretStore) {
    private val _given = MutableStateFlow(store.get(KEY) == GIVEN)
    val given: StateFlow<Boolean> = _given.asStateFlow()

    fun give() {
        store.set(KEY, GIVEN)
        _given.value = true
    }

    /** Sign-out: another person may sign in next. */
    fun forget() {
        store.set(KEY, null)
        _given.value = false
    }

    /**
     * Debug builds' local Rome: its test guardian starts agreed, unless the launch asks to see the
     * page. Held for this run only, never stored.
     */
    fun assume(given: Boolean) {
        _given.value = given
    }

    companion object {
        /** The version is in the key: bumped when what the page says changes enough to ask again. */
        const val KEY = "aiDataConsent.v1"
        private const val GIVEN = "1"
    }
}

/**
 * Who receives what the guardian shares, as iOS's `AIDataSharing`: the AI companies this Rome uses
 * now, the default first ([AiAccount.Claude] is Anthropic, [AiAccount.ChatGpt] OpenAI), and the
 * speech provider Rome Cloud names. [models] is empty while that is not known: not read yet, or
 * nothing set up.
 */
data class AiDataSharing(val models: List<AiAccount>, val speech: String?) {
    companion object {
        fun of(status: AiToolsStatus?, voice: VoiceInputInfo?): AiDataSharing {
            val models = buildList {
                // Rome credits run on OpenAI's models.
                when (status?.defaultProvider?.provider) {
                    AiAccount.Claude.wire -> add(AiAccount.Claude)
                    AiAccount.ChatGpt.wire, ROME_CREDITS -> add(AiAccount.ChatGpt)
                }
                // A chat can stay on the other logged-in account, so it receives data too.
                if (status?.claude?.loggedIn == true && AiAccount.Claude !in this) add(AiAccount.Claude)
                if (status?.codex?.loggedIn == true && AiAccount.ChatGpt !in this) add(AiAccount.ChatGpt)
            }
            return AiDataSharing(models, voice?.place?.provider?.trim()?.takeIf { it.isNotEmpty() })
        }
    }
}
