package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ApprovalRecord
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.VaultFailure
import cc.romeos.mobile.net.VaultGrant
import java.io.File
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class VaultGrantTest {
    @Serializable
    private data class Case(val preview: JsonObject, val names: List<String>? = null, val minutes: Int? = null)

    @Test fun onlyCompleteVaultRequestsAllowNativeEntry() {
        val cases = RomeJson.decodeFromString<List<Case>>(File("../../tests/fixtures/vault-grants.json").readText())
        for (case in cases) {
            fun card(action: String) = Part.approval(JsonObject(mapOf(
                "actionName" to JsonPrimitive(action), "preview" to case.preview,
            )), "ap")
            val part = card("system:vault_apply")
            assertTrue(part.needsPin)
            assertEquals(case.toString(), case.names, part.vault?.names)
            assertEquals(case.minutes, part.vault?.ttlMinutes)
            assertNull(card("mail:send").vault)
        }
    }

    @Test fun sixAsciiDigitsIncludingLeadingZeros() {
        assertTrue(VaultGrant.accepts("012345"))
        for (pin in listOf("", "12345", "1234567", "abc123", "１２３４５６")) assertFalse(VaultGrant.accepts(pin))
    }

    @Test fun retryDoesNotSendAnOrdinaryDecisionOrDuplicateTheGrant() = runTest {
        var calls = 0
        val approval = Approval(this, MutableStateFlow(0), { ApprovalRecord("ap", "pending") }, { error("ordinary decision") }) {}
        backgroundScope.launch { approval.watch(null) }
        runCurrent()
        approval.grant { throw ApiException(403, """{"error":"wrong_pin","attemptsLeft":2}""") }
        runCurrent()
        assertEquals(ApprovalView(ApprovalStatus.Pending, vaultFailure = VaultFailure.Wrong(2)), approval.view.value)
        approval.grant { calls++ }
        approval.grant { calls++ }
        runCurrent()
        approval.grant { calls++ }
        runCurrent()
        assertEquals(1, calls)
        assertEquals(ApprovalView(ApprovalStatus.Running), approval.view.value)
    }

    @Test fun aVaultCardCanStillRejectAfterThePinLocks() = runTest {
        val decisions = mutableListOf<Boolean>()
        var record = ApprovalRecord("ap", "pending")
        val approval = Approval(this, MutableStateFlow(0), { record }, { approve ->
            decisions.add(approve)
            record = ApprovalRecord("ap", "rejected")
        }) {}
        backgroundScope.launch { approval.watch(null) }
        runCurrent()
        approval.grant { throw ApiException(423, """{"error":"locked"}""") }
        runCurrent()
        assertEquals(VaultFailure.Locked(null), approval.view.value.vaultFailure)
        approval.resolve(false)
        runCurrent()
        assertEquals(listOf(false), decisions)
        assertEquals(ApprovalView(ApprovalStatus.Rejected), approval.view.value)
    }

    @Test fun aLostGrantReplyReadsTheCommittedApprovalWithoutSendingAnotherPin() = runTest {
        var status = "pending"
        var refreshed = 0
        var grants = 0
        val approval = Approval(this, MutableStateFlow(0), { ApprovalRecord("ap", status) }, { error("unexpected decision") }) { refreshed++ }
        approval.grant {
            grants++
            status = "approved"
            throw IOException("response lost")
        }
        runCurrent()
        assertEquals(1, refreshed)
        assertEquals(1, grants)
        assertEquals(ApprovalView(ApprovalStatus.Running), approval.view.value)
    }

    @Test fun staleRefreshesButMissingPinDoesNotResolve() = runTest {
        var refreshed = 0
        val approval = Approval(this, MutableStateFlow(0), { ApprovalRecord("ap", "rejected") }, {}) { refreshed++ }
        approval.grant { throw ApiException(409, """{"error":"pin_not_set"}""") }
        runCurrent()
        assertEquals(VaultFailure.NotSet, approval.view.value.vaultFailure)
        assertEquals(0, refreshed)
        approval.grant { throw ApiException(409, """{"code":"stale_request"}""") }
        runCurrent()
        assertEquals(1, refreshed)
        assertEquals(ApprovalView(ApprovalStatus.Rejected), approval.view.value)
    }

    @Test fun onlyKnownFailureFieldsReachTheCard() {
        val date = "2026-12-17T10:00:00.000Z"
        assertEquals(VaultFailure.Locked(Instant.parse(date)),
            VaultFailure.from(ApiException(423, """{"error":"locked","lockedUntil":"$date"}""")))
        assertEquals(VaultFailure.Forbidden, VaultFailure.from(ApiException(403, "")))
        assertEquals(VaultFailure.Unconfirmed, VaultFailure.from(IOException("private details")))
        assertEquals(VaultFailure.Unconfirmed, VaultFailure.from(ApiException(408, "")))
        assertEquals(VaultFailure.Unavailable, VaultFailure.from(ApiException(503, "")))
    }
}
