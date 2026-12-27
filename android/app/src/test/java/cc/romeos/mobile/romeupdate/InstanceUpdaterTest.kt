package cc.romeos.mobile.romeupdate

import cc.romeos.mobile.net.ApiException
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The open instance, as a test sets it. A null release is an instance that cannot be reached. */
private class FakeBackend(
    var release: String? = "1.1.300",
    var reachable: Boolean = true,
    var check: Result<UpgradeCheck> = Result.success(UpgradeCheck(upgradeAvailable = false)),
    var startError: Exception? = null,
    /** How long Rome Cloud takes to accept an upgrade. */
    var startMillis: Long = 0,
) : UpgradeBackend {
    val started = mutableListOf<String>()
    var releaseReads = 0

    override suspend fun release(): String? {
        releaseReads += 1
        if (!reachable) throw IOException("restarting")
        return release
    }

    override suspend fun upgradeCheck(): UpgradeCheck = check.getOrThrow()

    override suspend fun startUpgrade(target: String): UpgradeStarted {
        if (startMillis > 0) kotlinx.coroutines.delay(startMillis)
        startError?.let { throw it }
        started += target
        return UpgradeStarted("upgrading", target)
    }

    fun behind(current: String, latest: String) {
        release = current
        check = Result.success(UpgradeCheck(UpgradeCheck.Release(current), UpgradeCheck.Release(latest), upgradeAvailable = true))
    }
}

