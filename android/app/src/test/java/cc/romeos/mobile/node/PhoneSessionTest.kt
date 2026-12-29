package cc.romeos.mobile.node

import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class PhoneSessionTest {
    private val events = CopyOnWriteArrayList<String>()

    /** The last request of a session that ends: one a cancel cannot take back. */
    private var request = CompletableDeferred(Unit)

    private fun TestScope.session() = PhoneSession<String>(backgroundScope) { rome ->
        events += "start $rome"
        try {
            awaitCancellation()
        } finally {
            withContext(NonCancellable) { request.await() }
            events += "stop $rome"
        }
    }

    @Test fun theNextRomeStartsOnlyOnceTheLastOnesRequestsAreOver() = runTest {
        val session = session()
        session.follow("a")
        session.follow("a")
        runCurrent()
        request = CompletableDeferred()
        session.follow("b")
        session.follow("c")
        runCurrent()
        assertEquals(listOf("start a"), events)
        request.complete(Unit)
        runCurrent()
        // The one replaced while it waited never ran.
        assertEquals(listOf("start a", "stop a", "start c"), events)
        session.follow(null)
        runCurrent()
        assertEquals("stop c", events.last())
    }

    @Test fun theFarewellComesAfterTheLastRequestAndBeforeTheNextSignIn() = runTest {
        val session = session()
        session.follow("a")
        runCurrent()
        request = CompletableDeferred()
        session.end { events += "farewell" }
        session.follow("b")
        runCurrent()
        assertEquals(listOf("start a"), events)
        request.complete(Unit)
        runCurrent()
        assertEquals(listOf("start a", "stop a", "farewell", "start b"), events)
    }
}
