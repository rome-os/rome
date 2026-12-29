package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import cc.romeos.mobile.net.ChatShareFile
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A link of picked turns and its files, as iOS's `ChatShareTests` checks it. docs/domains/chats.md#share-link */
class ShareLinkTest {
    private val server = MockWebServer()

    /** One thread, as the app's own scope runs on the main one. */
    private val main = Dispatchers.Default.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + main)

    @Volatile private var filesStatus = 200
    @Volatile private var shareStatus = 201
    /** Held until released, so a test can act while the link is made. */
    @Volatile private var gate: CountDownLatch? = null
    private val requests = CopyOnWriteArrayList<String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath.removePrefix("/api")
                requests += "${request.method} $path ${request.body?.utf8().orEmpty()}".trim()
                return when {
                    path.endsWith("/share/files") -> MockResponse.Builder().code(filesStatus).body(FILES).build()
                    path.endsWith("/share") -> {
                        gate?.await(5, TimeUnit.SECONDS)
                        MockResponse.Builder().code(shareStatus).body("""{"id":"tok","url":"/share/tok","title":"Trip"}""").build()
                    }
                    else -> MockResponse.Builder().code(200).body("{}").build()
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private val link by lazy { ShareLink("c", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope) }

    private fun test(block: suspend () -> Unit) = runBlocking { withContext(main) { block() } }

    private suspend fun until(done: () -> Boolean) = withTimeout(5_000) { while (!done()) delay(5) }

    private suspend fun listed(vararg turns: String) {
        link.pick(turns.toList())
        until { !link.listing }
    }

    private fun shares() = requests.filter { it.startsWith("POST /chat/sessions/c/share {") }

    @Test fun `the link carries every file that can go but the ones taken off`() = test {
        listed("t1")
        assertEquals(listOf("f1", "f2"), link.included.map { it.id })
        assertEquals(1, link.refused)
        link.toggle(link.files[1])
        link.toggle(link.files[2])
        assertEquals(listOf("f1"), link.included.map { it.id })
        // Another turn picked lists again, and keeps what was taken off.
        listed("t1", "t2")
        link.create("Milo")
        until { link.made != null }
        assertEquals(
            listOf(
                """POST /chat/sessions/c/share/files {"turnIds":["t1"]}""",
                """POST /chat/sessions/c/share/files {"turnIds":["t1","t2"]}""",
                """POST /chat/sessions/c/share {"turnIds":["t1","t2"],"layout":[],"files":["f1"],"agentName":"Milo"}""",
            ),
            requests.toList(),
        )
        assertEquals("Trip", link.made?.title)
        // The next share mode starts with every file again.
        link.begin()
        assertEquals(listOf("f1", "f2"), link.included.map { it.id })
    }

    @Test fun `no link is made while its files are listed, or of no turns`() = test {
        link.pick(listOf("t1"))
        assertTrue(link.listing)
        link.create(null)
        assertFalse(link.creating)
        until { !link.listing }
        link.pick(emptyList())
        link.create(null)
        assertFalse(link.creating || link.listing)
        assertTrue(link.files.isEmpty())
        assertEquals(emptyList<String>(), shares())
    }

    @Test fun `a link made for picks that changed meanwhile is revoked unseen`() = test {
        for (then in listOf(emptyList(), listOf("t1", "t2"))) {
            requests.clear()
            gate = CountDownLatch(1)
            listed("t1")
            link.create(null)
            until { shares().isNotEmpty() }
            // The files hold still while the link is made: it already carries them.
            link.toggle(link.files[0])
            assertTrue(link.carries(link.files[0]))
            link.pick(then)
            assertFalse(link.creating)
            gate?.countDown()
            until { "DELETE /chat/shares/tok" in requests }
            assertNull(link.made)
            assertNull(link.error)
        }
    }

    @Test fun `a link made but not taken yet is revoked when the picks change or share mode ends`() = test {
        for (then in listOf(emptyList(), listOf("t1", "t2"))) {
            requests.clear()
            listed("t1")
            link.create(null)
            until { link.made != null }
            link.pick(then)
            assertNull(link.made)
            until { "DELETE /chat/shares/tok" in requests }
        }
    }

    @Test fun `a link the screen took is kept when share mode ends`() = test {
        listed("t1")
        link.create(null)
        until { link.made != null }
        link.made = null
        link.pick(emptyList())
        delay(200)
        assertTrue(requests.none { it.startsWith("DELETE") })
    }

    @Test fun `a refused link is an error, and a changed file lists the files again`() = test {
        listed("t1")
        shareStatus = 500
        link.create(null)
        until { !link.creating }
        assertEquals(R.string.share_link_failed, link.error)
        shareStatus = 422
        link.create(null)
        until { !link.creating && !link.listing }
        assertEquals(R.string.share_file_changed, link.error)
        assertEquals(2, requests.count { "/share/files" in it })
        assertNull(link.made)
        link.toggle(link.files[0])
        assertNull(link.error)
    }

    @Test fun `a failed list says so, and an instance without files still shares`() = test {
        filesStatus = 500
        listed("t1")
        assertTrue(link.filesFailed)
        filesStatus = 404
        link.listFiles()
        until { !link.listing }
        assertFalse(link.filesFailed)
        link.create(null)
        until { link.made != null }
        assertEquals(listOf("""POST /chat/sessions/c/share {"turnIds":["t1"],"layout":[]}"""), shares())
    }

    @Test fun `files of one name are told apart by folder or place`() {
        val files = listOf(
            ChatShareFile("f1", "a.pdf", link = "/projects/kitchen/plans/a.pdf"),
            ChatShareFile("f2", "a.pdf", link = "/api/assets/0.pdf"),
            ChatShareFile("f3", "a.pdf"),
            ChatShareFile("f4", "b.pdf", link = "/projects/kitchen/b.pdf"),
        )
        assertEquals(
            listOf(ShareLink.SameName.Folder("kitchen/plans"), ShareLink.SameName.Place(2), ShareLink.SameName.Place(3), null),
            files.map { ShareLink.sameNameHint(files, it) },
        )
    }

    private companion object {
        const val FILES = """{"files":[
            {"id":"f1","name":"plan.md","fileKind":"text","size":10,"reason":null},
            {"id":"f2","name":"budget.csv","fileKind":"text","size":20,"reason":null},
            {"id":"f3","name":"notes.md","fileKind":"text","size":null,"reason":"memory"}]}"""
    }
}
