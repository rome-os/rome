package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.ROME_CREDITS
import cc.romeos.mobile.net.RomeCreditsResponse
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The guardian's AI accounts and default model, read for Settings' AI Tools row and page, as
 * iOS's `AIModelStore`. One per open Rome. A failed read keeps what is shown.
 */
class AiModelStore(private val api: InstanceApi, private val scope: CoroutineScope) {
    data class State(
        val status: AiToolsStatus? = null,
        /** Whether usage shows beside each account: the instance's setting. */
        val showsUsage: Boolean = true,
        val credits: RomeCreditsResponse.Credits? = null,
        /** The provider a change of the default is on its way for. */
        val settingDefault: String? = null,
        val setDefaultFailed: Boolean = false,
        /** The account a logout is on its way for. */
        val loggingOut: AiAccount? = null,
        /** The account whose logout failed, until the next try. */
        val logoutFailed: AiAccount? = null,
    ) {
        val summary: AiSummary get() = AiSummary.of(status, showsUsage, credits?.availableDollars)

        fun line(account: AiAccount): AiAccountLine = AiAccountLine.of(status?.provider(account), showsUsage)

        /** The default as the server reads it; null before it has one. */
        val defaultProvider: String? get() = status?.defaultProvider?.provider

        /** Rome credits have a row while they are the default, or while the server says they could be. */
        val showsCredits: Boolean
            get() = defaultProvider == ROME_CREDITS || AiDefaultDialog.creditsEligible(status?.defaultProvider)

        /** A logged-in account that is not the default can be made it. */
        fun offersDefault(account: AiAccount): Boolean =
            status?.provider(account)?.loggedIn == true && defaultProvider != null && defaultProvider != account.wire

        fun setDefaultDialog(provider: String) = AiDefaultDialog.setDefault(provider, status?.defaultProvider)

        fun logOutDialog(account: AiAccount) =
            AiDefaultDialog.logOut(account, status?.defaultProvider, otherExpired = status?.provider(account.other)?.needsReauth == true)
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private val _nativeAccountChanges = MutableStateFlow(0)
    internal val nativeAccountChanges = _nativeAccountChanges.asStateFlow()
    /** Changes when a native account action can make a prepared Settings page stale. */
    val accountRevision: Int get() = _nativeAccountChanges.value + api.failureDefaultRevision

    /** Reads it all again. */
    suspend fun refresh() {
        read { api.aiTools() }?.let { status -> _state.update { it.copy(status = status) } }
        read { api.showsAiToolUsage() }?.let { shows -> _state.update { it.copy(showsUsage = shows) } }
        if (_state.value.showsCredits) read { api.romeCredits() }?.let { credits -> _state.update { it.copy(credits = credits) } }
    }

    fun refreshSoon() {
        scope.launch { refresh() }
    }

    /** Makes `provider` the default, then reads the status again. */
    fun setDefault(provider: String, moveExisting: Boolean) {
        _state.update { it.copy(settingDefault = provider, setDefaultFailed = false) }
        scope.launch {
            val done = read { api.setDefaultProvider(provider, moveExisting) } != null
            if (done) _nativeAccountChanges.update { it + 1 }
            refresh()
            _state.update { it.copy(settingDefault = null, setDefaultFailed = !done) }
        }
    }

    /** Logs out of `account`, then reads the status again: the default may move. */
    fun logOut(account: AiAccount, moveExisting: Boolean) {
        _state.update { it.copy(loggingOut = account, logoutFailed = null) }
        scope.launch {
            val done = read { api.logOutAi(account, moveExisting) } != null
            if (done) _nativeAccountChanges.update { it + 1 }
            refresh()
            _state.update { it.copy(loggingOut = null, logoutFailed = if (done) null else account) }
        }
    }

    /** A login's own read: what it saw becomes what Settings shows. */
    fun update(read: AiToolsStatus) {
        _nativeAccountChanges.update { it + 1 }
        _state.update { state ->
            val status = state.status ?: return@update state.copy(status = read)
            state.copy(
                status = status.copy(
                    claude = read.claude ?: status.claude,
                    codex = read.codex ?: status.codex,
                    defaultProvider = read.defaultProvider ?: status.defaultProvider,
                ),
            )
        }
    }

    private suspend fun <T> read(block: suspend () -> T): T? =
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
}
