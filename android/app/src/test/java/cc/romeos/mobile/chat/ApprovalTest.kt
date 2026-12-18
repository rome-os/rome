package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ApprovalRecord
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.ui.approvalPage
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ApprovalTest {
    private val reconnects = MutableStateFlow(0)
    private val pending = ApprovalRecord("ap", "pending")
    private val executed = ApprovalRecord("ap", "approved", "succeeded")

    private fun card(json: String): ApprovalPart =
        Part.approval(RomeJson.decodeFromString<JsonObject>(json), "ap")

    @Test fun theCardAndTheSeparateRecordAgree() {
        assertNull(card("{}").status)
        assertNull(card("""{"status":"pending"}""").status)
        assertNull(card("""{"status":"unknown"}""").status)
        for ((status, expected) in mapOf(
            "approved" to ApprovalStatus.Running,
            "executing" to ApprovalStatus.Running,
            "executed" to ApprovalStatus.Executed,
            "failed" to ApprovalStatus.Failed,
            "rejected" to ApprovalStatus.Rejected,
        )) assertEquals(expected, card("""{"status":"$status"}""").status)
        assertEquals(ApprovalStatus.TimedOut, card("""{"status":"rejected","resolvedBy":"rome:task-ended"}""").status)
        assertEquals(ApprovalStatus.Stopped, ApprovalStatus.of(ApprovalRecord("ap", "rejected", resolvedBy = "rome:task-stopped")))
        assertEquals(ApprovalStatus.Executed, ApprovalStatus.of(executed))
        assertEquals(ApprovalStatus.Failed, ApprovalStatus.of(ApprovalRecord("ap", "auto_approved", "failed")))
        assertEquals(ApprovalStatus.Running, ApprovalStatus.of(ApprovalRecord("ap", "approved", "queued")))
    }

    @Test fun onlyVaultApplyNeedsTheWebAndTheLinkOpensTheRightChat() {
        assertTrue(card("""{"actionName":"system:vault_apply"}""").needsPin)
        assertFalse(card("""{"actionName":"mail:send","preview":{"kind":"secret_access"}}""").needsPin)
        val origin = "https://rome.example".toHttpUrl()
        assertEquals("https://rome.example/message", approvalPage(origin, "main-id", true))
        assertEquals("https://rome.example/chat/topic%2F1", approvalPage(origin, "topic/1", false))
    }

    @Test fun aFailedReadRetriesThenWaitsForReconnectAndStopsAtTheEnd() = runTest {
        var reads = 0
        val approval = Approval(this, reconnects, {
            when (++reads) {
                1 -> throw IOException()
                2 -> pending
                else -> executed
            }
        }, {}) {}
        backgroundScope.launch { approval.watch(null) }
        runCurrent()
        assertNull(approval.view.value.status)
        advanceTimeBy(60_000)
        assertEquals(2, reads)
        assertEquals(ApprovalStatus.Pending, approval.view.value.status)
        reconnects.value++
        runCurrent()
        assertEquals(ApprovalStatus.Executed, approval.view.value.status)
        reconnects.value++
        runCurrent()
        assertEquals(3, reads)
    }

    @Test fun aLiveEditWinsOverAnOlderReadAndASettledCardNeedsNoRead() = runTest {
        val reply = CompletableDeferred<ApprovalRecord>()
        var reads = 0
        val approval = Approval(this, reconnects, { reads++; reply.await() }, {}) {}
        backgroundScope.launch { approval.watch(null) }
        runCurrent()
        approval.watch(ApprovalStatus.Failed)
        reply.complete(pending)
        runCurrent()
        assertEquals(1, reads)
        assertEquals(ApprovalStatus.Failed, approval.view.value.status)
    }

    @Test fun anAcceptedDecisionClosesBothButtonsEvenIfTheReadStillSaysPending() = runTest {
        var posts = 0
        var refreshes = 0
        var reads = 0
        val approval = Approval(this, reconnects, { if (++reads < 3) pending else executed }, { posts++ }) { refreshes++ }
        approval.resolve(true)
        approval.resolve(false)
        runCurrent()
        assertEquals(ApprovalStatus.Running, approval.view.value.status)
        approval.resolve(true)
        advanceTimeBy(1_001)
        assertEquals(1, posts)
        assertEquals(1, refreshes)
        assertEquals(ApprovalStatus.Executed, approval.view.value.status)
    }

    @Test fun onlyAnExplicitPinErrorSendsAnApprovalToTheWeb() = runTest {
        for ((failure, expected) in listOf(
            IOException() to ApprovalDecision.Failed,
            ApiException(403, "") to ApprovalDecision.Forbidden,
            ApiException(422, "{}") to ApprovalDecision.Failed,
            ApiException(422, """{"code":"pin_required"}""") to ApprovalDecision.NeedsPin,
        )) {
            val approval = Approval(this, reconnects, { pending }, { if (it) throw failure }) {}
            approval.resolve(true)
            runCurrent()
            assertEquals(expected, approval.view.value.decision)
            approval.resolve(false)
            runCurrent()
            assertEquals(ApprovalStatus.Rejected, approval.view.value.status)
        }
    }

    @Test fun aLiveOutcomeIsFinalEvenIfThePressFailsLater() = runTest {
        val reply = CompletableDeferred<Unit>()
        val approval = Approval(this, reconnects, { pending }, { reply.await() }) {}
        approval.resolve(false)
        runCurrent()
        approval.watch(ApprovalStatus.Executed)
        reply.completeExceptionally(IOException())
        runCurrent()
        assertEquals(ApprovalView(ApprovalStatus.Executed), approval.view.value)
    }

    @Test fun aConflictReadsTheDecisionMadeElsewhere() = runTest {
        val approval = Approval(this, reconnects, { executed }, { throw ApiException(409, "") }) {}
        approval.resolve(false)
        runCurrent()
        assertEquals(ApprovalStatus.Executed, approval.view.value.status)
    }
}
