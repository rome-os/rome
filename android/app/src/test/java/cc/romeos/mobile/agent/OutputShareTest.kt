package cc.romeos.mobile.agent

import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.ChatOutputsResponse
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.OutputShare
import cc.romeos.mobile.net.RomeJson
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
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

/** An output's share link, as iOS's `ChatOutputsTests` checks it. docs/domains/chats.md#share-link */
class OutputShareTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** What the outputs list answers now, and with what status. */
    @Volatile private var list = ""
    @Volatile private var listStatus = 200
    /** What a share answers, and a revoke's status. */
    @Volatile private var shareStatus = 201
    @Volatile private var shareBody = """{"id":"tok","url":"/share/tok","title":"plan.md","updated":false}"""
    @Volatile private var revokeStatus = 200
    /** Held until released, so a test can let the screen that asked go first. */
    @Volatile private var shareGate: CountDownLatch? = null
    private val requests = CopyOnWriteArrayList<String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                requests += "${request.method} $path ${request.body?.utf8().orEmpty()}".trim()
                return when {
                    path.endsWith("/share") -> shareGate?.await(5, TimeUnit.SECONDS).let { MockResponse.Builder() }.code(shareStatus).body(shareBody).build()
                    request.method == "DELETE" -> MockResponse.Builder().code(revokeStatus).body("{}").build()
                    path.endsWith("/chat/shares") -> MockResponse.Builder().code(200).body(SHARES).build()
                    else -> MockResponse.Builder().code(listStatus).body(list).build()
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    private fun store() = api().let { OutputsStore("c1", it, LiveEvents(it, scope), scope) }

    private fun output(shareable: Boolean? = true, share: String? = null, missing: Boolean = false) =
        """{"id":"o1","kind":"written","name":"plan.md","at":"2026-12-05T09:00:00.000Z","missing":$missing,"contentUrl":"/api/chat/sessions/c1/outputs/o1/content"""" +
            (shareable?.let { ""","shareable":$it""" } ?: "") + (share?.let { ""","share":$it""" } ?: "") + "}"

    private fun outputs(vararg rows: String) = """{"outputs":[${rows.joinToString(",")}]}"""

    private fun decoded(json: String): ChatOutput = RomeJson.decodeFromString(ChatOutputsResponse.serializer(), outputs(json)).outputs.single()

    @Test fun anOutputsShareLinkDecodes() {
        val shared = decoded(output(share = """{"id":"tok","url":"/share/tok","stale":true}"""))
        assertEquals(true, shared.shareable)
        assertEquals(OutputShare("tok", "/share/tok", stale = true), shared.share)
        assertNull(decoded(output(shareable = false, share = "null")).share)
        // A server that shares no files says neither, and the rows get no ⋮.
        val older = decoded(output(shareable = null))
        assertFalse(Outputs.sharesFiles(older))
        assertTrue(Outputs.shareActions(older).isEmpty())
    }

    /**
     * The menu offers what the web's does: Share with no link; Copy share link and Stop sharing
     * once it has one, with Share latest version between them while the file changed since its
     * copy. A file that went keeps Copy and Stop only.
     */
    @Test fun theMenuOffersTheLinksEntriesAsTheWebDoes() {
        var output = decoded(output())
        assertEquals(listOf(OutputShareAction.Share), Outputs.shareActions(output))
        output = output.copy(share = OutputShare("tok", "/share/tok", stale = false))
        assertEquals(listOf(OutputShareAction.CopyLink, OutputShareAction.Stop), Outputs.shareActions(output))
        output = output.copy(share = output.share!!.copy(stale = true))
        assertEquals(listOf(OutputShareAction.CopyLink, OutputShareAction.Update, OutputShareAction.Stop), Outputs.shareActions(output))
        output = output.copy(missing = true)
        assertEquals(listOf(OutputShareAction.CopyLink, OutputShareAction.Stop), Outputs.shareActions(output))
        output = output.copy(share = null)
        assertTrue(Outputs.shareActions(output).isEmpty())
        output = output.copy(missing = false, shareable = false)
        assertTrue(Outputs.shareActions(output).isEmpty())
        assertTrue(Outputs.sharesFiles(output))
    }

    @Test fun sharingAFileMakesItsLinkAndAnswersItWhole() = runBlocking {
        list = outputs(output())
        val store = store()
        store.read().await()
        val url = store.share(store.state.value.outputs.single(), update = false).await()
        assertEquals("http://127.0.0.1:${server.port}/share/tok", url)
        assertTrue(requests.any { it == """POST /api/chat/sessions/c1/outputs/o1/share {"update":false}""" })
        assertTrue(store.state.value.sharing.isEmpty())
    }

    /** A plain Share of a file that got a link meanwhile answers 409 with that link, copied as it is. */
    @Test fun a409CarriesTheLinkTheFileHas() = runBlocking {
        list = outputs(output())
        shareStatus = 409
        shareBody = """{"error":"This file already has a share link","link":{"id":"b","url":"/share/b"}}"""
        val store = store()
        store.read().await()
        val output = store.state.value.outputs.single()
        assertEquals("http://127.0.0.1:${server.port}/share/b", store.share(output, update = false).await())
        // To Share latest version, or without a link, a 409 fails.
        assertNull(store.share(output, update = true).await())
        shareBody = """{"error":"Try again"}"""
        assertNull(store.share(output, update = false).await())
    }

    @Test fun sharingTheLatestVersionKeepsTheAddress() = runBlocking {
        list = outputs(output(share = """{"id":"tok","url":"/share/tok","stale":true}"""))
        shareStatus = 200
        shareBody = """{"id":"tok","url":"/share/tok","title":"plan.md","updated":true}"""
        val store = store()
        store.read().await()
        list = outputs(output(share = """{"id":"tok","url":"/share/tok","stale":false}"""))
        assertEquals("http://127.0.0.1:${server.port}/share/tok", store.share(store.state.value.outputs.single(), update = true).await())
        assertTrue(requests.any { it.endsWith("""{"update":true}""") })
        assertEquals(listOf(OutputShareAction.CopyLink, OutputShareAction.Stop), Outputs.shareActions(store.state.value.outputs.single()))
    }

    /** A share or stop the instance took shows on its row at once, so a list read that fails after it keeps it. */
    @Test fun aDoneChangeStaysWhenTheReadAfterItFails() = runBlocking {
        list = outputs(output())
        val store = store()
        store.read().await()
        listStatus = 503
        store.share(store.state.value.outputs.single(), update = false).await()
        val shared = store.state.value.outputs.single()
        assertEquals(OutputShare("tok", "/share/tok", stale = false), shared.share)
        assertTrue(store.stopSharing(shared).await())
        assertNull(store.state.value.outputs.single().share)
        assertTrue(requests.any { it == "DELETE /api/chat/shares/tok" })
    }

    /**
     * A share runs in the store's scope: the screen that asked can go while it is on its way
     * (its scope cancelled), and the row still gets the link.
     */
    @Test fun aShareEndsAfterTheScreenThatAskedGoes() = runBlocking {
        list = outputs(output())
        val store = store()
        store.read().await()
        val gate = CountDownLatch(1)
        shareGate = gate
        val screen = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val request = store.share(store.state.value.outputs.single(), update = false)
        screen.launch { request.await() }
        assertEquals(setOf("o1"), store.state.value.sharing)
        screen.cancel()
        list = outputs(output(share = """{"id":"tok","url":"/share/tok","stale":false}"""))
        gate.countDown()
        withTimeout(5_000) { while (store.state.value.sharing.isNotEmpty()) delay(20) }
        assertEquals("tok", store.state.value.outputs.single().share?.id)
    }

    /** A link the instance no longer knows was revoked already; any other failure keeps it. */
    @Test fun stopSharingAGoneLinkCountsAsStopped() = runBlocking {
        list = outputs(output(share = """{"id":"tok","url":"/share/tok","stale":false}"""))
        val store = store()
        store.read().await()
        val output = store.state.value.outputs.single()
        revokeStatus = 500
        assertFalse(store.stopSharing(output).await())
        assertEquals("tok", store.state.value.outputs.single().share?.id)
        revokeStatus = 404
        assertTrue(store.stopSharing(output).await())
    }

    /** Settings lists chat and file links and leaves out a kind this build does not know. */
    @Test fun settingsTellsAFileLinkFromAChatLink() = runBlocking {
        val links = api().shares()
        assertEquals(listOf("a", "b", "c"), links.map { it.id })
        assertEquals(listOf(false, true, false), links.map { it.isFile })
    }

    private companion object {
        const val SHARES = """[{"id":"a","title":"Trip","url":"/share/a","createdAt":"2026-12-05T09:00:00.000Z"},""" +
            """{"id":"b","title":"plan.md","url":"/share/b","createdAt":"2026-12-05T09:00:00.000Z","kind":"file"},""" +
            """{"id":"c","title":"Trip","url":"/share/c","createdAt":"2026-12-05T09:00:00.000Z","kind":"chat"},""" +
            """{"id":"d","title":"?","url":"/share/d","createdAt":"2026-12-05T09:00:00.000Z","kind":"board"}]"""
    }
}
