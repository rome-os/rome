package cc.romeos.mobile.settings

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ClaudeLoginTest {
    private val server = MockWebServer()
    private val sent = mutableListOf<String>()
    private var closedBySocket: (() -> Unit)? = null
    private var onText: ((String) -> Unit)? = null
    private var socketClosed = false

    private val opener = LoginSocketOpener { text, closed ->
        onText = text
        closedBySocket = closed
        object : LoginSocket {
            override fun send(text: String): Boolean {
                sent += text
                return true
            }

            override fun close() {
                socketClosed = true
            }
        }
    }

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    @Test fun theSignInPageComesThenARefusedCodeThenTheAccount() = runTest {
        val login = ClaudeLogin(api(), backgroundScope, opener, prepareTimeoutMillis = 60_000, pollMillis = 60_000)
        login.start()
        assertEquals(ClaudeLogin.Phase.Preparing, login.state.value.phase)
        login.handle("""{"type":"output","data":"Browser didn't open?"}""")
        login.handle("""{"type":"auth_url","url":"https://claude.ai/oauth/authorize?x=1"}""")
        assertEquals(ClaudeLogin.Phase.Ready("https://claude.ai/oauth/authorize?x=1"), login.state.value.phase)
        login.submit("  bad  ")
        assertEquals("""{"type":"submit_code","code":"bad"}""", sent.single())
        assertTrue(login.state.value.phase is ClaudeLogin.Phase.Submitting)
        login.handle("""{"type":"auth_error","message":"Invalid code"}""")
        assertTrue(login.state.value.codeRejected)
        assertEquals(ClaudeLogin.Phase.Ready("https://claude.ai/oauth/authorize?x=1"), login.state.value.phase)
        server.enqueue(MockResponse.Builder().code(200).body("""{"claude":{"loggedIn":true}}""").build())
        login.checkOnce()
        assertEquals(ClaudeLogin.Phase.Connected, login.state.value.phase)
        assertTrue(socketClosed)
        assertEquals("/api/ai-tools/refresh", server.takeRequest().url.encodedPath)
    }

    @Test fun aSignInPageThatNeverComesTimesOut() = runTest {
        val login = ClaudeLogin(api(), backgroundScope, opener, prepareTimeoutMillis = 25_000, pollMillis = 600_000)
        login.start()
        advanceTimeBy(25_001)
        runCurrent()
        assertEquals(ClaudeLogin.Phase.Failed(ClaudeLogin.Failure.TimedOut), login.state.value.phase)
        assertTrue(socketClosed)
    }

    @Test fun theServersErrorIsSaid() = runTest {
        val login = ClaudeLogin(api(), backgroundScope, opener)
        login.start()
        login.handle("""{"type":"error","message":"Session timed out (5 min limit)"}""")
        assertEquals(ClaudeLogin.Phase.Failed(ClaudeLogin.Failure.Server("Session timed out (5 min limit)")), login.state.value.phase)
    }

    @Test fun noSocketIsAClosedLogin() = runTest {
        val login = ClaudeLogin(api(), backgroundScope, { _, _ -> null })
        login.start()
        assertEquals(ClaudeLogin.Phase.Failed(ClaudeLogin.Failure.Closed), login.state.value.phase)
        assertFalse(login.state.value.codeRejected)
    }
}
