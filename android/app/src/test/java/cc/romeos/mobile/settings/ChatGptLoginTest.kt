package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicReference

class ChatGptLoginTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Before fun start() = server.start()

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    private fun ok(body: String) = MockResponse.Builder().code(200).body(body).build()

    @Test fun theCodeShowsThenTheAccountComesIn() = runBlocking {
        server.enqueue(ok("""{"userCode":"K7QX-49PM","verificationUrl":"https://auth.openai.com/codex/device"}"""))
        server.enqueue(ok("""{"codex":{"loggedIn":false},"codexDeviceLogin":{"running":true}}"""))
        server.enqueue(ok("""{"codex":{"loggedIn":true}}"""))
        // Told on the login's own thread, just after its phase: the test waits for both.
        val connected = AtomicReference<AiToolsStatus?>(null)
        val login = ChatGptLogin(api(), scope, pollMillis = 1) { connected.set(it) }
        login.start()
        withTimeout(5_000) {
            login.phase.first { it == ChatGptLogin.Phase.Connected }
            while (connected.get() == null) delay(5)
        }
        assertEquals(true, connected.get()?.codex?.loggedIn)
        assertEquals("/api/ai-tools/codex/device-login/start", server.takeRequest().url.encodedPath)
    }

    @Test fun aLoginTheServerEndsSaysWhy() = runBlocking {
        server.enqueue(ok("""{"userCode":"K7QX-49PM"}"""))
        server.enqueue(ok("""{"codex":{"loggedIn":false},"codexDeviceLogin":{"running":false,"lastError":"expired_token"}}"""))
        val login = ChatGptLogin(api(), scope, pollMillis = 1)
        login.start()
        val failed = withTimeout(5_000) { login.phase.first { it is ChatGptLogin.Phase.Failed } }
        assertEquals(ChatGptLogin.Phase.Failed("expired_token"), failed)
    }

    @Test fun leavingTheLoginCancelsItOnTheServer() = runBlocking {
        server.enqueue(ok("""{"userCode":"K7QX-49PM"}"""))
        repeat(50) { server.enqueue(ok("""{"codex":{"loggedIn":false},"codexDeviceLogin":{"running":true}}""")) }
        val login = ChatGptLogin(api(), scope, pollMillis = 50)
        login.start()
        withTimeout(5_000) { login.phase.first { it is ChatGptLogin.Phase.Code } }
        login.cancel()
        val paths = generateSequence { server.takeRequest(2, java.util.concurrent.TimeUnit.SECONDS) }.map { it.url.encodedPath }.take(60).toList()
        assertTrue(paths.toString(), "/api/ai-tools/codex/device-login/cancel" in paths)
    }
}
