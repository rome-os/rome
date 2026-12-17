package cc.romeos.mobile.settings

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.TeamMembers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** One member of the team: their email, and whether they have signed in at least once. */
data class TeamMember(val email: String, val signedIn: Boolean) {
    companion object {
        fun list(team: TeamMembers): List<TeamMember> {
            val joined = team.joined.orEmpty().toSet()
            return team.cloudEmailAccess.map { TeamMember(it, it in joined) }
        }
    }
}

/**
 * The people this Rome was shared with, as Settings › Team on the web lists them, as iOS's
 * `TeamStore`. Here they can only be removed; inviting stays on the web (docs/design/access.md).
 */
class TeamStore(private val api: InstanceApi) {
    data class State(
        /** The members, in the instance's order; null until they load. */
        val members: List<TeamMember>? = null,
        val failed: Boolean = false,
        /** The member being removed, until the instance answers. */
        val removing: String? = null,
        /** The member the instance refused to remove, until the next removal. */
        val removeFailed: String? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    suspend fun load() {
        _state.update { it.copy(failed = false) }
        try {
            val members = TeamMember.list(api.team())
            _state.update { it.copy(members = members) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (_state.value.members == null) _state.update { it.copy(failed = true) }
        }
    }

    /**
     * Removes one member on the instance, then reads the team again, so the page shows what the
     * instance holds. Busy until then, so a second removal never races the read.
     */
    suspend fun remove(member: TeamMember) {
        if (_state.value.removing != null) return
        _state.update { it.copy(removing = member.email, removeFailed = null) }
        try {
            api.removeMember(member.email)
            _state.update { state -> state.copy(members = state.members?.filter { it != member }) }
        } catch (e: CancellationException) {
            _state.update { it.copy(removing = null) }
            throw e
        } catch (_: Exception) {
            _state.update { it.copy(removeFailed = member.email) }
        }
        load()
        _state.update { it.copy(removing = null) }
    }
}
