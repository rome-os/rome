package cc.romeos.mobile.settings

import cc.romeos.mobile.net.ConnectAction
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
    private val opened = java.util.Collections.synchronizedList(mutableListOf<String>())
    private var closed = 0

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = when {
                    path == "/api/connections" && request.method == "GET" -> {
                        val accounts = if (connected) """[{"id":"c-li","handle":"Ray","status":{"state":"working"}}]""" else "[]"
                        """{"kinds":[
                        {"kind":"github_app","name":"GitHub","status":{"state":"broken"},"accounts":[{"id":"c-gh","status":{"state":"broken"}}]},
                        {"kind":"linkedin","name":"LinkedIn","connect":{"start":"/api/connections/linkedin/start"},"accounts":$accounts${if (connected) ""","status":{"state":"working"}""" else ""}},
                        {"kind":"composio:notion","name":"Notion","origin":"composio","connect":{"unavailable":"Sign in first."},"accounts":[]},
                        {"kind":"email","name":"Email","status":{"state":"working"},"accounts":[{"id":"c-mail","status":{"state":"working"}}]}]}"""
                    }
                    path == "/api/connections/linkedin/start" -> """{"cid":"s1","state":{"status":"awaiting-redirect","url":"/oauth/linkedin"}}"""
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
            it.browser = object : ConnectBrowser {
                override fun open(url: String) {
                    opened += url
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
        assertFalse(state.composioReady)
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

    @Test fun theListIsReadSoonerOnlyWhileAnAccountIsBeingChecked() = runTest {
        var now = 0L
        val origin = "http://127.0.0.1:${server.port}"
        val store = ServiceConnections(InstanceApi(InstanceSession(origin, "tok", renew = { null })), backgroundScope, origin, pause = {}, now = { now })
        store.load()
        assertEquals(ServiceConnections.REFRESH_INTERVAL, store.nextRead())
    }
}
