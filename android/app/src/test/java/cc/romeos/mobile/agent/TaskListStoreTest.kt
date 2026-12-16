package cc.romeos.mobile.agent

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.TaskRow
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

class TaskListStoreTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    /** What the first page answers now, and what the next ended page answers. */
    @Volatile private var firstPage = ""
    @Volatile private var olderPage = ""
    /** Held until released, so a test can finish a refresh before the older page returns. */
    @Volatile private var olderGate: CountDownLatch? = null

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.url.queryParameter("endedBefore") != null) {
                    olderGate?.await(5, TimeUnit.SECONDS)
                    return MockResponse.Builder().code(200).body(olderPage).build()
                }
                return MockResponse.Builder().code(200).body(firstPage).build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private fun task(id: String, status: String) = """{"kind":"task","task":{"id":"$id","title":"$id","status":"$status"}}"""

    private fun page(vararg groups: String) = """{"chatId":"c1","groups":[${groups.joinToString(",")}]}"""

    private fun group(key: String, vararg items: String, total: Int? = null, cursor: String? = null) =
        """{"key":"$key","items":[${items.joinToString(",")}]${total?.let { ",\"total\":$it" } ?: ""},"nextCursor":${cursor?.let { "\"$it\"" } ?: "null"}}"""

    private fun store() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })).let {
        TaskListStore("c1", it, LiveEvents(it, scope), scope)
    }

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun keys(store: TaskListStore) = store.state.value.groups.flatMap { g -> g.items.map { g.key + ":" + TaskListStore.key(it) } }

    @Test fun anOlderTaskThatIsActiveAgainShowsOnce() {
        firstPage = page(group("ended", task("t1", "ended"), total = 2, cursor = "c1"))
        olderPage = page(group("ended", task("t2", "ended"), total = 2))
        val store = store()
        store.read()
        waitFor { store.state.value.loaded }
        store.loadMore()
        waitFor { keys(store).contains("ended:task:t2") }

        // t2 runs again; the first ended page is the same, so the older page stays read.
        firstPage = page(group("active", task("t2", "active")), group("ended", task("t1", "ended"), total = 1, cursor = "c1"))
        store.read()
        waitFor { keys(store).contains("active:task:t2") }
        val all = keys(store)
        assertEquals(listOf("active:task:t2", "ended:task:t1"), all)
        // Every row once: the list keys its rows by identity.
        assertEquals(all.size, all.map { it.substringAfter(':') }.toSet().size)
    }

    @Test fun anOlderPageFromBeforeARefreshIsDropped() {
        firstPage = page(group("ended", task("t1", "ended"), total = 2, cursor = "c1"))
        olderPage = page(group("ended", task("t2", "ended"), total = 2))
        val store = store()
        store.read()
        waitFor { store.state.value.loaded }

        // The older page waits while a task ends and moves the first page.
        olderGate = CountDownLatch(1)
        store.loadMore()
        waitFor { store.state.value.loadingMore }
        firstPage = page(group("ended", task("t0", "ended"), task("t1", "ended"), total = 3, cursor = "c2"))
        store.read()
        waitFor { keys(store).contains("ended:task:t0") }
        olderGate!!.countDown()
        waitFor { !store.state.value.loadingMore }

        assertEquals(listOf("ended:task:t0", "ended:task:t1"), keys(store))
        // Show more reads on from the new first page.
        assertEquals("c2", store.state.value.groups.single().nextCursor)
    }

    @Test fun olderRowsJoinUnderEndedOnceEach() {
        val t1 = TaskRow.Task(cc.romeos.mobile.net.TaskDto("t1", status = "ended"), null, null)
        val t2 = TaskRow.Task(cc.romeos.mobile.net.TaskDto("t2", status = "ended"), null, null)
        val groups = listOf(cc.romeos.mobile.net.TaskGroup("ended", listOf(t1), 2, "c1"))
        val shown = TaskListStore.withOlderEnded(groups, listOf(t1, t2, t2), "c9")
        assertEquals(listOf("task:t1", "task:t2"), shown.single().items.map(TaskListStore::key))
        assertEquals("c9", shown.single().nextCursor)
    }
}
