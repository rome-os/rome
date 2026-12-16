package cc.romeos.mobile.agent

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class TaskLinkStoreTest {
    private val server = MockWebServer()
    /** The store runs on one thread, as on the main thread in the app. */
    private val thread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + thread)
    /** The ids each read asked for. */
    private val reads = CopyOnWriteArrayList<List<String>>()
    /** Each task chat the server knows, by id, as `status` or `status:endReason`. */
    @Volatile private var tasks = mapOf<String, String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val ids = request.url.queryParameter("ids").orEmpty().split(",").filter { it.isNotEmpty() }
                reads += ids
                val found = ids.mapNotNull { id ->
                    tasks[id]?.let { state ->
                        val (status, reason) = state.split(":").let { it[0] to it.getOrNull(1) }
                        """{"id":"$id","name":"Task $id","status":"$status"${reason?.let { ",\"endReason\":\"$it\"" } ?: ""}}"""
                    }
                }
                return MockResponse.Builder().code(200).body("""{"tasks":[${found.joinToString(",")}]}""").build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        thread.close()
        server.close()
    }

    private fun store() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })).let {
        TaskLinkStore("c1", it, LiveEvents(it, scope), scope)
    }

    private fun on(block: () -> Unit) = runBlocking { withContext(thread) { block() } }

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    @Test fun readsEachTaskChatOnceAndLeavesOthersOwnersOut() {
        tasks = mapOf("t1" to "active", "t2" to "ended:failed")
        val store = store()
        on { store.watch(setOf("t1", "t2", "other")) }
        waitFor { store.info.value.size == 2 }
        assertEquals(listOf(listOf("other", "t1", "t2")), reads.toList())
        assertEquals("Task t1", store.info.value["t1"]?.name)
        assertEquals("failed", store.info.value["t2"]?.endReason)
        // Not the owner's, or none: its link reads as plain text.
        assertNull(store.info.value["other"])

        // Another text drawing the same task chats reads nothing again.
        on { store.watch(setOf("t1")) }
        Thread.sleep(200)
        assertEquals(1, reads.size)
    }

    @Test fun aChangeReadsAgainOnlyTheDrawnTaskChatsItNames() {
        tasks = mapOf("t1" to "active", "t2" to "active", "t3" to "active")
        val store = store()
        on { store.watch(setOf("t1", "t2", "t3")) }
        waitFor { store.info.value.size == 3 }
        on { store.unwatch(setOf("t3")) }

        tasks = mapOf("t1" to "needs_you", "t2" to "active", "t3" to "ended")
        on { store.changed(listOf("t1", "t3")) }
        waitFor { store.info.value["t1"]?.status == "needs_you" }
        // t3 is not drawn: it is read once drawn again.
        assertEquals(listOf("t1"), reads.last())
        assertEquals("active", store.info.value["t3"]?.status)
        on { store.watch(setOf("t3")) }
        waitFor { store.info.value["t3"]?.status == "ended" }
        assertEquals(listOf("t3"), reads.last())

        // A change that names none, from an older server, reads every drawn one.
        on { store.changed(null) }
        waitFor { reads.size == 4 }
        assertEquals(listOf("t1", "t2", "t3"), reads.last())
    }
}
