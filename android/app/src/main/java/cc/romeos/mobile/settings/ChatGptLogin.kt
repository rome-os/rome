package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * A ChatGPT login by device code, as iOS's `ChatGPTLoginFlow`: Rome asks for a code, the
 * guardian enters it on OpenAI's page, and the status says when the account is in. The same
 * routes as the web's device-code login.
 */
class ChatGptLogin(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    private val pollMillis: Long = 2_000,
    /** Told the status that showed the account logged in. */
    private val onConnected: (AiToolsStatus) -> Unit = {},
) {
    sealed interface Phase {
        data object Starting : Phase

        /** The code to enter, and the page to enter it on. */
        data class Code(val code: String, val url: String?) : Phase

        /** The login did not complete; the server's reason when it gave one. */
        data class Failed(val reason: String?) : Phase

        data object Connected : Phase
    }

    private val _phase = MutableStateFlow<Phase>(Phase.Starting)
    val phase: StateFlow<Phase> = _phase.asStateFlow()

    private var job: Job? = null
    private var started = false

    /** Asks for a code, then watches the status until the account is in. */
    fun start() {
        _phase.value = Phase.Starting
        started = true
        job?.cancel()
        job = scope.launch {
            val code = try {
                api.startChatGptLogin()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _phase.value = Phase.Failed(null)
                return@launch
            }
            val userCode = code.userCode?.takeIf { it.isNotEmpty() }
            if (userCode == null) {
                _phase.value = Phase.Failed(null)
                return@launch
            }
            _phase.value = Phase.Code(userCode, code.verificationUrl)
            watch()
        }
    }

    private suspend fun watch() {
        while (true) {
            delay(pollMillis)
            val status = try {
                api.aiTools()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                continue
            }
            if (status.codex?.loggedIn == true) {
                _phase.value = Phase.Connected
                started = false
                onConnected(status)
                return
            }
            status.codexDeviceLogin?.lastError?.takeIf { it.isNotEmpty() }?.let {
                _phase.value = Phase.Failed(it)
                return
            }
        }
    }

    /** Left before the account came in: the login stops on the server too. */
    fun cancel() {
        job?.cancel()
        job = null
        if (!started || _phase.value == Phase.Connected) return
        started = false
        scope.launch { runCatching { api.cancelChatGptLogin() } }
    }
}
