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
    /** What the list answers, one after another, the last one again and again; empty for the usual list. */
    private val lists = java.util.concurrent.ConcurrentLinkedDeque<String>()
    @Volatile private var listsRead = 0
    /** The guardian comes back to the app as soon as the page opens. */
    @Volatile private var comesBack = false

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = when {
                    listFails -> return MockResponse.Builder().code(503).body("{}").build()
                    lists.isNotEmpty() && path == "/api/connections" -> {
                        listsRead++
                        if (lists.size > 1) lists.poll() else lists.peek()
                    }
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

    private fun store(scope: CoroutineScope, pause: suspend (Long) -> Unit = {}): ServiceConnections {
        val origin = "http://127.0.0.1:${server.port}"
        return ServiceConnections(InstanceApi(InstanceSession(origin, "tok", renew = { null })), scope, origin, pause = pause).also {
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

    private val site = """"reach":{"of":"repositories","parts":[{"chosen":{"names":["site"],"more":0}}]}"""
    private val both = """"reach":{"of":"repositories","parts":[{"chosen":{"names":["site","api"],"more":0}}]}"""
    private val working = """"status":{"state":"working"}"""

    private fun github(fields: String) = """{"kinds":[{"kind":"github_app","name":"GitHub","accounts":[{"id":"g-1",$fields}]}]}"""

    private fun waiting(vararg logins: String) = """"status":{"state":"needs-setup","settings":[${logins.joinToString(",") { """{"id":"github-app.permissions.organization","params":{"login":"$it"},"text":"Approve","url":"https://github.com/$it"}""" }}]}"""

    private fun page(vararg answers: String, pause: suspend (Long) -> Unit = {}, block: suspend (ServiceConnections, ConnectionAccount) -> Unit) = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        lists += answers
        val store = store(scope, pause)
        store.load()
        block(store, store.state.value.account("github_app")!!)
        scope.cancel()
    }

    private suspend fun until(within: Long = 5_000, met: () -> Boolean) = withTimeout(within) { while (!met()) delay(5) }

    /** Another owner's approval and other repositories leave the page open, as does an account still being checked. */
    @Test fun aSettingsPageClosesOnlyOnceItsOwnSettingIsDone() =
        page(github("${waiting("acme", "rome")},$site"), github("${waiting("acme")},$both"), github("""$working,"checking":true"""), github("$working,$both")) { store, account ->
            val acme = (account.status as ConnectionStatus.NeedsSetup).settings.first()
            store.openPage(acme.url!!, account, acme)
            until { closed == 1 }
            assertEquals(listOf("https://github.com/acme"), opened)
            assertEquals(4, listsRead)
        }

    /** A page of choices is the guardian's to close, and the list is then read until it shows what they chose. */
    @Test fun aPageOfChoicesStaysUntilTheGuardianIsBack() = page(github("$working,$site"), github("$working,$site"), github("$working,$both"), pause = { delay(5) }) { store, account ->
        store.openPage("https://github.com/x", account)
        delay(100)
        assertEquals(1, listsRead)
        store.returned()
        until { store.state.value.account("github_app")?.reach != account.reach }
        assertEquals(3, listsRead)
        assertEquals(0, closed)
    }

    /** Choosing Notion's pages, by signing in again, may take minutes; running out of them leaves the account connected with nothing to say. */
    @Test fun choosingTakesItsTimeAndEndsQuietly() = page(github(working)) { store, account ->
        steps += """{"status":"awaiting-redirect","url":"/oauth/github"}"""
        val key = "github_app#g-1#reach"
        store.start(ConnectAction.Start("/api/connections/c-gh/start"), key, choosingFor = account)
        assertTrue(store.state.value.connecting("github_app"))
        // Hundreds of requests: a slow machine needs longer than the other tests.
        until(within = 60_000) { !store.state.value.connecting("github_app") }
        assertNull(store.state.value.phases[key])
        assertEquals(SetupRunner.INSTALL_ATTEMPTS, stepsRead)
    }

    /** A page keeps the account a reconnect replaced until the list holds the new one, so it is never empty between. */
    @Test fun aPageShowsItsAccountThroughAReconnect() {
        fun state(vararg ids: String) = ServiceConnections.State(kinds = listOf(ConnectionKind("google", "Gmail", accounts = ids.map { ConnectionAccount(it) })), replaced = mapOf("m-1" to "m-3"))
        assertEquals("m-1", state("m-1", "m-2").account("google#m-1")?.id)
        assertEquals("m-3", state("m-3", "m-2").account("google#m-1")?.id)
        assertFalse(state("m-2").lists("google#m-1"))
        assertTrue(state("m-2").lists("google"))
        assertNull(state("m-1", "m-2").account("google"))
        assertEquals("m-2", state("m-2").account("google")?.id)
    }
}
