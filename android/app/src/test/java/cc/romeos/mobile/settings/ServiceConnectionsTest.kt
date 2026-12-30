package cc.romeos.mobile.settings

import cc.romeos.mobile.net.ConnectAction
import cc.romeos.mobile.net.ConnectionAccount
import cc.romeos.mobile.net.ConnectionKind
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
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

class ServiceConnectionsTest {
    private val server = MockWebServer()
    private var connected = false
    private var setupReads = 0
    @Volatile private var listFails = false
    private val opened = java.util.Collections.synchronizedList(mutableListOf<String>())
    private var closed = 0
    /** What the setup of GitHub's reconnect answers, the last one again and again. */
    @Volatile private var steps = java.util.concurrent.ConcurrentLinkedDeque<String>()
    @Volatile private var stepsRead = 0
    /** The guardian comes back to the app as soon as the page opens. */
    @Volatile private var comesBack = false

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = when {
                    listFails -> return MockResponse.Builder().code(503).body("{}").build()
                    path == "/api/connections" && request.method == "GET" -> {
                        val accounts = if (connected) """[{"id":"c-li","handle":"Ray","status":{"state":"working"}}]""" else "[]"
                        """{"kinds":[
                        {"kind":"github_app","name":"GitHub","status":{"state":"broken"},"accounts":[{"id":"c-gh","handle":"ray-dev","status":{"state":"broken"}}]},
                        {"kind":"linkedin","name":"LinkedIn","connect":{"start":"/api/connections/linkedin/start"},"accounts":$accounts${if (connected) ""","status":{"state":"working"}""" else ""}},
                        {"kind":"composio:notion","name":"Notion","origin":"composio","connect":{"unavailable":"Sign in first."},"accounts":[]},
                        {"kind":"email","name":"Email","status":{"state":"working"},"accounts":[{"id":"c-mail","status":{"state":"working"}}]}]}"""
                    }
                    path == "/api/connections/linkedin/start" -> """{"cid":"s1","state":{"status":"awaiting-redirect","url":"/oauth/linkedin"}}"""
                    path == "/api/connections/c-gh/start" -> """{"cid":"s2","state":{"status":"awaiting-redirect","url":"/oauth/github"}}"""
                    path == "/api/setups/s2" -> {
                        stepsRead++
                        connected = true
                        """{"state":${if (steps.size > 1) steps.poll() else steps.peek()}}"""
                    }
                    path == "/api/setups/s1" -> {
                        setupReads++
                        if (setupReads >= 2) {
                            connected = true
                            """{"state":{"status":"done","grant":{"connectionId":"c-li"}}}"""
                        } else {
                            """{"state":{"status":"awaiting-redirect","url":"/oauth/linkedin"}}"""
                        }
                    }
                    path == "/api/connections/c-gh" && request.method == "DELETE" -> return MockResponse.Builder().code(409).body("""{"message":"Still in use"}""").build()
                    path == "/api/connections/c-mail" && request.method == "DELETE" -> """{"ok":true,"warning":"The platform may still hold the access."}"""
                    else -> return MockResponse.Builder().code(404).body("{}").build()
                }
                return MockResponse.Builder().code(200).body(body).build()
            }
        }
        server.start()
    }

    @After fun stop() = server.close()

    private fun store(scope: CoroutineScope): ServiceConnections {
        val origin = "http://127.0.0.1:${server.port}"
        return ServiceConnections(InstanceApi(InstanceSession(origin, "tok", renew = { null })), scope, origin, pause = {}).also {
            val store = it
            it.browser = object : ConnectBrowser {
                override fun open(url: String) {
                    opened += url
                    if (comesBack) store.returned()
                }

                override fun close() {
                    closed++
                }
            }
        }
    }

    @Test fun theListPutsWhatNeedsTheGuardianFirstAndComposioBehindMore() = runTest {
        val store = store(backgroundScope)
        store.load()
        val state = store.state.value
        assertEquals(listOf("github_app", "email", "linkedin"), state.rows.map { it.kind })
        assertEquals(listOf("composio:notion"), state.moreServices.map { it.kind })
    }

    @Test fun aConnectOpensItsPageFollowsTheSetupAndGivesTheAppBack() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = store(scope)
        store.load()
        store.start(ConnectAction.Start("/api/connections/linkedin/start"), "linkedin")
        withTimeout(5_000) { while (store.state.value.phases.containsKey("linkedin") || store.state.value.kind("linkedin")?.status != ConnectionStatus.Working) delay(10) }
        scope.cancel()
        assertEquals(listOf("http://127.0.0.1:${server.port}/oauth/linkedin"), opened)
        assertEquals(1, closed)
        val state = store.state.value
        assertNull(state.phases["linkedin"])
        assertEquals(ConnectionStatus.Working, state.kind("linkedin")?.status)
    }

    private fun follow(name: String, reconnect: String, setup: List<String>, block: suspend (ServiceConnections) -> Unit) = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        steps = java.util.concurrent.ConcurrentLinkedDeque(setup)
        val store = store(scope)
        store.load()
        store.start(ConnectAction.Start("/api/connections/$reconnect/start"), name)
        withTimeout(5_000) { while (store.state.value.phases.containsKey(name)) delay(5) }
        block(store)
        scope.cancel()
    }

    @Test fun aReconnectToAnotherAccountSaysSoOnItsKindsPageOnce() =
        follow("github_app#c-gh", "c-gh", listOf("""{"status":"done","grant":{"connectionId":"c-li","insteadOf":"c-gh"}}""")) { store ->
            assertEquals(mapOf("github_app" to OtherAccount("Ray", "ray-dev")), store.state.value.otherAccounts)
            assertEquals("c-gh", store.state.value.current("c-gh"))
            store.dismissOtherAccount("github_app")
            assertTrue(store.state.value.otherAccounts.isEmpty())
        }

    /** The last look finds a reconnect that finished just before: the page on the replaced account follows. */
    @Test fun comingBackReadsTheSetupOnceMore() {
        comesBack = true
        follow("github_app#c-gh", "c-gh", listOf("""{"status":"done","grant":{"connectionId":"c-li","ended":"c-gh"}}""")) { store ->
            assertEquals("c-li", store.state.value.current("c-gh"))
            assertTrue(store.state.value.otherAccounts.isEmpty())
        }
    }

    @Test fun comingBackBeforeSigningInStopsWithNoFailure() {
        comesBack = true
        follow("github_app#c-gh", "c-gh", listOf("""{"status":"awaiting-redirect","url":"/oauth/github"}""")) { store ->
            assertNull(store.state.value.phases["github_app#c-gh"])
            assertEquals(1, stepsRead)
        }
    }

    @Test fun aDisconnectSaysWhyItFailedOrWhatTheInstanceWarned() = runTest {
        val store = store(backgroundScope)
        store.load()
        val github = store.state.value.kind("github_app")!!.accounts.single()
        assertFalse(store.disconnect(github, "github_app"))
        assertEquals("Still in use", store.state.value.notes["c-gh"])
        val mail = store.state.value.kind("email")!!.accounts.single()
        assertTrue(store.disconnect(mail, "email"))
        assertEquals("The platform may still hold the access.", store.state.value.afterDisconnect["email"])
        assertFalse(store.leavesPage("email"))
        assertTrue(store.leavesPage("telegram#c1"))
    }

    @Test fun anAccountAReconnectReplacedLeadsToTheNewOne() {
        val state = ServiceConnections.State(replaced = mapOf("a" to "b", "b" to "c"))
        assertEquals("c", state.current("a"))
        assertEquals("z", state.current("z"))
    }

    /** A link names a kind, another way to one, or an account by its id. An account opens its own page only beside others. */
    @Test fun aLinkNamesAKindOrAnAccount() {
        fun account(id: String) = ConnectionAccount(id)
        val state = ServiceConnections.State(
            kinds = listOf(
                ConnectionKind("microsoft", "Outlook", accounts = listOf(account("m-1"), account("m-2"))),
                ConnectionKind("github_app", "GitHub", accounts = listOf(account("g-1")), otherWays = listOf(ConnectionKind("github", "GitHub (whole account)"))),
                ConnectionKind("composio:notion", "Notion", accounts = listOf(account("composio:notion"))),
            ),
            replaced = mapOf("m-0" to "m-2"),
        )
        assertEquals("microsoft", state.pageKey("microsoft"))
        assertEquals("microsoft#m-2", state.pageKey("m-2"))
        assertEquals("microsoft#m-2", state.pageKey("m-0"))
        assertEquals("github_app", state.pageKey("g-1"))
        assertEquals("github_app", state.pageKey("github"))
        assertEquals("composio:notion", state.pageKey("composio:notion"))
        assertNull(state.pageKey("gone"))
        assertNull(ServiceConnections.State().pageKey("microsoft"))
    }

    /** A link's account is not looked up in an older list, so a failed read says so while one shows. */
    @Test fun aFailedReadSaysSoOverAnOlderList() = runTest {
        val store = store(backgroundScope)
        assertTrue(store.load())
        listFails = true
        assertFalse(store.load())
        assertEquals(4, store.state.value.kinds?.size)
    }

    @Test fun theListIsReadSoonerOnlyWhileAnAccountIsBeingChecked() = runTest {
        var now = 0L
        val origin = "http://127.0.0.1:${server.port}"
        val store = ServiceConnections(InstanceApi(InstanceSession(origin, "tok", renew = { null })), backgroundScope, origin, pause = {}, now = { now })
        store.load()
        assertEquals(ServiceConnections.REFRESH_INTERVAL, store.nextRead())
    }
}
