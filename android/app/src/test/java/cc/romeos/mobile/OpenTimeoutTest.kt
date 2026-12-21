package cc.romeos.mobile

import cc.romeos.mobile.auth.AuthError
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class OpenTimeoutTest {
    @Test fun listingAndOpeningShareTenSecondsAndRetryGetsAnotherTen() = runTest {
        val phase = MutableStateFlow<Phase>(Phase.Connecting(timed = true))
        val timeout = Phase.Failed(AuthError.TimedOut)
        backgroundScope.launch { phase.watchOpenTimeout { phase.value = timeout } }
        advanceTimeBy(6_000)
        phase.value = Phase.Connecting(timed = true)
        advanceTimeBy(3_999)
        assertEquals(Phase.Connecting(timed = true), phase.value)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(timeout, phase.value)

        phase.value = Phase.Connecting(timed = true)
        advanceTimeBy(9_999)
        assertEquals(Phase.Connecting(timed = true), phase.value)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(timeout, phase.value)
    }

    @Test fun aPreviewOrAccountChangeCanKeepConnectingAndAnEarlyResultCancelsTheDeadline() = runTest {
        val phase = MutableStateFlow<Phase>(Phase.Connecting())
        backgroundScope.launch { phase.watchOpenTimeout { error("Unexpected timeout") } }
        advanceTimeBy(30_000)
        val outcomes = listOf(
            Phase.Choosing(emptyList()), Phase.NoRome(Phase.NoRome.Wait.Stopped),
            Phase.Failed(AuthError.Network), Phase.Connecting(), Phase.SignedOut(),
        )
        for (result in outcomes) {
            phase.value = Phase.Connecting(timed = true)
            advanceTimeBy(9_000)
            phase.value = result
            advanceTimeBy(11_000)
            assertEquals(result, phase.value)
        }
    }
}
