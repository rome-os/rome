package cc.romeos.mobile.settings

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatShareLink
import cc.romeos.mobile.net.InstanceApi
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Every live share link of the signed-in person, across all their chats, as iOS's
 * `SharedLinksStore`. Each link can be sent again, copied or revoked here; no chat screen
 * lists links.
 */
class SharedLinksStore(private val api: InstanceApi) {
    data class State(
        /** The links, newest first; null until they load. */
        val links: List<ChatShareLink>? = null,
        val failed: Boolean = false,
        val revokeFailed: Boolean = false,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    suspend fun load() {
        _state.update { it.copy(failed = false) }
        try {
            val links = newestFirst(api.shares())
            _state.update { it.copy(links = links) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (_state.value.links == null) _state.update { it.copy(failed = true) }
        }
    }

    /** The link to send: absolute, against the Rome when it is a path. */
    fun url(link: ChatShareLink): String = if ("://" in link.url) link.url else InstanceApi.originOf(api.originUrl) + link.url

    /**
     * Stops a link from opening. It leaves the list at once. If the instance refuses, that link
     * alone comes back; one the instance no longer knows was revoked already.
     */
    suspend fun revoke(link: ChatShareLink) {
        _state.update { state -> state.copy(links = state.links?.filter { it.id != link.id }, revokeFailed = false) }
        try {
            api.revokeShare(link.id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.status == 404) return
            _state.update { state ->
                val links = state.links
                state.copy(links = if (links != null && links.none { it.id == link.id }) newestFirst(links + link) else links, revokeFailed = true)
            }
        }
    }

    private fun newestFirst(links: List<ChatShareLink>) =
        links.sortedByDescending { link -> link.createdAt?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: Instant.MIN }
}