private class MemoryKeep : UpdateKeep {
    val values = mutableMapOf<String, String>()
    override fun get(key: String) = values[key]
    override fun set(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class InstanceUpdaterTest {
    private val minimums = UpdateGate.Minimums(blocking = "1.1.247", background = "1.1.270")

    private fun TestScope.updater(keep: UpdateKeep = MemoryKeep(), scope: CoroutineScope = backgroundScope) =
        InstanceUpdater(scope, keep, minimums, pollMillis = 5_000, almostDoneMillis = 800, now = { testScheduler.currentTime })

    private val InstanceUpdater.now get() = status.value

    @Test fun aSupportedInstanceIsOnlyOffered() = runTest {
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        assertFalse(updater.now.blocking)
        assertEquals(RowState.Offered("1.1.300"), updater.now.rowState)
        assertNull(updater.now.pageVariant)
    }

    @Test fun anUpToDateInstanceShowsNothing() = runTest {
        val updater = updater()
        updater.attach(FakeBackend(), "i1")
        assertEquals(RomeUpdateState.UpToDate, updater.now.state)
        assertFalse(updater.now.blocking)
        assertNull(updater.now.rowState)
    }

    @Test fun anOptionalUpgradeRunsInTheBackground() = runTest {
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        val keep = MemoryKeep()
        val updater = updater(keep)
        var finished: Boolean? = null
        updater.onFinished = { finished = it }
        updater.attach(backend, "i1")
        updater.updateInBackground()
        assertEquals(listOf("1.1.300"), backend.started)
        assertFalse(updater.now.blocking)
        assertEquals(RowState.Updating("1.1.300"), updater.now.rowState)
        assertTrue(keep.values["pendingUpgrade.i1"]!!.contains("\"background\":true"))

        // It restarts: the row says so.
        backend.reachable = false
        advanceTimeBy(5_001)
        assertEquals(UpdateGate.Progress.Restarting, updater.now.progress)

        // Back on the target: the row leaves, and the composer has its line once.
        backend.reachable = true
        backend.release = "1.1.300"
        advanceTimeBy(5_001)
        assertEquals(UpdateGate.Progress.AlmostDone, updater.now.progress)
        advanceTimeBy(1_000)
        assertEquals(true, finished)
        assertNull(updater.now.rowState)
        assertEquals("1.1.300", updater.now.updatedInBackgroundTo)
        assertNull(keep.values["pendingUpgrade.i1"])
        updater.clearUpdated()
        assertNull(updater.now.updatedInBackgroundTo)
    }

    @Test fun belowTheBlockingMinimumThePageBlocksBeforeDuringAndAfter() = runTest {
        val backend = FakeBackend().apply { behind("1.1.100", "1.1.300") }
        val updater = updater()
        var finished: Boolean? = null
        updater.onFinished = { finished = it }
        updater.attach(backend, "i1")
        assertTrue(updater.now.blocking)
        assertEquals(PageVariant.Blocking, updater.now.pageVariant)
        assertFalse(updater.now.canClose)
        assertNull(updater.now.rowState)
        // The drawer never starts a release the app needs.
        updater.updateInBackground()
        assertTrue(backend.started.isEmpty())
        updater.updateNow()
        assertTrue(updater.now.blocking)
        assertNull(updater.now.rowState)
        backend.release = "1.1.300"
        advanceTimeBy(6_000)
        assertEquals(false, finished)
        assertFalse(updater.now.blocking)
        assertNull(updater.now.updatedInBackgroundTo)
    }

    @Test fun anUpgradeFromThePageStaysOnThePage() = runTest {
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateNow()
        assertTrue(updater.now.blocking)
        assertNull(updater.now.rowState)
    }

    @Test fun theBackgroundPageHandsOverToTheDrawer() = runTest {
        val backend = FakeBackend().apply { behind("1.1.260", "1.1.300") }
        val keep = MemoryKeep()
        val updater = updater(keep)
        updater.attach(backend, "i1")
        assertEquals(PageVariant.Background, updater.now.pageVariant)
        assertTrue(updater.now.blocking)
        updater.updateFromBackgroundPage()
        assertFalse(updater.now.blocking)
        assertEquals(RowState.Updating("1.1.300"), updater.now.rowState)
        assertEquals("1.1.300", keep.values["updateHandedOver.i1"])
    }

    @Test fun theHandoverSurvivesARelaunch() = runTest {
        val keep = MemoryKeep().apply { values["updateHandedOver.i1"] = "1.1.300" }
        val updater = updater(keep)
        updater.attach(FakeBackend().apply { behind("1.1.260", "1.1.300") }, "i1")
        // Not asked again for that release: only the drawer offers it.
        assertNull(updater.now.pageVariant)
        assertFalse(updater.now.blocking)
        assertEquals(RowState.Offered("1.1.300"), updater.now.rowState)
        // A newer one is asked for again.
        updater.attach(FakeBackend().apply { behind("1.1.260", "1.1.301") }, "i1")
        assertEquals(PageVariant.Background, updater.now.pageVariant)
    }

    @Test fun anOldInstanceIsHeldBeforeRomeCloudAnswers() = runTest {
        val backend = FakeBackend(release = "1.1.100", check = Result.failure(ApiException(503, """{"error":"pantheon_unconfigured"}""")))
        val updater = updater()
        updater.attach(backend, "i1")
        assertEquals(RomeUpdateState.Unsupported("1.1.100"), updater.now.state)
        assertTrue(updater.now.blocking)
        assertTrue(updater.now.belowMinimum)
        // Try again reads the instance again.
        backend.release = "1.1.300"
        updater.check()
        assertFalse(updater.now.blocking)
    }

    @Test fun anOfflineTryAgainKeepsAnOldRomeHeld() = runTest {
        val backend = FakeBackend(release = "1.1.100", check = Result.failure(ApiException(503, """{"error":"pantheon_unconfigured"}""")))
        val updater = updater()
        updater.attach(backend, "i1")
        assertEquals(RomeUpdateState.Unsupported("1.1.100"), updater.now.state)
        // Try again with no connection: neither the Rome nor Rome Cloud answers.
        backend.reachable = false
        backend.check = Result.failure(IOException("offline"))
        updater.check()
        assertEquals(RomeUpdateState.Unsupported("1.1.100"), updater.now.state)
        assertTrue(updater.now.blocking)
        // Back online on a new enough release: only an answer lets Chat through.
        backend.reachable = true
        backend.release = "1.1.300"
        updater.check()
        assertFalse(updater.now.blocking)
    }

    @Test fun aRomeWhoseReleaseWasNeverReadIsNotHeld() = runTest {
        val backend = FakeBackend(reachable = false, check = Result.failure(IOException("offline")))
        val updater = updater()
        updater.attach(backend, "i1")
        assertEquals(RomeUpdateState.Unknown("network"), updater.now.state)
        assertFalse(updater.now.blocking)
    }

    @Test fun anUpdateGoesOnAfterThePageThatStartedItCloses() = runTest {
        val backend = FakeBackend(startMillis = 3_000).apply { behind("1.1.260", "1.1.300") }
        val keep = MemoryKeep()
        val updater = updater(keep)
        updater.attach(backend, "i1")
        // The page's own scope, cancelled as it fades out right after Update in background.
        val page = CoroutineScope(StandardTestDispatcher(testScheduler) + Job())
        page.launch { updater.perform { updateFromBackgroundPage() } }
        runCurrent()
        assertFalse(updater.now.blocking)
        page.cancel()
        advanceTimeBy(3_100)
        assertEquals(listOf("1.1.300"), backend.started)
        assertEquals(RowState.Updating("1.1.300"), updater.now.rowState)
        assertTrue(keep.values.containsKey("pendingUpgrade.i1"))
    }

    @Test fun anUnversionedBuildNeverBlocks() = runTest {
        val backend = FakeBackend(release = null, check = Result.failure(ApiException(503, """{"error":"unversioned_build"}""")))
        val updater = updater()
        updater.attach(backend, "i1")
        assertEquals(RomeUpdateState.Unknown("unversioned_build"), updater.now.state)
        assertFalse(updater.now.blocking)
    }

    @Test fun aFailedStartShowsInTheRowAndRetryStartsTheSameRelease() = runTest {
        val backend = FakeBackend(startError = ApiException(502, """{"error":"pantheon_unreachable"}""")).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateInBackground()
        val failure = RomeUpdateFailure.Start("1.1.290", "1.1.300", UpdateGate.StartFailure.Unreachable)
        assertEquals(RowState.Failed(failure), updater.now.rowState)
        assertFalse(updater.now.blocking)
        backend.startError = null
        updater.retryInBackground()
        assertEquals(listOf("1.1.300"), backend.started)
        assertEquals(RowState.Updating("1.1.300"), updater.now.rowState)
    }

    @Test fun retryNeverStartsAnUnconfirmedRelease() = runTest {
        val backend = FakeBackend(startError = ApiException(502, """{"error":"pantheon_unreachable"}""")).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateInBackground()
        backend.startError = null
        backend.behind("1.1.290", "1.1.301")
        updater.retryInBackground()
        assertTrue(backend.started.isEmpty())
        assertEquals(RowState.Offered("1.1.301"), updater.now.rowState)
    }

    @Test fun aRetryThatCannotCheckKeepsTheRow() = runTest {
        val backend = FakeBackend(startError = IOException("offline")).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateInBackground()
        backend.check = Result.failure(IOException("offline"))
        updater.retryInBackground()
        assertTrue(updater.now.rowState is RowState.Failed)
        assertFalse(updater.now.retrying)
    }

    @Test fun aFailedOfferedUpdateCanBeClosed() = runTest {
        val backend = FakeBackend(startError = ApiException(500, "{}")).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateNow()
        assertTrue(updater.now.blocking)
        assertTrue(updater.now.canClose)
        updater.closePage()
        assertFalse(updater.now.blocking)
        assertEquals(RowState.Offered("1.1.300"), updater.now.rowState)
    }

    @Test fun aNewerReleaseAsksAgain() = runTest {
        val backend = FakeBackend(startError = ApiException(409, """{"error":"target_not_latest"}""")).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        backend.behind("1.1.290", "1.1.301")
        updater.updateNow()
        assertEquals(RomeUpdateState.Required("1.1.290", "1.1.301", latestChanged = true), updater.now.state)
    }

    @Test fun aRelaunchResumesWaitingAndFinishesOnce() = runTest {
        val keep = MemoryKeep()
        val first = updater(keep)
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        first.attach(backend, "i1")
        first.updateInBackground()
        first.reset()

        // The next launch: the instance still answers on the old release.
        var finishes = 0
        val second = updater(keep)
        second.onFinished = { finishes += 1 }
        second.attach(backend, "i1")
        assertEquals(RowState.Updating("1.1.300"), second.now.rowState)
        backend.release = "1.1.300"
        advanceTimeBy(20_000)
        assertEquals(1, finishes)
        assertEquals("1.1.300", second.now.updatedInBackgroundTo)
    }

    @Test fun aRememberedTargetIsDroppedWhenTheCheckSaysUpToDate() = runTest {
        val keep = MemoryKeep()
        val first = updater(keep)
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        first.attach(backend, "i1")
        first.updateInBackground()
        first.reset()
        // Updated elsewhere to another release meanwhile, which Rome Cloud calls current.
        backend.release = "1.1.290"
        backend.check = Result.success(UpgradeCheck(UpgradeCheck.Release("1.1.290"), UpgradeCheck.Release("1.1.290"), upgradeAvailable = false))
        val second = updater(keep)
        second.attach(backend, "i1")
        runCurrent()
        assertFalse(second.now.isUnderway)
        assertNull(keep.values["pendingUpgrade.i1"])
        // Only the target answering is said as reached.
        assertNull(second.now.updatedInBackgroundTo)
    }

    @Test fun aRolledBackUpgradeFailsEarly() = runTest {
        val backend = FakeBackend().apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        var looks = 0
        updater.cloudStatus = { looks += 1; "running" }
        updater.attach(backend, "i1")
        updater.updateInBackground()
        // Still on the old release, and Rome Cloud no longer holds it as upgrading: two looks end it.
        advanceTimeBy(30_000)
        assertEquals(RowState.Failed(RomeUpdateFailure.RolledBack("1.1.300", "1.1.290")), updater.now.rowState)
        assertTrue(looks >= 2)
    }

    @Test fun anUpgradeThatNeverLandsTimesOut() = runTest {
        val backend = FakeBackend(reachable = true).apply { behind("1.1.290", "1.1.300") }
        val updater = updater()
        updater.attach(backend, "i1")
        updater.updateNow()
        backend.reachable = false
        advanceTimeBy(UpdateGate.UPGRADE_TIMEOUT_MILLIS + 10_000)
        assertEquals(RomeUpdateState.Failed(RomeUpdateFailure.TimedOut("1.1.300")), updater.now.state)
        assertTrue(updater.now.blocking)
    }

    @Test fun waitingWithNoRomeOpenReconnectsUntilItRuns() = runTest {
        val keep = MemoryKeep()
        val first = updater(keep)
        first.attach(FakeBackend().apply { behind("1.1.290", "1.1.300") }, "i1")
        first.updateInBackground()
        first.reset()

        val second = updater(keep)
        var tries = 0
        assertTrue(second.waitWithoutInstance("i1") { tries += 1 })
        assertEquals("i1", second.waitingInstanceId)
        advanceTimeBy(11_000)
        assertTrue(tries >= 2)
        assertTrue(second.backgroundUpgradePending("i1"))
        // Nothing pending elsewhere.
        assertFalse(second.waitWithoutInstance("i2") {})
    }

    @Test fun resetLeavesNothingForTheNextInstance() = runTest {
        val updater = updater()
        updater.attach(FakeBackend().apply { behind("1.1.100", "1.1.300") }, "i1")
        assertTrue(updater.now.blocking)
        updater.reset()
        assertEquals(RomeUpdateState.Idle, updater.now.state)
        assertFalse(updater.now.blocking)
        updater.attach(FakeBackend(), "i2")
        assertFalse(updater.now.blocking)
    }
}
