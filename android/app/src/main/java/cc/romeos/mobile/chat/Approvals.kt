package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ApprovalRecord
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.VaultFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/** The card uses one status, while GET /approvals/:id separates the decision from its execution. */
enum class ApprovalStatus {
    Pending, Running, Executed, Failed, Rejected, TimedOut, Stopped;

    val ended get() = this != Pending && this != Running

    companion object {
        fun shown(status: String?, resolvedBy: String?): ApprovalStatus? = when (status) {
            "approved", "executing" -> Running
            "executed" -> Executed
            "failed" -> Failed
            "rejected" -> when (resolvedBy) {
                "rome:task-ended" -> TimedOut
                "rome:task-stopped" -> Stopped
                else -> Rejected
            }
            // Older instances leave even a settled card pending. Only a read can offer the buttons.
            else -> null
        }

        fun of(record: ApprovalRecord): ApprovalStatus? = when (record.status) {
            "pending" -> Pending
            "rejected" -> shown(record.status, record.resolvedBy)
            "approved", "auto_approved" -> when (record.executionState) {
                "succeeded" -> Executed
                "failed" -> Failed
                else -> Running
            }
            else -> null
        }
    }
}

internal enum class ApprovalDecision { Idle, Sending, Failed, Forbidden, NeedsPin, AlreadyAnswered }

private fun decisionFailure(error: Exception): ApprovalDecision {
    if (error !is ApiException) return ApprovalDecision.Failed
    return when (error.status) {
        403 -> ApprovalDecision.Forbidden
        409 -> ApprovalDecision.AlreadyAnswered
        422 -> {
            val code = runCatching { RomeJson.decodeFromString<JsonObject>(error.body).str("code") }.getOrNull()
            if (code == "pin_required") ApprovalDecision.NeedsPin else ApprovalDecision.Failed
        }
        else -> ApprovalDecision.Failed
    }
}

internal data class ApprovalView(
    val status: ApprovalStatus? = null,
    val decision: ApprovalDecision = ApprovalDecision.Idle,
    val vaultFailure: VaultFailure? = null,
)

/** Shared by every copy of one approval in the chat and its reply chain. */
internal class Approval(
    private val scope: CoroutineScope,
    private val reconnects: StateFlow<Int>,
    private val read: suspend () -> ApprovalRecord,
    private val send: suspend (Boolean) -> Unit,
    private val refresh: () -> Unit,
) {
    private val current = MutableStateFlow(ApprovalView())
    val view = current.asStateFlow()
    private var shown: ApprovalStatus? = null

    /** The card owns this job. Leaving the screen cancels its reads, including any retry delay. */
    suspend fun watch(status: ApprovalStatus?) {
        if (status != null && shown != status) {
            shown = status
            current.value = ApprovalView(status)
        }
        if (current.value.status?.ended == true) return
        reconnects.collectLatest {
            var backoff = 1_000L
            while (current.value.status?.ended != true && !readOnce()) {
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
    }

    private suspend fun readOnce(): Boolean {
        val before = current.value
        val status = try {
            ApprovalStatus.of(read()) ?: return false
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            return false
        }
        // A late read cannot undo a live edit or reopen a decision the server accepted.
        if (current.value !== before || before.status?.ended == true) return true
        if (status == ApprovalStatus.Pending) {
            if (before.decision == ApprovalDecision.AlreadyAnswered) return false
            if (before.status == null) current.value = before.copy(status = status)
        } else {
            current.value = ApprovalView(status)
        }
        return true
    }

    fun resolve(approve: Boolean) = submit(approve, vault = false) { send(approve) }

    fun clearVaultFailure() {
        current.value = current.value.copy(vaultFailure = null)
    }

    /** The grant itself answers the approval. Never follow it with a separate approve request. */
    fun grant(action: suspend () -> Unit) = submit(approve = true, vault = true, action)

    private fun submit(approve: Boolean, vault: Boolean, action: suspend () -> Unit) {
        val before = current.value
        if (before.status != null && before.status != ApprovalStatus.Pending) return
        if (before.decision == ApprovalDecision.Sending || before.decision == ApprovalDecision.AlreadyAnswered) return
        current.value = ApprovalView(before.status, ApprovalDecision.Sending)
        scope.launch {
            try {
                action()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (current.value.decision != ApprovalDecision.Sending) return@launch
                if (vault) {
                    val problem = VaultFailure.from(e)
                    current.value = ApprovalView(before.status, vaultFailure = problem)
                    if (problem == VaultFailure.Stale) {
                        refresh()
                        readOnce()
                    }
                    return@launch
                }
                val error = decisionFailure(e)
                current.value = ApprovalView(before.status, error)
                if (error != ApprovalDecision.AlreadyAnswered) return@launch
            }
            if (current.value.decision == ApprovalDecision.Sending) {
                current.value = ApprovalView(if (approve) ApprovalStatus.Running else ApprovalStatus.Rejected)
            }
            refresh()
            // The message can trail the decision. As on iOS, check again at 250 ms and one second.
            for (wait in listOf(0L, 250L, 750L)) {
                delay(wait)
                if (current.value.status?.ended == true) break
                readOnce()
            }
        }
    }
}
