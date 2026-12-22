package cc.romeos.mobile.romeupdate

import cc.romeos.mobile.net.ApiException
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateGateTest {
    private val minimums = UpdateGate.Minimums(blocking = "1.1.247", background = "1.1.270")

    @Test fun theMinimumsAreTheIosAppsAndInOrder() {
        assertEquals("1.1.247", UpdateGate.BLOCKING_MINIMUM)
        assertEquals("1.1.279", UpdateGate.MINIMUM)
        assertTrue(UpdateGate.isSupported(UpdateGate.MINIMUM, UpdateGate.BLOCKING_MINIMUM))
    }

    @Test fun theAppsOwnMinimumsSendAnInstanceBelow1_1_279ToTheBackground() {
        assertEquals(UpdateGate.Tier.Blocking, UpdateGate.tier("1.1.246"))
        assertEquals(UpdateGate.Tier.Background, UpdateGate.tier("1.1.247"))
        assertEquals(UpdateGate.Tier.Background, UpdateGate.tier("1.1.278"))
        assertEquals(UpdateGate.Tier.Supported, UpdateGate.tier("1.1.279"))
    }

    @Test fun theTierFollowsBothMinimums() {
        assertEquals(UpdateGate.Tier.Blocking, UpdateGate.tier("1.1.246", minimums))
        assertEquals(UpdateGate.Tier.Background, UpdateGate.tier("1.1.247", minimums))
        assertEquals(UpdateGate.Tier.Background, UpdateGate.tier("1.1.269", minimums))
        assertEquals(UpdateGate.Tier.Supported, UpdateGate.tier("1.1.270", minimums))
        assertEquals(UpdateGate.Tier.Supported, UpdateGate.tier("1.2.0", minimums))
        // Unknown or unreadable: never held against the instance.
        assertEquals(UpdateGate.Tier.Supported, UpdateGate.tier(null, minimums))
        assertEquals(UpdateGate.Tier.Supported, UpdateGate.tier("dev", minimums))
    }

    @Test fun versionsReadAsReleases() {
        assertTrue(UpdateGate.isSupported("v1.1.270", "1.1.270"))
        assertTrue(UpdateGate.isSupported("1.1.270-rc.1", "1.1.270"))
        assertFalse(UpdateGate.isSupported("1.1", "1.1.1"))
        assertTrue(UpdateGate.isSupported("1.1.0", "1.1"))
        assertEquals(listOf(1, 1, 185), UpdateGate.numbers("v1.1.185"))
        assertNull(UpdateGate.numbers("main"))
    }

    @Test fun blocksOnlyWhenANewerReleaseIsAvailable() {
        val behind = UpgradeCheck(UpgradeCheck.Release("1.1.200"), UpgradeCheck.Release("1.1.300"), upgradeAvailable = true)
        assertEquals(UpdateGate.Verdict.Required("1.1.200", "1.1.300"), UpdateGate.verdict(Result.success(behind)))
        assertEquals(UpdateGate.Verdict.UpToDate, UpdateGate.verdict(Result.success(behind.copy(upgradeAvailable = false))))
        assertEquals(UpdateGate.Verdict.UpToDate, UpdateGate.verdict(Result.success(behind.copy(latest = UpgradeCheck.Release("1.1.200")))))
        assertEquals(UpdateGate.Verdict.Unknown("no_latest_version"), UpdateGate.verdict(Result.success(behind.copy(latest = UpgradeCheck.Release(" ")))))
    }

    @Test fun neverBlocksWhenTheCheckCannotDecide() {
        assertEquals(UpdateGate.Verdict.Unknown("pantheon_unconfigured"), UpdateGate.verdict(Result.failure(ApiException(503, """{"error":"pantheon_unconfigured"}"""))))
        assertEquals(UpdateGate.Verdict.Unknown("server_error"), UpdateGate.verdict(Result.failure(ApiException(500, "boom"))))
        assertEquals(UpdateGate.Verdict.Unknown("network"), UpdateGate.verdict(Result.failure(IOException("offline"))))
    }

    @Test fun pollingEndsOnlyOnTheTargetOrTheTimeout() {
        val since = 1_000L
        assertEquals(UpdateGate.PollOutcome.Done, UpdateGate.pollOutcome("1.1.300", "1.1.300", "1.1.200", since, since + 10))
        assertEquals(UpdateGate.PollOutcome.Wait, UpdateGate.pollOutcome(null, "1.1.300", "1.1.200", since, since + 10))
        assertEquals(UpdateGate.PollOutcome.Wait, UpdateGate.pollOutcome("1.1.200", "1.1.300", "1.1.200", since, since + 10))
        assertEquals(UpdateGate.PollOutcome.TimedOut, UpdateGate.pollOutcome(null, "1.1.300", "1.1.200", since, since + UpdateGate.UPGRADE_TIMEOUT_MILLIS))
        assertEquals(UpdateGate.PollOutcome.MovedOn, UpdateGate.pollOutcome("1.1.301", "1.1.300", "1.1.200", since, since + 10))
        // With no release to start from, another release only waits.
        assertEquals(UpdateGate.PollOutcome.Wait, UpdateGate.pollOutcome("1.1.301", "1.1.300", null, since, since + 10))
    }

    @Test fun whatTheInstanceAnswersDecidesThePhase() {
        assertEquals(UpdateGate.Progress.Restarting, UpdateGate.progress(null, "1.1.300"))
        assertEquals(UpdateGate.Progress.Downloading, UpdateGate.progress("1.1.200", "1.1.300"))
        assertEquals(UpdateGate.Progress.AlmostDone, UpdateGate.progress("1.1.300", "1.1.300"))
    }

    @Test fun onlyAnOverUpgradeOnTheOldReleaseHasFailed() {
        assertTrue(UpdateGate.endedWithoutTarget("running", "1.1.200", "1.1.200"))
        assertTrue(UpdateGate.endedWithoutTarget("unhealthy", "1.1.200", "1.1.200"))
        assertFalse(UpdateGate.endedWithoutTarget("upgrading", "1.1.200", "1.1.200"))
        assertFalse(UpdateGate.endedWithoutTarget("running", null, "1.1.200"))
        assertFalse(UpdateGate.endedWithoutTarget(null, "1.1.200", "1.1.200"))
    }

    @Test fun aRememberedTargetFollowsTheCheck() {
        assertEquals(UpdateGate.PendingDecision.Finished, UpdateGate.pending("1.1.300", UpdateGate.Verdict.UpToDate))
        assertEquals(UpdateGate.PendingDecision.KeepWaiting, UpdateGate.pending("1.1.300", UpdateGate.Verdict.Unknown("network")))
        assertEquals(UpdateGate.PendingDecision.KeepWaiting, UpdateGate.pending("1.1.300", UpdateGate.Verdict.Required("1.1.200", "1.1.300")))
        val newer = UpdateGate.Verdict.Required("1.1.200", "1.1.301")
        assertEquals(UpdateGate.PendingDecision.Stale(newer), UpdateGate.pending("1.1.300", newer))
    }

    @Test fun startFailuresReadAsKinds() {
        assertEquals(UpdateGate.StartFailure.Unreachable, UpdateGate.startFailure(ApiException(502, """{"error":"pantheon_unreachable"}""")))
        assertEquals(UpdateGate.StartFailure.Unconfigured, UpdateGate.startFailure(ApiException(503, """{"error":"pantheon_unconfigured"}""")))
        assertEquals(UpdateGate.StartFailure.Unversioned, UpdateGate.startFailure(ApiException(503, """{"error":"unversioned_build"}""")))
        assertEquals(UpdateGate.StartFailure.Other, UpdateGate.startFailure(ApiException(500, "nope")))
        assertEquals(UpdateGate.StartFailure.Offline, UpdateGate.startFailure(IOException("offline")))
    }

    @Test fun recognizesANewerReleaseRefusal() {
        assertTrue(UpdateGate.isTargetNotLatest(ApiException(409, """{"error":"target_not_latest"}""")))
        assertFalse(UpdateGate.isTargetNotLatest(ApiException(400, """{"error":"target_not_latest"}""")))
        assertFalse(UpdateGate.isTargetNotLatest(ApiException(409, """{"error":"other"}""")))
    }
}
